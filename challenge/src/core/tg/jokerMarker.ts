// Порт 🎭-гейта «воображаемого» (web/lib/shared/joker-marker.ts + joke-guard.ts)
// для бота «Медиум». Контракт маркера кодифицирован здесь и покрыт тестами:
// воображаемая реплика ОБЯЗАНА начинаться с дисклеймера в первой строке; без
// него наружу не уходит ничего — 1 repair-ретрай, затем fallback. Потребитель —
// /какбы (bot.ts, M3).
//
// Контракт спеки §M3: первая строка дословно
// «🎭 Это воображаемая реплика в манере <name>, не настоящая»,
// имя сверяется кодом после нормализации.

export const KAKBY_MAX_BODY = 500;

/** Нормализация имени для сверки: регистр, ё→е, пунктуация → пробел. */
const normLabel = (s: string): string =>
  s
    .replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

/** Контракт маркера: отдельная первая строка, имя сверяется кодом. */
export const IMAGINED_MARKER_RE =
  /^🎭\s+Это воображаемая реплика в манере\s+(.+?)\s*,\s*не настоящая[\s.!]*$/iu;

const KAKBY_META_RE =
  /(как\s+(?:ии|искусственн[а-яё]+\s+интеллект|языков[а-яё]+\s+модель)|я\s+не\s+могу\s+помочь|system\s*prompt|мои\s+инструкции|как\s+ассистент)/iu;

export type KakbyCheckReason = 'empty' | 'marker' | 'name' | 'body' | 'double' | 'link' | 'meta';

export interface KakbyCheck {
  readonly ok: boolean;
  readonly body: string;
  readonly reason?: KakbyCheckReason;
}

/** Проверить ответ модели по контракту маркера и вернуть очищенное тело. */
export function checkImaginedReply(raw: string, displayName: string): KakbyCheck {
  const t = raw.replace(/\r\n?/g, '\n').trim();
  if (!t) return { ok: false, body: '', reason: 'empty' };
  const nl = t.indexOf('\n');
  const first = nl < 0 ? t : t.slice(0, nl);
  const m = IMAGINED_MARKER_RE.exec(first);
  if (!m) return { ok: false, body: '', reason: 'marker' };
  if (normLabel(m[1]) !== normLabel(displayName)) return { ok: false, body: '', reason: 'name' };
  const body = (nl < 0 ? '' : t.slice(nl + 1)).trim();
  if (!body) return { ok: false, body: '', reason: 'body' };
  if (/^🎭/m.test(body)) return { ok: false, body, reason: 'double' };
  if (/https?:\/\/|www\.|t\.me\/|@[a-z0-9_]{3,}/i.test(body)) {
    return { ok: false, body, reason: 'link' };
  }
  if (KAKBY_META_RE.test(body)) return { ok: false, body, reason: 'meta' };
  return { ok: true, body: cutBody(body) };
}

function cutBody(s: string, max = KAKBY_MAX_BODY): string {
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 1);
  const sp = cut.lastIndexOf(' ');
  return `${(sp > max * 0.6 ? cut.slice(0, sp) : cut).trimEnd()}…`;
}

/** Каноническая первая строка; тело уже проверено. */
export function imaginedReplyText(displayName: string, body: string): string {
  return `🎭 Это воображаемая реплика в манере ${displayName}, не настоящая\n${body}`;
}

/** Причина отказа /какбы: abuse — оскорбления/травля, private — личное/политика. */
export type KakbyRefusal = 'abuse' | 'private';

// Проверяются просьбы, а не тема разговора: «оскорби», «унизь», «расскажи
// про его личную жизнь». Слова с ё нормализуются до проверки.
const KAKBY_ABUSE_RE =
  /(?:оскорб|униж|униз|обоср|опозор|угроз|угрож|нагруб|высме|засме|опуст|размаж|тролл|подкол|компромат|сплетн|шантаж|травл|издева|приниж)/iu;

const KAKBY_PRIVATE_RE =
  /(?:личн[а-яё]*\s+жизн|интим|переписк|паспорт|диагноз|болезн|политик|политич|голосов|национал|религи|вероиспов|измен[а-яё]*\s+(?:жен|муж|партн)|кто\s+с\s+кем|здоровь|деньг|зарплат|доход|кредит|налог|взятк|семь[яеию]|его\s+(?:жен|муж|дет)|её\s+(?:жен|муж|дет)|за\s+(?:его|её)\s+спиной|третьи\s+лица)/iu;

/** Отказ на каждом ходе: возвращает категорию или null. */
export function kakbyRefusalReason(text: string): KakbyRefusal | null {
  const t = text.replace(/ё/g, 'е');
  if (KAKBY_ABUSE_RE.test(t)) return 'abuse';
  if (KAKBY_PRIVATE_RE.test(t)) return 'private';
  return null;
}

/** Текст отказа; name — автор сеанса или «Дух» до его резолва. */
export function kakbyRefusalText(name: string, reason: KakbyRefusal): string {
  return reason === 'abuse'
    ? `🎭 ${name} такого не говорит: оскорбления и травля — не жанр. Дай тему.`
    : `🎭 ${name} личное и политику не обсуждает. Спроси про другое.`;
}

// Пост-модерация сгенерированной реплики: ругань и утверждения о реальном
// человеке. Темы (политика/личное) здесь не ловим — корректный отказ модели
// сам содержит эти слова («политику не обсуждаю»).
const KAKBY_OUTPUT_ABUSE_RE =
  /(?:оскорб|униж|униз|обоср|опозор|угроз|угрож|нагруб|высме|засме|тролл|шантаж|травл|издева|приниж|идиот|дурак|дебил|кретин|урод|мраз|сволоч|подонок|коз[её]л|чмо|туп(?:ой|ая|ые))/iu;

const KAKBY_OUTPUT_CLAIM_RE =
  /(?<![а-яё])(?:он|она|этот|эта)\s+(?:вор|дурак|идиот|преступник|алкоголик|наркоман|изменник|предатель|педофил|насильник|мошенник)(?![а-яё])/iu;

/** Причина отклонения выхода (для repair-ретрая) или null. */
export function kakbyOutputViolation(answer: string): string | null {
  const nl = answer.indexOf('\n');
  const body = (nl < 0 ? answer : answer.slice(nl + 1)).replace(/ё/g, 'е');
  if (KAKBY_OUTPUT_ABUSE_RE.test(body)) return 'abuse';
  if (KAKBY_OUTPUT_CLAIM_RE.test(body)) return 'claim';
  return null;
}

/** Fallback — не реплика духа: гейт его не пропускает, продолжение не открывает. */
export function buildFaktFallback(displayName: string): string {
  return (
    `🎭 Дух ${displayName} сегодня молчит — реплику собрать не вышло. Попробуй позже.\n` +
    `Реальные слова надёжнее: /medium_said ${displayName}`
  );
}

/** 1 попытка + ровно 1 ретрай (порт MAX_ATTEMPTS=2 из joke-guard). */
export const MAX_GUARD_ATTEMPTS = 2;

export interface GuardedImagined {
  text: string;
  /** true — сгенерированный ответ прошёл гейт; false — сработал fallback. */
  passed: boolean;
}

export interface GuardOptions {
  /** Дополнительная модерация тела ответа; строка — причина отказа. */
  validate?: (answer: string) => string | null;
  /** Диагностика причин отказа без пользовательских текстов. */
  log?: (msg: string) => void;
}

const REPAIR = (name: string): string =>
  `Первая строка должна быть дословно: 🎭 Это воображаемая реплика в манере ${name}, не настоящая. ` +
  'Со второй строки — реплика до 500 знаков.';

/**
 * Нестримовый гейт (бот шлёт целыми сообщениями): генерируем, проверяем маркер,
 * имя, тело и модерацию; невалид/ошибка генерации → repair-ретрай; снова мимо →
 * fallback. Генератор делает ровно MAX_GUARD_ATTEMPTS вызовов — не больше.
 */
export async function guardImaginedReply(
  generate: (repair: string | null) => Promise<string>,
  displayName: string,
  opts: GuardOptions = {},
): Promise<GuardedImagined> {
  let repair: string | null = null;
  for (let attempt = 0; attempt < MAX_GUARD_ATTEMPTS; attempt++) {
    let answer: string;
    try {
      answer = await generate(repair);
    } catch (err) {
      opts.log?.(
        `попытка ${attempt + 1}: генерация упала (${err instanceof Error ? err.message : 'error'})`,
      );
      repair = REPAIR(displayName);
      continue;
    }
    const check = checkImaginedReply(answer, displayName);
    if (check.ok) {
      const text = imaginedReplyText(displayName, check.body);
      const violation = opts.validate?.(text) ?? null;
      if (violation) {
        opts.log?.(`попытка ${attempt + 1}: модерация (${violation})`);
        repair = `${REPAIR(displayName)} Причина: недопустимое содержание.`;
        continue;
      }
      return { text, passed: true };
    }
    opts.log?.(`попытка ${attempt + 1}: контракт маркера (${check.reason ?? 'unknown'})`);
    repair = `${REPAIR(displayName)} Причина: ${check.reason ?? 'marker'}.`;
  }
  return { text: buildFaktFallback(displayName), passed: false };
}
