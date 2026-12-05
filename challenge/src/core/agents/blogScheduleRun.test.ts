// Тесты прогона расписания: генерация по теме, auto_publish, идемпотентность
// слота и ретрай публикации без дублей черновиков. Сеть/TG вырезаны.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { BlogDb } from '../db.js';
import { BlogScheduleStore, MAX_ATTEMPTS } from '../blogSchedule.js';
import { LlmClient } from '../client.js';
import type { AutomationRuleRow } from '../automation.js';
import type { BlogRow } from '../db.js';
import type { PublishResult } from './telegram.js';
import { createBlogScheduleRunner } from './blogScheduleRun.js';
import { assertPublishableBlog } from './blogChannel.js';

function safeRm(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== 'EPERM' && code !== 'EBUSY') throw e;
  }
}

function fakeClient(reply: (i: number) => string = (i) => `Вариант ${i}`): LlmClient {
  const client = new LlmClient({
    baseUrl: 'http://127.0.0.1:1',
    apiKey: 'test',
    defaultModel: 'test',
  });
  let i = 0;
  client.chat = async () => reply(i++);
  return client;
}

function ageSchedules(dir: string, value = '2026-10-01 10:00:00'): void {
  const db = new DatabaseSync(path.join(dir, 'schedule.sqlite'));
  try {
    db.prepare('UPDATE blog_schedules SET created_at = ?').run(value);
    db.prepare('UPDATE blog_one_off_posts SET created_at = ?').run(value);
  } finally {
    db.close();
  }
}

function rule(autoPublish: boolean): AutomationRuleRow {
  return {
    blog_id: 1,
    enabled: 1,
    interval_minutes: 360,
    auto_publish: autoPublish ? 1 : 0,
    last_run_at: null,
    next_run_at: null,
    created_at: '',
    updated_at: '',
  };
}

function setup(): {
  dir: string;
  db: BlogDb;
  store: BlogScheduleStore;
  blog: BlogRow;
  now: Date;
} {
  const dir = mkdtempSync(path.join(tmpdir(), 'sched-run-'));
  const db = new BlogDb(path.join(dir, 'blog.sqlite'));
  const store = new BlogScheduleStore(path.join(dir, 'schedule.sqlite'));
  const seeded = db.getBlogBySlug('nevsky-hram')!;
  // Мультиблог-guard: блог с собственным каналом не падает в общий TG_CHAT_ID.
  db.updateBlog(seeded.id, { tg_chat_id: '-1001234567890' });
  const blog = db.getBlog(seeded.id)!;
  store.replaceForBlog(blog.id, [
    { dayOfWeek: 6, timeLocal: '10:00', topic: 'Субботняя заметка', variants: 2 },
  ]);
  // Runner-время в тестах — 2026-10-24, а SQLite created_at по умолчанию
  // реальный «сейчас». Старим расписание, иначе due-guard справедливо
  // посчитает слот созданным позже occurrence. Дата — за 4 дня до слота:
  // более ранняя суббота не должна шуметь missed в lookback.
  ageSchedules(dir, '2026-10-20 10:00:00');
  return { dir, db, store, blog, now: new Date('2026-10-24T07:02:00Z') };
}

test('scheduleRun: создаёт варианты по теме без автопубликации, слот не повторяется', async () => {
  const { dir, db, store, blog, now } = setup();
  const calls: Array<{ content: string; blogId: number; postId: number }> = [];
  try {
    const runner = createBlogScheduleRunner({
      blogDb: db,
      store,
      client: fakeClient((i) => `Текст варианта ${i}`),
      getRule: () => null,
      publish: async (content, b, postId): Promise<PublishResult> => {
        calls.push({ content, blogId: b.id, postId });
        return { ok: true, messageId: 1 };
      },
      now: () => now,
    });

    const first = await runner.runDue();
    assert.equal(first.length, 1);
    assert.equal(first[0].status, 'success');
    assert.notEqual(first[0].postId, null);

    const posts = db.recentPosts(10, blog.id);
    assert.equal(posts.length, 2);
    assert.equal(posts[0].topic, 'Субботняя заметка');
    assert.deepEqual(posts.map((p) => p.variant).sort(), [0, 1]);
    assert.equal(calls.length, 0, 'auto_publish=0 — не публикуем');

    assert.deepEqual(await runner.runDue(), [], 'слот уже выполнен');
    assert.equal(db.recentPosts(10, blog.id).length, 2, 'дублей нет');
    assert.equal(store.listRuns(5)[0].status, 'success');
  } finally {
    store.close();
    db.close();
    safeRm(dir);
  }
});

test('scheduleRun: auto_publish=1 публикует первый вариант в канал блога', async () => {
  const { dir, db, store, blog, now } = setup();
  const calls: Array<{ content: string; blogId: number; postId: number }> = [];
  try {
    store.replaceForBlog(blog.id, [
      { dayOfWeek: 6, timeLocal: '10:00', topic: 'Праздник', variants: 1 },
    ]);
    const runner = createBlogScheduleRunner({
      blogDb: db,
      store,
      client: fakeClient((i) => `Текст ${i}`),
      getRule: (id) => (id === blog.id ? rule(true) : null),
      publish: async (content, b, postId): Promise<PublishResult> => {
        calls.push({ content, blogId: b.id, postId });
        return { ok: true, messageId: 77 };
      },
      now: () => now,
    });

    const [outcome] = await runner.runDue();
    assert.equal(outcome.status, 'success');
    assert.match(outcome.message, /опубликован/);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].blogId, blog.id);
    assert.equal(calls[0].postId, outcome.postId);
    assert.equal(calls[0].content, 'Текст 0');
    assert.ok(
      !calls[0].content.startsWith('Невский храм'),
      'название канала в начале поста не дублируется',
    );
  } finally {
    store.close();
    db.close();
    safeRm(dir);
  }
});

test('scheduleRun: autoPublish слота сильнее правила (вкл при выключенном правиле)', async () => {
  const { dir, db, store, blog, now } = setup();
  const calls: number[] = [];
  try {
    store.replaceForBlog(blog.id, [
      { dayOfWeek: 6, timeLocal: '10:00', topic: 'Праздник', variants: 1, autoPublish: true },
    ]);
    const runner = createBlogScheduleRunner({
      blogDb: db,
      store,
      client: fakeClient(),
      getRule: () => rule(false),
      publish: async (_content, _blog, postId): Promise<PublishResult> => {
        calls.push(postId);
        return { ok: true, messageId: 1 };
      },
      now: () => now,
    });

    const [outcome] = await runner.runDue();
    assert.equal(outcome.status, 'success');
    assert.equal(calls.length, 1);
  } finally {
    store.close();
    db.close();
    safeRm(dir);
  }
});

test('scheduleRun: autoPublish=false слота не публикует при включённом правиле', async () => {
  const { dir, db, store, blog, now } = setup();
  let publishCalls = 0;
  try {
    store.replaceForBlog(blog.id, [
      { dayOfWeek: 6, timeLocal: '10:00', topic: 'Черновик', variants: 1, autoPublish: false },
    ]);
    const runner = createBlogScheduleRunner({
      blogDb: db,
      store,
      client: fakeClient(),
      getRule: () => rule(true),
      publish: async (): Promise<PublishResult> => {
        publishCalls++;
        return { ok: true, messageId: 1 };
      },
      now: () => now,
    });

    const [outcome] = await runner.runDue();
    assert.equal(outcome.status, 'success');
    assert.match(outcome.message, /черновик/);
    assert.equal(publishCalls, 0);
  } finally {
    store.close();
    db.close();
    safeRm(dir);
  }
});

test('scheduleRun: crash после insert — stale retry публикует существующий пост', async () => {
  const { dir, db, store, blog, now } = setup();
  const calls: number[] = [];
  try {
    store.replaceForBlog(blog.id, [
      { dayOfWeek: 6, timeLocal: '10:00', topic: 'Праздник', variants: 1 },
    ]);
    const [dueSlot] = store.due(now);
    assert.ok(dueSlot, 'слот должен быть due');
    const runId = store.claim(dueSlot, now);
    assert.notEqual(runId, null);
    const postId = db.insertPost('Черновик до падения', null, null, blog.id, 'Праздник', 0);
    store.setRunPost(runId!, postId);

    const staleAt = new Date(now.getTime() + 16 * 60_000);
    const runner = createBlogScheduleRunner({
      blogDb: db,
      store,
      client: fakeClient(() => 'Новый текст не должен использоваться'),
      getRule: () => rule(true),
      publish: async (_content, _blog, id): Promise<PublishResult> => {
        calls.push(id);
        return { ok: true, messageId: 3 };
      },
      now: () => staleAt,
    });

    const [outcome] = await runner.runDue();
    assert.equal(outcome.status, 'success');
    assert.equal(outcome.postId, postId);
    assert.deepEqual(calls, [postId]);
    assert.equal(db.recentPosts(10, blog.id).length, 1, 'второй черновик не создан');
  } finally {
    store.close();
    db.close();
    safeRm(dir);
  }
});

test('scheduleRun: сбой публикации ретраится тем же постом, без дубля черновика', async () => {
  const { dir, db, store, blog, now } = setup();
  let current = now;
  let publishCalls = 0;
  try {
    store.replaceForBlog(blog.id, [
      { dayOfWeek: 6, timeLocal: '10:00', topic: 'Праздник', variants: 1 },
    ]);
    const runner = createBlogScheduleRunner({
      blogDb: db,
      store,
      client: fakeClient(),
      getRule: () => rule(true),
      publish: async (): Promise<PublishResult> => {
        publishCalls++;
        return publishCalls === 1 ? { ok: false, error: 'tg down' } : { ok: true, messageId: 5 };
      },
      now: () => current,
    });

    const [failed] = await runner.runDue();
    assert.equal(failed.status, 'error');
    assert.match(failed.message, /tg down/);
    const postId = failed.postId;
    assert.notEqual(postId, null);
    assert.equal(db.recentPosts(10, blog.id).length, 1);

    current = new Date(current.getTime() + 5 * 60_000);
    const [retried] = await runner.runDue();
    assert.equal(retried.status, 'success');
    assert.equal(retried.postId, postId);
    assert.equal(db.recentPosts(10, blog.id).length, 1, 'новый черновик не создан');
    assert.equal(publishCalls, 2);
    assert.equal(store.listRuns(5)[0].attempts, 2);
  } finally {
    store.close();
    db.close();
    safeRm(dir);
  }
});

test('scheduleRun: сбой генерации ретраится ровно MAX_ATTEMPTS раз с backoff', async () => {
  const { dir, db, store, blog, now } = setup();
  let current = now;
  let calls = 0;
  try {
    const client = fakeClient();
    client.chat = async () => {
      calls++;
      throw new Error('LLM unavailable');
    };
    const runner = createBlogScheduleRunner({
      blogDb: db,
      store,
      client,
      getRule: () => null,
      now: () => current,
    });

    const first = await runner.runDue();
    assert.equal(first[0]?.status, 'error', 'attempt 1');
    current = new Date(current.getTime() + 60_000);
    assert.deepEqual(await runner.runDue(), [], 'через минуту backoff ещё действует');
    current = new Date(current.getTime() + 4 * 60_000);
    const second = await runner.runDue();
    assert.equal(second[0]?.status, 'error', 'attempt 2 через 5 минут');
    current = new Date(current.getTime() + 15 * 60_000);
    const third = await runner.runDue();
    assert.equal(third[0]?.status, 'error', 'attempt 3 через 15 минут');

    assert.deepEqual(await runner.runDue(), [], 'лимит попыток исчерпан');
    assert.equal(calls, MAX_ATTEMPTS);
    assert.equal(db.recentPosts(10, blog.id).length, 0);
    assert.equal(store.listRuns(5)[0].attempts, MAX_ATTEMPTS);
  } finally {
    store.close();
    db.close();
    safeRm(dir);
  }
});

test('scheduleRun: блог без канала не публикуется, черновик остаётся', async () => {
  const { dir, db, store, blog, now } = setup();
  let publishCalls = 0;
  try {
    db.updateBlog(blog.id, { tg_chat_id: null });
    store.replaceForBlog(blog.id, [
      { dayOfWeek: 6, timeLocal: '10:00', topic: 'Без канала', variants: 1, autoPublish: true },
    ]);
    const runner = createBlogScheduleRunner({
      blogDb: db,
      store,
      client: fakeClient(),
      getRule: () => rule(true),
      publish: async (): Promise<PublishResult> => {
        publishCalls++;
        return { ok: true, messageId: 1 };
      },
      now: () => now,
    });

    const [outcome] = await runner.runDue();
    assert.equal(outcome.status, 'error');
    assert.match(outcome.message, /не настроен Telegram-канал/);
    assert.equal(publishCalls, 0);
    assert.equal(db.recentPosts(10, blog.id).length, 1, 'черновик сохранён');
  } finally {
    store.close();
    db.close();
    safeRm(dir);
  }
});

test('assertPublishableBlog: дефолтный блог без канала можно, пробельный канал — нельзя', () => {
  assert.doesNotThrow(() =>
    assertPublishableBlog({
      id: 1,
      slug: 'lookatfacts',
      name: 'Иди на факты глянь',
      profile: 'default',
      tg_chat_id: null,
      sources: null,
      style_preset: 'antonov',
      system_prompt: null,
      context_prompt: null,
      archived_at: null,
      created_at: '',
    }),
  );
  assert.throws(
    () =>
      assertPublishableBlog({
        id: 2,
        slug: 'nevsky-hram',
        name: 'Невский храм',
        profile: null,
        tg_chat_id: '   ',
        sources: null,
        style_preset: 'default',
        system_prompt: null,
        context_prompt: null,
        archived_at: null,
        created_at: '',
      }),
    /не настроен Telegram-канал/,
  );
});

test('scheduleRun: разовый пост публикуется по дате и не повторяется', async () => {
  const { dir, db, store, blog, now } = setup();
  const calls: number[] = [];
  try {
    store.replaceForBlog(blog.id, []);
    store.createOneOff(
      blog.id,
      {
        runDate: '2026-10-24',
        timeLocal: '10:02',
        timezone: 'Europe/Moscow',
        topic: 'Рождество',
        comment: 'служба в 9:00',
        variants: 1,
        autoPublish: true,
      },
      now,
    );
    const runner = createBlogScheduleRunner({
      blogDb: db,
      store,
      client: fakeClient(() => 'Праздничный текст'),
      getRule: () => rule(false),
      publish: async (_content, _blog, postId): Promise<PublishResult> => {
        calls.push(postId);
        return { ok: true, messageId: 9 };
      },
      now: () => now,
    });

    const outcomes = await runner.runDue();
    assert.equal(outcomes.length, 1);
    assert.equal(outcomes[0].kind, 'oneoff');
    assert.equal(outcomes[0].status, 'success');
    assert.equal(outcomes[0].oneOffId, 1);
    assert.equal(calls.length, 1);
    assert.equal(db.recentPosts(10, blog.id)[0].topic, 'Рождество');
    assert.deepEqual(await runner.runDue(), [], 'разовый пост не повторяется');
    assert.equal(store.listOneOffRuns(5, blog.id)[0].status, 'success');
  } finally {
    store.close();
    db.close();
    safeRm(dir);
  }
});

test('scheduleRun: сбой публикации разового поста ретраится тем же постом', async () => {
  const { dir, db, store, blog, now } = setup();
  let current = now;
  let publishCalls = 0;
  try {
    store.replaceForBlog(blog.id, []);
    store.createOneOff(
      blog.id,
      {
        runDate: '2026-10-24',
        timeLocal: '10:02',
        timezone: 'Europe/Moscow',
        topic: 'Рождество',
        variants: 1,
        autoPublish: true,
      },
      now,
    );
    const runner = createBlogScheduleRunner({
      blogDb: db,
      store,
      client: fakeClient(),
      getRule: () => null,
      publish: async (): Promise<PublishResult> => {
        publishCalls++;
        return publishCalls === 1 ? { ok: false, error: 'tg down' } : { ok: true, messageId: 5 };
      },
      now: () => current,
    });

    const [failed] = await runner.runDue();
    assert.equal(failed.status, 'error');
    const postId = failed.postId;
    assert.notEqual(postId, null);
    assert.equal(db.recentPosts(10, blog.id).length, 1);

    current = new Date(current.getTime() + 5 * 60_000);
    const [retried] = await runner.runDue();
    assert.equal(retried.status, 'success');
    assert.equal(retried.postId, postId);
    assert.equal(db.recentPosts(10, blog.id).length, 1, 'новый черновик не создан');
    assert.equal(publishCalls, 2);
    assert.equal(store.listOneOffRuns(5, blog.id)[0].attempts, 2);
  } finally {
    store.close();
    db.close();
    safeRm(dir);
  }
});

test('scheduleRun: разовый пост с autoPublish=false остаётся черновиком', async () => {
  const { dir, db, store, blog, now } = setup();
  let publishCalls = 0;
  try {
    store.replaceForBlog(blog.id, []);
    store.createOneOff(
      blog.id,
      {
        runDate: '2026-10-24',
        timeLocal: '10:02',
        timezone: 'Europe/Moscow',
        topic: 'Заметка',
        variants: 1,
        autoPublish: false,
      },
      now,
    );
    const runner = createBlogScheduleRunner({
      blogDb: db,
      store,
      client: fakeClient(),
      getRule: () => rule(true),
      publish: async (): Promise<PublishResult> => {
        publishCalls++;
        return { ok: true, messageId: 1 };
      },
      now: () => now,
    });

    const [outcome] = await runner.runDue();
    assert.equal(outcome.status, 'success');
    assert.match(outcome.message, /черновики/);
    assert.equal(publishCalls, 0);
  } finally {
    store.close();
    db.close();
    safeRm(dir);
  }
});

test('scheduleRun: истёкшее окно без запуска пишет missed без поста и дубля', async () => {
  const { dir, db, store, blog } = setup();
  try {
    store.replaceForBlog(blog.id, [
      { dayOfWeek: 6, timeLocal: '10:00', topic: 'Суббота', variants: 1 },
    ]);
    ageSchedules(dir);
    const at = new Date('2026-10-24T10:00:00Z'); // 13:00 MSK, окно истекло
    const runner = createBlogScheduleRunner({
      blogDb: db,
      store,
      client: fakeClient(),
      getRule: () => null,
      now: () => at,
    });

    assert.deepEqual(await runner.runDue(), [], 'due-слотов нет');
    const runs = store.listRuns(5, blog.id);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].status, 'missed');
    assert.equal(runs[0].attempts, 0);
    assert.equal(runs[0].post_id, null);
    assert.match(runs[0].message, /пропущен/);
    assert.equal(db.recentPosts(10, blog.id).length, 0, 'пост не создан');

    assert.deepEqual(await runner.runDue(), []);
    assert.equal(store.listRuns(5, blog.id).length, 1, 'missed не дублируется');
  } finally {
    store.close();
    db.close();
    safeRm(dir);
  }
});

test('scheduleRun: истёкшее окно one-off пишет missed без публикации', async () => {
  const { dir, db, store, blog } = setup();
  let publishCalls = 0;
  try {
    store.replaceForBlog(blog.id, []);
    store.createOneOff(
      blog.id,
      {
        runDate: '2026-10-24',
        timeLocal: '10:00',
        timezone: 'Europe/Moscow',
        topic: 'Праздник',
        variants: 1,
        autoPublish: true,
      },
      new Date('2026-10-01T09:00:00Z'),
    );
    ageSchedules(dir);
    const at = new Date('2026-10-24T10:00:00Z'); // 13:00 MSK
    const runner = createBlogScheduleRunner({
      blogDb: db,
      store,
      client: fakeClient(),
      getRule: () => null,
      publish: async (): Promise<PublishResult> => {
        publishCalls++;
        return { ok: true, messageId: 1 };
      },
      now: () => at,
    });

    assert.deepEqual(await runner.runDue(), []);
    const runs = store.listOneOffRuns(5, blog.id);
    assert.equal(runs[0]?.status, 'missed');
    assert.equal(runs[0]?.attempts, 0);
    assert.equal(runs[0]?.post_id, null);
    assert.equal(publishCalls, 0, 'пропущенный слот не публикуется');
  } finally {
    store.close();
    db.close();
    safeRm(dir);
  }
});

test('scheduleRun: зависший running вне окна закрывается error, missed не появляется', async () => {
  const { dir, db, store, blog } = setup();
  try {
    const [s] = store.replaceForBlog(blog.id, [
      { dayOfWeek: 6, timeLocal: '10:00', variants: 1 },
    ]);
    ageSchedules(dir);
    const runId = store.claim(
      {
        schedule: s,
        blogId: blog.id,
        slotKey: `${blog.id}:${s.id}:2026-10-24:10:00`,
        localDate: '2026-10-24',
      },
      new Date('2026-10-24T07:00:00Z'),
    );
    assert.notEqual(runId, null);

    const at = new Date('2026-10-24T10:01:00Z'); // 13:01 MSK, слот вне окна
    const runner = createBlogScheduleRunner({
      blogDb: db,
      store,
      client: fakeClient(),
      getRule: () => null,
      now: () => at,
    });
    assert.deepEqual(await runner.runDue(), []);
    assert.equal(store.getRun(runId!)?.status, 'error');
    assert.match(store.getRun(runId!)?.message ?? '', /аренда/);
    assert.equal(store.listRuns(5, blog.id).length, 1, 'missed поверх error не пишется');
  } finally {
    store.close();
    db.close();
    safeRm(dir);
  }
});

test('scheduleRun: missed не появляется для архивного блога', async () => {
  const { dir, db, store, blog } = setup();
  try {
    db.setBlogArchived(blog.id, true);
    store.replaceForBlog(blog.id, [
      { dayOfWeek: 6, timeLocal: '10:00', variants: 1 },
    ]);
    ageSchedules(dir);
    const at = new Date('2026-10-24T10:00:00Z');
    const runner = createBlogScheduleRunner({
      blogDb: db,
      store,
      client: fakeClient(),
      getRule: () => null,
      now: () => at,
    });

    assert.deepEqual(await runner.runDue(), []);
    assert.equal(store.listRuns(5, blog.id).length, 0, 'архивный блог не шумит missed');
  } finally {
    store.close();
    db.close();
    safeRm(dir);
  }
});

test('scheduleRun: orphan-слот без блога не создаёт missed', async () => {
  const { dir, db, store, blog } = setup();
  try {
    store.replaceForBlog(blog.id, []);
    store.replaceForBlog(999, [{ dayOfWeek: 6, timeLocal: '10:00', variants: 1 }]);
    ageSchedules(dir);
    const at = new Date('2026-10-24T10:00:00Z');
    const runner = createBlogScheduleRunner({
      blogDb: db,
      store,
      client: fakeClient(),
      getRule: () => null,
      now: () => at,
    });

    assert.deepEqual(await runner.runDue(), []);
    assert.equal(store.listRuns(5, 999).length, 0, 'blog_id без BlogDb не шумит missed');
  } finally {
    store.close();
    db.close();
    safeRm(dir);
  }
});

test('scheduleRun: неизвестный блог фиксируется как error, остальные слоты не рвутся', async () => {
  const { dir, db, store, now } = setup();
  try {
    store.replaceForBlog(999, [{ dayOfWeek: 6, timeLocal: '10:00', variants: 1 }]);
    ageSchedules(dir);
    const runner = createBlogScheduleRunner({
      blogDb: db,
      store,
      client: fakeClient(),
      getRule: () => null,
      now: () => now,
    });
    const outcomes = await runner.runDue();
    assert.equal(outcomes.length, 2, 'реальный блог обработан, чужой слот — ошибка');
    const missing = outcomes.find((o) => o.blogId === 999);
    assert.equal(missing?.status, 'error');
    assert.match(missing?.message ?? '', /не найден/);
  } finally {
    store.close();
    db.close();
    safeRm(dir);
  }
});

test('scheduleRun: PUT расписания внутри окна не публикует уже вышедший слот', async () => {
  const { dir, db, store, blog, now } = setup();
  try {
    const runner = createBlogScheduleRunner({
      blogDb: db,
      store,
      client: fakeClient((i) => `Текст ${i}`),
      getRule: () => null,
      now: () => now, // 10:02 MSK, слот 10:00 уже в окне
    });
    const first = await runner.runDue();
    assert.equal(first.length, 1);
    const postsAfterFirst = db.recentPosts(10, blog.id).length;

    // Пользователь меняет тему/угол и сохраняет расписание в том же окне.
    store.replaceForBlog(blog.id, [
      { dayOfWeek: 6, timeLocal: '10:00', topic: 'Новая тема', variants: 2, angle: 'short' },
    ]);
    assert.deepEqual(await runner.runDue(), [], 'occurrence уже вышел — второй публикации нет');
    assert.equal(db.recentPosts(10, blog.id).length, postsAfterFirst, 'дублей постов нет');
  } finally {
    store.close();
    db.close();
    safeRm(dir);
  }
});

test('scheduleRun: архивный блог в due-окне не claim-ится и не пишет error', async () => {
  const { dir, db, store, blog, now } = setup();
  try {
    db.setBlogArchived(blog.id, true);
    const runner = createBlogScheduleRunner({
      blogDb: db,
      store,
      client: fakeClient(),
      getRule: () => null,
      now: () => now,
    });
    assert.deepEqual(await runner.runDue(), []);
    assert.equal(store.listRuns(5, blog.id).length, 0, 'архив — пауза без error-шума');
    assert.equal(db.recentPosts(10, blog.id).length, 0, 'пост не создан');
  } finally {
    store.close();
    db.close();
    safeRm(dir);
  }
});

test('scheduleRun: angle слота задаёт первый вариант и ротацию', async () => {
  const { dir, db, store, blog, now } = setup();
  try {
    store.replaceForBlog(blog.id, [
      {
        dayOfWeek: 6,
        timeLocal: '10:00',
        topic: 'Субботняя заметка',
        variants: 2,
        angle: 'reflection',
      },
    ]);
    const runner = createBlogScheduleRunner({
      blogDb: db,
      store,
      client: fakeClient((i) => `Текст ${i}`),
      getRule: () => null,
      now: () => now,
    });
    const [outcome] = await runner.runDue();
    assert.equal(outcome.status, 'success');
    const posts = db.recentPosts(10, blog.id);
    assert.deepEqual(posts.map((p) => p.variant).sort(), [0, 2], 'reflection → human');
  } finally {
    store.close();
    db.close();
    safeRm(dir);
  }
});

test('scheduleRun: архив во время генерации отменяет публикацию', async () => {
  const { dir, db, store, blog, now } = setup();
  const calls: number[] = [];
  try {
    const runner = createBlogScheduleRunner({
      blogDb: db,
      store,
      client: fakeClient((i) => {
        // Архив включают, пока LLM пишет пост.
        db.setBlogArchived(blog.id, true);
        return `Текст ${i}`;
      }),
      getRule: () => rule(true),
      publish: async (_content, _blog, postId): Promise<PublishResult> => {
        calls.push(postId);
        return { ok: true, messageId: 1 };
      },
      now: () => now,
    });

    const [outcome] = await runner.runDue();
    assert.equal(outcome.status, 'error');
    assert.match(outcome.message, /архив/);
    assert.equal(calls.length, 0, 'публикация не выполнена');
  } finally {
    store.close();
    db.close();
    safeRm(dir);
  }
});

test('scheduleRun: смена времени слота внутри окна не публикует второй пост', async () => {
  const { dir, db, store, blog, now } = setup();
  try {
    const runner = createBlogScheduleRunner({
      blogDb: db,
      store,
      client: fakeClient((i) => `Текст ${i}`),
      getRule: () => null,
      now: () => now, // 10:02 MSK
    });
    const first = await runner.runDue();
    assert.equal(first.length, 1);
    const postsAfterFirst = db.recentPosts(10, blog.id).length;

    // Перенос слота на 09:00 (уже прошло) не должен догонять occurrence.
    store.replaceForBlog(blog.id, [
      { dayOfWeek: 6, timeLocal: '09:00', topic: 'Новое время', variants: 1 },
    ]);
    assert.deepEqual(await runner.runDue(), [], 'новое время действует со следующего occurrence');
    assert.equal(db.recentPosts(10, blog.id).length, postsAfterFirst);
  } finally {
    store.close();
    db.close();
    safeRm(dir);
  }
});
