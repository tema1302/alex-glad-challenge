// Храмовые посты расписания: plain-очистка (без шапки/подписи), серверная
// ротация напутствия и валидатор структуры. Self-contained (K5): образцы
// преамбул/code-fence переиспользованы по образцу postWriter.ts:166-168,
// сам postWriter.ts НЕ меняется — manual-путь остаётся байт-в-байт.

const EMOJI_RE =
  /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\uFE00-\uFE0F\u200D\u20E3\u{E0020}-\u{E007F}]/gu;
const EMOJI_TEST_RE =
  /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\uFE00-\uFE0F\u200D\u20E3\u{E0020}-\u{E007F}]/u;
const MARKDOWN_TEST_RE = /[*_`#]/;
const BLESSING_WINDOW = 14;
const HEADER_MAX = 120;
const TELEGRAM_MAX = 4096;

function collapseWhitespace(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

/**
 * Plain-очистка поста расписания (preset/verbatim).
 * УБИРАЕТ: code-fence-обёртки, преамбулы, inline-markdown, эмодзи.
 * НЕ ДОБАВЛЯЕТ: шапку канала, подпись, дату/время, любые префиксы/суффиксы.
 * СОХРАНЯЕТ: переносы строк, «ёлочки», тире, восклицания.
 */
export function cleanPostPlain(raw: string): string {
  let s = raw.trim();
  // Code-fence-обёртка (образец postWriter.ts:166).
  s = s.replace(/^```[\s\S]*?\n/, '').replace(/\n```$/, '');
  // Преамбулы (образец postWriter.ts:168).
  s = s.replace(/^(вот\s+пост|готово|пост:|пост готов)\s*:?\s*/i, '');
  // Inline-markdown: заголовки, bold/italic, code.
  s = s.replace(/^#{1,6}[ \t]+/gm, '');
  s = s.replace(/\*\*|__/g, '');
  s = s.replace(/[*_`]/g, '');
  // Эмодзи + variation selectors + ZWJ + keycap + regional indicators + tag chars.
  s = s.replace(EMOJI_RE, '');
  // Артефакты удаления: двойные пробелы и пробелы перед переносом.
  s = s.replace(/[ \t]{2,}/g, ' ');
  s = s.replace(/[ \t]+\n/g, '\n');
  return s.trim();
}

export interface RecentPostRef {
  readonly id: number;
  readonly content: string;
}

/** Детерминированный PRNG (mulberry32) — никакого Math.random. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Числовой хеш slotKey (FNV-1a 32-bit): ретрай того же слота → то же напутствие. */
export function seedFromKey(key: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Серверная ротация напутствия (D11): полные тексты последних 14 постов,
 * сортировка id DESC, исключение использованных финалов (endsWith по
 * нормализованному хвосту; при нескольких совпадениях — самое длинное).
 * Исчерпание → LRU по id последнего появления (наименьший id).
 */
export function pickBlessing(
  recent: readonly RecentPostRef[],
  blessings: readonly string[],
  seed: number,
): string {
  if (blessings.length === 0) throw new RangeError('blessings list is empty');
  const norm = blessings.map(collapseWhitespace);
  const window = [...recent].sort((a, b) => b.id - a.id).slice(0, BLESSING_WINDOW);
  // blessing index → наибольший id поста, где он был финалом (последнее появление).
  const lastUsedId = new Map<number, number>();
  for (const post of window) {
    const text = collapseWhitespace(post.content);
    let best = -1;
    for (let i = 0; i < norm.length; i++) {
      if (norm[i] !== '' && text.endsWith(norm[i])) {
        if (best === -1 || norm[i].length > norm[best].length) best = i;
      }
    }
    if (best !== -1) {
      const prev = lastUsedId.get(best);
      if (prev === undefined || post.id > prev) lastUsedId.set(best, post.id);
    }
  }
  const candidates: number[] = [];
  for (let i = 0; i < norm.length; i++) {
    if (!lastUsedId.has(i)) candidates.push(i);
  }
  if (candidates.length > 0) {
    const rand = mulberry32(seed);
    return blessings[candidates[Math.floor(rand() * candidates.length)]];
  }
  // Все напутствия в окне: самый давний (наименьший id последнего появления).
  let lru = 0;
  for (let i = 1; i < norm.length; i++) {
    if ((lastUsedId.get(i) ?? -1) < (lastUsedId.get(lru) ?? -1)) lru = i;
  }
  return blessings[lru];
}

export interface ChurchPostValidation {
  ok: boolean;
  violations: string[];
}

/**
 * Валидатор храмового поста (§4.4, только preset-задачи): заголовок первой
 * строкой (не приветствие/не шапка канала, ≤120), без эмодзи/markdown,
 * ≤4096 (Telegram), финал РОВНО серверное напутствие. Молча не обрезает.
 */
export function validateChurchPost(
  content: string,
  opts: { readonly blessing: string; readonly channel: string },
): ChurchPostValidation {
  const violations: string[] = [];
  const trimmed = content.trim();
  const firstLine = trimmed.split('\n').find((line) => line.trim() !== '')?.trim() ?? '';
  if (firstLine.toLowerCase().startsWith('дорогие братья и сёстры')) {
    violations.push('header-greeting');
  }
  if (opts.channel !== '' && firstLine.startsWith(`${opts.channel}:`)) {
    violations.push('header-channel');
  }
  if (firstLine.length > HEADER_MAX) violations.push('header-long');
  if (EMOJI_TEST_RE.test(trimmed)) violations.push('emoji');
  if (MARKDOWN_TEST_RE.test(trimmed)) violations.push('markdown');
  if (trimmed.length > TELEGRAM_MAX) violations.push('too-long');
  if (!collapseWhitespace(trimmed).endsWith(collapseWhitespace(opts.blessing))) {
    violations.push('finale-mismatch');
  }
  return { ok: violations.length === 0, violations };
}

/** Verdict в posts.verdict (существующая колонка, db.ts не меняется). */
export function churchValidationVerdict(violations: readonly string[]): string {
  return JSON.stringify({
    kind: 'church-validation',
    status: violations.length === 0 ? 'ok' : 'warning',
    violations,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Чужие verdict (manual factcheck) не блокируют: только church-validation warning. */
export function isWarnedChurchVerdict(verdict: string | null): boolean {
  if (!verdict) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(verdict);
  } catch {
    // Битый/чужой verdict — не church-warning, публикацию не блокирует.
    return false;
  }
  return isRecord(parsed) && parsed['kind'] === 'church-validation' && parsed['status'] === 'warning';
}
