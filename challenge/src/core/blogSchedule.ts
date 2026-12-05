// Недельное расписание блогов: дни недели + локальное время + таймзона.
// Отдельно от интервальной автоматизации (automation.ts): здесь слоты календаря
// (Сб/Вс, праздники по расписанию), а не «каждые N минут».
//
// Инварианты:
// - day_of_week: 0=Sunday .. 6=Saturday (как Date#getDay);
// - time_local: строгий HH:MM, timezone — валидная IANA;
// - слот идемпотентен: blog_schedule_runs.slot_key UNIQUE, повторный тик не
//   создаёт дубль; ошибки ретраятся не больше MAX_ATTEMPTS раз с backoff;
// - слот, чьё окно истекло без запуска, получает терминальный missed;
// - расчёт due/missed — чистые функции localClock/dueScheduleSlots
//   (тесты без таймеров).

import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';

import {
  normalizeTopicAngle,
  type TopicAngleId,
} from './topicAngles.js';

export const DEFAULT_TIMEZONE = 'Europe/Moscow';
export const MAX_ATTEMPTS = 3;
/** Через сколько минут зависший running можно считать упавшим и повторить. */
export const LEASE_MINUTES = 15;
/** Сколько часов после конца окна ещё ищем пропущенные слоты. */
export const MISSED_LOOKBACK_HOURS = 168;
/** Задержки перед 2-й и 3-й попытками: 5 и 15 минут. */
export const RETRY_DELAYS_MINUTES = [5, 15] as const;
/** -1 = наследовать публикацию из правила блога (обратная совместимость). */
export const AUTO_PUBLISH_INHERIT = -1;

export type BlogScheduleRunStatus = 'running' | 'success' | 'error' | 'missed';
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const WEEKDAYS: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

export interface BlogScheduleRow {
  id: number;
  blog_id: number;
  day_of_week: number;
  time_local: string;
  timezone: string;
  topic: string;
  variants: number;
  /** -1 = наследовать из automation_rules; 0 = только черновик; 1 = публиковать. */
  auto_publish: number;
  /** Стартовый угол подачи; null = автоматический порядок. */
  angle: TopicAngleId | null;
  enabled: number;
  created_at: string;
  updated_at: string;
}

export interface BlogScheduleInput {
  readonly dayOfWeek: number;
  readonly timeLocal: string;
  readonly timezone?: string;
  readonly topic?: string;
  readonly variants?: number;
  /** undefined = сохранить прежнее значение слота; null = наследовать правило. */
  readonly autoPublish?: boolean | null;
  /** undefined = сохранить прежний угол; null/'' = автоматический. */
  readonly angle?: string | null;
  readonly enabled?: boolean;
}

export interface BlogScheduleRunRow {
  id: number;
  schedule_id: number;
  blog_id: number;
  slot_key: string;
  status: BlogScheduleRunStatus;
  attempts: number;
  post_id: number | null;
  message: string;
  started_at: string;
  finished_at: string | null;
}

export interface ScheduleSlot {
  readonly schedule: BlogScheduleRow;
  readonly blogId: number;
  readonly slotKey: string;
  readonly localDate: string;
}

export interface BlogOneOffRow {
  id: number;
  blog_id: number;
  run_date_local: string;
  time_local: string;
  timezone: string;
  topic: string;
  comment: string;
  variants: number;
  auto_publish: number;
  /** Стартовый угол подачи; null = автоматический порядок. */
  angle: TopicAngleId | null;
  enabled: number;
  created_at: string;
  updated_at: string;
}

export interface BlogOneOffInput {
  /** Локальная дата YYYY-MM-DD в таймзоне слота. */
  readonly runDate: string;
  readonly timeLocal: string;
  readonly timezone?: string;
  readonly topic: string;
  readonly comment?: string;
  readonly variants?: number;
  readonly autoPublish?: boolean;
  /** null/'' = автоматический угол, undefined = auto при создании. */
  readonly angle?: string | null;
  readonly enabled?: boolean;
}

export interface BlogOneOffRunRow {
  id: number;
  one_off_id: number;
  blog_id: number;
  slot_key: string;
  status: BlogScheduleRunStatus;
  attempts: number;
  post_id: number | null;
  message: string;
  started_at: string;
  finished_at: string | null;
}

export interface OneOffSlot {
  readonly oneOff: BlogOneOffRow;
  readonly blogId: number;
  readonly slotKey: string;
  readonly localDate: string;
}

export interface SchedulePause {
  blog_id: number;
  paused_until: string;
  weekly_max_id: number;
  one_off_max_id: number;
}

export interface MissedScanOptions {
  readonly windowMinutes?: number;
  readonly lookbackHours?: number;
  /** Блоги, которые нужно сканировать; undefined = все (для store-тестов). */
  readonly allowedBlogIds?: ReadonlySet<number>;
}

export interface MissedScanResult {
  readonly weeklyInserted: number;
  readonly oneOffInserted: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS blog_schedules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  blog_id INTEGER NOT NULL,
  day_of_week INTEGER NOT NULL CHECK (day_of_week BETWEEN 0 AND 6),
  time_local TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'Europe/Moscow',
  topic TEXT NOT NULL DEFAULT '',
  variants INTEGER NOT NULL DEFAULT 1,
  auto_publish INTEGER NOT NULL DEFAULT -1,
  angle TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(blog_id, day_of_week, time_local)
);

CREATE TABLE IF NOT EXISTS blog_schedule_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  schedule_id INTEGER NOT NULL,
  blog_id INTEGER NOT NULL,
  slot_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 1,
  post_id INTEGER,
  message TEXT NOT NULL DEFAULT '',
  started_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS blog_one_off_posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  blog_id INTEGER NOT NULL,
  run_date_local TEXT NOT NULL,
  time_local TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'Europe/Moscow',
  topic TEXT NOT NULL,
  comment TEXT NOT NULL DEFAULT '',
  variants INTEGER NOT NULL DEFAULT 1,
  auto_publish INTEGER NOT NULL DEFAULT 1,
  angle TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(blog_id, run_date_local, time_local)
);

CREATE TABLE IF NOT EXISTS blog_one_off_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  one_off_id INTEGER NOT NULL,
  blog_id INTEGER NOT NULL,
  slot_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 1,
  post_id INTEGER,
  message TEXT NOT NULL DEFAULT '',
  started_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_blog_schedules_blog ON blog_schedules(blog_id);
CREATE INDEX IF NOT EXISTS idx_blog_schedule_runs_blog ON blog_schedule_runs(blog_id);
CREATE TABLE IF NOT EXISTS blog_schedule_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Архив = полная пауза: due-слоты до boundary и с id не больше max не
-- догоняются после возврата. Новые слоты/one-off получают id больше max.
CREATE TABLE IF NOT EXISTS blog_schedule_pause (
  blog_id INTEGER PRIMARY KEY,
  paused_until TEXT NOT NULL,
  weekly_max_id INTEGER NOT NULL DEFAULT 0,
  one_off_max_id INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_blog_one_off_blog ON blog_one_off_posts(blog_id, run_date_local);
CREATE INDEX IF NOT EXISTS idx_blog_one_off_date ON blog_one_off_posts(run_date_local);
CREATE INDEX IF NOT EXISTS idx_blog_one_off_runs_blog ON blog_one_off_runs(blog_id);
-- Sweep зависших running не должен сканировать всю историю прогонов.
CREATE INDEX IF NOT EXISTS idx_blog_schedule_runs_running
  ON blog_schedule_runs(status) WHERE status = 'running';
CREATE INDEX IF NOT EXISTS idx_blog_one_off_runs_running
  ON blog_one_off_runs(status) WHERE status = 'running';
-- Retention: удаление только по завершённым прогонам старше срока.
CREATE INDEX IF NOT EXISTS idx_blog_schedule_runs_finished
  ON blog_schedule_runs(finished_at);
CREATE INDEX IF NOT EXISTS idx_blog_one_off_runs_finished
  ON blog_one_off_runs(finished_at);
`;

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = formatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
      hourCycle: 'h23',
    });
    formatters.set(timeZone, fmt);
  }
  return fmt;
}

export function isValidTimeZone(timeZone: string): boolean {
  try {
    formatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

export interface LocalClock {
  /** YYYY-MM-DD в таймзоне. */
  readonly date: string;
  /** 0=Sunday .. 6=Saturday. */
  readonly weekday: number;
  /** Минуты от локальной полуночи. */
  readonly minutes: number;
}

export function localClock(now: Date, timeZone: string): LocalClock {
  const parts = formatter(timeZone).formatToParts(now);
  const get = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)?.value ?? '';
  const weekday = WEEKDAYS[get('weekday')];
  if (weekday === undefined) throw new RangeError(`invalid timezone: ${timeZone}`);
  const hour = Number(get('hour'));
  const minute = Number(get('minute'));
  const date = `${get('year')}-${get('month')}-${get('day')}`;
  return { date, weekday, minutes: hour * 60 + minute };
}

function isValidLocalDate(date: string): boolean {
  if (!DATE_RE.test(date)) return false;
  const [y, m, d] = date.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return (
    t.getUTCFullYear() === y &&
    t.getUTCMonth() === m - 1 &&
    t.getUTCDate() === d
  );
}

function shiftDate(date: string, days: number): { date: string; weekday: number } {
  const [y, m, d] = date.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d, 12) + days * 86_400_000);
  return { date: t.toISOString().slice(0, 10), weekday: t.getUTCDay() };
}

function timeMinutes(timeLocal: string): number {
  const [h, m] = timeLocal.split(':').map(Number);
  return h * 60 + m;
}

/**
 * Слоты, которые пора запускать: локальное время попало в окно [slot; slot+window).
 * Проверяются сегодняшний и вчерашний локальный день — окно может пересекать
 * полночь (например, суббота 23:30 + 180 минут). Чистая функция.
 */
export function dueScheduleSlots(
  schedules: readonly BlogScheduleRow[],
  now: Date,
  windowMinutes = 180,
): ScheduleSlot[] {
  if (!Number.isInteger(windowMinutes) || windowMinutes < 1 || windowMinutes > 1440) {
    throw new RangeError('windowMinutes must be an integer 1..1440');
  }
  const out: ScheduleSlot[] = [];
  for (const s of schedules) {
    if (s.enabled !== 1) continue;
    if (!isValidTimeZone(s.timezone)) continue;
    if (!TIME_RE.test(s.time_local)) continue;
    const clock = localClock(now, s.timezone);
    const slotMin = timeMinutes(s.time_local);
    for (const shift of [0, -1]) {
      const day = shift === 0 ? { date: clock.date, weekday: clock.weekday } : shiftDate(clock.date, shift);
      if (day.weekday !== s.day_of_week) continue;
      const delta = clock.minutes - slotMin + (shift === 0 ? 0 : 1440);
      if (delta < 0 || delta >= windowMinutes) continue;
      out.push({
        schedule: s,
        blogId: s.blog_id,
        slotKey: `${s.blog_id}:${s.id}:${day.date}:${s.time_local}`,
        localDate: day.date,
      });
    }
  }
  return out;
}

interface NormalizedScheduleInput {
  readonly dayOfWeek: number;
  readonly timeLocal: string;
  readonly timezone: string;
  readonly topic: string;
  readonly variants: number;
  /** undefined = сохранить прежнее значение; -1/0/1 = явное значение. */
  readonly autoPublish: number | undefined;
  /** undefined = сохранить прежний угол; null = автоматический. */
  readonly angle: TopicAngleId | null | undefined;
  readonly enabled: boolean;
}

/**
 * Разовые слоты, которые пора запускать. Ключ — id записи, а не дата: перенос
 * времени после успешного запуска не должен публиковать пост второй раз.
 * Окно может пересекать полночь, как у недельных слотов.
 */
export function dueOneOffSlots(
  oneOffs: readonly BlogOneOffRow[],
  now: Date,
  windowMinutes = 180,
): OneOffSlot[] {
  if (!Number.isInteger(windowMinutes) || windowMinutes < 1 || windowMinutes > 1440) {
    throw new RangeError('windowMinutes must be an integer 1..1440');
  }
  const out: OneOffSlot[] = [];
  for (const oneOff of oneOffs) {
    if (oneOff.enabled !== 1) continue;
    if (!isValidTimeZone(oneOff.timezone)) continue;
    if (!TIME_RE.test(oneOff.time_local)) continue;
    if (!isValidLocalDate(oneOff.run_date_local)) continue;
    const clock = localClock(now, oneOff.timezone);
    const slotMin = timeMinutes(oneOff.time_local);
    for (const shift of [0, -1]) {
      const day = shift === 0 ? clock.date : shiftDate(clock.date, shift).date;
      if (day !== oneOff.run_date_local) continue;
      const delta = clock.minutes - slotMin + (shift === 0 ? 0 : 1440);
      if (delta < 0 || delta >= windowMinutes) continue;
      out.push({
        oneOff,
        blogId: oneOff.blog_id,
        slotKey: `oneoff:${oneOff.id}`,
        localDate: oneOff.run_date_local,
      });
    }
  }
  return out;
}

function validateMissedWindow(windowMinutes: number, lookbackHours: number): void {
  if (!Number.isInteger(windowMinutes) || windowMinutes < 1 || windowMinutes > 1440) {
    throw new RangeError('windowMinutes must be an integer 1..1440');
  }
  if (!Number.isInteger(lookbackHours) || lookbackHours < 1 || lookbackHours > 720) {
    throw new RangeError('lookbackHours must be an integer 1..720');
  }
  if (lookbackHours * 60 <= windowMinutes) {
    throw new RangeError('lookbackHours must exceed windowMinutes');
  }
}

/** Задержка перед следующей попыткой; null — попытки исчерпаны. */
export function retryDelayMinutes(attempts: number): number | null {
  if (!Number.isInteger(attempts) || attempts < 1 || attempts >= MAX_ATTEMPTS) return null;
  return RETRY_DELAYS_MINUTES[attempts - 1] ?? null;
}

/**
 * Слоты, чьё окно уже истекло, но не старше lookback. Окно и missed не
 * пересекаются: due — [0; window), missed — [window; window + lookback).
 */
export function missedScheduleSlots(
  schedules: readonly BlogScheduleRow[],
  now: Date,
  windowMinutes = 180,
  lookbackHours = MISSED_LOOKBACK_HOURS,
): ScheduleSlot[] {
  validateMissedWindow(windowMinutes, lookbackHours);
  const lookbackMinutes = lookbackHours * 60;
  const maxBack = Math.ceil((windowMinutes + lookbackMinutes) / 1440);
  const out: ScheduleSlot[] = [];
  for (const s of schedules) {
    if (s.enabled !== 1) continue;
    if (!isValidTimeZone(s.timezone)) continue;
    if (!TIME_RE.test(s.time_local)) continue;
    const clock = localClock(now, s.timezone);
    const slotMin = timeMinutes(s.time_local);
    for (let back = 0; back <= maxBack; back++) {
      const day = shiftDate(clock.date, -back);
      if (day.weekday !== s.day_of_week) continue;
      const delta = clock.minutes - slotMin + back * 1440;
      if (delta < windowMinutes || delta >= windowMinutes + lookbackMinutes) continue;
      out.push({
        schedule: s,
        blogId: s.blog_id,
        slotKey: `${s.blog_id}:${s.id}:${day.date}:${s.time_local}`,
        localDate: day.date,
      });
    }
  }
  return out;
}

/** Разовые слоты, чьё окно истекло, но не старше lookback. */
export function missedOneOffSlots(
  oneOffs: readonly BlogOneOffRow[],
  now: Date,
  windowMinutes = 180,
  lookbackHours = MISSED_LOOKBACK_HOURS,
): OneOffSlot[] {
  validateMissedWindow(windowMinutes, lookbackHours);
  const lookbackMinutes = lookbackHours * 60;
  const maxBack = Math.ceil((windowMinutes + lookbackMinutes) / 1440);
  const out: OneOffSlot[] = [];
  for (const oneOff of oneOffs) {
    if (oneOff.enabled !== 1) continue;
    if (!isValidTimeZone(oneOff.timezone)) continue;
    if (!TIME_RE.test(oneOff.time_local)) continue;
    if (!isValidLocalDate(oneOff.run_date_local)) continue;
    const clock = localClock(now, oneOff.timezone);
    const slotMin = timeMinutes(oneOff.time_local);
    for (let back = 0; back <= maxBack; back++) {
      const day = shiftDate(clock.date, -back).date;
      if (day !== oneOff.run_date_local) continue;
      const delta = clock.minutes - slotMin + back * 1440;
      if (delta < windowMinutes || delta >= windowMinutes + lookbackMinutes) continue;
      out.push({
        oneOff,
        blogId: oneOff.blog_id,
        slotKey: `oneoff:${oneOff.id}`,
        localDate: oneOff.run_date_local,
      });
    }
  }
  return out;
}

/**
 * Начало occurrence раньше boundary паузы? Сравниваем в таймзоне слота:
 * архив/разархивация фиксируют UTC-момент, а слот задан локальным временем.
 * Битый boundary — fail-open: слот не блокируем навсегда.
 */
export function occurrenceBeforePause(
  pausedUntil: string,
  timezone: string,
  localDate: string,
  timeLocal: string,
): boolean {
  const ms = Date.parse(pausedUntil);
  if (!Number.isFinite(ms)) return false;
  const pause = localClock(new Date(ms), timezone);
  if (localDate < pause.date) return true;
  if (localDate > pause.date) return false;
  return timeMinutes(timeLocal) < pause.minutes;
}

/** Слот существовал до паузы и его occurrence попал в паузу. */
export function isPausedWeekly(
  slot: ScheduleSlot,
  pause: SchedulePause | null | undefined,
): boolean {
  if (!pause) return false;
  if (slot.schedule.id > pause.weekly_max_id) return false;
  return occurrenceBeforePause(
    pause.paused_until,
    slot.schedule.timezone,
    slot.localDate,
    slot.schedule.time_local,
  );
}

/** Разовый пост, созданный до паузы, не догоняется после возврата. */
export function isPausedOneOff(
  slot: OneOffSlot,
  pause: SchedulePause | null | undefined,
): boolean {
  if (!pause) return false;
  if (slot.oneOff.id > pause.one_off_max_id) return false;
  return occurrenceBeforePause(
    pause.paused_until,
    slot.oneOff.timezone,
    slot.localDate,
    slot.oneOff.time_local,
  );
}

function normalizeOneOff(input: BlogOneOffInput): {
  runDate: string;
  timeLocal: string;
  timezone: string;
  topic: string;
  comment: string;
  variants: number;
  autoPublish: boolean;
  angle: TopicAngleId | null;
  enabled: boolean;
} {
  const runDate = input.runDate.trim();
  if (!isValidLocalDate(runDate)) throw new RangeError('runDate must be YYYY-MM-DD');
  const timeLocal = input.timeLocal.trim();
  if (!TIME_RE.test(timeLocal)) throw new RangeError('timeLocal must be HH:MM');
  const timezone = (input.timezone ?? DEFAULT_TIMEZONE).trim() || DEFAULT_TIMEZONE;
  if (!isValidTimeZone(timezone)) throw new RangeError(`invalid timezone: ${timezone}`);
  const topic = (input.topic ?? '').trim().slice(0, 500);
  if (topic.length < 3) throw new RangeError('topic must be at least 3 characters');
  const comment = (input.comment ?? '').trim().slice(0, 1000);
  const variants = Math.trunc(input.variants ?? 1);
  if (!Number.isInteger(variants) || variants < 1 || variants > 3) {
    throw new RangeError('variants must be 1..3');
  }
  return {
    runDate,
    timeLocal,
    timezone,
    topic,
    comment,
    variants,
    autoPublish: input.autoPublish ?? true,
    angle: normalizeTopicAngle(input.angle) ?? null,
    enabled: input.enabled ?? true,
  };
}

function normalizeInput(input: BlogScheduleInput): NormalizedScheduleInput {
  const dayOfWeek = Math.trunc(input.dayOfWeek);
  if (!Number.isInteger(dayOfWeek) || dayOfWeek < 0 || dayOfWeek > 6) {
    throw new RangeError('dayOfWeek must be 0..6');
  }
  const timeLocal = input.timeLocal.trim();
  if (!TIME_RE.test(timeLocal)) throw new RangeError('timeLocal must be HH:MM');
  const timezone = (input.timezone ?? DEFAULT_TIMEZONE).trim() || DEFAULT_TIMEZONE;
  if (!isValidTimeZone(timezone)) throw new RangeError(`invalid timezone: ${timezone}`);
  const topic = (input.topic ?? '').trim().slice(0, 500);
  const variants = Math.trunc(input.variants ?? 1);
  if (!Number.isInteger(variants) || variants < 1 || variants > 3) {
    throw new RangeError('variants must be 1..3');
  }
  const autoPublish =
    input.autoPublish === true
      ? 1
      : input.autoPublish === false
        ? 0
        : input.autoPublish === null
          ? AUTO_PUBLISH_INHERIT
          : undefined;
  return {
    dayOfWeek,
    timeLocal,
    timezone,
    topic,
    variants,
    autoPublish,
    angle: normalizeTopicAngle(input.angle),
    enabled: input.enabled ?? true,
  };
}

function parseSqliteUtc(value: string): Date | null {
  if (!value) return null;
  // SQLite datetime('now') — 'YYYY-MM-DD HH:MM:SS' в UTC, без T/Z.
  const normalized = value.includes('T') ? value : value.replace(' ', 'T') + 'Z';
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? new Date(ms) : null;
}

/**
 * Не помечаем missed слот, которого ещё не было на момент создания/правки
 * расписания. replaceForBlog пересоздаёт строку с created_at=now, поэтому это
 * также защищает от ложного missed после пере-включения слота.
 */
function occurredAfterCreation(
  row: { readonly created_at: string; readonly timezone: string; readonly time_local: string },
  localDate: string,
): boolean {
  const created = parseSqliteUtc(row.created_at);
  if (!created) return true;
  const clock = localClock(created, row.timezone);
  if (localDate > clock.date) return true;
  if (localDate < clock.date) return false;
  return timeMinutes(row.time_local) >= clock.minutes;
}

function missedMessage(
  localDate: string,
  timeLocal: string,
  timezone: string,
  windowMinutes: number,
): string {
  return `Слот ${localDate} ${timeLocal} (${timezone}) пропущен: окно ${windowMinutes} мин истекло, запуска не было`;
}

/** Готов ли error-слот к следующей попытке после backoff. */
function canRetryAfterError(
  existing: { readonly attempts: number; readonly finished_at: string | null; readonly started_at: string },
  now: Date,
): boolean {
  const delay = retryDelayMinutes(existing.attempts);
  if (delay === null) return false;
  const anchor = Date.parse(existing.finished_at || existing.started_at);
  if (!Number.isFinite(anchor)) return false;
  return now.getTime() >= anchor + delay * 60_000;
}

/**
 * Natural key недельного слота не зависит от schedule.id (replaceForBlog
 * исторически пересоздавал строку). Паттерн намеренно матчит и старый ключ
 * `blog:id:date:time`, и будущий без id: `%` может быть пустым.
 */
export function weeklyNaturalKeyPattern(
  blogId: number,
  localDate: string,
  timeLocal: string,
): string {
  return `${blogId}:%:${localDate}:${timeLocal}`;
}

export class BlogScheduleStore {
  /** true — файл создан этим конструктором (для однократного seed расписания). */
  readonly isNew: boolean;
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    this.isNew = !existsSync(dbPath);
    mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL');
    // Два процесса (web-планировщик и TG-бот) пишут в один schedule.sqlite:
    // ждём освобождения блокировки вместо мгновенного SQLITE_BUSY.
    this.db.exec('PRAGMA busy_timeout = 5000');
    this.db.exec(SCHEMA);
    // Аддитивные миграции: web и TG-бот могут открыть старый файл
    // одновременно, поэтому duplicate-column от второго процесса — не ошибка.
    this.ensureColumn(
      'blog_schedules',
      'auto_publish',
      `ALTER TABLE blog_schedules ADD COLUMN auto_publish INTEGER NOT NULL DEFAULT ${AUTO_PUBLISH_INHERIT}`,
    );
    this.ensureColumn('blog_schedules', 'angle', 'ALTER TABLE blog_schedules ADD COLUMN angle TEXT');
    this.ensureColumn(
      'blog_one_off_posts',
      'angle',
      'ALTER TABLE blog_one_off_posts ADD COLUMN angle TEXT',
    );
  }

  private hasColumn(table: string, column: string): boolean {
    const rows = this.db.prepare(`PRAGMA table_info(${table})`).all() as unknown as Array<{
      name: string;
    }>;
    return rows.some((row) => row.name === column);
  }

  private ensureColumn(table: string, column: string, ddl: string): void {
    if (this.hasColumn(table, column)) return;
    try {
      this.db.exec(ddl);
    } catch (e) {
      // Другой процесс успел добавить колонку между PRAGMA и ALTER.
      if (!(e instanceof Error) || !/duplicate column/i.test(e.message)) throw e;
    }
  }

  close(): void {
    this.db.close();
  }

  getMeta(key: string): string | null {
    const row = this.db
      .prepare('SELECT value FROM blog_schedule_meta WHERE key = ?')
      .get(key) as unknown as { value: string } | undefined;
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO blog_schedule_meta (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(key, value);
  }

  list(blogId?: number): BlogScheduleRow[] {
    const sql =
      'SELECT * FROM blog_schedules' +
      (blogId !== undefined ? ' WHERE blog_id = ?' : '') +
      ' ORDER BY blog_id, day_of_week, time_local';
    return this.db
      .prepare(sql)
      .all(...(blogId !== undefined ? [blogId] : [])) as unknown as BlogScheduleRow[];
  }

  /**
   * Полная замена расписания блога (PUT-семантика), атомарно. Строка с тем же
   * (day,time) обновляется на месте: id и created_at сохраняются, поэтому
   * slotKey не меняется после правки темы/вариантов/угла, а claim находит уже
   * вышедший слот. Удаляются только явно убранные слоты.
   */
  replaceForBlog(blogId: number, entries: readonly BlogScheduleInput[]): BlogScheduleRow[] {
    const normalized = entries.map(normalizeInput);
    if (normalized.length > 14) throw new RangeError('too many schedule entries');
    const seen = new Set<string>();
    for (const e of normalized) {
      const key = `${e.dayOfWeek}:${e.timeLocal}`;
      if (seen.has(key)) throw new RangeError(`duplicate schedule slot: ${key}`);
      seen.add(key);
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // Старые клиенты (Android PUT без autoPublish/angle) присылают полную
      // замену: не стираем явные настройки слота, переносим их по natural key.
      const previous = new Map(
        this.list(blogId).map((row) => [`${row.day_of_week}:${row.time_local}`, row]),
      );
      const keep = new Set(normalized.map((e) => `${e.dayOfWeek}:${e.timeLocal}`));
      const remove = this.db.prepare('DELETE FROM blog_schedules WHERE id = ? AND blog_id = ?');
      for (const row of previous.values()) {
        if (!keep.has(`${row.day_of_week}:${row.time_local}`)) remove.run(row.id, blogId);
      }
      const upsert = this.db.prepare(
        `INSERT INTO blog_schedules
           (blog_id, day_of_week, time_local, timezone, topic, variants, auto_publish, angle, enabled)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(blog_id, day_of_week, time_local) DO UPDATE SET
           timezone = excluded.timezone,
           topic = excluded.topic,
           variants = excluded.variants,
           auto_publish = excluded.auto_publish,
           angle = excluded.angle,
           enabled = excluded.enabled,
           -- Disabled → enabled — это новый старт: старые occurrence не должны
           -- задним числом превратиться в missed. Остальные правки сохраняют
           -- created_at (и watermark, если слот был на паузе).
           created_at = CASE
             WHEN blog_schedules.enabled = 0 AND excluded.enabled = 1 THEN datetime('now')
             ELSE blog_schedules.created_at
           END,
           updated_at = datetime('now')`,
      );
      for (const e of normalized) {
        const prev = previous.get(`${e.dayOfWeek}:${e.timeLocal}`);
        const autoPublish = e.autoPublish ?? prev?.auto_publish ?? AUTO_PUBLISH_INHERIT;
        const angle = e.angle === undefined ? (prev?.angle ?? null) : e.angle;
        upsert.run(
          blogId,
          e.dayOfWeek,
          e.timeLocal,
          e.timezone,
          e.topic,
          e.variants,
          autoPublish,
          angle,
          e.enabled ? 1 : 0,
        );
      }
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    return this.list(blogId);
  }

  due(now: Date, windowMinutes = 180): ScheduleSlot[] {
    const slots = dueScheduleSlots(this.list(), now, windowMinutes);
    if (slots.length === 0) return slots;
    const pauses = this.pauseMap();
    return slots.filter(
      (slot) =>
        // Новый/перенесённый слот не догоняет occurrence, начавшийся до его
        // создания: смена времени в окне не публикует второй пост за день.
        occurredAfterCreation(slot.schedule, slot.localDate) &&
        !isPausedWeekly(slot, pauses.get(slot.blogId)),
    );
  }

  listOneOff(blogId?: number): BlogOneOffRow[] {
    const sql =
      'SELECT * FROM blog_one_off_posts' +
      (blogId !== undefined ? ' WHERE blog_id = ?' : '') +
      ' ORDER BY blog_id, run_date_local, time_local';
    return this.db
      .prepare(sql)
      .all(...(blogId !== undefined ? [blogId] : [])) as unknown as BlogOneOffRow[];
  }

  /** Разовый пост на локальную дату/время. Прошлое и дубль отклоняются. */
  createOneOff(blogId: number, input: BlogOneOffInput, now = new Date()): BlogOneOffRow {
    const n = normalizeOneOff(input);
    const clock = localClock(now, n.timezone);
    if (n.runDate < clock.date) throw new RangeError('runDate must not be in the past');
    if (n.runDate === clock.date && clock.minutes - timeMinutes(n.timeLocal) >= 180) {
      throw new RangeError('runDate must not be in the past');
    }
    // Лимит — только на будущие необработанные посты: завершённые праздники
    // не должны навсегда блокировать добавление новых.
    const pending = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM blog_one_off_posts p
          WHERE p.blog_id = ? AND p.run_date_local >= ?
            AND NOT EXISTS (SELECT 1 FROM blog_one_off_runs r WHERE r.one_off_id = p.id)`,
      )
      .get(blogId, clock.date) as unknown as { n: number };
    if (Number(pending.n) >= 14) {
      throw new RangeError('too many one-off posts');
    }
    try {
      const result = this.db
        .prepare(
          `INSERT INTO blog_one_off_posts
             (blog_id, run_date_local, time_local, timezone, topic, comment, variants, auto_publish, angle, enabled)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          blogId,
          n.runDate,
          n.timeLocal,
          n.timezone,
          n.topic,
          n.comment,
          n.variants,
          n.autoPublish ? 1 : 0,
          n.angle,
          n.enabled ? 1 : 0,
        );
      const row = this.db
        .prepare('SELECT * FROM blog_one_off_posts WHERE id = ?')
        .get(Number(result.lastInsertRowid));
      return row as unknown as BlogOneOffRow;
    } catch (e) {
      if (e instanceof Error && e.message.includes('UNIQUE')) {
        throw new RangeError('duplicate one-off slot');
      }
      throw e;
    }
  }

  /**
   * Удалить можно ещё не опубликованный пост: running/success защищены,
   * error-попытку владелец может отменить (история попыток удаляется вместе
   * с записью, сам черновик поста остаётся в posts).
   */
  deleteOneOff(blogId: number, id: number): boolean {
    const row = this.db
      .prepare('SELECT id FROM blog_one_off_posts WHERE id = ? AND blog_id = ?')
      .get(id, blogId);
    if (!row) return false;
    const runs = this.db
      .prepare('SELECT status FROM blog_one_off_runs WHERE one_off_id = ?')
      .all(id) as unknown as Array<{ status: string }>;
    if (runs.some((run) => run.status === 'success' || run.status === 'running')) {
      throw new RangeError('one-off already started');
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM blog_one_off_runs WHERE one_off_id = ?').run(id);
      this.db.prepare('DELETE FROM blog_one_off_posts WHERE id = ? AND blog_id = ?').run(id, blogId);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    return true;
  }

  dueOneOff(now: Date, windowMinutes = 180): OneOffSlot[] {
    const slots = dueOneOffSlots(this.listOneOff(), now, windowMinutes);
    if (slots.length === 0) return slots;
    const pauses = this.pauseMap();
    return slots.filter((slot) => !isPausedOneOff(slot, pauses.get(slot.blogId)));
  }

  claimOneOff(slot: OneOffSlot, now: Date): number | null {
    // Пауза могла включиться между due()-snapshot и claim: перечитываем
    // boundary внутри транзакции. Иначе старый one-off догонит после возврата.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (isPausedOneOff(slot, this.getPause(slot.blogId))) {
        this.db.exec('COMMIT');
        return null;
      }
      const runId = this.claimOneOffTx(slot, now);
      this.db.exec('COMMIT');
      return runId;
    } catch (e) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // no active transaction
      }
      throw e;
    }
  }

  private claimOneOffTx(slot: OneOffSlot, now: Date): number | null {
    const nowIso = now.toISOString();
    const existing = this.db
      .prepare('SELECT * FROM blog_one_off_runs WHERE slot_key = ?')
      .get(slot.slotKey) as unknown as BlogOneOffRunRow | undefined;
    if (!existing) {
      try {
        const result = this.db
          .prepare(
            `INSERT INTO blog_one_off_runs
               (one_off_id, blog_id, slot_key, status, attempts, started_at)
             VALUES (?, ?, ?, 'running', 1, ?)`,
          )
          .run(slot.oneOff.id, slot.blogId, slot.slotKey, nowIso);
        return Number(result.lastInsertRowid);
      } catch (e) {
        if (e instanceof Error && e.message.includes('UNIQUE')) return null;
        throw e;
      }
    }
    if (existing.status === 'running') {
      const started = Date.parse(existing.started_at);
      if (Number.isFinite(started) && now.getTime() - started < LEASE_MINUTES * 60_000) {
        return null;
      }
      if (existing.attempts >= MAX_ATTEMPTS) {
        // Процесс упал на последней попытке: фиксируем error, чтобы слот не
        // остался вечным running и был виден в истории.
        this.db
          .prepare(
            `UPDATE blog_one_off_runs
             SET status = 'error', message = 'stale running after crash', finished_at = ?
             WHERE id = ? AND status = 'running'`,
          )
          .run(nowIso, existing.id);
        return null;
      }
      const res = this.db
        .prepare(
          `UPDATE blog_one_off_runs
           SET attempts = attempts + 1, message = '', started_at = ?, finished_at = NULL
           WHERE id = ? AND status = 'running' AND started_at = ?`,
        )
        .run(nowIso, existing.id, existing.started_at);
      return Number(res.changes) === 1 ? existing.id : null;
    }
    if (existing.status !== 'error' || existing.attempts >= MAX_ATTEMPTS) return null;
    if (!canRetryAfterError(existing, now)) return null;
    const res = this.db
      .prepare(
        `UPDATE blog_one_off_runs
         SET status = 'running', attempts = attempts + 1,
             message = '', started_at = ?, finished_at = NULL
         WHERE id = ? AND status = 'error' AND attempts = ?`,
      )
      .run(nowIso, existing.id, existing.attempts);
    return Number(res.changes) === 1 ? existing.id : null;
  }

  /** Сохранить post_id до публикации: crash-retry переиспользует черновик. */
  setOneOffPost(runId: number, postId: number, startedAt?: string | null): boolean {
    const sql = startedAt
      ? `UPDATE blog_one_off_runs SET post_id = ?
          WHERE id = ? AND status = 'running' AND started_at = ?`
      : `UPDATE blog_one_off_runs SET post_id = ?
          WHERE id = ? AND status = 'running'`;
    const res = this.db
      .prepare(sql)
      .run(postId, runId, ...(startedAt ? [startedAt] : []));
    return Number(res.changes) === 1;
  }

  getOneOffRun(id: number): BlogOneOffRunRow | null {
    const row = this.db.prepare('SELECT * FROM blog_one_off_runs WHERE id = ?').get(id);
    return (row ?? null) as BlogOneOffRunRow | null;
  }

  finishOneOff(
    runId: number,
    status: 'success' | 'error',
    postId: number | null,
    message: string,
    now: Date,
    startedAt?: string | null,
  ): boolean {
    const sql = startedAt
      ? `UPDATE blog_one_off_runs
         SET status = ?, post_id = ?, message = ?, finished_at = ?
         WHERE id = ? AND status = 'running' AND started_at = ?`
      : `UPDATE blog_one_off_runs
         SET status = ?, post_id = ?, message = ?, finished_at = ?
         WHERE id = ? AND status = 'running'`;
    const res = this.db
      .prepare(sql)
      .run(status, postId, message.slice(0, 500), now.toISOString(), runId, ...(startedAt ? [startedAt] : []));
    return Number(res.changes) === 1;
  }

  listOneOffRuns(limit = 30, blogId?: number): BlogOneOffRunRow[] {
    if (blogId === undefined) {
      return this.db
        .prepare('SELECT * FROM blog_one_off_runs ORDER BY id DESC LIMIT ?')
        .all(limit) as unknown as BlogOneOffRunRow[];
    }
    return this.db
      .prepare('SELECT * FROM blog_one_off_runs WHERE blog_id = ? ORDER BY id DESC LIMIT ?')
      .all(blogId, limit) as unknown as BlogOneOffRunRow[];
  }

  /**
   * Атомарно занять слот. null = уже выполняется/выполнен или лимит попыток.
   * Ошибка слота может быть перезапущена (attempts < MAX_ATTEMPTS).
   */
  claim(slot: ScheduleSlot, now: Date): number | null {
    const nowIso = now.toISOString();
    const pattern = weeklyNaturalKeyPattern(
      slot.blogId,
      slot.localDate,
      slot.schedule.time_local,
    );
    // BEGIN IMMEDIATE сериализует web/TG/второй store: exact slot_key при
    // разных schedule.id не спасает, natural-key check+insert должен быть
    // атомарным. Внутри транзакции нет LLM/TG — только состояние run.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (isPausedWeekly(slot, this.getPause(slot.blogId))) {
        this.db.exec('COMMIT');
        return null;
      }
      const rows = this.db
        .prepare(
          `SELECT * FROM blog_schedule_runs
            WHERE blog_id = ? AND (slot_key = ? OR slot_key LIKE ?)
            ORDER BY id DESC`,
        )
        .all(slot.blogId, slot.slotKey, pattern) as unknown as BlogScheduleRunRow[];

      // Уже опубликованный/пропущенный occurrence не перезапускаем никогда.
      if (rows.some((r) => r.status === 'success' || r.status === 'missed')) {
        this.db.exec('COMMIT');
        return null;
      }

      const running = rows.find((r) => r.status === 'running');
      if (running) {
        const started = Date.parse(running.started_at);
        if (Number.isFinite(started) && now.getTime() - started < LEASE_MINUTES * 60_000) {
          this.db.exec('COMMIT');
          return null;
        }
        if (running.attempts >= MAX_ATTEMPTS) {
          // Процесс упал на последней попытке: фиксируем error, чтобы слот не
          // остался вечным running и был виден в истории.
          this.db
            .prepare(
              `UPDATE blog_schedule_runs
               SET status = 'error', message = 'stale running after crash', finished_at = ?
               WHERE id = ? AND status = 'running' AND started_at = ?`,
            )
            .run(nowIso, running.id, running.started_at);
          this.db.exec('COMMIT');
          return null;
        }
        const res = this.db
          .prepare(
            `UPDATE blog_schedule_runs
             SET attempts = attempts + 1, schedule_id = ?, message = '',
                 started_at = ?, finished_at = NULL
             WHERE id = ? AND status = 'running' AND started_at = ?`,
          )
          .run(slot.schedule.id, nowIso, running.id, running.started_at);
        this.db.exec('COMMIT');
        return Number(res.changes) === 1 ? running.id : null;
      }

      const failed = rows.find((r) => r.status === 'error');
      if (failed) {
        if (failed.attempts >= MAX_ATTEMPTS || !canRetryAfterError(failed, now)) {
          this.db.exec('COMMIT');
          return null;
        }
        const res = this.db
          .prepare(
            `UPDATE blog_schedule_runs
             SET status = 'running', attempts = attempts + 1, schedule_id = ?,
                 message = '', started_at = ?, finished_at = NULL
             WHERE id = ? AND status = 'error' AND attempts = ?`,
          )
          .run(slot.schedule.id, nowIso, failed.id, failed.attempts);
        this.db.exec('COMMIT');
        return Number(res.changes) === 1 ? failed.id : null;
      }

      const inserted = this.db
        .prepare(
          `INSERT INTO blog_schedule_runs
             (schedule_id, blog_id, slot_key, status, attempts, started_at)
           VALUES (?, ?, ?, 'running', 1, ?)
           ON CONFLICT(slot_key) DO NOTHING`,
        )
        .run(slot.schedule.id, slot.blogId, slot.slotKey, nowIso);
      this.db.exec('COMMIT');
      return Number(inserted.changes) === 1 ? Number(inserted.lastInsertRowid) : null;
    } catch (e) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // no active transaction
      }
      throw e;
    }
  }

  /** Сохранить post_id до публикации: crash-retry переиспользует черновик. */
  setRunPost(runId: number, postId: number, startedAt?: string | null): boolean {
    const sql = startedAt
      ? `UPDATE blog_schedule_runs SET post_id = ?
          WHERE id = ? AND status = 'running' AND started_at = ?`
      : `UPDATE blog_schedule_runs SET post_id = ?
          WHERE id = ? AND status = 'running'`;
    const res = this.db
      .prepare(sql)
      .run(postId, runId, ...(startedAt ? [startedAt] : []));
    return Number(res.changes) === 1;
  }

  getRun(id: number): BlogScheduleRunRow | null {
    const row = this.db.prepare('SELECT * FROM blog_schedule_runs WHERE id = ?').get(id);
    return (row ?? null) as BlogScheduleRunRow | null;
  }

  finish(
    runId: number,
    status: 'success' | 'error',
    postId: number | null,
    message: string,
    now: Date,
    startedAt?: string | null,
  ): boolean {
    const sql = startedAt
      ? `UPDATE blog_schedule_runs
         SET status = ?, post_id = ?, message = ?, finished_at = ?
         WHERE id = ? AND status = 'running' AND started_at = ?`
      : `UPDATE blog_schedule_runs
         SET status = ?, post_id = ?, message = ?, finished_at = ?
         WHERE id = ? AND status = 'running'`;
    const res = this.db
      .prepare(sql)
      .run(status, postId, message.slice(0, 500), now.toISOString(), runId, ...(startedAt ? [startedAt] : []));
    return Number(res.changes) === 1;
  }

  listRuns(limit = 30, blogId?: number): BlogScheduleRunRow[] {
    // S6: per-blog история — иначе глобальный top-N вытесняется шумным соседом
    // и «тихий» блог показывает пустую историю. Индекс idx_..._blog уже есть.
    if (blogId === undefined) {
      return this.db
        .prepare('SELECT * FROM blog_schedule_runs ORDER BY id DESC LIMIT ?')
        .all(limit) as unknown as BlogScheduleRunRow[];
    }
    return this.db
      .prepare('SELECT * FROM blog_schedule_runs WHERE blog_id = ? ORDER BY id DESC LIMIT ?')
      .all(blogId, limit) as unknown as BlogScheduleRunRow[];
  }

  /**
   * Сдвинуть watermark missed-скана: слоты до now не считаются пропущенными.
   * Вызывается при архивации/разархивации, чтобы простой в архиве не давал
   * ретроспективный missed после возврата блога.
   */
  resetMissedTracking(blogId: number, now: Date): void {
    const sqliteUtc = now.toISOString().slice(0, 19).replace('T', ' ');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare('UPDATE blog_schedules SET created_at = ? WHERE blog_id = ?')
        .run(sqliteUtc, blogId);
      this.db
        .prepare('UPDATE blog_one_off_posts SET created_at = ? WHERE blog_id = ?')
        .run(sqliteUtc, blogId);
      this.db.exec('COMMIT');
    } catch (e) {
      // SQLite мог уже откатить транзакцию сам — не маскируем исходную ошибку.
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // no active transaction
      }
      throw e;
    }
  }

  listPauses(): SchedulePause[] {
    return this.db
      .prepare('SELECT * FROM blog_schedule_pause')
      .all() as unknown as SchedulePause[];
  }

  getPause(blogId: number): SchedulePause | null {
    const row = this.db
      .prepare('SELECT * FROM blog_schedule_pause WHERE blog_id = ?')
      .get(blogId) as unknown as SchedulePause | undefined;
    return row ?? null;
  }

  private pauseMap(): Map<number, SchedulePause> {
    return new Map(this.listPauses().map((p) => [p.blog_id, p]));
  }

  /**
   * Граница паузы archive/unarchive: сдвигает missed-watermark (created_at) и
   * запоминает max id слотов/one-off. Due-слоты старше boundary и с id ≤ max
   * не догоняются; всё созданное после возврата получает id больше max.
   * Идемпотентно: повторный вызов обновляет момент, max берёт максимум.
   */
  markPauseBoundary(blogId: number, now: Date): void {
    const sqliteUtc = now.toISOString().slice(0, 19).replace('T', ' ');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare('UPDATE blog_schedules SET created_at = ? WHERE blog_id = ?')
        .run(sqliteUtc, blogId);
      this.db
        .prepare('UPDATE blog_one_off_posts SET created_at = ? WHERE blog_id = ?')
        .run(sqliteUtc, blogId);
      const weekly = this.db
        .prepare('SELECT COALESCE(MAX(id), 0) AS maxId FROM blog_schedules WHERE blog_id = ?')
        .get(blogId) as unknown as { maxId: number };
      const oneOff = this.db
        .prepare('SELECT COALESCE(MAX(id), 0) AS maxId FROM blog_one_off_posts WHERE blog_id = ?')
        .get(blogId) as unknown as { maxId: number };
      this.db
        .prepare(
          `INSERT INTO blog_schedule_pause
             (blog_id, paused_until, weekly_max_id, one_off_max_id)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(blog_id) DO UPDATE SET
             paused_until = excluded.paused_until,
             weekly_max_id = MAX(blog_schedule_pause.weekly_max_id, excluded.weekly_max_id),
             one_off_max_id = MAX(blog_schedule_pause.one_off_max_id, excluded.one_off_max_id)`,
        )
        .run(blogId, now.toISOString(), Number(weekly.maxId), Number(oneOff.maxId));
      this.db.exec('COMMIT');
    } catch (e) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // no active transaction
      }
      throw e;
    }
  }

  /**
   * Закрыть running, чья аренда истекла. Вызывается после due: слоты вне окна
   * больше не попадут в claim и иначе остались бы running навсегда.
   */
  releaseStaleRuns(now: Date): number {
    const nowIso = now.toISOString();
    const cutoff = now.getTime() - LEASE_MINUTES * 60_000;
    let closed = 0;
    // Идентификатор таблицы — только из закрытого литерального набора.
    const closeStale = (table: 'blog_schedule_runs' | 'blog_one_off_runs'): void => {
      const rows = this.db
        .prepare(`SELECT id, started_at FROM ${table} WHERE status = 'running'`)
        .all() as unknown as Array<{ id: number; started_at: string }>;
      const update = this.db.prepare(
        `UPDATE ${table}
            SET status = 'error', message = ?, finished_at = ?
          WHERE id = ? AND status = 'running' AND started_at = ?`,
      );
      for (const row of rows) {
        const started = Date.parse(row.started_at);
        if (Number.isFinite(started) && started > cutoff) continue;
        const res = update.run(
          'Прогон завис: аренда истекла, результат неизвестен',
          nowIso,
          row.id,
          row.started_at,
        );
        closed += Number(res.changes);
      }
    };
    closeStale('blog_schedule_runs');
    closeStale('blog_one_off_runs');
    return closed;
  }

  /**
   * Retention завершённых прогонов. Срок по умолчанию 90 дней — заведомо
   * больше missed-lookback (7 дней) и 3-часового окна, поэтому повторный
   * missed/claim после очистки невозможен. running не удаляем: его закрывает
   * releaseStaleRuns. One-off success оставляем навсегда — это guard
   * deleteOneOff («уже публиковался»).
   */
  pruneRuns(now: Date, keepDays = 90): { weekly: number; oneOff: number } {
    if (!Number.isInteger(keepDays) || keepDays < 8 || keepDays > 3650) {
      throw new RangeError('keepDays must be an integer 8..3650');
    }
    const cutoff = new Date(now.getTime() - keepDays * 86_400_000).toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const weekly = this.db
        .prepare(
          `DELETE FROM blog_schedule_runs
            WHERE status <> 'running' AND finished_at IS NOT NULL AND finished_at < ?`,
        )
        .run(cutoff);
      const oneOff = this.db
        .prepare(
          `DELETE FROM blog_one_off_runs
            WHERE status IN ('error', 'missed') AND finished_at IS NOT NULL AND finished_at < ?`,
        )
        .run(cutoff);
      this.db.exec('COMMIT');
      return { weekly: Number(weekly.changes), oneOff: Number(oneOff.changes) };
    } catch (e) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // no active transaction
      }
      throw e;
    }
  }

  /**
   * Записать missed для слотов, чьё окно истекло без запуска. Идемпотентно:
   * natural key weekly-run не зависит от schedule.id (replaceForBlog меняет id),
   * one-off — точный slot_key; вставка защищена UNIQUE + ON CONFLICT DO NOTHING.
   */
  recordMissed(now: Date, options: MissedScanOptions = {}): MissedScanResult {
    const windowMinutes = options.windowMinutes ?? 180;
    const lookbackHours = options.lookbackHours ?? MISSED_LOOKBACK_HOURS;
    const allowedBlogIds = options.allowedBlogIds;
    const nowIso = now.toISOString();
    const activeSchedules = allowedBlogIds
      ? this.list().filter((s) => allowedBlogIds.has(s.blog_id))
      : this.list();
    // Не читаем всю историю one-off: только даты, которые могут попасть в
    // lookback. Запас в сутки покрывает таймзоны западнее/восточнее.
    const cutoffDate = new Date(
      now.getTime() - (lookbackHours * 60 + windowMinutes + 1440) * 60_000,
    )
      .toISOString()
      .slice(0, 10);
    const recentOneOffs = this.db
      .prepare('SELECT * FROM blog_one_off_posts WHERE run_date_local >= ?')
      .all(cutoffDate) as unknown as BlogOneOffRow[];
    const activeOneOffs = allowedBlogIds
      ? recentOneOffs.filter((o) => allowedBlogIds.has(o.blog_id))
      : recentOneOffs;
    const weekly = missedScheduleSlots(activeSchedules, now, windowMinutes, lookbackHours);
    const oneOffs = missedOneOffSlots(activeOneOffs, now, windowMinutes, lookbackHours);
    if (weekly.length === 0 && oneOffs.length === 0) {
      return { weeklyInserted: 0, oneOffInserted: 0 };
    }

    const existsWeekly = this.db.prepare(
      'SELECT id FROM blog_schedule_runs WHERE blog_id = ? AND slot_key LIKE ? LIMIT 1',
    );
    const insertWeekly = this.db.prepare(
      `INSERT INTO blog_schedule_runs
         (schedule_id, blog_id, slot_key, status, attempts, post_id, message, started_at, finished_at)
       VALUES (?, ?, ?, 'missed', 0, NULL, ?, ?, ?)
       ON CONFLICT(slot_key) DO NOTHING`,
    );
    const existsOneOff = this.db.prepare(
      'SELECT id FROM blog_one_off_runs WHERE slot_key = ? LIMIT 1',
    );
    const insertOneOff = this.db.prepare(
      `INSERT INTO blog_one_off_runs
         (one_off_id, blog_id, slot_key, status, attempts, post_id, message, started_at, finished_at)
       VALUES (?, ?, ?, 'missed', 0, NULL, ?, ?, ?)
       ON CONFLICT(slot_key) DO NOTHING`,
    );

    let weeklyInserted = 0;
    let oneOffInserted = 0;
    // BEGIN IMMEDIATE сериализует писателей: natural-key check+insert не
    // должен разъехаться между web и вторым процессом на одном файле.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const slot of weekly) {
        if (!occurredAfterCreation(slot.schedule, slot.localDate)) continue;
        const naturalKey = weeklyNaturalKeyPattern(
          slot.blogId,
          slot.localDate,
          slot.schedule.time_local,
        );
        if (existsWeekly.get(slot.blogId, naturalKey)) continue;
        const res = insertWeekly.run(
          slot.schedule.id,
          slot.blogId,
          slot.slotKey,
          missedMessage(
            slot.localDate,
            slot.schedule.time_local,
            slot.schedule.timezone,
            windowMinutes,
          ),
          nowIso,
          nowIso,
        );
        weeklyInserted += Number(res.changes);
      }

      for (const slot of oneOffs) {
        if (!occurredAfterCreation(slot.oneOff, slot.localDate)) continue;
        if (existsOneOff.get(slot.slotKey)) continue;
        const res = insertOneOff.run(
          slot.oneOff.id,
          slot.blogId,
          slot.slotKey,
          missedMessage(slot.localDate, slot.oneOff.time_local, slot.oneOff.timezone, windowMinutes),
          nowIso,
          nowIso,
        );
        oneOffInserted += Number(res.changes);
      }
      this.db.exec('COMMIT');
    } catch (e) {
      // SQLite мог уже откатить транзакцию сам — не маскируем исходную ошибку.
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // no active transaction
      }
      throw e;
    }

    return { weeklyInserted, oneOffInserted };
  }
}
