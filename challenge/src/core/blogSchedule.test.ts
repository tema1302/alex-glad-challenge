// Тесты расписания: чистый расчёт слотов (таймзоны, окно, через полночь),
// валидация, persist и идемпотентные claim/finish с ретраями/backoff.
// Plan-01 (§8): миграция старой и branch-shaped схемы, CRUD/preserve-by-slot PUT,
// регрессия дубля, meta, seed S1–S10, условный UPDATE, single-use operator-токены,
// payload-hash с angle, DTO-хелперы auto_publish и claimManual для runNow.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  AUTO_PUBLISH_INHERIT,
  BlogScheduleStore,
  LEASE_MINUTES,
  MAX_ATTEMPTS,
  MISSED_LOOKBACK_HOURS,
  RETRY_DELAYS_MINUTES,
  ScheduleConflictError,
  ScheduleNotFoundError,
  WEEKEND_SEED_KEY,
  autoPublishFromColumn,
  autoPublishToColumn,
  dueOneOffSlots,
  dueScheduleSlots,
  ensureTempleSchedulePresets,
  isValidTimeZone,
  localClock,
  missedOneOffSlots,
  missedScheduleSlots,
  retryDelayMinutes,
  schedulePayloadHash,
  type BlogOneOffRow,
  type BlogScheduleInput,
  type BlogScheduleRow,
  type OneOffSlot,
  type ScheduleSlot,
} from './blogSchedule.js';
import { TEMPLE_PRESETS, LEGACY_TEMPLE_TOPICS } from './churchSchedulePresets.js';

function safeRm(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== 'EPERM' && code !== 'EBUSY') throw e;
  }
}

function row(partial: Partial<BlogScheduleRow>): BlogScheduleRow {
  return {
    id: 1,
    blog_id: 1,
    day_of_week: 6,
    time_local: '10:00',
    timezone: 'Europe/Moscow',
    topic: '',
    variants: 1,
    auto_publish: -1,
    angle: null,
    enabled: 1,
    title: '',
    instructions: '',
    model: null,
    preset_key: null,
    created_at: '',
    updated_at: '',
    ...partial,
  };
}

function slotOf(s: BlogScheduleRow, localDate = '2026-10-24'): ScheduleSlot {
  return {
    schedule: s,
    blogId: s.blog_id,
    slotKey: `${s.blog_id}:${s.id}:${localDate}:${s.time_local}`,
    localDate,
  };
}

/** Тестовый helper: SQLite хранит created_at без T/Z, реальные часы не подходят. */
function setCreatedAt(file: string, value: string): void {
  const db = new DatabaseSync(file);
  try {
    db.prepare('UPDATE blog_schedules SET created_at = ?').run(value);
    db.prepare('UPDATE blog_one_off_posts SET created_at = ?').run(value);
  } finally {
    db.close();
  }
}

function ageSchedules(file: string): void {
  setCreatedAt(file, '2026-10-01 10:00:00');
}

/** Legacy-тело старого seed (blog-schedule-service.ts до v2): только старые поля. */
function legacyEntries(): BlogScheduleInput[] {
  return [
    {
      dayOfWeek: 6,
      timeLocal: '10:00',
      timezone: 'Europe/Moscow',
      topic: LEGACY_TEMPLE_TOPICS.saturday,
      variants: 1,
      enabled: true,
    },
    {
      dayOfWeek: 0,
      timeLocal: '10:00',
      timezone: 'Europe/Moscow',
      topic: LEGACY_TEMPLE_TOPICS.sunday,
      variants: 1,
      enabled: true,
    },
  ];
}

/** Схема до merge (main-сторона): без наших колонок. */
const OLD_SCHEMA = `
CREATE TABLE IF NOT EXISTS blog_schedules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  blog_id INTEGER NOT NULL,
  day_of_week INTEGER NOT NULL CHECK (day_of_week BETWEEN 0 AND 6),
  time_local TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'Europe/Moscow',
  topic TEXT NOT NULL DEFAULT '',
  variants INTEGER NOT NULL DEFAULT 1,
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
`;

/** Branch-shaped схема до merge: наши колонки, но auto_publish NULLABLE и без angle. */
const BRANCH_SCHEMA = `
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
`;

test('blogSchedule: localClock считает дату/день/минуты в таймзоне', () => {
  const now = new Date('2026-10-24T07:00:00Z'); // Sat 10:00 MSK
  assert.deepEqual(localClock(now, 'Europe/Moscow'), {
    date: '2026-10-24',
    weekday: 6,
    minutes: 600,
  });
  assert.equal(localClock(now, 'UTC').minutes, 420);
  assert.equal(isValidTimeZone('Europe/Moscow'), true);
  assert.equal(isValidTimeZone('Mars/Olympus'), false);
});

test('blogSchedule: due — точное время, окно 180 минут, не раньше слота', () => {
  const s = row({});
  assert.equal(dueScheduleSlots([s], new Date('2026-10-24T06:59:00Z')).length, 0, 'за минуту до');
  assert.equal(dueScheduleSlots([s], new Date('2026-10-24T07:00:00Z')).length, 1, 'ровно в слот');
  assert.equal(dueScheduleSlots([s], new Date('2026-10-24T09:59:00Z')).length, 1, '179 минут');
  assert.equal(dueScheduleSlots([s], new Date('2026-10-24T10:00:00Z')).length, 0, '180 минут = поздно');
  assert.equal(dueScheduleSlots([s], new Date('2026-10-25T07:00:00Z')).length, 0, 'не тот день');
  assert.equal(dueScheduleSlots([{ ...s, enabled: 0 }], new Date('2026-10-24T07:00:00Z')).length, 0);
  assert.equal(
    dueScheduleSlots([{ ...s, timezone: 'Mars/Olympus' }], new Date('2026-10-24T07:00:00Z')).length,
    0,
  );
});

test('blogSchedule: окно пересекает полночь — воскресный слот ловится в понедельник', () => {
  const s = row({ day_of_week: 0, time_local: '23:30' });
  const slots = dueScheduleSlots([s], new Date('2026-10-25T22:00:00Z')); // Mon 01:00 MSK
  assert.equal(slots.length, 1);
  assert.equal(slots[0].localDate, '2026-10-25');
});

test('blogSchedule: missed weekly — окно, прошлый день, полночь и lookback', () => {
  const s = row({});
  assert.equal(
    missedScheduleSlots([s], new Date('2026-10-24T09:59:00Z'), 180, 48).length,
    0,
    '12:59 MSK — ещё due',
  );

  const [missed] = missedScheduleSlots([s], new Date('2026-10-24T10:00:00Z'), 180, 48);
  assert.equal(missed?.slotKey, '1:1:2026-10-24:10:00');
  assert.equal(missed?.localDate, '2026-10-24');
  assert.equal(
    missedScheduleSlots([s], new Date('2026-10-25T10:00:00Z'), 180, 48).length,
    1,
    'прошлый день',
  );

  // Дефолтный lookback в 7 дней видит и прошлую субботу — это честный missed.
  const previousWeek = missedScheduleSlots([s], new Date('2026-10-24T09:59:00Z'));
  assert.equal(previousWeek.length, 1);
  assert.equal(previousWeek[0]?.localDate, '2026-10-17');

  assert.equal(
    missedScheduleSlots([s], new Date('2026-10-24T13:59:00Z'), 180, 4).length,
    1,
    'lookback 4 ч ещё действует',
  );
  assert.equal(
    missedScheduleSlots([s], new Date('2026-10-24T14:00:00Z'), 180, 4).length,
    0,
    'lookback 4 ч истёк',
  );
  assert.equal(
    missedScheduleSlots([{ ...s, enabled: 0 }], new Date('2026-10-24T10:00:00Z')).length,
    0,
    'выключенный слот не считается пропущенным',
  );
  assert.equal(
    missedScheduleSlots([{ ...s, timezone: 'Mars/Olympus' }], new Date('2026-10-24T10:00:00Z')).length,
    0,
  );

  const late = row({ day_of_week: 0, time_local: '23:30' });
  assert.equal(
    missedScheduleSlots([late], new Date('2026-10-25T23:29:00Z'), 180, 48).length,
    0,
    '02:29 MSK — ещё due',
  );
  assert.equal(
    missedScheduleSlots([late], new Date('2026-10-25T23:30:00Z'), 180, 48).length,
    1,
    '02:30 MSK — окно истекло',
  );
});

test('blogSchedule: retryDelayMinutes — 5 и 15 минут, после MAX — null', () => {
  assert.equal(MISSED_LOOKBACK_HOURS, 168);
  assert.deepEqual([...RETRY_DELAYS_MINUTES], [5, 15]);
  assert.equal(retryDelayMinutes(1), 5);
  assert.equal(retryDelayMinutes(2), 15);
  assert.equal(retryDelayMinutes(3), null);
  assert.equal(retryDelayMinutes(0), null);
  assert.equal(retryDelayMinutes(1.5), null);
  assert.equal(retryDelayMinutes(Number.NaN), null);
});

test('blogSchedule: DTO-хелперы auto_publish — -1/0/1 ↔ boolean|null', () => {
  assert.equal(AUTO_PUBLISH_INHERIT, -1);
  assert.equal(autoPublishFromColumn(-1), null, '-1 = inherit');
  assert.equal(autoPublishFromColumn(0), false);
  assert.equal(autoPublishFromColumn(1), true);
  assert.equal(autoPublishFromColumn(7), null, 'неизвестное значение — inherit');
  assert.equal(autoPublishToColumn(undefined), undefined, 'absent = preserve');
  assert.equal(autoPublishToColumn(null), -1, 'null = inherit');
  assert.equal(autoPublishToColumn(true), 1);
  assert.equal(autoPublishToColumn(false), 0);
  assert.equal(autoPublishToColumn(autoPublishFromColumn(-1)), -1);
  assert.equal(autoPublishToColumn(autoPublishFromColumn(0)), 0);
  assert.equal(autoPublishToColumn(autoPublishFromColumn(1)), 1);
});

test('blogSchedule: store валидирует вход и атомарно заменяет расписание', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const store = new BlogScheduleStore(path.join(dir, 'schedule.sqlite'));
  try {
    assert.throws(
      () => store.replaceForBlog(1, [{ dayOfWeek: 7, timeLocal: '10:00' }]),
      /dayOfWeek/,
    );
    assert.throws(
      () => store.replaceForBlog(1, [{ dayOfWeek: 6, timeLocal: '9:00' }]),
      /timeLocal/,
    );
    assert.throws(
      () => store.replaceForBlog(1, [{ dayOfWeek: 6, timeLocal: '10:00', timezone: 'Mars/X' }]),
      /timezone/,
    );
    assert.throws(
      () => store.replaceForBlog(1, [{ dayOfWeek: 6, timeLocal: '10:00', variants: 4 }]),
      /variants/,
    );
    assert.throws(
      () =>
        store.replaceForBlog(1, [
          { dayOfWeek: 6, timeLocal: '10:00' },
          { dayOfWeek: 6, timeLocal: '10:00' },
        ]),
      /duplicate/,
    );

    const rows = store.replaceForBlog(1, [
      { dayOfWeek: 0, timeLocal: '10:00', topic: 'Вс' },
      { dayOfWeek: 6, timeLocal: '10:00', topic: 'Сб', variants: 2 },
    ]);
    assert.deepEqual(rows.map((r) => r.day_of_week), [0, 6]);
    assert.equal(rows[1].variants, 2);
    assert.equal(rows[1].timezone, 'Europe/Moscow');
    assert.equal(rows[1].auto_publish, -1, 'старые клиенты наследуют правило');
    assert.equal(store.list(2).length, 0);

    store.replaceForBlog(1, [{ dayOfWeek: 3, timeLocal: '12:00' }]);
    assert.deepEqual(store.list(1).map((r) => r.day_of_week), [3]);
  } finally {
    store.close();
    safeRm(dir);
  }
});

test('blogSchedule: one-off due — дата, окно и переход через полночь', () => {
  const oneOff: BlogOneOffRow = {
    id: 5,
    blog_id: 1,
    run_date_local: '2027-01-07',
    time_local: '09:00',
    timezone: 'Europe/Moscow',
    topic: 'Рождество',
    comment: '',
    variants: 1,
    auto_publish: 1,
    angle: null,
    enabled: 1,
    created_at: '',
    updated_at: '',
  };
  assert.equal(dueOneOffSlots([oneOff], new Date('2027-01-07T05:59:00Z')).length, 0, 'до слота');
  assert.equal(dueOneOffSlots([oneOff], new Date('2027-01-07T06:00:00Z')).length, 1, 'ровно в слот');
  assert.equal(dueOneOffSlots([oneOff], new Date('2027-01-07T08:59:00Z')).length, 1, '179 минут');
  assert.equal(dueOneOffSlots([oneOff], new Date('2027-01-07T09:00:00Z')).length, 0, '180 минут = поздно');
  assert.equal(
    dueOneOffSlots([{ ...oneOff, run_date_local: '2027-01-08' }], new Date('2027-01-07T06:00:00Z')).length,
    0,
    'чужая дата',
  );
  assert.equal(
    dueOneOffSlots([{ ...oneOff, enabled: 0 }], new Date('2027-01-07T06:00:00Z')).length,
    0,
  );

  const late: BlogOneOffRow = { ...oneOff, time_local: '23:30', run_date_local: '2027-01-07' };
  // 08 Jan 00:30 MSK = 07 Jan 21:30Z: слот вчерашней даты ещё в окне.
  const slots = dueOneOffSlots([late], new Date('2027-01-07T21:30:00Z'));
  assert.equal(slots.length, 1);
  assert.equal(slots[0].slotKey, 'oneoff:5');
  assert.equal(slots[0].localDate, '2027-01-07');
});

test('blogSchedule: missed one-off — окно, полночь и disabled', () => {
  const oneOff: BlogOneOffRow = {
    id: 5,
    blog_id: 1,
    run_date_local: '2027-01-07',
    time_local: '09:00',
    timezone: 'Europe/Moscow',
    topic: 'Рождество',
    comment: '',
    variants: 1,
    auto_publish: 1,
    angle: null,
    enabled: 1,
    created_at: '',
    updated_at: '',
  };
  assert.equal(missedOneOffSlots([oneOff], new Date('2027-01-07T05:59:00Z')).length, 0, 'до слота');
  assert.equal(
    missedOneOffSlots([oneOff], new Date('2027-01-07T06:00:00Z')).length,
    0,
    'ровно в слот — ещё due',
  );
  const [missed] = missedOneOffSlots([oneOff], new Date('2027-01-07T09:00:00Z'));
  assert.equal(missed?.slotKey, 'oneoff:5');
  assert.equal(missed?.localDate, '2027-01-07');

  const late = { ...oneOff, time_local: '23:30' };
  assert.equal(
    missedOneOffSlots([late], new Date('2027-01-07T23:29:00Z')).length,
    0,
    '02:29 MSK — ещё due',
  );
  assert.equal(
    missedOneOffSlots([late], new Date('2027-01-07T23:30:00Z')).length,
    1,
    '02:30 MSK — окно истекло',
  );
  assert.equal(
    missedOneOffSlots([{ ...oneOff, enabled: 0 }], new Date('2027-01-07T09:00:00Z')).length,
    0,
  );
});

test('blogSchedule: one-off store — валидация, дубль, claim и удаление', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const store = new BlogScheduleStore(path.join(dir, 'schedule.sqlite'));
  try {
    const now = new Date('2027-01-01T09:00:00Z'); // 12:00 MSK
    const row = store.createOneOff(
      1,
      { runDate: '2027-01-07', timeLocal: '10:00', topic: 'Рождество' },
      now,
    );
    assert.equal(row.auto_publish, 1, 'разовый пост по умолчанию публикуется');
    assert.equal(store.listOneOff(1).length, 1);

    assert.throws(
      () => store.createOneOff(1, { runDate: '2026-12-31', timeLocal: '10:00', topic: 'Прошлое' }, now),
      /past/,
    );
    assert.throws(
      () => store.createOneOff(1, { runDate: '2027-01-01', timeLocal: '08:00', topic: 'Сегодня' }, now),
      /past/,
      'сегодняшнее время старше окна',
    );
    assert.throws(
      () => store.createOneOff(1, { runDate: '2027-02-30', timeLocal: '10:00', topic: 'Дата' }, now),
      /runDate/,
    );
    assert.throws(
      () => store.createOneOff(1, { runDate: '2027-01-07', timeLocal: '10:00', topic: 'Дубль' }, now),
      /duplicate/,
    );

    const slot = {
      oneOff: row,
      blogId: 1,
      slotKey: `oneoff:${row.id}`,
      localDate: row.run_date_local,
    };
    const runId = store.claimOneOff(slot, now);
    assert.notEqual(runId, null);
    assert.equal(store.claimOneOff(slot, now), null, 'running не забирается повторно');
    store.finishOneOff(runId!, 'success', 42, 'ok', now);
    assert.equal(store.claimOneOff(slot, now), null, 'success не перезапускается');
    assert.equal(store.listOneOffRuns(5, 1)[0].post_id, 42);
    assert.throws(() => store.deleteOneOff(1, row.id), /already started/);

    // Неудачную попытку владелец может отменить: running/success защищены,
    // error — нет (иначе лимит праздников становится вечным).
    const failed = store.createOneOff(
      1,
      { runDate: '2027-01-08', timeLocal: '10:00', topic: 'Сбой' },
      now,
    );
    const failedRun = store.claimOneOff(
      { oneOff: failed, blogId: 1, slotKey: `oneoff:${failed.id}`, localDate: failed.run_date_local },
      now,
    );
    store.finishOneOff(failedRun!, 'error', null, 'boom', now);
    assert.equal(store.deleteOneOff(1, failed.id), true);
    assert.equal(store.listOneOff(1).length, 1);
  } finally {
    store.close();
    safeRm(dir);
  }
});

test('blogSchedule: лимит one-off считает только будущие необработанные', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const store = new BlogScheduleStore(path.join(dir, 'schedule.sqlite'));
  try {
    const now = new Date('2027-01-01T09:00:00Z'); // 12:00 MSK
    for (let day = 2; day <= 15; day++) {
      store.createOneOff(
        1,
        {
          runDate: `2027-01-${String(day).padStart(2, '0')}`,
          timeLocal: '10:00',
          topic: `Праздник ${day}`,
        },
        now,
      );
    }
    assert.throws(
      () => store.createOneOff(1, { runDate: '2027-01-16', timeLocal: '10:00', topic: 'Лишний' }, now),
      /too many/,
    );

    // Один пост завершился — он больше не занимает слот лимита.
    const first = store.listOneOff(1)[0];
    const runId = store.claimOneOff(
      { oneOff: first, blogId: 1, slotKey: `oneoff:${first.id}`, localDate: first.run_date_local },
      now,
    );
    store.finishOneOff(runId!, 'success', 1, 'ok', now);
    const extra = store.createOneOff(
      1,
      { runDate: '2027-01-16', timeLocal: '10:00', topic: 'Лимит отпущен' },
      now,
    );
    assert.equal(extra.topic, 'Лимит отпущен');
  } finally {
    store.close();
    safeRm(dir);
  }
});

test('blogSchedule: autoPublish слота сохраняется при полной замене и сбрасывается явно', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const store = new BlogScheduleStore(path.join(dir, 'schedule.sqlite'));
  try {
    store.replaceForBlog(1, [
      { dayOfWeek: 6, timeLocal: '10:00', autoPublish: true },
      { dayOfWeek: 0, timeLocal: '10:00', autoPublish: false },
    ]);

    // Старый клиент (Android/web) присылает PUT без поля: настройка не теряется.
    const kept = store.replaceForBlog(1, [
      { dayOfWeek: 6, timeLocal: '10:00', topic: 'Сб' },
      { dayOfWeek: 0, timeLocal: '10:00', topic: 'Вс' },
    ]);
    assert.equal(kept.find((r) => r.day_of_week === 6)?.auto_publish, 1);
    assert.equal(kept.find((r) => r.day_of_week === 0)?.auto_publish, 0);

    // Явный null = наследовать правило, а не сохранить прежний выбор.
    const inherited = store.replaceForBlog(1, [
      { dayOfWeek: 6, timeLocal: '10:00', autoPublish: null },
    ]);
    assert.equal(inherited[0].auto_publish, -1);
    assert.equal(inherited[0].auto_publish, AUTO_PUBLISH_INHERIT);
    assert.equal(autoPublishFromColumn(inherited[0].auto_publish), null);
  } finally {
    store.close();
    safeRm(dir);
  }
});

test('blogSchedule: listRuns(limit, blogId) — per-blog история не вытесняется шумным соседом', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const store = new BlogScheduleStore(path.join(dir, 'schedule.sqlite'));
  try {
    const now = new Date('2026-10-24T07:00:00Z');
    const [quiet] = store.replaceForBlog(1, [{ dayOfWeek: 6, timeLocal: '10:00' }]);
    const quietRun = store.claim(slotOf(quiet), now);
    assert.notEqual(quietRun, null);
    store.finish(quietRun!, 'success', 7, 'ok', now);

    // Шумный сосед: три прогона другого блога перекрывают глобальный хвост.
    const noisy = store.replaceForBlog(2, [
      { dayOfWeek: 1, timeLocal: '10:00' },
      { dayOfWeek: 2, timeLocal: '10:00' },
      { dayOfWeek: 3, timeLocal: '10:00' },
    ]);
    // У каждого дня своя дата occurrence: natural key — blog:date:time.
    const noisyDates = ['2026-10-26', '2026-10-27', '2026-10-28'];
    for (const [i, s] of noisy.entries()) {
      const run = store.claim(slotOf(s, noisyDates[i]), now);
      assert.notEqual(run, null);
      store.finish(run!, 'success', null, 'ok', now);
    }

    // Глобальный top-2 видит только соседа — история тихого блога вытеснена.
    assert.equal(store.listRuns(2).every((r) => r.blog_id === 2), true);
    // Per-blog (SQL WHERE) видит историю тихого блога.
    const mine = store.listRuns(10, 1);
    assert.equal(mine.length, 1);
    assert.equal(mine[0].post_id, 7);
    // Старая форма без blogId не изменилась (глобальный хвост).
    assert.equal(store.listRuns().length, 4);
  } finally {
    store.close();
    safeRm(dir);
  }
});

test('blogSchedule: claim идемпотентен, error ретраится с backoff 5/15 минут', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const store = new BlogScheduleStore(path.join(dir, 'schedule.sqlite'));
  try {
    const [s] = store.replaceForBlog(1, [{ dayOfWeek: 6, timeLocal: '10:00' }]);
    const slot = slotOf(s);
    const now = new Date('2026-10-24T07:00:00Z');

    const first = store.claim(slot, now);
    assert.notEqual(first, null);
    assert.equal(store.claim(slot, now), null, 'running не забирается повторно');
    store.finish(first!, 'success', 42, 'ok', now);
    assert.equal(store.claim(slot, now), null, 'success не перезапускается');
    assert.equal(store.listRuns()[0].post_id, 42);

    const failing = slotOf(s, '2026-10-31');
    let at = now;
    let runId = store.claim(failing, at);
    assert.notEqual(runId, null, 'attempt 1 allowed');
    store.finish(runId!, 'error', null, 'boom', at);

    assert.equal(
      store.claim(failing, new Date(at.getTime() + 5 * 60_000 - 1)),
      null,
      'до 5 минут повтор запрещён',
    );
    at = new Date(at.getTime() + 5 * 60_000);
    runId = store.claim(failing, at);
    assert.notEqual(runId, null, 'attempt 2 через 5 минут');
    assert.equal(store.getRun(runId!)?.attempts, 2);
    store.finish(runId!, 'error', null, 'boom', at);

    assert.equal(
      store.claim(failing, new Date(at.getTime() + 15 * 60_000 - 1)),
      null,
      'до 15 минут повтор запрещён',
    );
    at = new Date(at.getTime() + 15 * 60_000);
    runId = store.claim(failing, at);
    assert.notEqual(runId, null, 'attempt 3 через 15 минут');
    assert.equal(store.getRun(runId!)?.attempts, 3);
    store.finish(runId!, 'error', null, 'boom', at);

    assert.equal(
      store.claim(failing, new Date(at.getTime() + 60 * 60_000)),
      null,
      'после MAX_ATTEMPTS слот закрыт',
    );
    const runs = store.listRuns();
    assert.equal(runs.length, 2, 'success-слот + один переиспользуемый error-слот');
    assert.equal(runs[0].attempts, MAX_ATTEMPTS);
    assert.equal(runs[0].status, 'error');
  } finally {
    store.close();
    safeRm(dir);
  }
});

test('blogSchedule: claim идемпотентен, error ретраится не больше MAX_ATTEMPTS', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const store = new BlogScheduleStore(path.join(dir, 'schedule.sqlite'));
  try {
    const [s] = store.replaceForBlog(1, [{ dayOfWeek: 6, timeLocal: '10:00' }]);
    const now = new Date('2026-10-24T07:00:00Z');
    const failing = slotOf(s, '2026-10-31');
    let at = now;
    let runId = store.claim(failing, at);
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      assert.notEqual(runId, null, `attempt ${attempt} allowed`);
      store.finish(runId!, 'error', null, 'boom', at);
      const delay = retryDelayMinutes(attempt);
      if (delay !== null) at = new Date(at.getTime() + delay * 60_000);
      runId = store.claim(failing, at);
    }
    assert.equal(runId, null, 'после MAX_ATTEMPTS слот закрыт');
    assert.equal(store.listRuns().length, 1, 'один переиспользуемый error-слот');
    assert.equal(store.listRuns()[0].attempts, MAX_ATTEMPTS);
    assert.equal(store.listRuns()[0].status, 'error');
  } finally {
    store.close();
    safeRm(dir);
  }
});

test('blogSchedule: зависший running перезапускается только после аренды', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const store = new BlogScheduleStore(path.join(dir, 'schedule.sqlite'));
  try {
    const now = new Date('2026-10-24T07:00:00Z');
    const [s] = store.replaceForBlog(1, [{ dayOfWeek: 6, timeLocal: '10:00' }]);
    const slot = slotOf(s);
    const first = store.claim(slot, now);
    assert.notEqual(first, null);
    assert.equal(store.claim(slot, now), null, 'свежий running не трогаем');

    const firstStarted = store.getRun(first!)?.started_at ?? null;
    const staleAt = new Date(now.getTime() + (LEASE_MINUTES + 1) * 60_000);
    const reclaimed = store.claim(slot, staleAt);
    assert.equal(reclaimed, first, 'тот же run переиспользован');
    assert.equal(store.getRun(first!)?.attempts, 2);
    const secondStarted = store.getRun(reclaimed!)?.started_at ?? null;
    assert.equal(
      store.finish(reclaimed!, 'success', 1, 'stale worker', staleAt, firstStarted),
      false,
      'старый воркер не перезаписывает новую попытку',
    );
    assert.equal(
      store.finish(reclaimed!, 'success', 77, 'recovered', staleAt, secondStarted),
      true,
    );
    assert.equal(store.claim(slot, staleAt), null);
  } finally {
    store.close();
    safeRm(dir);
  }
});

test('blogSchedule: зависший one-off running перезапускается после аренды', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const store = new BlogScheduleStore(path.join(dir, 'schedule.sqlite'));
  try {
    const now = new Date('2027-01-01T09:00:00Z');
    const row = store.createOneOff(
      1,
      { runDate: '2027-01-07', timeLocal: '10:00', topic: 'Рождество' },
      now,
    );
    const slot = {
      oneOff: row,
      blogId: 1,
      slotKey: `oneoff:${row.id}`,
      localDate: row.run_date_local,
    };
    const first = store.claimOneOff(slot, now);
    assert.notEqual(first, null);
    assert.equal(store.claimOneOff(slot, now), null, 'свежий running не трогаем');

    const staleAt = new Date(now.getTime() + (LEASE_MINUTES + 1) * 60_000);
    const reclaimed = store.claimOneOff(slot, staleAt);
    assert.equal(reclaimed, first, 'тот же run переиспользован');
    store.finishOneOff(reclaimed!, 'success', 88, 'recovered', staleAt);
    assert.equal(store.claimOneOff(slot, staleAt), null);
  } finally {
    store.close();
    safeRm(dir);
  }
});

test('blogSchedule: stale running на последней попытке закрывается error, не залипает', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const store = new BlogScheduleStore(path.join(dir, 'schedule.sqlite'));
  try {
    const now = new Date('2026-10-24T07:00:00Z');
    const [s] = store.replaceForBlog(1, [{ dayOfWeek: 6, timeLocal: '10:00' }]);
    const slot = slotOf(s);
    let at = now;
    for (let attempt = 1; attempt < MAX_ATTEMPTS; attempt++) {
      const runId = store.claim(slot, at);
      assert.notEqual(runId, null);
      store.finish(runId!, 'error', null, 'boom', at);
      const delay = retryDelayMinutes(attempt);
      assert.notEqual(delay, null);
      at = new Date(at.getTime() + delay! * 60_000);
    }
    const last = store.claim(slot, at);
    assert.notEqual(last, null, 'последняя попытка занята');
    const staleAt = new Date(at.getTime() + (LEASE_MINUTES + 1) * 60_000);
    assert.equal(store.claim(slot, staleAt), null);
    const row = store.getRun(last!);
    assert.equal(row?.status, 'error');
    assert.match(row?.message ?? '', /stale running/);
  } finally {
    store.close();
    safeRm(dir);
  }
});

test('blogSchedule: recordMissed идемпотентен и переживает смену schedule.id', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const file = path.join(dir, 'schedule.sqlite');
  const store = new BlogScheduleStore(file);
  try {
    const [sat] = store.replaceForBlog(1, [{ dayOfWeek: 6, timeLocal: '10:00' }]);
    const satRun = store.claim(slotOf(sat), new Date('2026-10-24T07:00:00Z'));
    assert.notEqual(satRun, null);
    store.finish(satRun!, 'success', 42, 'ok', new Date('2026-10-24T07:00:01Z'));

    // PUT пересоздаёт слот: id меняется, success-run остаётся со старым ключом.
    store.replaceForBlog(1, [
      { dayOfWeek: 6, timeLocal: '10:00' },
      { dayOfWeek: 0, timeLocal: '10:00' },
    ]);
    ageSchedules(file);

    const at = new Date('2026-10-25T10:00:00Z'); // Sun 13:00 MSK: оба окна истекли
    assert.deepEqual(
      store.recordMissed(at),
      { weeklyInserted: 1, oneOffInserted: 0 },
      'success субботы не стал missed после смены id',
    );
    assert.deepEqual(store.recordMissed(at), { weeklyInserted: 0, oneOffInserted: 0 });

    const missed = store.listRuns(10, 1).find((r) => r.status === 'missed');
    assert.ok(missed);
    assert.equal(missed?.schedule_id, store.list(1).find((r) => r.day_of_week === 0)?.id);
    assert.equal(missed?.attempts, 0);
    assert.equal(missed?.post_id, null);
    assert.equal(missed?.started_at, at.toISOString());
    assert.equal(missed?.finished_at, at.toISOString());
    assert.match(missed?.message ?? '', /пропущен/);
    assert.match(missed?.message ?? '', /Europe\/Moscow/);
  } finally {
    store.close();
    safeRm(dir);
  }
});

test('blogSchedule: recordMissed не трогает running/error и уважает created_at', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const file = path.join(dir, 'schedule.sqlite');
  const store = new BlogScheduleStore(file);
  try {
    const [s] = store.replaceForBlog(1, [{ dayOfWeek: 6, timeLocal: '10:00' }]);
    ageSchedules(file);
    const slot = slotOf(s);
    const running = store.claim(slot, new Date('2026-10-24T07:00:00Z'));
    assert.notEqual(running, null);

    // Свежий running в конце окна не превращается в missed.
    assert.deepEqual(
      store.recordMissed(new Date('2026-10-24T10:00:00Z')),
      { weeklyInserted: 0, oneOffInserted: 0 },
    );
    assert.equal(store.getRun(running!)?.status, 'running');

    store.finish(running!, 'error', null, 'boom', new Date('2026-10-24T10:00:00Z'));
    // Error уже есть — missed поверх него не пишется.
    assert.deepEqual(
      store.recordMissed(new Date('2026-10-24T13:00:00Z')),
      { weeklyInserted: 0, oneOffInserted: 0 },
    );

    // Слот, созданный позже occurrence, не считается пропущенным.
    setCreatedAt(file, '2026-12-04 12:00:00');
    assert.deepEqual(
      store.recordMissed(new Date('2026-10-31T10:00:00Z')),
      { weeklyInserted: 0, oneOffInserted: 0 },
    );
  } finally {
    store.close();
    safeRm(dir);
  }
});

test('blogSchedule: recordMissed создаёт missed для one-off и не дублирует', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const file = path.join(dir, 'schedule.sqlite');
  const store = new BlogScheduleStore(file);
  try {
    const oneOff = store.createOneOff(
      1,
      { runDate: '2027-01-07', timeLocal: '09:00', topic: 'Рождество' },
      new Date('2027-01-01T09:00:00Z'),
    );
    ageSchedules(file);
    const at = new Date('2027-01-07T09:00:00Z'); // 12:00 MSK, окно истекло

    assert.deepEqual(store.recordMissed(at), { weeklyInserted: 0, oneOffInserted: 1 });
    assert.deepEqual(store.recordMissed(at), { weeklyInserted: 0, oneOffInserted: 0 });

    const run = store.listOneOffRuns(5, 1)[0];
    assert.equal(run.status, 'missed');
    assert.equal(run.attempts, 0);
    assert.equal(run.post_id, null);
    assert.match(run.message, /пропущен/);
    assert.equal(store.deleteOneOff(1, oneOff.id), true, 'missed one-off можно отменить');
  } finally {
    store.close();
    safeRm(dir);
  }
});

test('blogSchedule: releaseStaleRuns закрывает зависшие weekly и one-off после аренды', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const file = path.join(dir, 'schedule.sqlite');
  const store = new BlogScheduleStore(file);
  try {
    const [s] = store.replaceForBlog(1, [{ dayOfWeek: 6, timeLocal: '10:00' }]);
    const weekly = store.claim(slotOf(s), new Date('2026-10-24T07:00:00Z'));
    assert.notEqual(weekly, null);

    const oneOff = store.createOneOff(
      1,
      { runDate: '2026-10-24', timeLocal: '11:00', topic: 'Праздник' },
      new Date('2026-10-01T09:00:00Z'),
    );
    const oneOffRun = store.claimOneOff(
      { oneOff, blogId: 1, slotKey: `oneoff:${oneOff.id}`, localDate: oneOff.run_date_local },
      new Date('2026-10-24T07:00:00Z'),
    );
    assert.notEqual(oneOffRun, null);

    assert.equal(store.releaseStaleRuns(new Date('2026-10-24T07:14:00Z')), 0, 'свежие аренды не трогаем');
    assert.equal(store.releaseStaleRuns(new Date('2026-10-24T08:16:00Z')), 2);
    assert.equal(store.getRun(weekly!)?.status, 'error');
    assert.equal(store.getOneOffRun(oneOffRun!)?.status, 'error');
    assert.match(store.getRun(weekly!)?.message ?? '', /аренда/);
  } finally {
    store.close();
    safeRm(dir);
  }
});

test('blogSchedule: два store-инстанса не дублируют missed', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const file = path.join(dir, 'schedule.sqlite');
  const first = new BlogScheduleStore(file);
  const second = new BlogScheduleStore(file);
  try {
    first.replaceForBlog(1, [{ dayOfWeek: 6, timeLocal: '10:00' }]);
    ageSchedules(file);
    const at = new Date('2026-10-24T10:00:00Z');
    assert.deepEqual(first.recordMissed(at), { weeklyInserted: 1, oneOffInserted: 0 });
    assert.deepEqual(second.recordMissed(at), { weeklyInserted: 0, oneOffInserted: 0 });
    assert.equal(first.listRuns(5, 1).length, 1);
  } finally {
    first.close();
    second.close();
    safeRm(dir);
  }
});

test('blogSchedule: resetMissedTracking подавляет missed за паузу', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const file = path.join(dir, 'schedule.sqlite');
  const store = new BlogScheduleStore(file);
  try {
    store.replaceForBlog(1, [{ dayOfWeek: 6, timeLocal: '10:00' }]);
    ageSchedules(file);
    store.resetMissedTracking(1, new Date('2026-10-24T09:00:00Z')); // 12:00 MSK
    assert.deepEqual(
      store.recordMissed(new Date('2026-10-24T10:00:00Z')),
      { weeklyInserted: 0, oneOffInserted: 0 },
      'слот до watermark не считается пропущенным',
    );

    store.resetMissedTracking(1, new Date('2026-10-24T06:00:00Z')); // 09:00 MSK
    assert.deepEqual(
      store.recordMissed(new Date('2026-10-24T10:00:00Z')),
      { weeklyInserted: 1, oneOffInserted: 0 },
      'watermark до слота снова разрешает missed',
    );
  } finally {
    store.close();
    safeRm(dir);
  }
});

test('blogSchedule: created_at в день слота — до слота missed есть, после — нет', () => {
  const runFor = (createdAt: string): number => {
    const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
    const file = path.join(dir, 'schedule.sqlite');
    const store = new BlogScheduleStore(file);
    try {
      store.replaceForBlog(1, [{ dayOfWeek: 6, timeLocal: '10:00' }]);
      setCreatedAt(file, createdAt);
      return store.recordMissed(new Date('2026-10-24T10:00:00Z')).weeklyInserted;
    } finally {
      store.close();
      safeRm(dir);
    }
  };
  assert.equal(runFor('2026-10-24 06:00:00'), 1, 'created 09:00 MSK — слот 10:00 уже был');
  assert.equal(runFor('2026-10-24 09:00:00'), 0, 'created 12:00 MSK — слота 10:00 ещё не было');
});

test('blogSchedule: created_at в день one-off — до слота missed есть, после — нет', () => {
  const runFor = (createdAt: string): number => {
    const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
    const file = path.join(dir, 'schedule.sqlite');
    const store = new BlogScheduleStore(file);
    try {
      store.replaceForBlog(1, []);
      store.createOneOff(
        1,
        { runDate: '2026-10-24', timeLocal: '10:00', topic: 'Праздник' },
        new Date('2026-10-24T09:00:00Z'), // 12:00 MSK, ещё в окне
      );
      setCreatedAt(file, createdAt);
      return store.recordMissed(new Date('2026-10-24T10:00:00Z')).oneOffInserted;
    } finally {
      store.close();
      safeRm(dir);
    }
  };
  assert.equal(runFor('2026-10-24 06:00:00'), 1, 'created 09:00 MSK — one-off 10:00 уже был');
  assert.equal(runFor('2026-10-24 09:00:00'), 0, 'created 12:00 MSK — one-off 10:00 ещё не было');
});

test('blogSchedule: missed в DST fall-back не дублируется', () => {
  const s = row({ timezone: 'Europe/Berlin', day_of_week: 0, time_local: '02:30' });
  assert.equal(
    missedScheduleSlots([s], new Date('2026-10-25T04:29:00Z'), 180, 48).length,
    0,
    '05:29 CET — ещё due',
  );
  const slots = missedScheduleSlots([s], new Date('2026-10-25T04:30:00Z'), 180, 48);
  assert.equal(slots.length, 1, '05:30 CET — ровно один missed');
  assert.equal(slots[0]?.localDate, '2026-10-25');
});

test('blogSchedule: расписание переживает переоткрытие файла', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const file = path.join(dir, 'schedule.sqlite');
  const first = new BlogScheduleStore(file);
  first.replaceForBlog(3, [{ dayOfWeek: 0, timeLocal: '09:15', topic: 'Утро' }]);
  first.close();

  const second = new BlogScheduleStore(file);
  try {
    const rows = second.list(3);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].time_local, '09:15');
    assert.equal(rows[0].topic, 'Утро');
  } finally {
    second.close();
    safeRm(dir);
  }
});

test('blogSchedule: replaceForBlog сохраняет id/created_at/angle и удаляет только убранные', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const file = path.join(dir, 'schedule.sqlite');
  const store = new BlogScheduleStore(file);
  try {
    const [first] = store.replaceForBlog(1, [
      { dayOfWeek: 6, timeLocal: '10:00', topic: 'A', angle: 'short' },
    ]);
    ageSchedules(file); // created_at заведомо старый: проверяем сохранение, не совпадение секунд
    const [edited] = store.replaceForBlog(1, [
      { dayOfWeek: 6, timeLocal: '10:00', topic: 'B' },
    ]);
    assert.equal(edited.id, first.id, 'id стабилен для того же day/time');
    assert.equal(edited.created_at, '2026-10-01 10:00:00', 'created_at пережил правку');
    assert.equal(edited.angle, 'short', 'angle без поля сохраняется');

    const [reset] = store.replaceForBlog(1, [
      { dayOfWeek: 6, timeLocal: '10:00', topic: 'B', angle: null },
    ]);
    assert.equal(reset.id, first.id);
    assert.equal(reset.angle, null, 'явный null сбрасывает угол');

    const rows = store.replaceForBlog(1, [
      { dayOfWeek: 6, timeLocal: '10:00' },
      { dayOfWeek: 0, timeLocal: '11:00' },
    ]);
    const sat = rows.find((s) => s.day_of_week === 6);
    const sun = rows.find((s) => s.day_of_week === 0);
    assert.equal(sat?.id, first.id, 'старый слот не пересоздан');
    assert.ok(sun && sun.id > first.id, 'новый слот получил новый id');

    assert.throws(
      () => store.replaceForBlog(1, [{ dayOfWeek: 6, timeLocal: '10:00', angle: 'sarcastic' }]),
      /invalid angle/,
    );
  } finally {
    store.close();
    safeRm(dir);
  }
});

test('blogSchedule: claim после PUT и удаления-добавления не публикует слот повторно', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const store = new BlogScheduleStore(path.join(dir, 'schedule.sqlite'));
  try {
    const now = new Date('2026-10-24T07:00:00Z');
    const [first] = store.replaceForBlog(1, [{ dayOfWeek: 6, timeLocal: '10:00' }]);
    const runId = store.claim(slotOf(first), now);
    assert.notEqual(runId, null);
    store.finish(runId!, 'success', 5, 'ok', now);

    // PUT темы/угла: id стабилен, слот уже вышел.
    const [edited] = store.replaceForBlog(1, [
      { dayOfWeek: 6, timeLocal: '10:00', topic: 'Новая тема', angle: 'short' },
    ]);
    assert.equal(edited.id, first.id);
    assert.equal(store.claim(slotOf(edited), new Date('2026-10-24T07:30:00Z')), null);

    // Удалили и добавили заново: id новый, но occurrence тот же — natural key.
    store.replaceForBlog(1, []);
    const [readded] = store.replaceForBlog(1, [{ dayOfWeek: 6, timeLocal: '10:00' }]);
    assert.notEqual(readded.id, first.id);
    assert.equal(store.claim(slotOf(readded), new Date('2026-10-24T08:00:00Z')), null);
  } finally {
    store.close();
    safeRm(dir);
  }
});

test('blogSchedule: старый slot_key с другим schedule.id находится natural key', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const store = new BlogScheduleStore(path.join(dir, 'schedule.sqlite'));
  try {
    const [slot] = store.replaceForBlog(1, [{ dayOfWeek: 6, timeLocal: '10:00' }]);
    const now = new Date('2026-10-24T07:00:00Z');
    const runId = store.claim(slotOf(slot), now);
    store.finish(runId!, 'success', 7, 'ok', now);

    const legacySlot: ScheduleSlot = {
      ...slotOf(slot),
      schedule: { ...slot, id: 999 },
      slotKey: '1:999:2026-10-24:10:00',
    };
    assert.equal(store.claim(legacySlot, new Date('2026-10-24T07:10:00Z')), null);
  } finally {
    store.close();
    safeRm(dir);
  }
});

test('blogSchedule: два store-инстанса одновременно claim — ровно один запуск', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const file = path.join(dir, 'schedule.sqlite');
  const first = new BlogScheduleStore(file);
  const second = new BlogScheduleStore(file);
  try {
    const [slot] = first.replaceForBlog(1, [{ dayOfWeek: 6, timeLocal: '10:00' }]);
    const now = new Date('2026-10-24T07:00:00Z');
    const a = first.claim(slotOf(slot), now);
    const b = second.claim(slotOf(slot), now);
    assert.notEqual(a, null);
    assert.equal(b, null, 'второй процесс не забирает тот же occurrence');
  } finally {
    first.close();
    second.close();
    safeRm(dir);
  }
});

test('blogSchedule: pause boundary подавляет due прошлого, но не будущего', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const file = path.join(dir, 'schedule.sqlite');
  const store = new BlogScheduleStore(file);
  try {
    store.replaceForBlog(1, [{ dayOfWeek: 6, timeLocal: '10:00' }]);
    store.markPauseBoundary(1, new Date('2026-10-24T07:05:00Z')); // unarchive 10:05 MSK
    // Изолируем pause-guard от due-guard создания: слот существует с октября.
    setCreatedAt(file, '2026-10-01 10:00:00');
    assert.equal(store.due(new Date('2026-10-24T07:06:00Z')).length, 0, 'past occurrence не догоняем');
    assert.equal(store.due(new Date('2026-10-31T07:00:00Z')).length, 1, 'будущий слот работает');
  } finally {
    store.close();
    safeRm(dir);
  }
});

test('blogSchedule: one-off после pause boundary разрешён, старый подавлен', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const store = new BlogScheduleStore(path.join(dir, 'schedule.sqlite'));
  try {
    const before = new Date('2026-10-24T06:00:00Z'); // 09:00 MSK
    store.createOneOff(1, {
      runDate: '2026-10-24',
      timeLocal: '09:00',
      timezone: 'Europe/Moscow',
      topic: 'Старый праздник',
    }, before);
    store.markPauseBoundary(1, new Date('2026-10-24T07:30:00Z')); // 10:30 MSK

    assert.equal(store.dueOneOff(new Date('2026-10-24T07:31:00Z')).length, 0, 'старый не догоняем');

    store.createOneOff(1, {
      runDate: '2026-10-24',
      timeLocal: '10:00',
      timezone: 'Europe/Moscow',
      topic: 'Новый праздник',
    }, new Date('2026-10-24T07:31:00Z'));
    const due = store.dueOneOff(new Date('2026-10-24T07:32:00Z'));
    assert.equal(due.length, 1, 'созданный после возврата one-off разрешён');
    assert.equal(due[0].oneOff.topic, 'Новый праздник');
  } finally {
    store.close();
    safeRm(dir);
  }
});

test('blogSchedule: pruneRuns чистит только старое завершённое и валидирует срок', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const store = new BlogScheduleStore(path.join(dir, 'schedule.sqlite'));
  try {
    const now = new Date('2026-10-24T07:00:00Z');
    const [slot] = store.replaceForBlog(1, [{ dayOfWeek: 6, timeLocal: '10:00' }]);
    const weekly = store.claim(slotOf(slot), now);
    store.finish(weekly!, 'success', 1, 'ok', now);

    const oneOff = store.createOneOff(1, {
      runDate: '2026-10-25',
      timeLocal: '09:00',
      timezone: 'Europe/Moscow',
      topic: 'Праздник',
    }, new Date('2026-10-24T07:00:00Z'));
    const oneOffRun = store.claimOneOff({
      oneOff,
      blogId: 1,
      slotKey: `oneoff:${oneOff.id}`,
      localDate: '2026-10-25',
    }, now);
    store.finishOneOff(oneOffRun!, 'error', null, 'fail', now);

    assert.throws(() => store.pruneRuns(now, 7), /keepDays/);
    const pruned = store.pruneRuns(new Date(now.getTime() + 91 * 86_400_000), 90);
    assert.deepEqual(pruned, { weekly: 1, oneOff: 1 });
    assert.equal(store.listRuns(10).length, 0, 'старые завершённые удалены');
  } finally {
    store.close();
    safeRm(dir);
  }
});

test('blogSchedule: due не догоняет occurrence, начавшийся до создания слота', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const file = path.join(dir, 'schedule.sqlite');
  const store = new BlogScheduleStore(file);
  try {
    store.replaceForBlog(1, [{ dayOfWeek: 6, timeLocal: '10:00' }]);
    ageSchedules(file);
    // Пользователь переносит слот на 09:00 в 10:30 MSK.
    store.replaceForBlog(1, [{ dayOfWeek: 6, timeLocal: '09:00' }]);
    setCreatedAt(file, '2026-10-24 07:30:00'); // created_at 10:30 MSK
    assert.equal(store.due(new Date('2026-10-24T07:31:00Z')).length, 0);
    // Следующая суббота — уже после создания, слот работает.
    assert.equal(store.due(new Date('2026-10-31T06:00:00Z')).length, 1);
  } finally {
    store.close();
    safeRm(dir);
  }
});

test('blogSchedule: claim перечитывает pause boundary после due-snapshot', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const file = path.join(dir, 'schedule.sqlite');
  const store = new BlogScheduleStore(file);
  try {
    const [oldSlot] = store.replaceForBlog(1, [{ dayOfWeek: 6, timeLocal: '10:00' }]);
    ageSchedules(file);
    const snapshot = store.due(new Date('2026-10-24T07:02:00Z'));
    assert.equal(snapshot.length, 1);

    // Пока слот ждал claim, блог вернули из архива.
    store.markPauseBoundary(1, new Date('2026-10-24T07:05:00Z'));
    assert.equal(store.claim(snapshot[0], new Date('2026-10-24T07:06:00Z')), null);

    // Слот, созданный после boundary (id > max), разрешён.
    store.replaceForBlog(1, []);
    const [fresh] = store.replaceForBlog(1, [{ dayOfWeek: 6, timeLocal: '10:00' }]);
    assert.ok(fresh.id > oldSlot.id);
    assert.notEqual(store.claim(slotOf(fresh), new Date('2026-10-24T07:07:00Z')), null);
  } finally {
    store.close();
    safeRm(dir);
  }
});

test('blogSchedule: claimOneOff перечитывает pause boundary после due-snapshot', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const store = new BlogScheduleStore(path.join(dir, 'schedule.sqlite'));
  try {
    const old = store.createOneOff(1, {
      runDate: '2026-10-24',
      timeLocal: '09:00',
      timezone: 'Europe/Moscow',
      topic: 'Старый праздник',
    }, new Date('2026-10-24T06:00:00Z'));
    const snapshot = store.dueOneOff(new Date('2026-10-24T07:02:00Z'));
    assert.equal(snapshot.length, 1);

    store.markPauseBoundary(1, new Date('2026-10-24T07:05:00Z'));
    assert.equal(store.claimOneOff(snapshot[0], new Date('2026-10-24T07:06:00Z')), null);

    const fresh = store.createOneOff(1, {
      runDate: '2026-10-24',
      timeLocal: '10:00',
      timezone: 'Europe/Moscow',
      topic: 'Новый праздник',
    }, new Date('2026-10-24T07:07:00Z'));
    assert.ok(fresh.id > old.id);
    const freshSlot: OneOffSlot = {
      oneOff: fresh,
      blogId: 1,
      slotKey: `oneoff:${fresh.id}`,
      localDate: '2026-10-24',
    };
    assert.notEqual(store.claimOneOff(freshSlot, new Date('2026-10-24T07:08:00Z')), null);
  } finally {
    store.close();
    safeRm(dir);
  }
});

// --- Plan-01 §8: миграция, CRUD, preserve-by-slot, seed, operator ---

test('blogSchedule: миграция старой схемы — колонки добавлены, данные и runs целы (S8, AC3)', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const file = path.join(dir, 'schedule.sqlite');
  const old = new DatabaseSync(file);
  old.exec(OLD_SCHEMA);
  old
    .prepare(
      `INSERT INTO blog_schedules (blog_id, day_of_week, time_local, timezone, topic, variants, enabled)
       VALUES (1, 6, '10:00', 'Europe/Moscow', ?, 2, 1)`,
    )
    .run(LEGACY_TEMPLE_TOPICS.saturday);
  const scheduleId = Number(
    (old.prepare('SELECT id FROM blog_schedules').get() as { id: number }).id,
  );
  old
    .prepare(
      `INSERT INTO blog_schedule_runs
         (schedule_id, blog_id, slot_key, status, attempts, post_id, message, started_at, finished_at)
       VALUES (?, 1, ?, 'success', 1, 42, 'ok', '2026-10-24T07:00:00.000Z', '2026-10-24T07:01:00.000Z')`,
    )
    .run(scheduleId, `1:${scheduleId}:2026-10-24:10:00`);
  old.close();

  const store = new BlogScheduleStore(file);
  try {
    assert.equal(store.isNew, false);
    const check = new DatabaseSync(file);
    const cols = check.prepare('PRAGMA table_info(blog_schedules)').all() as Array<{ name: string }>;
    check.close();
    const names = cols.map((c) => c.name);
    for (const c of ['title', 'instructions', 'model', 'preset_key', 'auto_publish', 'angle']) {
      assert.ok(names.includes(c), `колонка ${c} добавлена`);
    }
    assert.equal(names.filter((n) => n === 'updated_at').length, 1, 'updated_at не дублируется');
    assert.equal(names.filter((n) => n === 'auto_publish').length, 1, 'auto_publish один');

    const migrated = store.getSchedule(1, scheduleId);
    assert.ok(migrated);
    assert.equal(migrated.topic, LEGACY_TEMPLE_TOPICS.saturday);
    assert.equal(migrated.variants, 2);
    assert.equal(migrated.enabled, 1);
    assert.equal(migrated.title, '', 'default пустой title');
    assert.equal(migrated.instructions, '');
    assert.equal(migrated.model, null);
    assert.equal(migrated.preset_key, null);
    assert.equal(migrated.auto_publish, -1, 'новые БД получают NOT NULL DEFAULT -1');
    assert.equal(migrated.angle, null);

    const runs = store.listRuns();
    assert.equal(runs.length, 1, 'runs не потеряны');
    assert.equal(runs[0].schedule_id, scheduleId, 'schedule_id сохранён');
    assert.equal(runs[0].post_id, 42);
    assert.equal(runs[0].status, 'success');
  } finally {
    store.close();
  }

  // Повторное открытие — миграция идемпотентна.
  const again = new BlogScheduleStore(file);
  try {
    assert.equal(again.isNew, false);
    assert.equal(again.list(1).length, 1);
    assert.equal(again.listRuns().length, 1);
  } finally {
    again.close();
    safeRm(dir);
  }
});

test('blogSchedule: миграция branch-shaped БД — NULL auto_publish нормализован в -1', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const file = path.join(dir, 'schedule.sqlite');
  const branch = new DatabaseSync(file);
  branch.exec(BRANCH_SCHEMA);
  branch
    .prepare(
      `INSERT INTO blog_schedules
         (blog_id, day_of_week, time_local, timezone, topic, variants, enabled,
          title, instructions, model, preset_key, auto_publish)
       VALUES (1, 6, '10:00', 'Europe/Moscow', 'Тема', 1, 1, 'Заголовок', 'Инструкции', NULL, NULL, NULL)`,
    )
    .run();
  branch.prepare(`INSERT INTO schedule_meta (key, value) VALUES ('temple_presets_version', '2')`).run();
  branch.close();

  const store = new BlogScheduleStore(file);
  try {
    assert.equal(store.isNew, false);
    const rows = store.list(1);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].title, 'Заголовок');
    assert.equal(rows[0].instructions, 'Инструкции');
    assert.equal(rows[0].auto_publish, -1, 'NULL → inherit после открытия');
    assert.equal(autoPublishFromColumn(rows[0].auto_publish), null);
    // Legacy-значение version=2 переехало в канон: seed не перезапишет ручные правки.
    assert.equal(store.getMeta('temple_presets_version'), '2');
  } finally {
    store.close();
  }

  const again = new BlogScheduleStore(file);
  try {
    assert.equal(again.list(1)[0].auto_publish, -1, 'нормализация идемпотентна');
  } finally {
    again.close();
    safeRm(dir);
  }
});

test('blogSchedule: meta backfill — schedule_meta → blog_schedule_meta без дропа (решение №2)', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const file = path.join(dir, 'schedule.sqlite');
  const first = new BlogScheduleStore(file);
  first.setMeta('canon_key', 'canon');
  first.close();

  const raw = new DatabaseSync(file);
  raw.prepare(`INSERT INTO schedule_meta (key, value) VALUES ('legacy_only', 'legacy')`).run();
  raw.prepare(`INSERT INTO schedule_meta (key, value) VALUES ('canon_key', 'old')`).run();
  raw.close();

  const store = new BlogScheduleStore(file);
  try {
    assert.equal(store.getMeta('legacy_only'), 'legacy', 'legacy-ключ забэкфиллен');
    assert.equal(store.getMeta('canon_key'), 'canon', 'канон важнее при конфликте');
  } finally {
    store.close();
  }

  // Legacy-таблица не дропнута и не перезаписана.
  const check = new DatabaseSync(file);
  try {
    const legacy = check
      .prepare(`SELECT value FROM schedule_meta WHERE key = 'canon_key'`)
      .get() as { value: string } | undefined;
    assert.equal(legacy?.value, 'old');
  } finally {
    check.close();
    safeRm(dir);
  }
});

test('blogSchedule: CRUD — стабильный id, updated_at обновляется, delete без каскада', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const file = path.join(dir, 'schedule.sqlite');
  const store = new BlogScheduleStore(file);
  try {
    const created = store.createSchedule(1, {
      dayOfWeek: 6,
      timeLocal: '10:00',
      title: 'Субботний пост',
      instructions: 'Текст инструкции',
      model: 'cloud:test-model',
      autoPublish: false,
      angle: 'short',
    });
    assert.ok(created.id > 0);
    assert.equal(created.title, 'Субботний пост');
    assert.equal(created.instructions, 'Текст инструкции');
    assert.equal(created.model, 'cloud:test-model');
    assert.equal(created.auto_publish, 0);
    assert.equal(autoPublishFromColumn(created.auto_publish), false);
    assert.equal(created.angle, 'short');
    assert.equal(created.preset_key, null, 'preset_key клиенту недоступен');

    assert.throws(
      () => store.createSchedule(1, { dayOfWeek: 6, timeLocal: '10:00' }),
      ScheduleConflictError,
      'дубль слота → typed conflict (409)',
    );

    // Backdate updated_at отдельным соединением (WAL), чтобы обновление было видно
    // детерминированно (datetime('now') — секундная точность).
    const raw = new DatabaseSync(file);
    raw
      .prepare("UPDATE blog_schedules SET updated_at = '2000-01-01 00:00:00' WHERE id = ?")
      .run(created.id);
    raw.close();

    const updated = store.updateSchedule(1, created.id, { title: 'Новый заголовок', autoPublish: null });
    assert.ok(updated);
    assert.equal(updated.id, created.id, 'id стабилен');
    assert.equal(updated.created_at, created.created_at, 'created_at сохранён');
    assert.equal(updated.title, 'Новый заголовок');
    assert.equal(updated.auto_publish, AUTO_PUBLISH_INHERIT, 'null → inherit (-1)');
    assert.equal(updated.instructions, 'Текст инструкции', 'absent — preserve');
    assert.equal(updated.model, 'cloud:test-model');
    assert.equal(updated.angle, 'short', 'absent angle — preserve');
    assert.notEqual(updated.updated_at, '2000-01-01 00:00:00', 'updated_at обновлён');

    const clearedAngle = store.updateSchedule(1, created.id, { angle: null });
    assert.equal(clearedAngle?.angle, null, 'явный null сбрасывает угол');

    // Смена слота на занятый → conflict.
    const sun = store.createSchedule(1, { dayOfWeek: 0, timeLocal: '10:00' });
    assert.throws(
      () => store.updateSchedule(1, created.id, { dayOfWeek: 0 }),
      ScheduleConflictError,
    );
    assert.equal(store.getSchedule(1, created.id)!.day_of_week, 6, 'строка не изменена');

    assert.equal(store.updateSchedule(1, 999, { title: 'x' }), null, 'missing → null (404)');
    assert.equal(store.getSchedule(1, 999), null);
    assert.equal(store.getSchedule(2, created.id), null, 'чужой blog_id не виден');

    // Delete без каскада: runs остаются историей.
    const now = new Date('2026-10-24T07:00:00Z');
    const runId = store.claim(slotOf(updated), now);
    assert.ok(runId);
    store.finish(runId, 'success', 7, 'ok', now);
    assert.equal(store.deleteSchedule(1, created.id), true);
    assert.equal(store.deleteSchedule(1, created.id), false, 'повторный delete → false');
    assert.equal(store.getSchedule(1, created.id), null);
    assert.equal(store.listRuns().length, 1, 'runs не удалены');
    assert.equal(store.listRuns()[0].schedule_id, created.id);
    assert.equal(store.deleteSchedule(1, sun.id), true);
  } finally {
    store.close();
    safeRm(dir);
  }
});

test('blogSchedule: лимиты — title 50, instructions 8000 без обрезки, model формат (AC2, AC16)', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const store = new BlogScheduleStore(path.join(dir, 'schedule.sqlite'));
  try {
    const t50 = 'а'.repeat(50);
    const ok = store.createSchedule(1, { dayOfWeek: 6, timeLocal: '10:00', title: t50 });
    assert.equal(ok.title, t50);
    const trimmed = store.createSchedule(1, { dayOfWeek: 0, timeLocal: '10:00', title: '  заголовок  ' });
    assert.equal(trimmed.title, 'заголовок', 'title trim');

    assert.throws(
      () => store.createSchedule(2, { dayOfWeek: 6, timeLocal: '10:00', title: 'а'.repeat(51) }),
      RangeError,
      'title >50 → RangeError',
    );
    assert.equal(store.list(2).length, 0, 'после RangeError строка не создана');

    const i8000 = 'и'.repeat(8000);
    const longOk = store.createSchedule(3, { dayOfWeek: 6, timeLocal: '10:00', instructions: i8000 });
    assert.equal(longOk.instructions.length, 8000);
    assert.throws(
      () => store.createSchedule(4, { dayOfWeek: 6, timeLocal: '10:00', instructions: 'и'.repeat(8001) }),
      RangeError,
      'instructions >8000 → RangeError без обрезки',
    );
    assert.equal(store.list(4).length, 0);
    assert.throws(
      () => store.updateSchedule(1, ok.id, { instructions: 'и'.repeat(8001) }),
      RangeError,
    );
    assert.equal(store.getSchedule(1, ok.id)!.instructions, '', 'строка не тронута');

    for (const model of ['cloud:gpt-4o', 'local:qwen2.5:7b']) {
      const r = store.createSchedule(5, { dayOfWeek: 6, timeLocal: '10:00', model });
      assert.equal(r.model, model);
      store.deleteSchedule(5, r.id);
    }
    const nullModel = store.createSchedule(5, { dayOfWeek: 6, timeLocal: '10:00', model: null });
    assert.equal(nullModel.model, null);
    for (const bad of ['gpt-4o', 'cloud:', 'local: ', 'cloud:a b', 'ollama:x']) {
      assert.throws(
        () => store.createSchedule(6, { dayOfWeek: 6, timeLocal: '10:00', model: bad }),
        RangeError,
        `model ${bad} → RangeError`,
      );
    }

    const ap = store.createSchedule(7, { dayOfWeek: 6, timeLocal: '10:00', autoPublish: true });
    assert.equal(ap.auto_publish, 1);
    const apNull = store.createSchedule(7, { dayOfWeek: 0, timeLocal: '10:00', autoPublish: null });
    assert.equal(apNull.auto_publish, AUTO_PUBLISH_INHERIT);
    const apAbsent = store.createSchedule(7, { dayOfWeek: 1, timeLocal: '10:00' });
    assert.equal(apAbsent.auto_publish, AUTO_PUBLISH_INHERIT, 'absent на create = inherit');

    assert.throws(
      () => store.createSchedule(8, { dayOfWeek: 6, timeLocal: '10:00', variants: 0 }),
      RangeError,
    );
    assert.throws(
      () => store.replaceForBlog(9, Array.from({ length: 15 }, (_, i) => ({ dayOfWeek: i % 7, timeLocal: `1${i % 4}:00` }))),
      RangeError,
      'лимит 14 слотов',
    );
  } finally {
    store.close();
    safeRm(dir);
  }
});

test('blogSchedule: PUT preserve-by-slot — tri-state, стабильные id, preset_key всегда preserve (AC5, AC14)', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const store = new BlogScheduleStore(path.join(dir, 'schedule.sqlite'));
  try {
    ensureTempleSchedulePresets(store, 1);
    const before = store.list(1);
    const satBefore = before.find((r) => r.day_of_week === 6)!;
    const sunBefore = before.find((r) => r.day_of_week === 0)!;

    // Android-подобное тело: новые поля опущены → preserve; auto_publish absent → preserve.
    const android = store.replaceForBlog(1, legacyEntries());
    const sat = android.find((r) => r.day_of_week === 6)!;
    assert.equal(sat.id, satBefore.id, 'id совпавшего слота не меняется');
    assert.equal(sat.created_at, satBefore.created_at);
    assert.equal(sat.title, satBefore.title);
    assert.equal(sat.instructions, satBefore.instructions);
    assert.equal(sat.model, satBefore.model);
    assert.equal(sat.preset_key, 'temple-saturday');
    assert.equal(sat.auto_publish, 0, 'absent auto_publish — preserve');
    assert.equal(sat.topic, LEGACY_TEMPLE_TOPICS.saturday);

    // Web-UI-подобное тело: null очищает (auto_publish → inherit), значение применяется;
    // preset_key read-only.
    const web = store.replaceForBlog(1, [
      { dayOfWeek: 6, timeLocal: '10:00', title: null, instructions: null, model: null, autoPublish: null },
      {
        dayOfWeek: 0,
        timeLocal: '10:00',
        title: 'Свой заголовок',
        instructions: 'Свои инструкции',
        model: 'local:test',
        autoPublish: true,
        angle: 'reflection',
      },
    ]);
    const sat2 = web.find((r) => r.day_of_week === 6)!;
    assert.equal(sat2.id, satBefore.id);
    assert.equal(sat2.title, '', 'null → clear');
    assert.equal(sat2.instructions, '');
    assert.equal(sat2.model, null);
    assert.equal(sat2.auto_publish, AUTO_PUBLISH_INHERIT, 'явный null → inherit (-1), не preserve');
    assert.equal(sat2.preset_key, 'temple-saturday', 'preset_key ВСЕГДА preserve');
    assert.equal(sat2.topic, '', 'старые поля absent → текущие дефолты');
    assert.equal(sat2.variants, 1);
    assert.equal(sat2.enabled, 1);
    assert.equal(sat2.timezone, 'Europe/Moscow');
    assert.equal(sat2.angle, null, 'absent angle — preserve (было null)');
    const sun2 = web.find((r) => r.day_of_week === 0)!;
    assert.equal(sun2.id, sunBefore.id);
    assert.equal(sun2.title, 'Свой заголовок');
    assert.equal(sun2.instructions, 'Свои инструкции');
    assert.equal(sun2.model, 'local:test');
    assert.equal(sun2.auto_publish, 1);
    assert.equal(sun2.angle, 'reflection');
    assert.equal(sun2.preset_key, 'temple-sunday');

    // Клиентские id/createdAt/updatedAt игнорируются; matching по слоту, не по индексу.
    // JSON.parse — имитация разобранного клиентского тела (граница, неизвестные ключи).
    const clientEntries = JSON.parse(
      '[{"dayOfWeek":3,"timeLocal":"12:00","id":999,"createdAt":"2000-01-01","updatedAt":"2000-01-01"}]',
    ) as BlogScheduleInput[];
    const replaced = store.replaceForBlog(1, clientEntries);
    assert.equal(replaced.length, 1, 'несовпавшие слоты удалены');
    assert.equal(replaced[0].day_of_week, 3);
    assert.notEqual(replaced[0].id, 999, 'клиентский id не используется');
    assert.equal(replaced[0].title, '', 'новый слот — дефолты');
    assert.equal(replaced[0].instructions, '');
    assert.equal(replaced[0].model, null);
    assert.equal(replaced[0].preset_key, null);
    assert.equal(replaced[0].auto_publish, AUTO_PUBLISH_INHERIT);
  } finally {
    store.close();
    safeRm(dir);
  }
});

test('blogSchedule: регрессия дубля — PUT внутри окна 180 мин не создаёт второй run (AC5, AC14)', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const file = path.join(dir, 'schedule.sqlite');
  const store = new BlogScheduleStore(file);
  try {
    const [s] = store.replaceForBlog(1, [{ dayOfWeek: 6, timeLocal: '10:00', topic: 'Сб' }]);
    ageSchedules(file);
    const now = new Date('2026-10-24T07:00:00Z'); // Sat 10:00 MSK
    const slot = slotOf(s);
    const runId = store.claim(slot, now);
    assert.ok(runId);
    store.finish(runId, 'success', 42, 'ok', now);

    // PUT с сохранением слота через 10 минут (внутри окна догона 180 мин).
    const later = new Date('2026-10-24T07:10:00Z');
    const rows = store.replaceForBlog(1, [
      { dayOfWeek: 6, timeLocal: '10:00', topic: 'Сб', variants: 1, enabled: true },
    ]);
    assert.equal(rows[0].id, s.id, 'id сохранён → slot_key прежний');
    const due = store.due(later);
    assert.equal(due.length, 1);
    assert.equal(due[0].slotKey, slot.slotKey);
    assert.equal(store.claim(due[0], later), null, 'claim по прежнему slot_key → null');
    assert.equal(store.listRuns().length, 1, 'второй run не создан');
  } finally {
    store.close();
    safeRm(dir);
  }
});

test('blogSchedule: schedulePayloadHash — фиксированный порядок ключей, angle и время', () => {
  const r = row({
    title: 'T',
    instructions: 'I',
    model: 'cloud:m',
    preset_key: 'temple-saturday',
    auto_publish: 1,
    angle: 'short',
  });
  const h = schedulePayloadHash(r);
  assert.match(h, /^[0-9a-f]{64}$/);
  assert.equal(h, schedulePayloadHash({ ...r, created_at: 'x', updated_at: 'y' }), 'время не влияет');
  assert.notEqual(h, schedulePayloadHash({ ...r, title: 'X' }), 'содержимое влияет');
  assert.notEqual(h, schedulePayloadHash({ ...r, angle: null }), 'angle входит в payload');
  const ordered = {
    blog_id: r.blog_id,
    day_of_week: r.day_of_week,
    time_local: r.time_local,
    timezone: r.timezone,
    topic: r.topic,
    title: r.title,
    instructions: r.instructions,
    model: r.model,
    preset_key: r.preset_key,
    variants: r.variants,
    enabled: r.enabled,
    auto_publish: r.auto_publish,
    angle: r.angle,
  };
  assert.equal(h, createHash('sha256').update(JSON.stringify(ordered), 'utf8').digest('hex'));
});

test('blogSchedule: updateScheduleIfUnchanged — оптимистичная блокировка (AC11)', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const file = path.join(dir, 'schedule.sqlite');
  const store = new BlogScheduleStore(file);
  try {
    const created = store.createSchedule(1, { dayOfWeek: 6, timeLocal: '10:00', title: 'Исходный' });
    const expected = { updatedAt: created.updated_at, payloadHash: schedulePayloadHash(created) };

    const ok = store.updateScheduleIfUnchanged(1, created.id, { title: 'Новый' }, expected);
    assert.equal(ok.changed, true);
    assert.equal(ok.row!.title, 'Новый');
    assert.equal(ok.row!.id, created.id);

    // Stale hash (expected от прежней версии) → changed=false, строка не тронута.
    const stale = store.updateScheduleIfUnchanged(1, created.id, { title: 'Ещё' }, expected);
    assert.equal(stale.changed, false);
    assert.equal(stale.row!.title, 'Новый');

    // Stale updated_at при верном hash → changed=false.
    const current = store.getSchedule(1, created.id)!;
    const wrongTime = store.updateScheduleIfUnchanged(
      1,
      created.id,
      { title: 'Ещё' },
      { updatedAt: '2000-01-01 00:00:00', payloadHash: schedulePayloadHash(current) },
    );
    assert.equal(wrongTime.changed, false);
    assert.equal(wrongTime.row!.title, 'Новый');

    // Missing → { changed:false, row:null }.
    assert.deepEqual(store.updateScheduleIfUnchanged(1, 999, {}, expected), {
      changed: false,
      row: null,
    });

    // updated_at изменился между чтением diff и confirm (имитация тика вне withDb):
    // сверка не проходит → changed=false (409-семантика), мутации нет.
    const cur2 = store.getSchedule(1, created.id)!;
    const exp2 = { updatedAt: cur2.updated_at, payloadHash: schedulePayloadHash(cur2) };
    const raw = new DatabaseSync(file);
    raw
      .prepare("UPDATE blog_schedules SET updated_at = '2030-01-01 00:00:00' WHERE id = ?")
      .run(created.id);
    raw.close();
    const raced = store.updateScheduleIfUnchanged(1, created.id, { title: 'Гонка' }, exp2);
    assert.equal(raced.changed, false);
    assert.equal(store.getSchedule(1, created.id)!.title, 'Новый');
  } finally {
    store.close();
    safeRm(dir);
  }
});

test('blogSchedule: blog_schedule_meta — get/set/upsert (канон)', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const store = new BlogScheduleStore(path.join(dir, 'schedule.sqlite'));
  try {
    assert.equal(store.getMeta('temple_presets_version'), null);
    store.setMeta('temple_presets_version', '1');
    assert.equal(store.getMeta('temple_presets_version'), '1');
    store.setMeta('temple_presets_version', '2');
    assert.equal(store.getMeta('temple_presets_version'), '2', 'upsert, не дубль');
    store.setMeta('other_key', 'v');
    assert.equal(store.getMeta('other_key'), 'v');
    assert.equal(store.getMeta('temple_presets_version'), '2');
    assert.equal(store.getMeta('missing'), null);
  } finally {
    store.close();
    safeRm(dir);
  }
});

test('blogSchedule: operator_actions — single-use токен, pending, аудит (AC11)', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const store = new BlogScheduleStore(path.join(dir, 'schedule.sqlite'));
  try {
    const now = new Date('2026-12-07T10:00:00Z');
    const token = 'a'.repeat(64);
    const id = store.insertOperatorAction({
      sessionId: 'o-test',
      tool: 'schedule_delete',
      argsRedacted: '{"id":1}',
      argsHash: 'hash',
      payloadHash: 'payload',
      status: 'pending',
      confirmToken: token,
      expiresAt: '2026-12-07T10:10:00.000Z',
      createdAt: now.toISOString(),
    });
    assert.ok(id > 0);

    const byToken = store.getOperatorActionByToken(token)!;
    assert.equal(byToken.id, id);
    assert.equal(byToken.status, 'pending');
    assert.equal(byToken.payload_hash, 'payload');
    assert.equal(byToken.args_redacted, '{"id":1}');
    assert.equal(byToken.expires_at, '2026-12-07T10:10:00.000Z');
    assert.equal(store.getOperatorActionByToken('f'.repeat(64)), null);

    const pending = store.getPendingOperatorAction('o-test')!;
    assert.equal(pending.id, id);
    assert.equal(store.getPendingOperatorAction('o-other'), null);

    // Single-use: повторный resolve → false, статус/результат первого перехода сохранены.
    assert.equal(store.resolveOperatorAction(token, 'done', 'deleted id=1', now), true);
    assert.equal(store.resolveOperatorAction(token, 'done', 'повтор', now), false);
    assert.equal(store.resolveOperatorAction(token, 'cancelled', 'повтор', now), false);
    const resolved = store.getOperatorActionByToken(token)!;
    assert.equal(resolved.status, 'done');
    assert.equal(resolved.result, 'deleted id=1');
    assert.equal(resolved.confirmed_at, now.toISOString());
    assert.equal(store.getPendingOperatorAction('o-test'), null);

    // Дописка итога async run_now.
    store.updateOperatorActionResult(id, 'draft run postId=5');
    assert.equal(store.getOperatorActionByToken(token)!.result, 'draft run postId=5');

    // done-записи без токена: множественные NULL в UNIQUE-индексе не конфликтуют.
    const id2 = store.insertOperatorAction({
      sessionId: 'o-test',
      tool: 'schedule_create',
      status: 'done',
      result: 'created id=2',
      createdAt: now.toISOString(),
    });
    const id3 = store.insertOperatorAction({
      sessionId: 'o-test',
      tool: 'schedule_update',
      status: 'done',
      result: 'updated id=2',
      createdAt: now.toISOString(),
    });
    assert.notEqual(id2, id3);

    // Последний pending сессии — ORDER BY id DESC.
    const token2 = 'c'.repeat(64);
    store.insertOperatorAction({
      sessionId: 'o-test',
      tool: 'schedule_run_now',
      status: 'pending',
      confirmToken: token2,
      createdAt: now.toISOString(),
    });
    assert.equal(store.getPendingOperatorAction('o-test')!.confirm_token, token2);
    assert.equal(store.resolveOperatorAction(token2, 'cancelled', 'отменено', now), true);
    assert.equal(store.getOperatorActionByToken(token2)!.status, 'cancelled');
  } finally {
    store.close();
    safeRm(dir);
  }
});

test('blogSchedule: typed errors — имена для маппинга 409/404', () => {
  const conflict = new ScheduleConflictError('dup');
  const notFound = new ScheduleNotFoundError('missing');
  assert.ok(conflict instanceof Error);
  assert.ok(notFound instanceof Error);
  assert.equal(conflict.name, 'ScheduleConflictError');
  assert.equal(notFound.name, 'ScheduleNotFoundError');
});

test('blogSchedule: claimManual — exact-key, повтор → null, календарный success не блокирует', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const store = new BlogScheduleStore(path.join(dir, 'schedule.sqlite'));
  try {
    const [s] = store.replaceForBlog(1, [{ dayOfWeek: 6, timeLocal: '10:00' }]);
    const now = new Date('2026-10-24T07:00:00Z');

    // Календарный occurrence уже успешен: claim() его больше не берёт (natural key),
    // а claimManual с собственным manual-ключом обязан работать (runNow-контракт).
    const calendarRun = store.claim(slotOf(s), now);
    assert.notEqual(calendarRun, null);
    store.finish(calendarRun!, 'success', 1, 'ok', now);
    assert.equal(store.claim(slotOf(s), now), null);

    const manualSlot: ScheduleSlot = {
      schedule: s,
      blogId: 1,
      slotKey: `manual:${s.id}:${now.getTime()}`,
      localDate: '2026-10-24',
    };
    const runId = store.claimManual(manualSlot, now);
    assert.notEqual(runId, null);
    assert.equal(store.getRun(runId!)?.status, 'running');
    assert.equal(store.getRun(runId!)?.schedule_id, s.id);
    assert.equal(store.claimManual(manualSlot, now), null, 'повтор того же ключа → null (409)');

    // Lease: зависший manual-прогон переиспользуется после аренды.
    const staleAt = new Date(now.getTime() + (LEASE_MINUTES + 1) * 60_000);
    const reclaimed = store.claimManual(manualSlot, staleAt);
    assert.equal(reclaimed, runId);
    assert.equal(store.getRun(runId!)?.attempts, 2);
    store.finish(reclaimed!, 'success', 42, 'ok', staleAt);
    assert.equal(store.claimManual(manualSlot, staleAt), null, 'terminal exact key не перезапускается');

    // Новый manual-ключ (новый epochMs) снова доступен.
    const next: ScheduleSlot = {
      ...manualSlot,
      slotKey: `manual:${s.id}:${staleAt.getTime()}`,
    };
    assert.notEqual(store.claimManual(next, staleAt), null);
  } finally {
    store.close();
    safeRm(dir);
  }
});

// --- Seed v2: сценарии S1–S10 (§3.5 + решение консолиума №3) ---

test('blogSchedule: seed S1 — новая БД создаёт обе preset-задачи, version=2 (AC1)', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const store = new BlogScheduleStore(path.join(dir, 'schedule.sqlite'));
  try {
    assert.equal(store.isNew, true);
    ensureTempleSchedulePresets(store, 1);
    const rows = store.list(1);
    assert.equal(rows.length, 2);
    for (const preset of TEMPLE_PRESETS) {
      const r = rows.find((x) => x.preset_key === preset.key);
      assert.ok(r, `preset ${preset.key} создан`);
      assert.equal(r.day_of_week, preset.dayOfWeek);
      assert.equal(r.time_local, '10:00');
      assert.equal(r.timezone, 'Europe/Moscow');
      assert.equal(r.title, preset.title);
      assert.equal(r.instructions, preset.instructions, 'instructions дословно A');
      assert.equal(r.topic, preset.legacyTopic, 'topic остаётся legacy-строкой');
      assert.equal(r.variants, 1);
      assert.equal(r.enabled, 1);
      assert.equal(r.auto_publish, 0);
      assert.equal(r.model, null);
    }
    assert.equal(store.getMeta('temple_presets_version'), '2');
    assert.equal(store.getMeta(WEEKEND_SEED_KEY), '1');
  } finally {
    store.close();
    safeRm(dir);
  }
});

test('blogSchedule: seed S2 — легаси-строки обновлены in-place (id/created_at целы)', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const file = path.join(dir, 'schedule.sqlite');
  const first = new BlogScheduleStore(file);
  first.replaceForBlog(1, legacyEntries());
  const before = first.list(1);
  first.close();

  const store = new BlogScheduleStore(file);
  try {
    assert.equal(store.isNew, false);
    ensureTempleSchedulePresets(store, 1);
    const after = store.list(1);
    assert.equal(after.length, 2);
    for (const b of before) {
      const a = after.find((x) => x.day_of_week === b.day_of_week)!;
      const preset = TEMPLE_PRESETS.find((p) => p.dayOfWeek === b.day_of_week)!;
      assert.equal(a.id, b.id, 'id сохранён');
      assert.equal(a.created_at, b.created_at, 'created_at сохранён');
      assert.equal(a.topic, b.topic, 'topic остаётся legacy-строкой');
      assert.equal(a.title, preset.title);
      assert.equal(a.instructions, preset.instructions);
      assert.equal(a.preset_key, preset.key);
      assert.equal(a.auto_publish, 0);
      assert.equal(a.model, null);
      assert.equal(a.variants, 1);
      assert.equal(a.enabled, 1);
      assert.equal(a.timezone, 'Europe/Moscow');
    }
    assert.equal(store.getMeta('temple_presets_version'), '2');
  } finally {
    store.close();
    safeRm(dir);
  }
});

test('blogSchedule: seed S3 — кастомные строки не тронуты, version=2', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const file = path.join(dir, 'schedule.sqlite');
  const first = new BlogScheduleStore(file);
  first.replaceForBlog(1, [
    { dayOfWeek: 6, timeLocal: '10:00', topic: 'Моя субботняя тема' },
    { dayOfWeek: 0, timeLocal: '10:00', topic: LEGACY_TEMPLE_TOPICS.sunday, title: 'Мой заголовок' },
  ]);
  const before = first.list(1);
  first.close();

  const store = new BlogScheduleStore(file);
  try {
    ensureTempleSchedulePresets(store, 1);
    assert.deepEqual(store.list(1), before, 'кастомные строки полностью не тронуты');
    assert.equal(store.getMeta('temple_presets_version'), '2');
  } finally {
    store.close();
    safeRm(dir);
  }
});

test('blogSchedule: seed S4/S4c — БД старше блога; гонка TG-бота создаёт пресеты (решение №3)', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const file = path.join(dir, 'schedule.sqlite');
  try {
    // S4: блог отсутствует — wiring не вызывает ensure, версия НЕ записана.
    const s4 = new BlogScheduleStore(file);
    assert.equal(s4.isNew, true);
    assert.equal(s4.getMeta('temple_presets_version'), null);
    assert.equal(s4.getMeta(WEEKEND_SEED_KEY), null);
    s4.close();

    // S4c: TG-бот создал файл первым, блог появился позже (isNew=false), строк
    // и маркера ещё нет → это гонка TG-бота, preset-слоты создаются.
    const s4c = new BlogScheduleStore(file);
    assert.equal(s4c.isNew, false);
    ensureTempleSchedulePresets(s4c, 1);
    assert.equal(s4c.list(1).length, 2, 'гонка TG-бота: missing-слоты создаются');
    assert.equal(s4c.getMeta('temple_presets_version'), '2');
    assert.equal(s4c.getMeta(WEEKEND_SEED_KEY), '1');
    s4c.close();

    // S4b: блог есть, новая БД (isNew=true) → preset создаются (S1).
    const s4b = new BlogScheduleStore(path.join(dir, 'fresh.sqlite'));
    assert.equal(s4b.isNew, true);
    ensureTempleSchedulePresets(s4b, 1);
    assert.equal(s4b.list(1).length, 2);
    assert.equal(s4b.getMeta('temple_presets_version'), '2');
    s4b.close();
  } finally {
    safeRm(dir);
  }
});

test('blogSchedule: seed S5 — повторная инициализация ×3 no-op, без дублей/перезаписи', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const store = new BlogScheduleStore(path.join(dir, 'schedule.sqlite'));
  try {
    ensureTempleSchedulePresets(store, 1);
    const snapshot = store.list(1);
    ensureTempleSchedulePresets(store, 1);
    ensureTempleSchedulePresets(store, 1);
    assert.deepEqual(store.list(1), snapshot, 'включая updated_at — перезаписи нет');
    assert.equal(store.getMeta('temple_presets_version'), '2');
  } finally {
    store.close();
    safeRm(dir);
  }
});

test('blogSchedule: seed S6 — удалённое после version=2 не воскрешается никогда', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const store = new BlogScheduleStore(path.join(dir, 'schedule.sqlite'));
  try {
    ensureTempleSchedulePresets(store, 1);
    const sat = store.list(1).find((r) => r.day_of_week === 6)!;
    assert.equal(store.deleteSchedule(1, sat.id), true);
    ensureTempleSchedulePresets(store, 1);
    assert.equal(store.list(1).length, 1);
    assert.equal(store.list(1)[0].preset_key, 'temple-sunday');
    // PUT тоже не воскрешает: полная замена остаётся полной заменой.
    store.replaceForBlog(1, [
      { dayOfWeek: 0, timeLocal: '10:00', topic: LEGACY_TEMPLE_TOPICS.sunday },
    ]);
    ensureTempleSchedulePresets(store, 1);
    assert.equal(store.list(1).length, 1);
    assert.equal(store.list(1)[0].day_of_week, 0);
  } finally {
    store.close();
    safeRm(dir);
  }
});

test('blogSchedule: seed S7 — удалённое до первого v2 на легаси-БД не создаётся', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const file = path.join(dir, 'schedule.sqlite');
  const first = new BlogScheduleStore(file);
  first.replaceForBlog(1, legacyEntries());
  const sat = first.list(1).find((r) => r.day_of_week === 6)!;
  first.deleteSchedule(1, sat.id);
  first.close();

  const store = new BlogScheduleStore(file);
  try {
    assert.equal(store.isNew, false);
    ensureTempleSchedulePresets(store, 1);
    const rows = store.list(1);
    assert.equal(rows.length, 1, 'missing субботний слот не создан (вариант (a))');
    assert.equal(rows[0].day_of_week, 0);
    assert.equal(rows[0].preset_key, 'temple-sunday', 'воскресная legacy-строка обновлена');
    assert.equal(store.getMeta('temple_presets_version'), '2');
  } finally {
    store.close();
    safeRm(dir);
  }
});

test('blogSchedule: seed S9 — marker есть, строк нет → missing не создаются', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const file = path.join(dir, 'schedule.sqlite');
  const first = new BlogScheduleStore(file); // создаёт файл; isNew=true
  first.close();

  const store = new BlogScheduleStore(file);
  try {
    assert.equal(store.isNew, false);
    store.setMeta(WEEKEND_SEED_KEY, '1');
    ensureTempleSchedulePresets(store, 1);
    assert.equal(store.list(1).length, 0, 'marker есть → удалённое не воскрешаем');
    assert.equal(store.getMeta('temple_presets_version'), '2');
    assert.equal(store.getMeta(WEEKEND_SEED_KEY), '1');
  } finally {
    store.close();
    safeRm(dir);
  }
});

test('blogSchedule: seed S10 — marker есть, legacy-строки обновлены in-place', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const file = path.join(dir, 'schedule.sqlite');
  const first = new BlogScheduleStore(file);
  first.replaceForBlog(1, legacyEntries());
  first.close();

  const store = new BlogScheduleStore(file);
  try {
    store.setMeta(WEEKEND_SEED_KEY, '1'); // main-shaped БД: marker уже стоит
    const before = store.list(1);
    ensureTempleSchedulePresets(store, 1);
    const after = store.list(1);
    assert.equal(after.length, 2);
    for (const b of before) {
      const a = after.find((x) => x.day_of_week === b.day_of_week)!;
      const preset = TEMPLE_PRESETS.find((p) => p.dayOfWeek === b.day_of_week)!;
      assert.equal(a.id, b.id, 'id сохранён');
      assert.equal(a.created_at, b.created_at, 'created_at сохранён');
      assert.equal(a.preset_key, preset.key, 'legacy обновлена до preset');
      assert.equal(a.title, preset.title);
      assert.equal(a.instructions, preset.instructions);
      assert.equal(a.auto_publish, 0);
    }
    assert.equal(store.getMeta('temple_presets_version'), '2');
    assert.equal(store.getMeta(WEEKEND_SEED_KEY), '1');
  } finally {
    store.close();
    safeRm(dir);
  }
});
