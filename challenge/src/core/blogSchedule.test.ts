// Тесты расписания: чистый расчёт слотов (таймзоны, окно, через полночь),
// валидация, persist и идемпотентные claim/finish с ретраями.
// Plan-01 (§8): миграция старой схемы, CRUD/preserve-by-slot PUT, регрессия дубля,
// meta, seed S1–S8, условный UPDATE, single-use operator-токены, payload-hash.

import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  BlogScheduleStore,
  MAX_ATTEMPTS,
  ScheduleConflictError,
  ScheduleNotFoundError,
  dueScheduleSlots,
  ensureTempleSchedulePresets,
  isValidTimeZone,
  localClock,
  schedulePayloadHash,
  type BlogScheduleInput,
  type BlogScheduleRow,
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
    enabled: 1,
    title: '',
    instructions: '',
    model: null,
    preset_key: null,
    auto_publish: null,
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
    assert.equal(store.list(2).length, 0);

    store.replaceForBlog(1, [{ dayOfWeek: 3, timeLocal: '12:00' }]);
    assert.deepEqual(store.list(1).map((r) => r.day_of_week), [3]);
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
    const slot = slotOf(s);
    const now = new Date('2026-10-24T07:00:00Z');

    const first = store.claim(slot, now);
    assert.notEqual(first, null);
    assert.equal(store.claim(slot, now), null, 'running не забирается повторно');
    store.finish(first!, 'success', 42, 'ok', now);
    assert.equal(store.claim(slot, now), null, 'success не перезапускается');
    assert.equal(store.listRuns()[0].post_id, 42);

    const failing = slotOf(s, '2026-10-31');
    let runId = store.claim(failing, now);
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      assert.notEqual(runId, null, `attempt ${attempt} allowed`);
      store.finish(runId!, 'error', null, 'boom', now);
      runId = store.claim(failing, now);
    }
    assert.equal(runId, null, 'после MAX_ATTEMPTS слот закрыт');
    const runs = store.listRuns();
    assert.equal(runs.length, 2, 'success-слот + один переиспользуемый error-слот');
    assert.equal(runs[0].attempts, MAX_ATTEMPTS);
    assert.equal(runs[0].status, 'error');
  } finally {
    store.close();
    safeRm(dir);
  }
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

// --- Plan-01 §8: миграция, CRUD, preserve-by-slot, seed, operator ---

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
    for (const c of ['title', 'instructions', 'model', 'preset_key', 'auto_publish']) {
      assert.ok(names.includes(c), `колонка ${c} добавлена`);
    }
    assert.equal(names.filter((n) => n === 'updated_at').length, 1, 'updated_at не дублируется');

    const migrated = store.getSchedule(1, scheduleId);
    assert.ok(migrated);
    assert.equal(migrated.topic, LEGACY_TEMPLE_TOPICS.saturday);
    assert.equal(migrated.variants, 2);
    assert.equal(migrated.enabled, 1);
    assert.equal(migrated.title, '', 'default пустой title');
    assert.equal(migrated.instructions, '');
    assert.equal(migrated.model, null);
    assert.equal(migrated.preset_key, null);
    assert.equal(migrated.auto_publish, null);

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
    });
    assert.ok(created.id > 0);
    assert.equal(created.title, 'Субботний пост');
    assert.equal(created.instructions, 'Текст инструкции');
    assert.equal(created.model, 'cloud:test-model');
    assert.equal(created.auto_publish, 0);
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
    assert.equal(updated.auto_publish, null, 'null очищает');
    assert.equal(updated.instructions, 'Текст инструкции', 'absent — preserve');
    assert.equal(updated.model, 'cloud:test-model');
    assert.notEqual(updated.updated_at, '2000-01-01 00:00:00', 'updated_at обновлён');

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
    assert.equal(apNull.auto_publish, null);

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

    // Android-подобное тело: новые поля опущены → preserve.
    const android = store.replaceForBlog(1, legacyEntries());
    const sat = android.find((r) => r.day_of_week === 6)!;
    assert.equal(sat.id, satBefore.id, 'id совпавшего слота не меняется');
    assert.equal(sat.created_at, satBefore.created_at);
    assert.equal(sat.title, satBefore.title);
    assert.equal(sat.instructions, satBefore.instructions);
    assert.equal(sat.model, satBefore.model);
    assert.equal(sat.preset_key, 'temple-saturday');
    assert.equal(sat.auto_publish, 0);
    assert.equal(sat.topic, LEGACY_TEMPLE_TOPICS.saturday);

    // Web-UI-подобное тело: null очищает, значение применяется; preset_key read-only.
    const web = store.replaceForBlog(1, [
      { dayOfWeek: 6, timeLocal: '10:00', title: null, instructions: null, model: null, autoPublish: null },
      {
        dayOfWeek: 0,
        timeLocal: '10:00',
        title: 'Свой заголовок',
        instructions: 'Свои инструкции',
        model: 'local:test',
        autoPublish: true,
      },
    ]);
    const sat2 = web.find((r) => r.day_of_week === 6)!;
    assert.equal(sat2.id, satBefore.id);
    assert.equal(sat2.title, '', 'null → clear');
    assert.equal(sat2.instructions, '');
    assert.equal(sat2.model, null);
    assert.equal(sat2.auto_publish, null);
    assert.equal(sat2.preset_key, 'temple-saturday', 'preset_key ВСЕГДА preserve');
    assert.equal(sat2.topic, '', 'старые поля absent → текущие дефолты');
    assert.equal(sat2.variants, 1);
    assert.equal(sat2.enabled, 1);
    assert.equal(sat2.timezone, 'Europe/Moscow');
    const sun2 = web.find((r) => r.day_of_week === 0)!;
    assert.equal(sun2.id, sunBefore.id);
    assert.equal(sun2.title, 'Свой заголовок');
    assert.equal(sun2.instructions, 'Свои инструкции');
    assert.equal(sun2.model, 'local:test');
    assert.equal(sun2.auto_publish, 1);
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
    assert.equal(replaced[0].auto_publish, null);
  } finally {
    store.close();
    safeRm(dir);
  }
});

test('blogSchedule: регрессия дубля — PUT внутри окна 180 мин не создаёт второй run (AC5, AC14)', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const store = new BlogScheduleStore(path.join(dir, 'schedule.sqlite'));
  try {
    const [s] = store.replaceForBlog(1, [{ dayOfWeek: 6, timeLocal: '10:00', topic: 'Сб' }]);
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

test('blogSchedule: schedulePayloadHash — фиксированный порядок ключей, время исключено', () => {
  const r = row({
    title: 'T',
    instructions: 'I',
    model: 'cloud:m',
    preset_key: 'temple-saturday',
    auto_publish: 1,
  });
  const h = schedulePayloadHash(r);
  assert.match(h, /^[0-9a-f]{64}$/);
  assert.equal(h, schedulePayloadHash({ ...r, created_at: 'x', updated_at: 'y' }), 'время не влияет');
  assert.notEqual(h, schedulePayloadHash({ ...r, title: 'X' }), 'содержимое влияет');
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

test('blogSchedule: schedule_meta — get/set/upsert', () => {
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

// --- Seed v2: сценарии S1–S7 (§3.5), включая S4/S4a/S4b и повтор ×3 ---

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

test('blogSchedule: seed S4/S4a/S4b — БД старше блога (K1, вариант (a))', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'schedule-'));
  const file = path.join(dir, 'schedule.sqlite');
  try {
    // S4: блог отсутствует — wiring не вызывает ensure, версия НЕ записана.
    const s4 = new BlogScheduleStore(file);
    assert.equal(s4.isNew, true);
    assert.equal(s4.getMeta('temple_presets_version'), null);
    s4.close();

    // S4a: блог появился, та же БД (isNew=false), legacy-строк нет →
    // preset НЕ создаются (честное ограничение D1(a)), version=2.
    const s4a = new BlogScheduleStore(file);
    assert.equal(s4a.isNew, false);
    ensureTempleSchedulePresets(s4a, 1);
    assert.equal(s4a.list(1).length, 0, 'missing-слоты на легаси-БД не создаются');
    assert.equal(s4a.getMeta('temple_presets_version'), '2');
    s4a.close();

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
