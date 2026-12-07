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
//
// Merge-контракт (consilium 2026-12-07, решения 1–4):
// - auto_publish: -1 = наследовать правило блога, 0/1 = черновик/публикация;
//   API/DTO — boolean|null; конвертация только через autoPublishFromColumn/
//   autoPublishToColumn, сырых сравнений auto_publish === null нет;
// - title ≤50 и instructions ≤8000 — RangeError, без тихой обрезки (plan-01 ADR-1);
// - legacy PUT — preserve-by-slot: matching только (day_of_week, time_local),
//   id/created_at совпавших строк сохраняются (plan-01 §3.4);
// - preset_key — server-managed: единственный writer — seed
//   (ensureTempleSchedulePresets);
// - канон меты — blog_schedule_meta; legacy schedule_meta только для backfill.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { TEMPLE_PRESETS, type TemplePreset } from './churchSchedulePresets.js';
import { normalizeTopicAngle, type TopicAngleId } from './topicAngles.js';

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
/**
 * Маркер однократного weekend-seed (main). Общий для core-seed и web-wiring:
 * его наличие означает «у блога уже был seed», поэтому missing-слоты не
 * создаются заново (решение консолиума №3).
 */
export const WEEKEND_SEED_KEY = 'seed:nevsky-weekend';

export type BlogScheduleRunStatus = 'running' | 'success' | 'error' | 'missed';
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MODEL_RE = /^(cloud|local):\S+$/;
const WEEKDAYS: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

/** Колонка `blog_schedules.auto_publish` → DTO-значение: 1/0/прочее. */
export function autoPublishFromColumn(value: number): boolean | null {
  if (value === 1) return true;
  if (value === 0) return false;
  return null;
}

/**
 * DTO-значение `autoPublish` → колонка: undefined = preserve (поле не прислали),
 * null = inherit (-1), true/false = 1/0.
 */
export function autoPublishToColumn(
  value: boolean | null | undefined,
): number | undefined {
  if (value === undefined) return undefined;
  if (value === null) return AUTO_PUBLISH_INHERIT;
  return value ? 1 : 0;
}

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
  title: string;
  instructions: string;
  /** null | 'cloud:<id>' | 'local:<id>'; membership в allowlist — на границе. */
  model: string | null;
  /** Server-managed: единственный writer — seed. */
  preset_key: string | null;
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
  // Tri-state (PUT/PATCH): absent — preserve/no-change, null — clear, value — apply.
  // presetKey клиенту недоступен: единственный writer — seed.
  readonly title?: string | null;
  readonly instructions?: string | null;
  readonly model?: string | null;
}

/** create/update: те же поля (plan-01 §3.2). */
export type BlogScheduleTaskInput = BlogScheduleInput;

/** Оптимистичная блокировка: updated_at + hash содержимого (plan-01 §3.2). */
export interface ScheduleExpected {
  readonly updatedAt: string;
  readonly payloadHash: string;
}

/** → 409: дубль слота, stale diff, конфликт claim (plan-01 ADR-2). */
export class ScheduleConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScheduleConflictError';
  }
}

/** → 404: задача не найдена (plan-01 ADR-2). */
export class ScheduleNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScheduleNotFoundError';
  }
}

export interface OperatorActionRow {
  id: number;
  session_id: string;
  tool: string;
  args_redacted: string;
  args_hash: string;
  payload_hash: string | null;
  status: 'pending' | 'done' | 'error' | 'cancelled';
  result: string;
  confirm_token: string | null;
  expires_at: string | null;
  created_at: string;
  confirmed_at: string | null;
}

export interface OperatorActionInput {
  readonly sessionId: string;
  readonly tool: string;
  readonly argsRedacted?: string;
  readonly argsHash?: string;
  /** sha256 содержимого задачи на момент diff; NULL для create. */
  readonly payloadHash?: string | null;
  readonly status: 'pending' | 'done' | 'error' | 'cancelled';
  readonly result?: string;
  /** 32 random bytes hex (64 символа); NULL для write-мутаций без confirm. */
  readonly confirmToken?: string | null;
  readonly expiresAt?: string | null;
  readonly createdAt: string;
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
  auto_publish INTEGER NOT NULL DEFAULT ${AUTO_PUBLISH_INHERIT},
  angle TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  title TEXT NOT NULL DEFAULT '',
  instructions TEXT NOT NULL DEFAULT '',
  model TEXT,
  preset_key TEXT,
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

CREATE TABLE IF NOT EXISTS blog_schedule_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Legacy-таблица меты нашего до-merge seed (temple_presets_version и др.).
-- Оставлена для backfill в blog_schedule_meta; НЕ удаляется (решение №2).
CREATE TABLE IF NOT EXISTS schedule_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS operator_actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  args_redacted TEXT NOT NULL DEFAULT '',
  args_hash TEXT NOT NULL DEFAULT '',
  payload_hash TEXT,
  status TEXT NOT NULL,
  result TEXT NOT NULL DEFAULT '',
  confirm_token TEXT,
  expires_at TEXT,
  created_at TEXT NOT NULL,
  confirmed_at TEXT
);

-- Архив = полная пауза: due-слоты до boundary и с id не больше max не
-- догоняются после возврата. Новые слоты/one-off получают id больше max.
CREATE TABLE IF NOT EXISTS blog_schedule_pause (
  blog_id INTEGER PRIMARY KEY,
  paused_until TEXT NOT NULL,
  weekly_max_id INTEGER NOT NULL DEFAULT 0,
  one_off_max_id INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_blog_schedules_blog ON blog_schedules(blog_id);
CREATE INDEX IF NOT EXISTS idx_blog_schedule_runs_blog ON blog_schedule_runs(blog_id);
CREATE INDEX IF NOT EXISTS idx_blog_one_off_blog ON blog_one_off_posts(blog_id, run_date_local);
CREATE INDEX IF NOT EXISTS idx_blog_one_off_date ON blog_one_off_posts(run_date_local);
CREATE INDEX IF NOT EXISTS idx_blog_one_off_runs_blog ON blog_one_off_runs(blog_id);
CREATE INDEX IF NOT EXISTS idx_operator_actions_session ON operator_actions(session_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_operator_actions_token ON operator_actions(confirm_token);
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
  /** undefined = preserve/no-change (tri-state новых полей). */
  readonly title: string | undefined;
  readonly instructions: string | undefined;
  readonly model: string | null | undefined;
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

/**
 * Нормализация входа: main-поля (autoPublish/angle) + наши tri-state поля.
 * Core защищает инварианты сам: title >50 и instructions >8000 — RangeError
 * без обрезки; topic — legacy trim+slice 500; model — cloud:<id>/local:<id>.
 * autoPublish → колонка через helper; undefined остаётся undefined (preserve).
 */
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
  if (
    input.autoPublish !== undefined &&
    input.autoPublish !== null &&
    typeof input.autoPublish !== 'boolean'
  ) {
    throw new RangeError('autoPublish must be a boolean or null');
  }

  let title: string | undefined;
  if (input.title !== undefined) {
    title = (input.title ?? '').trim();
    if (title.length > 50) throw new RangeError('title must be at most 50 characters');
  }
  let instructions: string | undefined;
  if (input.instructions !== undefined) {
    instructions = input.instructions ?? '';
    if (instructions.length > 8000) {
      throw new RangeError('instructions must be at most 8000 characters');
    }
  }
  let model: string | null | undefined;
  if (input.model !== undefined) {
    if (input.model !== null && !MODEL_RE.test(input.model)) {
      throw new RangeError('model must be null or cloud:<id>/local:<id>');
    }
    model = input.model;
  }

  return {
    dayOfWeek,
    timeLocal,
    timezone,
    topic,
    variants,
    autoPublish: autoPublishToColumn(input.autoPublish),
    angle: normalizeTopicAngle(input.angle),
    enabled: input.enabled ?? true,
    title,
    instructions,
    model,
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

/**
 * Единый источник истины для confirm re-check (plan-01 §3.2): sha256 hex от
 * JSON.stringify с ФИКСИРОВАННЫМ порядком ключей; created_at/updated_at исключены
 * (время проверяется отдельно, секундная точность маскирует правки).
 */
export function schedulePayloadHash(row: BlogScheduleRow): string {
  const payload = {
    blog_id: row.blog_id,
    day_of_week: row.day_of_week,
    time_local: row.time_local,
    timezone: row.timezone,
    topic: row.topic,
    title: row.title,
    instructions: row.instructions,
    model: row.model,
    preset_key: row.preset_key,
    variants: row.variants,
    enabled: row.enabled,
    auto_publish: row.auto_publish,
    angle: row.angle,
  };
  return createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex');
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
    this.ensureColumn(
      'blog_schedules',
      'title',
      "ALTER TABLE blog_schedules ADD COLUMN title TEXT NOT NULL DEFAULT ''",
    );
    this.ensureColumn(
      'blog_schedules',
      'instructions',
      "ALTER TABLE blog_schedules ADD COLUMN instructions TEXT NOT NULL DEFAULT ''",
    );
    this.ensureColumn('blog_schedules', 'model', 'ALTER TABLE blog_schedules ADD COLUMN model TEXT');
    this.ensureColumn(
      'blog_schedules',
      'preset_key',
      'ALTER TABLE blog_schedules ADD COLUMN preset_key TEXT',
    );
    // Branch-shaped БД: auto_publish был nullable. Приводим NULL к inherit
    // идемпотентно (NOT NULL без пересборки таблицы не навязать).
    this.db.exec(
      `UPDATE blog_schedules SET auto_publish = ${AUTO_PUBLISH_INHERIT} WHERE auto_publish IS NULL`,
    );
    // Backfill меты: старые ветки писали в schedule_meta, канон — blog_schedule_meta.
    // Таблицу не дропаем; при конфликте ключей канон важнее.
    this.db.exec(
      `INSERT OR IGNORE INTO blog_schedule_meta (key, value)
       SELECT key, value FROM schedule_meta`,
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

  // --- meta: канон blog_schedule_meta (legacy schedule_meta — только backfill) ---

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

  // --- Точечный CRUD (plan-01 §3.2; стабильные id, typed errors → 409/404) ---

  getSchedule(blogId: number, id: number): BlogScheduleRow | null {
    const row = this.db
      .prepare('SELECT * FROM blog_schedules WHERE id = ? AND blog_id = ?')
      .get(id, blogId);
    return (row ?? null) as BlogScheduleRow | null;
  }

  createSchedule(blogId: number, input: BlogScheduleTaskInput): BlogScheduleRow {
    const n = normalizeInput(input);
    let id: number;
    try {
      const result = this.db
        .prepare(
          `INSERT INTO blog_schedules
             (blog_id, day_of_week, time_local, timezone, topic, variants, enabled,
              angle, title, instructions, model, auto_publish)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          blogId,
          n.dayOfWeek,
          n.timeLocal,
          n.timezone,
          n.topic,
          n.variants,
          n.enabled ? 1 : 0,
          n.angle ?? null,
          n.title ?? '',
          n.instructions ?? '',
          n.model ?? null,
          n.autoPublish ?? AUTO_PUBLISH_INHERIT,
        );
      id = Number(result.lastInsertRowid);
    } catch (e) {
      if (e instanceof Error && e.message.includes('UNIQUE')) {
        throw new ScheduleConflictError(`duplicate schedule slot: ${n.dayOfWeek}:${n.timeLocal}`);
      }
      throw e;
    }
    const row = this.getSchedule(blogId, id);
    if (!row) throw new Error('schedule row vanished after insert');
    return row;
  }

  updateSchedule(
    blogId: number,
    id: number,
    patch: Partial<BlogScheduleTaskInput>,
  ): BlogScheduleRow | null {
    const existing = this.getSchedule(blogId, id);
    if (!existing) return null;
    this.writeUpdate(blogId, id, this.mergePatch(existing, patch), null);
    return this.getSchedule(blogId, id);
  }

  deleteSchedule(blogId: number, id: number): boolean {
    // Без каскада: runs — история (FK нет, plan-01 ADR-2).
    const result = this.db
      .prepare('DELETE FROM blog_schedules WHERE id = ? AND blog_id = ?')
      .run(id, blogId);
    return result.changes > 0;
  }

  /**
   * Оптимистичная блокировка (plan-01 §3.2): синхронно прочитать строку → сверить
   * payloadHash + updated_at → условный UPDATE WHERE id AND blog_id AND updated_at.
   * changed=false → сервис отдаёт 409 (stale diff). Финальный guard — условный UPDATE.
   */
  updateScheduleIfUnchanged(
    blogId: number,
    id: number,
    patch: Partial<BlogScheduleTaskInput>,
    expected: ScheduleExpected,
  ): { changed: boolean; row: BlogScheduleRow | null } {
    const existing = this.getSchedule(blogId, id);
    if (!existing) return { changed: false, row: null };
    if (
      existing.updated_at !== expected.updatedAt ||
      schedulePayloadHash(existing) !== expected.payloadHash
    ) {
      return { changed: false, row: existing };
    }
    const changed = this.writeUpdate(blogId, id, this.mergePatch(existing, patch), expected.updatedAt);
    return { changed, row: this.getSchedule(blogId, id) };
  }

  /** Patch поверх существующей строки: absent — сохранить, null — очистить, значение — применить. */
  private mergePatch(
    existing: BlogScheduleRow,
    patch: Partial<BlogScheduleTaskInput>,
  ): BlogScheduleTaskInput {
    return {
      dayOfWeek: patch.dayOfWeek ?? existing.day_of_week,
      timeLocal: patch.timeLocal ?? existing.time_local,
      timezone: patch.timezone ?? existing.timezone,
      topic: patch.topic ?? existing.topic,
      variants: patch.variants ?? existing.variants,
      enabled: patch.enabled ?? existing.enabled === 1,
      angle: patch.angle !== undefined ? patch.angle : existing.angle,
      autoPublish:
        patch.autoPublish !== undefined
          ? patch.autoPublish
          : autoPublishFromColumn(existing.auto_publish),
      title: patch.title !== undefined ? patch.title : existing.title,
      instructions: patch.instructions !== undefined ? patch.instructions : existing.instructions,
      model: patch.model !== undefined ? patch.model : existing.model,
    };
  }

  /** UPDATE всех клиентских полей (preset_key не трогается); guardUpdatedAt — условный WHERE. */
  private writeUpdate(
    blogId: number,
    id: number,
    merged: BlogScheduleTaskInput,
    guardUpdatedAt: string | null,
  ): boolean {
    const n = normalizeInput(merged);
    const sql =
      `UPDATE blog_schedules
       SET day_of_week = ?, time_local = ?, timezone = ?, topic = ?, variants = ?, enabled = ?,
           angle = ?, title = ?, instructions = ?, model = ?, auto_publish = ?,
           updated_at = datetime('now')
       WHERE id = ? AND blog_id = ?` +
      (guardUpdatedAt !== null ? ' AND updated_at = ?' : '');
    const params: Array<string | number | null> = [
      n.dayOfWeek,
      n.timeLocal,
      n.timezone,
      n.topic,
      n.variants,
      n.enabled ? 1 : 0,
      n.angle ?? null,
      n.title ?? '',
      n.instructions ?? '',
      n.model ?? null,
      n.autoPublish ?? AUTO_PUBLISH_INHERIT,
      id,
      blogId,
    ];
    if (guardUpdatedAt !== null) params.push(guardUpdatedAt);
    try {
      const result = this.db.prepare(sql).run(...params);
      return result.changes > 0;
    } catch (e) {
      if (e instanceof Error && e.message.includes('UNIQUE')) {
        throw new ScheduleConflictError(`duplicate schedule slot: ${n.dayOfWeek}:${n.timeLocal}`);
      }
      throw e;
    }
  }

  /**
   * Полная замена расписания блога (PUT-семантика), атомарно. Строка с тем же
   * (day,time) обновляется на месте: id и created_at сохраняются, поэтому
   * slotKey не меняется после правки темы/вариантов/угла, а claim находит уже
   * вышедший слот. Удаляются только явно убранные слоты.
   *
   * Tri-state новых полей: absent — preserve, null — clear, value — apply.
   * preset_key — server-managed, в SET не участвует (у INSERT нового слота NULL).
   * auto_publish: absent — preserve, явный null → inherit (-1), НЕ preserve.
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
      // Старые клиенты (Android PUT без autoPublish/angle/title/...) присылают
      // полную замену: не стираем явные настройки слота, переносим их по
      // natural key.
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
           (blog_id, day_of_week, time_local, timezone, topic, variants, auto_publish,
            angle, enabled, title, instructions, model)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(blog_id, day_of_week, time_local) DO UPDATE SET
           timezone = excluded.timezone,
           topic = excluded.topic,
           variants = excluded.variants,
           auto_publish = excluded.auto_publish,
           angle = excluded.angle,
           enabled = excluded.enabled,
           title = excluded.title,
           instructions = excluded.instructions,
           model = excluded.model,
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
        const autoPublish =
          e.autoPublish === undefined
            ? (prev?.auto_publish ?? AUTO_PUBLISH_INHERIT)
            : e.autoPublish;
        const angle = e.angle === undefined ? (prev?.angle ?? null) : e.angle;
        const title = e.title === undefined ? (prev?.title ?? '') : e.title;
        const instructions =
          e.instructions === undefined ? (prev?.instructions ?? '') : e.instructions;
        const model = e.model === undefined ? (prev?.model ?? null) : e.model;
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
          title,
          instructions,
          model,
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

  /**
   * Manual-прогон (runNow): exact-key claim по `manual:<id>:<epochMs>`.
   * Отличие от claim: НЕ сканирует natural key (blog:date:time) и не делает
   * success/missed-precheck календарного слота — manual-ключ уникален для
   * каждого запуска и собственный бюджет попыток. UNIQUE(slot_key) защищает
   * от гонки двух runNow в одну миллисекунду; lease/backoff — как у claim:
   * повтор с тем же ключом → null (409-семантика в route).
   * Пауза не проверяется: manual — явное действие владельца, а archive/disabled
   * проверяет раннер до claim.
   */
  claimManual(slot: ScheduleSlot, now: Date): number | null {
    const nowIso = now.toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.db
        .prepare('SELECT * FROM blog_schedule_runs WHERE slot_key = ?')
        .get(slot.slotKey) as unknown as BlogScheduleRunRow | undefined;
      if (!existing) {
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
      }

      // Exact-key terminal run (повтор того же manual-ключа) не перезапускаем.
      if (existing.status === 'success' || existing.status === 'missed') {
        this.db.exec('COMMIT');
        return null;
      }

      if (existing.status === 'running') {
        const started = Date.parse(existing.started_at);
        if (Number.isFinite(started) && now.getTime() - started < LEASE_MINUTES * 60_000) {
          this.db.exec('COMMIT');
          return null;
        }
        if (existing.attempts >= MAX_ATTEMPTS) {
          this.db
            .prepare(
              `UPDATE blog_schedule_runs
               SET status = 'error', message = 'stale running after crash', finished_at = ?
               WHERE id = ? AND status = 'running' AND started_at = ?`,
            )
            .run(nowIso, existing.id, existing.started_at);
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
          .run(slot.schedule.id, nowIso, existing.id, existing.started_at);
        this.db.exec('COMMIT');
        return Number(res.changes) === 1 ? existing.id : null;
      }

      if (existing.attempts >= MAX_ATTEMPTS || !canRetryAfterError(existing, now)) {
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
        .run(slot.schedule.id, nowIso, existing.id, existing.attempts);
      this.db.exec('COMMIT');
      return Number(res.changes) === 1 ? existing.id : null;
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

  // --- operator_actions: аудит + confirm-токены в том же соединении (plan-01 D4) ---

  insertOperatorAction(a: OperatorActionInput): number {
    const result = this.db
      .prepare(
        `INSERT INTO operator_actions
           (session_id, tool, args_redacted, args_hash, payload_hash, status, result,
            confirm_token, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        a.sessionId,
        a.tool,
        a.argsRedacted ?? '',
        a.argsHash ?? '',
        a.payloadHash ?? null,
        a.status,
        a.result ?? '',
        a.confirmToken ?? null,
        a.expiresAt ?? null,
        a.createdAt,
      );
    return Number(result.lastInsertRowid);
  }

  getOperatorActionByToken(token: string): OperatorActionRow | null {
    const row = this.db
      .prepare('SELECT * FROM operator_actions WHERE confirm_token = ?')
      .get(token);
    return (row ?? null) as OperatorActionRow | null;
  }

  getPendingOperatorAction(sessionId: string): OperatorActionRow | null {
    const row = this.db
      .prepare(
        `SELECT * FROM operator_actions
         WHERE session_id = ? AND status = 'pending'
         ORDER BY id DESC LIMIT 1`,
      )
      .get(sessionId);
    return (row ?? null) as OperatorActionRow | null;
  }

  /**
   * Single-use переход: ОДИН UPDATE ... WHERE confirm_token=? AND status='pending';
   * гарантия одноразовости по changes>0 (повторный confirm → false).
   */
  resolveOperatorAction(
    token: string,
    status: 'done' | 'error' | 'cancelled',
    result: string,
    now: Date,
  ): boolean {
    const r = this.db
      .prepare(
        `UPDATE operator_actions
         SET status = ?, result = ?, confirmed_at = ?
         WHERE confirm_token = ? AND status = 'pending'`,
      )
      .run(status, result, now.toISOString(), token);
    return r.changes > 0;
  }

  /** Дописка итога async run_now после confirm (plan-01 K3). */
  updateOperatorActionResult(id: number, result: string): void {
    this.db.prepare('UPDATE operator_actions SET result = ? WHERE id = ?').run(result, id);
  }

  /**
   * Seed-only: per-slot upsert пресета (plan-01 §3.5). preset_key — server-managed,
   * клиентским мутациям недоступен. Обновление сохраняет id/created_at и legacy-topic;
   * НЕ replaceForBlog (не воскрешает удалённые слоты, не трогает кастомные строки).
   */
  upsertTemplePreset(blogId: number, preset: TemplePreset): void {
    const autoPublish = autoPublishToColumn(preset.autoPublish) ?? AUTO_PUBLISH_INHERIT;
    const existing = this.db
      .prepare(
        'SELECT id FROM blog_schedules WHERE blog_id = ? AND day_of_week = ? AND time_local = ?',
      )
      .get(blogId, preset.dayOfWeek, preset.timeLocal) as { id: number } | undefined;
    if (existing) {
      this.db
        .prepare(
          `UPDATE blog_schedules
           SET title = ?, instructions = ?, model = NULL, preset_key = ?, auto_publish = ?,
               variants = ?, enabled = 1, timezone = ?, updated_at = datetime('now')
           WHERE id = ? AND blog_id = ?`,
        )
        .run(
          preset.title,
          preset.instructions,
          preset.key,
          autoPublish,
          preset.variants,
          preset.timezone,
          existing.id,
          blogId,
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO blog_schedules
             (blog_id, day_of_week, time_local, timezone, topic, variants, enabled,
              title, instructions, model, preset_key, auto_publish)
           VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, NULL, ?, ?)`,
        )
        .run(
          blogId,
          preset.dayOfWeek,
          preset.timeLocal,
          preset.timezone,
          preset.legacyTopic,
          preset.variants,
          preset.title,
          preset.instructions,
          preset.key,
          autoPublish,
        );
    }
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

const TEMPLE_PRESETS_VERSION_KEY = 'temple_presets_version';

/**
 * Идемпотентный seed v2 (plan-01 §3.5, ADR-9/D1 + решение консолиума №3):
 * - version ≥ 2 → no-op (удалённые после v2 не воскрешаются, правки не перезаписываются);
 * - строка с preset_key данного пресета → пропуск;
 * - legacy-строка (topic === LEGACY_TEMPLE_TOPICS.* И title === '' И instructions === '')
 *   обновляется in-place ВСЕГДА (id/created_at сохраняются);
 * - кастомная строка (topic≠legacy ИЛИ title/instructions непусты) — не трогаем;
 * - missing-слот создаётся ТОЛЬКО если `store.isNew` ИЛИ (marker
 *   `seed:nevsky-weekend` отсутствует И `list(blogId)` пуст — гонка TG-бота,
 *   который создал файл первым); marker есть → удалённое не воскрешаем (K1/S7);
 * - обработка завершена → version=2 и marker=1.
 * Вызов + wiring slug→id — в web-сервисе (I3); блог отсутствует → функцию не вызывать.
 */
export function ensureTempleSchedulePresets(store: BlogScheduleStore, blogId: number): void {
  const version = Number(store.getMeta(TEMPLE_PRESETS_VERSION_KEY) ?? '0');
  if (version >= 2) return;
  const rows = store.list(blogId);
  const marker = store.getMeta(WEEKEND_SEED_KEY);
  const mayCreate = store.isNew || (marker === null && rows.length === 0);
  for (const preset of TEMPLE_PRESETS) {
    const row = rows.find(
      (r) => r.day_of_week === preset.dayOfWeek && r.time_local === preset.timeLocal,
    );
    if (row?.preset_key === preset.key) continue;
    const isLegacy =
      row !== undefined &&
      row.topic === preset.legacyTopic &&
      row.title === '' &&
      row.instructions === '';
    if (row !== undefined && !isLegacy) continue; // кастомная — не трогать
    if (row === undefined && !mayCreate) continue; // missing на легаси-БД — не создавать
    store.upsertTemplePreset(blogId, preset);
  }
  store.setMeta(TEMPLE_PRESETS_VERSION_KEY, '2');
  store.setMeta(WEEKEND_SEED_KEY, '1');
}
