// Церковный календарь: локальный JSON (src/data/churchCalendar/), fail-closed.
// Данные НЕ выдумываются и НЕ скрейпятся в рантайме (issue #353): production-файл
// — placeholder (reviewedBy="pending", days={}), любой lookup до утверждения
// владельцем бросает ChurchCalendarError. Фикстуры (reviewedBy="fixture") —
// только для тестов. Все строки проходят clean() (внешний контент tainted).
// Путь резолвится от модуля (fileURLToPath(import.meta.url), паттерн agents/seed.ts),
// НЕ через dataPath(): это статические данные репозитория, не runtime .data.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { clean } from './sanitize.js';

export type ChurchRank = 'twelfth' | 'great' | 'feast' | 'sunday' | 'memorial' | 'ordinary';

export interface ChurchDay {
  readonly date: string;            // YYYY-MM-DD
  readonly weekday: string;         // русское название, сверяется с вычисленным
  readonly feast: string;           // праздник/память/Неделя
  readonly rank: ChurchRank;
  readonly afterfeastOf: string | null; // попразднство какого праздника; null = нет
  readonly fasting: string | null;  // пост; null = поста нет
  readonly saints: readonly string[];
  readonly readings: readonly string[];
  readonly source?: string;         // только для аудита, в промпт не обязательно
}

export interface ChurchCalendarMeta {
  readonly source: string;
  readonly generatedAt: string;
  readonly reviewedBy: string;      // ''/pending/fixture → lookup fail-closed
  readonly coverage: readonly [string, string]; // [from, to], YYYY-MM-DD
}

export interface ChurchCalendar {
  readonly meta: ChurchCalendarMeta;
  readonly days: Readonly<Record<string, ChurchDay>>;
}

export interface ChurchCalendarLookup {
  /** День календаря по дате; ChurchCalendarError при любом нарушении (fail-closed). */
  lookup(date: string): ChurchDay;
}

/** Причина отказа — preview отличает «не утверждён» (pending) от «нет данных». */
export type ChurchCalendarErrorReason =
  | 'unavailable'
  | 'invalid'
  | 'pending'
  | 'coverage'
  | 'missing-day'
  | 'weekday';

export class ChurchCalendarError extends Error {
  readonly reason: ChurchCalendarErrorReason;

  constructor(message: string, reason: ChurchCalendarErrorReason = 'invalid') {
    super(message);
    this.name = 'ChurchCalendarError';
    this.reason = reason;
  }
}

const RANKS: readonly ChurchRank[] = ['twelfth', 'great', 'feast', 'sunday', 'memorial', 'ordinary'];
const WEEKDAY_NAMES = [
  'воскресенье',
  'понедельник',
  'вторник',
  'среда',
  'четверг',
  'пятница',
  'суббота',
] as const;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// churchCalendar.ts лежит в src/core/, до src/data/ — один уровень вверх.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_CALENDAR_PATH = path.join(HERE, '..', 'data', 'churchCalendar', '2026-2027.json');

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new ChurchCalendarError(`Невалидный формат календаря: поле ${field} должно быть строкой`);
  }
  return clean(value);
}

function requireDate(value: unknown, field: string): string {
  const s = requireString(value, field);
  if (!DATE_RE.test(s) || !isRealDate(s)) {
    throw new ChurchCalendarError(`Невалидный формат календаря: поле ${field} должно быть датой YYYY-MM-DD`);
  }
  return s;
}

function isRealDate(date: string): boolean {
  const [y, m, d] = date.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d, 12));
  return t.toISOString().slice(0, 10) === date;
}

/** Русское название дня недели, вычисленное по дате (полдень UTC — без DST-сдвигов). */
export function weekdayForDate(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  return WEEKDAY_NAMES[new Date(Date.UTC(y, m - 1, d, 12)).getUTCDay()];
}

function parseDay(key: string, value: unknown): ChurchDay {
  if (!DATE_RE.test(key) || !isRealDate(key)) {
    throw new ChurchCalendarError(`Невалидный формат календаря: ключ days должен быть датой YYYY-MM-DD`);
  }
  if (!isRecord(value)) {
    throw new ChurchCalendarError(`Невалидный формат календаря: days[${key}] должен быть объектом`);
  }
  const date = requireDate(value['date'], `days[${key}].date`);
  if (date !== key) {
    throw new ChurchCalendarError(`Невалидный формат календаря: days[${key}].date не совпадает с ключом`);
  }
  const weekday = requireString(value['weekday'], `days[${key}].weekday`).toLowerCase();
  if (weekday !== weekdayForDate(date)) {
    throw new ChurchCalendarError(
      `Невалидный формат календаря: weekday для ${date} не совпадает с вычисленным`,
      'weekday',
    );
  }
  const rankRaw = requireString(value['rank'], `days[${key}].rank`);
  const rank = RANKS.find((r) => r === rankRaw);
  if (!rank) {
    throw new ChurchCalendarError(`Невалидный формат календаря: неизвестный rank для ${date}`);
  }
  const afterfeastRaw = value['afterfeastOf'];
  if (afterfeastRaw !== null && typeof afterfeastRaw !== 'string') {
    throw new ChurchCalendarError(`Невалидный формат календаря: afterfeastOf для ${date} — строка или null`);
  }
  const fastingRaw = value['fasting'];
  if (fastingRaw !== null && typeof fastingRaw !== 'string') {
    throw new ChurchCalendarError(`Невалидный формат календаря: fasting для ${date} — строка или null`);
  }
  const saints = requireStringArray(value['saints'], `days[${key}].saints`);
  const readings = requireStringArray(value['readings'], `days[${key}].readings`);
  const sourceRaw = value['source'];
  if (sourceRaw !== undefined && typeof sourceRaw !== 'string') {
    throw new ChurchCalendarError(`Невалидный формат календаря: source для ${date} должен быть строкой`);
  }
  return {
    date,
    weekday,
    feast: requireString(value['feast'], `days[${key}].feast`),
    rank,
    afterfeastOf: afterfeastRaw === null ? null : clean(afterfeastRaw),
    fasting: fastingRaw === null ? null : clean(fastingRaw),
    saints,
    readings,
    ...(sourceRaw !== undefined ? { source: clean(sourceRaw) } : {}),
  };
}

function requireStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) {
    throw new ChurchCalendarError(`Невалидный формат календаря: поле ${field} должно быть массивом строк`);
  }
  return value.map((item, i) => requireString(item, `${field}[${i}]`));
}

/**
 * Загрузка и строгая ручная валидация формы (без новых зависимостей).
 * Production-guard (reviewedBy пустой/pending/fixture) применяется в lookup —
 * файл валидной формы загружается, но данные не отдаются (fail-closed).
 */
export function loadChurchCalendar(filePath: string = DEFAULT_CALENDAR_PATH): ChurchCalendar {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch {
    // Путь в сообщение не включаем (гигиена ошибок, AGENTS §5.3).
    throw new ChurchCalendarError('Файл церковного календаря недоступен', 'unavailable');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ChurchCalendarError('Файл церковного календаря содержит битый JSON');
  }
  if (!isRecord(parsed)) {
    throw new ChurchCalendarError('Невалидный формат календаря: корень должен быть объектом');
  }
  const metaRaw = parsed['meta'];
  if (!isRecord(metaRaw)) {
    throw new ChurchCalendarError('Невалидный формат календаря: meta должен быть объектом');
  }
  const daysRaw = parsed['days'];
  if (!isRecord(daysRaw)) {
    throw new ChurchCalendarError('Невалидный формат календаря: days должен быть объектом');
  }
  const coverageRaw = metaRaw['coverage'];
  if (!Array.isArray(coverageRaw) || coverageRaw.length !== 2) {
    throw new ChurchCalendarError('Невалидный формат календаря: coverage — пара дат [from, to]');
  }
  const from = requireDate(coverageRaw[0], 'meta.coverage[0]');
  const to = requireDate(coverageRaw[1], 'meta.coverage[1]');
  if (from > to) {
    throw new ChurchCalendarError('Невалидный формат календаря: coverage from > to');
  }
  const days: Record<string, ChurchDay> = {};
  for (const [key, value] of Object.entries(daysRaw)) {
    days[key] = parseDay(key, value);
  }
  return {
    meta: {
      source: requireString(metaRaw['source'], 'meta.source'),
      generatedAt: requireDate(metaRaw['generatedAt'], 'meta.generatedAt'),
      reviewedBy: requireString(metaRaw['reviewedBy'], 'meta.reviewedBy'),
      coverage: [from, to],
    },
    days,
  };
}

/**
 * Lookup с production-guard: данные отдаются только если календарь утверждён
 * (reviewedBy непустой и не pending/fixture), дата в coverage, запись есть и
 * weekday совпадает. Любое нарушение — ChurchCalendarError (fail-closed).
 */
export function createChurchCalendarLookup(calendar: ChurchCalendar): ChurchCalendarLookup {
  return {
    lookup(date: string): ChurchDay {
      const reviewed = calendar.meta.reviewedBy.trim().toLowerCase();
      if (!reviewed || reviewed === 'pending' || reviewed === 'fixture') {
        throw new ChurchCalendarError(
          'Данные церковного календаря не утверждены владельцем (issue #353)',
          'pending',
        );
      }
      if (!DATE_RE.test(date) || !isRealDate(date)) {
        throw new ChurchCalendarError('Невалидная дата запроса к церковному календарю');
      }
      const [from, to] = calendar.meta.coverage;
      if (date < from || date > to) {
        throw new ChurchCalendarError(`Дата ${date} вне покрытия церковного календаря`, 'coverage');
      }
      const day = calendar.days[date];
      if (!day) {
        throw new ChurchCalendarError(`Нет записи церковного календаря на ${date}`, 'missing-day');
      }
      if (day.weekday.trim().toLowerCase() !== weekdayForDate(date)) {
        throw new ChurchCalendarError(`Weekday записи календаря на ${date} не совпадает с датой`, 'weekday');
      }
      return day;
    },
  };
}

/** Блок промпта (§4.1): каждая строка — clean(); попразднство явно «попразднства нет» при null. */
export function formatChurchDayBlock(day: ChurchDay): string {
  return [
    `=== ЦЕРКОВНЫЙ КАЛЕНДАРЬ НА ${clean(day.date)} (${clean(day.weekday)}) ===`,
    `Праздник/память: ${clean(day.feast)}`,
    `Ранг: ${clean(day.rank)}`,
    `Попразднство: ${day.afterfeastOf ? clean(day.afterfeastOf) : 'попразднства нет'}`,
    `Пост: ${day.fasting ? clean(day.fasting) : 'поста нет'}`,
    `Святые: ${day.saints.length > 0 ? day.saints.map((s) => clean(s)).join('; ') : 'нет'}`,
  ].join('\n');
}
