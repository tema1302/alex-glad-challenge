// Недельное расписание блогов: дни недели + локальное время + таймзона.
// Отдельно от интервальной автоматизации (automation.ts): здесь слоты календаря
// (Сб/Вс, праздники по расписанию), а не «каждые N минут».
//
// Инварианты:
// - day_of_week: 0=Sunday .. 6=Saturday (как Date#getDay);
// - time_local: строгий HH:MM, timezone — валидная IANA;
// - слот идемпотентен: blog_schedule_runs.slot_key UNIQUE, повторный тик не
//   создаёт дубль; ошибки ретраятся не больше MAX_ATTEMPTS раз;
// - расчёт due — чистая функция localClock/dueScheduleSlots (тесты без таймеров);
// - title ≤50 и instructions ≤8000 — RangeError, без тихой обрезки (plan-01 ADR-1);
// - legacy PUT — preserve-by-slot: matching только (day_of_week, time_local),
//   id/created_at совпавших строк сохраняются (plan-01 §3.4);
// - preset_key — server-managed: единственный writer — seed (ensureTempleSchedulePresets).

import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';

import { TEMPLE_PRESETS, type TemplePreset } from './churchSchedulePresets.js';

export const DEFAULT_TIMEZONE = 'Europe/Moscow';
export const MAX_ATTEMPTS = 3;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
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
  enabled: number;
  title: string;
  instructions: string;
  model: string | null;
  preset_key: string | null;
  auto_publish: number | null;
  created_at: string;
  updated_at: string;
}

export interface BlogScheduleInput {
  readonly dayOfWeek: number;
  readonly timeLocal: string;
  readonly timezone?: string;
  readonly topic?: string;
  readonly variants?: number;
  readonly enabled?: boolean;
  // Tri-state (PUT/PATCH): absent — preserve/no-change, null — clear, value — apply.
  // presetKey клиенту недоступен: единственный writer — seed.
  readonly title?: string | null;
  readonly instructions?: string | null;
  readonly model?: string | null;
  readonly autoPublish?: boolean | null;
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

const SCHEMA = `
CREATE TABLE IF NOT EXISTS blog_schedules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  blog_id INTEGER NOT NULL,
  day_of_week INTEGER NOT NULL CHECK (day_of_week BETWEEN 0 AND 6),
  time_local TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'Europe/Moscow',
  topic TEXT NOT NULL DEFAULT '',
  variants INTEGER NOT NULL DEFAULT 1,
  enabled INTEGER NOT NULL DEFAULT 1,
  title TEXT NOT NULL DEFAULT '',
  instructions TEXT NOT NULL DEFAULT '',
  model TEXT,
  preset_key TEXT,
  auto_publish INTEGER,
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

CREATE INDEX IF NOT EXISTS idx_blog_schedules_blog ON blog_schedules(blog_id);
CREATE INDEX IF NOT EXISTS idx_blog_schedule_runs_blog ON blog_schedule_runs(blog_id);
CREATE INDEX IF NOT EXISTS idx_operator_actions_session ON operator_actions(session_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_operator_actions_token ON operator_actions(confirm_token);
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

interface NormalizedScheduleFields {
  readonly dayOfWeek: number;
  readonly timeLocal: string;
  readonly timezone: string;
  readonly topic: string;
  readonly variants: number;
  readonly enabled: boolean;
}

function normalizeInput(input: BlogScheduleInput): NormalizedScheduleFields {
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
  return { dayOfWeek, timeLocal, timezone, topic, variants, enabled: input.enabled ?? true };
}

const MODEL_RE = /^(cloud|local):\S+$/;

interface ScheduleNewFields {
  readonly title?: string;
  readonly instructions?: string;
  readonly model?: string | null;
  readonly auto_publish?: number | null;
}

/**
 * Нормализация новых полей с tri-state: absent — ключа нет (preserve/no-change),
 * null — очистить ('' / NULL), значение — применить. Core защищает инварианты сам:
 * title >50 и instructions >8000 — RangeError без обрезки; model — формат
 * cloud:<id>/local:<id> (membership в allowlist проверяется на границе/в раннере).
 */
function normalizeNewFields(input: BlogScheduleInput): ScheduleNewFields {
  const fields: {
    title?: string;
    instructions?: string;
    model?: string | null;
    auto_publish?: number | null;
  } = {};
  if (input.title !== undefined) {
    const title = (input.title ?? '').trim();
    if (title.length > 50) throw new RangeError('title must be at most 50 characters');
    fields.title = title;
  }
  if (input.instructions !== undefined) {
    const instructions = input.instructions ?? '';
    if (instructions.length > 8000) {
      throw new RangeError('instructions must be at most 8000 characters');
    }
    fields.instructions = instructions;
  }
  if (input.model !== undefined) {
    if (input.model !== null && !MODEL_RE.test(input.model)) {
      throw new RangeError('model must be null or cloud:<id>/local:<id>');
    }
    fields.model = input.model;
  }
  if (input.autoPublish !== undefined) {
    if (input.autoPublish !== null && typeof input.autoPublish !== 'boolean') {
      throw new RangeError('autoPublish must be a boolean or null');
    }
    fields.auto_publish = input.autoPublish === null ? null : input.autoPublish ? 1 : 0;
  }
  return fields;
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
    this.db.exec(SCHEMA);
    // Идемпотентная миграция легаси-БД: PRAGMA table_info + ALTER отсутствующих
    // (канон db.ts). updated_at уже есть — повторный ALTER запрещён.
    if (!this.hasColumn('blog_schedules', 'title')) {
      this.db.exec("ALTER TABLE blog_schedules ADD COLUMN title TEXT NOT NULL DEFAULT ''");
    }
    if (!this.hasColumn('blog_schedules', 'instructions')) {
      this.db.exec("ALTER TABLE blog_schedules ADD COLUMN instructions TEXT NOT NULL DEFAULT ''");
    }
    if (!this.hasColumn('blog_schedules', 'model')) {
      this.db.exec('ALTER TABLE blog_schedules ADD COLUMN model TEXT');
    }
    if (!this.hasColumn('blog_schedules', 'preset_key')) {
      this.db.exec('ALTER TABLE blog_schedules ADD COLUMN preset_key TEXT');
    }
    if (!this.hasColumn('blog_schedules', 'auto_publish')) {
      this.db.exec('ALTER TABLE blog_schedules ADD COLUMN auto_publish INTEGER');
    }
  }

  private hasColumn(table: string, column: string): boolean {
    const rows = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    return rows.some((r) => r.name === column);
  }

  close(): void {
    this.db.close();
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
   * Legacy PUT: полная замена по слотам, атомарно (preserve-by-slot, plan-01 §3.4).
   * Matching ТОЛЬКО по (day_of_week, time_local) — клиентскому id не доверяем.
   * Совпавшие строки обновляются in-place (id/created_at сохраняются, что чинит
   * дубль поста: slot_key содержит id); новые поля tri-state: absent — preserve,
   * null — clear, value — apply; preset_key сохраняется ВСЕГДА. Несовпавшие строки
   * удаляются (без каскада — runs остаются историей), новые слоты вставляются.
   */
  replaceForBlog(blogId: number, entries: readonly BlogScheduleInput[]): BlogScheduleRow[] {
    const normalized = entries.map((e) => ({ legacy: normalizeInput(e), fields: normalizeNewFields(e) }));
    if (normalized.length > 14) throw new RangeError('too many schedule entries');
    const seen = new Set<string>();
    for (const e of normalized) {
      const key = `${e.legacy.dayOfWeek}:${e.legacy.timeLocal}`;
      if (seen.has(key)) throw new RangeError(`duplicate schedule slot: ${key}`);
      seen.add(key);
    }
    this.db.exec('BEGIN');
    try {
      const existing = this.list(blogId);
      const bySlot = new Map<string, BlogScheduleRow>();
      for (const r of existing) bySlot.set(`${r.day_of_week}:${r.time_local}`, r);
      const matchedIds = new Set<number>();
      const updateStmt = this.db.prepare(
        `UPDATE blog_schedules
         SET timezone = ?, topic = ?, variants = ?, enabled = ?,
             title = ?, instructions = ?, model = ?, auto_publish = ?,
             updated_at = datetime('now')
         WHERE id = ? AND blog_id = ?`,
      );
      const insertStmt = this.db.prepare(
        `INSERT INTO blog_schedules
           (blog_id, day_of_week, time_local, timezone, topic, variants, enabled,
            title, instructions, model, auto_publish)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const { legacy, fields } of normalized) {
        const match = bySlot.get(`${legacy.dayOfWeek}:${legacy.timeLocal}`);
        if (match) {
          matchedIds.add(match.id);
          updateStmt.run(
            legacy.timezone,
            legacy.topic,
            legacy.variants,
            legacy.enabled ? 1 : 0,
            fields.title !== undefined ? fields.title : match.title,
            fields.instructions !== undefined ? fields.instructions : match.instructions,
            fields.model !== undefined ? fields.model : match.model,
            fields.auto_publish !== undefined ? fields.auto_publish : match.auto_publish,
            match.id,
            blogId,
          );
        } else {
          insertStmt.run(
            blogId,
            legacy.dayOfWeek,
            legacy.timeLocal,
            legacy.timezone,
            legacy.topic,
            legacy.variants,
            legacy.enabled ? 1 : 0,
            fields.title ?? '',
            fields.instructions ?? '',
            fields.model ?? null,
            fields.auto_publish ?? null,
          );
        }
      }
      const deleteStmt = this.db.prepare('DELETE FROM blog_schedules WHERE id = ? AND blog_id = ?');
      for (const r of existing) {
        if (!matchedIds.has(r.id)) deleteStmt.run(r.id, blogId);
      }
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    return this.list(blogId);
  }

  // --- Точечный CRUD (plan-01 §3.2; стабильные id, typed errors → 409/404) ---

  getSchedule(blogId: number, id: number): BlogScheduleRow | null {
    const row = this.db
      .prepare('SELECT * FROM blog_schedules WHERE id = ? AND blog_id = ?')
      .get(id, blogId);
    return (row ?? null) as BlogScheduleRow | null;
  }

  createSchedule(blogId: number, input: BlogScheduleTaskInput): BlogScheduleRow {
    const legacy = normalizeInput(input);
    const fields = normalizeNewFields(input);
    let id: number;
    try {
      const result = this.db
        .prepare(
          `INSERT INTO blog_schedules
             (blog_id, day_of_week, time_local, timezone, topic, variants, enabled,
              title, instructions, model, auto_publish)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          blogId,
          legacy.dayOfWeek,
          legacy.timeLocal,
          legacy.timezone,
          legacy.topic,
          legacy.variants,
          legacy.enabled ? 1 : 0,
          fields.title ?? '',
          fields.instructions ?? '',
          fields.model ?? null,
          fields.auto_publish ?? null,
        );
      id = Number(result.lastInsertRowid);
    } catch (e) {
      if (e instanceof Error && e.message.includes('UNIQUE')) {
        throw new ScheduleConflictError(`duplicate schedule slot: ${legacy.dayOfWeek}:${legacy.timeLocal}`);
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
      title: patch.title !== undefined ? patch.title : existing.title,
      instructions: patch.instructions !== undefined ? patch.instructions : existing.instructions,
      model: patch.model !== undefined ? patch.model : existing.model,
      autoPublish:
        patch.autoPublish !== undefined
          ? patch.autoPublish
          : existing.auto_publish === null
            ? null
            : existing.auto_publish === 1,
    };
  }

  /** UPDATE всех клиентских полей (preset_key не трогается); guardUpdatedAt — условный WHERE. */
  private writeUpdate(
    blogId: number,
    id: number,
    merged: BlogScheduleTaskInput,
    guardUpdatedAt: string | null,
  ): boolean {
    const legacy = normalizeInput(merged);
    const fields = normalizeNewFields(merged);
    const sql =
      `UPDATE blog_schedules
       SET day_of_week = ?, time_local = ?, timezone = ?, topic = ?, variants = ?, enabled = ?,
           title = ?, instructions = ?, model = ?, auto_publish = ?, updated_at = datetime('now')
       WHERE id = ? AND blog_id = ?` +
      (guardUpdatedAt !== null ? ' AND updated_at = ?' : '');
    const params: Array<string | number | null> = [
      legacy.dayOfWeek,
      legacy.timeLocal,
      legacy.timezone,
      legacy.topic,
      legacy.variants,
      legacy.enabled ? 1 : 0,
      fields.title ?? '',
      fields.instructions ?? '',
      fields.model ?? null,
      fields.auto_publish ?? null,
      id,
      blogId,
    ];
    if (guardUpdatedAt !== null) params.push(guardUpdatedAt);
    try {
      const result = this.db.prepare(sql).run(...params);
      return result.changes > 0;
    } catch (e) {
      if (e instanceof Error && e.message.includes('UNIQUE')) {
        throw new ScheduleConflictError(`duplicate schedule slot: ${legacy.dayOfWeek}:${legacy.timeLocal}`);
      }
      throw e;
    }
  }

  // --- schedule_meta (паттерн todo_meta, todoDb.ts) ---

  getMeta(key: string): string | null {
    const row = this.db
      .prepare('SELECT value FROM schedule_meta WHERE key = ?')
      .get(key) as { value: string } | undefined;
    return row ? row.value : null;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO schedule_meta (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(key, value);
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
    const existing = this.db
      .prepare(
        'SELECT id FROM blog_schedules WHERE blog_id = ? AND day_of_week = ? AND time_local = ?',
      )
      .get(blogId, preset.dayOfWeek, preset.timeLocal) as { id: number } | undefined;
    if (existing) {
      this.db
        .prepare(
          `UPDATE blog_schedules
           SET title = ?, instructions = ?, model = NULL, preset_key = ?, auto_publish = 0,
               variants = ?, enabled = 1, timezone = ?, updated_at = datetime('now')
           WHERE id = ? AND blog_id = ?`,
        )
        .run(
          preset.title,
          preset.instructions,
          preset.key,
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
           VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, NULL, ?, 0)`,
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
        );
    }
  }

  due(now: Date, windowMinutes = 180): ScheduleSlot[] {
    return dueScheduleSlots(this.list(), now, windowMinutes);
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
    if (existing.status !== 'error' || existing.attempts >= MAX_ATTEMPTS) return null;
    this.db
      .prepare(
        `UPDATE blog_schedule_runs
         SET status = 'running', attempts = attempts + 1,
             message = '', started_at = ?, finished_at = NULL
         WHERE id = ?`,
      )
      .run(nowIso, existing.id);
    return existing.id;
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
  ): void {
    this.db
      .prepare(
        `UPDATE blog_schedule_runs
         SET status = ?, post_id = ?, message = ?, finished_at = ?
         WHERE id = ?`,
      )
      .run(status, postId, message.slice(0, 500), now.toISOString(), runId);
  }

  listRuns(limit = 30): BlogScheduleRunRow[] {
    return this.db
      .prepare('SELECT * FROM blog_schedule_runs ORDER BY id DESC LIMIT ?')
      .all(limit) as unknown as BlogScheduleRunRow[];
  }
}

const TEMPLE_PRESETS_VERSION_KEY = 'temple_presets_version';

/**
 * Идемпотентный seed v2 (plan-01 §3.5, ADR-9/D1, вариант (a)):
 * - version ≥ 2 → no-op (удалённые после v2 не воскрешаются, правки не перезаписываются);
 * - строка с preset_key данного пресета → пропуск;
 * - isNew=true: нет строки → создать; legacy-строка → обновить; кастомная → не трогать;
 * - isNew=false: ТОЛЬКО обновление существующей legacy-строки, missing НЕ создавать;
 * - legacy-matching: topic === LEGACY_TEMPLE_TOPICS.* И title === '' И instructions === '';
 * - обновление/создание: per-slot upsert (НЕ replaceForBlog), id/created_at сохраняются,
 *   topic остаётся legacy-строкой, enabled=1, autoPublish=0, model=NULL, variants=1;
 * - обработка завершена → version=2 (в т.ч. если ничего не совпало).
 * Вызов + wiring slug→id — в web-сервисе (I3); блог отсутствует → функцию не вызывать.
 */
export function ensureTempleSchedulePresets(store: BlogScheduleStore, blogId: number): void {
  const version = Number(store.getMeta(TEMPLE_PRESETS_VERSION_KEY) ?? '0');
  if (version >= 2) return;
  const rows = store.list(blogId);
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
    if (row === undefined && !store.isNew) continue; // missing на легаси-БД — не создавать (D1)
    store.upsertTemplePreset(blogId, preset);
  }
  store.setMeta(TEMPLE_PRESETS_VERSION_KEY, '2');
}
