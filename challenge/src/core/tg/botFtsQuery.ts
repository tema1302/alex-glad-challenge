// Тема → FTS5-запрос для /сказал: OR-набор префиксных токенов. Морфология —
// префиксом и снятием одного падежного суффикса (русской стемминг-модели в
// sqlite FTS5 нет), «ё» — вариантом с ё. Стоп-слова — STOP_WORDS из
// core/agents/telegramScan.ts.

import { STOP_WORDS } from '../agents/telegramScan.js';
import { normalizeFtsText } from './ftsText.js';

// Дискурсивные слова не несут темы («что там по парковке» → «парковке»).
const THEME_STOP = new Set([
  'все',
  'еще',
  'вообще',
  'там',
  'просто',
  'когда',
  'если',
  'или',
  'уже',
  'тоже',
  'очень',
  'меня',
  'тебя',
  'себя',
  'было',
  'будет',
  'кто',
  'чем',
  'что',
  'это',
  'как',
  'так',
  'вот',
  'нет',
  'да',
  'ли',
  'бы',
  'то',
]);

// Двухбуквенные предлоги/союзы не несут темы; «ИИ», «ФК», «ЧС» — несут.
const SHORT_STOP = new Set([
  'за',
  'до',
  'по',
  'из',
  'от',
  'ко',
  'со',
  'во',
  'на',
  'не',
  'ни',
  'но',
  'да',
  'же',
  'ли',
  'бы',
  'то',
  'та',
  'те',
  'ту',
  'вы',
  'мы',
  'он',
  'их',
  'им',
  'ей',
  'ее',
  'об',
]);

/** Значимые токены темы: lower, ё→е, [a-zа-яё0-9]{2,}, без стоп-слов, дедуп. */
export function tokenizeTheme(text: string): string[] {
  const raw = normalizeFtsText(text).match(/[\p{L}\p{N}]{2,}/gu) ?? [];
  const seen = new Set<string>();
  for (const t of raw) {
    if (!STOP_WORDS.has(t) && !SHORT_STOP.has(t) && !THEME_STOP.has(t)) seen.add(t);
  }
  return [...seen];
}

// Один падежный суффикс снимаем, чтобы «парковки» находило «парковка».
const CASE_SUFFIXES = [
  'ами',
  'ями',
  'ими',
  'ыми',
  'ого',
  'его',
  'ому',
  'ему',
  'ых',
  'их',
  'ой',
  'ей',
  'ом',
  'ем',
  'ах',
  'ях',
  'ам',
  'ям',
  'ов',
  'ев',
  'ая',
  'яя',
  'ое',
  'ее',
  'ые',
  'ие',
  'ую',
  'юю',
  'а',
  'я',
  'ы',
  'и',
  'е',
  'у',
  'ю',
  'о',
] as const;

function stemVariant(token: string): string | null {
  if (!/[а-яё]/i.test(token)) return null;
  for (const suffix of CASE_SUFFIXES) {
    if (token.endsWith(suffix) && token.length - suffix.length >= 3) {
      return token.slice(0, token.length - suffix.length);
    }
  }
  return null;
}

/**
 * FTS5 MATCH-строка: токены → `токен*` + стем + вариант с ё, OR-соединение.
 * Пустая строка = темы нет. Токены уже [a-zа-я0-9]+, поэтому в кавычки не
 * заворачиваем; счёт «3:0» — фразой.
 */
export function buildFtsQuery(theme: string, maxTerms = 6): string {
  const terms = new Set<string>();
  for (const token of tokenizeTheme(theme).slice(0, maxTerms)) {
    terms.add(`${token}*`);
    const stem = stemVariant(token);
    if (stem) terms.add(`${stem}*`);
    // Старый индекс хранит сырое «ё»: ищем оба варианта, без пересборки.
    if (token.includes('е')) {
      const withYo = token.replaceAll('е', 'ё');
      if (withYo !== token) terms.add(`${withYo}*`);
    }
  }
  const score = /(\d+)\s*:\s*(\d+)/.exec(theme);
  if (score) terms.add(`"${score[1]} ${score[2]}"`);
  return [...terms].join(' OR ');
}

/**
 * Скоринг цитаты /сказал: буст reaction_total + свежесть (линейный спад до нуля
 * за freshnessYears лет). Детерминирован — покрыт тестом.
 */
export function scoreQuote(
  reactionTotal: number,
  dateIso: string,
  nowMs: number,
  freshnessYears = 4,
): number {
  const t = Date.parse(dateIso);
  if (!Number.isFinite(t)) return reactionTotal; // битая дата — без буста
  const daysOld = Math.max(0, (nowMs - t) / 86_400_000);
  const freshness = Math.max(0, 1 - daysOld / (freshnessYears * 365));
  return reactionTotal + 30 * freshness;
}

/** Значимые слова reply-сообщения как тема (3–5 слов по спеку). */
export function themeFromReplyText(replyText: string, maxWords = 4): string {
  return tokenizeTheme(replyText).slice(0, maxWords).join(' ');
}
