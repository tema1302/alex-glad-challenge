// Тесты расписания: чистый расчёт слотов (таймзоны, окно, через полночь),
// валидация, persist и идемпотентные claim/finish с ретраями.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  BlogScheduleStore,
  LEASE_MINUTES,
  MAX_ATTEMPTS,
  MISSED_LOOKBACK_HOURS,
  RETRY_DELAYS_MINUTES,
  dueOneOffSlots,
  dueScheduleSlots,
  isValidTimeZone,
  localClock,
  missedOneOffSlots,
  missedScheduleSlots,
  retryDelayMinutes,
  type BlogOneOffRow,
  type BlogScheduleRow,
  type OneOffSlot,
  type ScheduleSlot,
} from './blogSchedule.js';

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
