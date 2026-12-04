// Недельное расписание блогов: дни недели + локальное время + таймзона.
// Отдельно от интервальной автоматизации (automation.ts): здесь слоты календаря
// (Сб/Вс, праздники по расписанию), а не «каждые N минут».
//
// Инварианты:
// - day_of_week: 0=Sunday .. 6=Saturday (как Date#getDay);
// - time_local: строгий HH:MM, timezone — валидная IANA;
// - слот идемпотентен: blog_schedule_runs.slot_key UNIQUE, повторный тик не
//   создаёт дубль; ошибки ретраятся не больше MAX_ATTEMPTS раз;
// - расчёт due — чистая функция localClock/dueScheduleSlots (тесты без таймеров).

import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';

export const DEFAULT_TIMEZONE = 'Europe/Moscow';
export const MAX_ATTEMPTS = 3;
/** Через сколько минут зависший running можно считать упавшим и повторить. */
export const LEASE_MINUTES = 15;
/** -1 = наследовать публикацию из правила блога (обратная совместимость). */
export const AUTO_PUBLISH_INHERIT = -1;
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
  readonly enabled?: boolean;
}

export interface BlogScheduleRunRow {
  id: number;
  schedule_id: number;
  blog_id: number;
  slot_key: string;
  status: 'running' | 'success' | 'error';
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
  readonly enabled?: boolean;
}

export interface BlogOneOffRunRow {
  id: number;
  one_off_id: number;
  blog_id: number;
  slot_key: string;
  status: 'running' | 'success' | 'error';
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

CREATE INDEX IF NOT EXISTS idx_blog_one_off_blog ON blog_one_off_posts(blog_id, run_date_local);
CREATE INDEX IF NOT EXISTS idx_blog_one_off_runs_blog ON blog_one_off_runs(blog_id);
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

function normalizeOneOff(input: BlogOneOffInput): {
  runDate: string;
  timeLocal: string;
  timezone: string;
  topic: string;
  comment: string;
  variants: number;
  autoPublish: boolean;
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
  return { dayOfWeek, timeLocal, timezone, topic, variants, autoPublish, enabled: input.enabled ?? true };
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
    // Аддитивная миграция: старые файлы не имеют per-slot auto_publish.
    if (!this.hasColumn('blog_schedules', 'auto_publish')) {
      this.db.exec(
        `ALTER TABLE blog_schedules ADD COLUMN auto_publish INTEGER NOT NULL DEFAULT ${AUTO_PUBLISH_INHERIT}`,
      );
    }
  }

  private hasColumn(table: string, column: string): boolean {
    const rows = this.db.prepare(`PRAGMA table_info(${table})`).all() as unknown as Array<{
      name: string;
    }>;
    return rows.some((row) => row.name === column);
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

  /** Полная замена расписания блога (PUT-семантика), атомарно. */
  replaceForBlog(blogId: number, entries: readonly BlogScheduleInput[]): BlogScheduleRow[] {
    const normalized = entries.map(normalizeInput);
    if (normalized.length > 14) throw new RangeError('too many schedule entries');
    const seen = new Set<string>();
    for (const e of normalized) {
      const key = `${e.dayOfWeek}:${e.timeLocal}`;
      if (seen.has(key)) throw new RangeError(`duplicate schedule slot: ${key}`);
      seen.add(key);
    }
    this.db.exec('BEGIN');
    try {
      // Старые клиенты (Android PUT без autoPublish) присылают полную замену:
      // не стираем явную настройку слота, переносим её по натуральному ключу.
      const previous = new Map(
        this.list(blogId).map((row) => [`${row.day_of_week}:${row.time_local}`, row.auto_publish]),
      );
      this.db.prepare('DELETE FROM blog_schedules WHERE blog_id = ?').run(blogId);
      const stmt = this.db.prepare(
        `INSERT INTO blog_schedules
           (blog_id, day_of_week, time_local, timezone, topic, variants, auto_publish, enabled)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const e of normalized) {
        const autoPublish =
          e.autoPublish ?? previous.get(`${e.dayOfWeek}:${e.timeLocal}`) ?? AUTO_PUBLISH_INHERIT;
        stmt.run(
          blogId,
          e.dayOfWeek,
          e.timeLocal,
          e.timezone,
          e.topic,
          e.variants,
          autoPublish,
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
    return dueScheduleSlots(this.list(), now, windowMinutes);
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
             (blog_id, run_date_local, time_local, timezone, topic, comment, variants, auto_publish, enabled)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
    this.db.exec('BEGIN');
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
    return dueOneOffSlots(this.listOneOff(), now, windowMinutes);
  }

  claimOneOff(slot: OneOffSlot, now: Date): number | null {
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
  setOneOffPost(runId: number, postId: number): boolean {
    const res = this.db
      .prepare(
        `UPDATE blog_one_off_runs SET post_id = ?
          WHERE id = ? AND status = 'running'`,
      )
      .run(postId, runId);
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
    const existing = this.db
      .prepare('SELECT * FROM blog_schedule_runs WHERE slot_key = ?')
      .get(slot.slotKey) as unknown as BlogScheduleRunRow | undefined;
    if (!existing) {
      try {
        const result = this.db
          .prepare(
            `INSERT INTO blog_schedule_runs
               (schedule_id, blog_id, slot_key, status, attempts, started_at)
             VALUES (?, ?, ?, 'running', 1, ?)`,
          )
          .run(slot.schedule.id, slot.blogId, slot.slotKey, nowIso);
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
            `UPDATE blog_schedule_runs
             SET status = 'error', message = 'stale running after crash', finished_at = ?
             WHERE id = ? AND status = 'running'`,
          )
          .run(nowIso, existing.id);
        return null;
      }
      const res = this.db
        .prepare(
          `UPDATE blog_schedule_runs
           SET attempts = attempts + 1, message = '', started_at = ?, finished_at = NULL
           WHERE id = ? AND status = 'running' AND started_at = ?`,
        )
        .run(nowIso, existing.id, existing.started_at);
      return Number(res.changes) === 1 ? existing.id : null;
    }
    if (existing.status !== 'error' || existing.attempts >= MAX_ATTEMPTS) return null;
    const res = this.db
      .prepare(
        `UPDATE blog_schedule_runs
         SET status = 'running', attempts = attempts + 1,
             message = '', started_at = ?, finished_at = NULL
         WHERE id = ? AND status = 'error' AND attempts = ?`,
      )
      .run(nowIso, existing.id, existing.attempts);
    return Number(res.changes) === 1 ? existing.id : null;
  }

  /** Сохранить post_id до публикации: crash-retry переиспользует черновик. */
  setRunPost(runId: number, postId: number): boolean {
    const res = this.db
      .prepare(
        `UPDATE blog_schedule_runs SET post_id = ?
          WHERE id = ? AND status = 'running'`,
      )
      .run(postId, runId);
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
}
