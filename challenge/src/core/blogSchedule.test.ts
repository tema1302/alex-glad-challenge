// Тесты расписания: чистый расчёт слотов (таймзоны, окно, через полночь),
// валидация, persist и идемпотентные claim/finish с ретраями.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  BlogScheduleStore,
  LEASE_MINUTES,
  MAX_ATTEMPTS,
  dueOneOffSlots,
  dueScheduleSlots,
  isValidTimeZone,
  localClock,
  type BlogOneOffRow,
  type BlogScheduleRow,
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
    for (const s of noisy) {
      const run = store.claim(slotOf(s), now);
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
    for (let attempt = 1; attempt < MAX_ATTEMPTS; attempt++) {
      const runId = store.claim(slot, now);
      assert.notEqual(runId, null);
      store.finish(runId!, 'error', null, 'boom', now);
    }
    const last = store.claim(slot, now);
    assert.notEqual(last, null, 'последняя попытка занята');
    const staleAt = new Date(now.getTime() + (LEASE_MINUTES + 1) * 60_000);
    assert.equal(store.claim(slot, staleAt), null);
    const row = store.getRun(last!);
    assert.equal(row?.status, 'error');
    assert.match(row?.message ?? '', /stale running/);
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
