// Порт 🎭-гейта «воображаемого» (web/lib/shared/joker-marker.ts + joke-guard.ts)
// для бота «Медиум». Контракт маркера кодифицирован здесь и покрыт тестами:
// воображаемая реплика ОБЯЗАНА начинаться с 🎭 в первой строке; без маркера
// наружу не уходит ничего — 1 ретрай, затем fallback с гарантированным маркером.
// Потребитель — /какбы (bot.ts, M3).
//
// Контракт маркера: первая строка вида «🎭 Дух <display_name>: …» —
// 🎭 + содержимое, без обязательного слова «воображаем».

export const FAKT_MARKER_RE = /^🎭\s*\S/;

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

/** Маркер обязан быть в ПЕРВОЙ строке (как hasJokerMarker). */
export function hasFaktMarker(answer: string): boolean {
  if (!answer) return false;
  const nl = answer.indexOf('\n');
  const firstLine = nl < 0 ? answer : answer.slice(0, nl);
  return FAKT_MARKER_RE.test(firstLine);
}

/** Fallback с гарантированно валидным маркером (порт JOKER_FALLBACK).
 *  «Отдышался» = LLM не ответил дважды или вернул текст без обязательного 🎭.
 *  Это защитный fallback, а не баг; реальные цитаты всё ещё можно получить через /сказал. */
export function buildFaktFallback(displayName: string): string {
  return (
    `🎭 Дух ${displayName} отдышался — стилизатор не выдал валидную реплику. Попробуй позже.\n` +
    'Реальные слова надёжнее: /medium_said ' + displayName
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

/**
 * Нестримовый гейт (бот шлёт целыми сообщениями): генерируем, проверяем маркер
 * первой строки и модерацию; невалид/ошибка генерации → ретрай; снова мимо → fallback.
 * Генератор может делать ровно MAX_GUARD_ATTEMPTS вызовов — не больше.
 */
export async function guardImaginedReply(
  generate: () => Promise<string>,
  displayName: string,
  opts: GuardOptions = {},
): Promise<GuardedImagined> {
  for (let attempt = 0; attempt < MAX_GUARD_ATTEMPTS; attempt++) {
    let answer: string;
    try {
      answer = await generate();
    } catch (err) {
      opts.log?.(`попытка ${attempt + 1}: генерация упала (${err instanceof Error ? err.message : 'error'})`);
      continue;
    }
    if (!hasFaktMarker(answer)) {
      opts.log?.(`попытка ${attempt + 1}: нет маркера`);
      continue;
    }
    const violation = opts.validate?.(answer) ?? null;
    if (violation) {
      opts.log?.(`попытка ${attempt + 1}: отклонено (${violation})`);
      continue;
    }
    return { text: answer, passed: true };
  }
  return { text: buildFaktFallback(displayName), passed: false };
}
