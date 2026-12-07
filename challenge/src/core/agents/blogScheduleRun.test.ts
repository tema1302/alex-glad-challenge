// Тесты прогона расписания: генерация по теме, auto_publish, идемпотентность
// слота и ретрай публикации без дублей черновиков. Сеть/TG вырезаны.
// Дополнительно (§8 Plan-01): prompt runner≡preview, календарь fail-closed,
// blessing-ротация, валидация+corrective-retry, override, per-task модель,
// manual runNow. Preset-задачи создаются seed'ом I1 (ensureTempleSchedulePresets).

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { BlogDb } from '../db.js';
import {
  BlogScheduleStore,
  MAX_ATTEMPTS,
  ScheduleConflictError,
  ScheduleNotFoundError,
  ensureTempleSchedulePresets,
} from '../blogSchedule.js';
import type { BlogScheduleRow } from '../blogSchedule.js';
import { LlmClient } from '../client.js';
import type { AutomationRuleRow } from '../automation.js';
import type { BlogRow } from '../db.js';
import type { ChatMessage, ChatParams } from '../types.js';
import type { PublishResult } from './telegram.js';
import { ChurchCalendarError, type ChurchCalendarLookup, type ChurchDay } from '../churchCalendar.js';
import { churchValidationVerdict } from './churchPost.js';
import { CHURCH_BLESSINGS } from '../churchSchedulePresets.js';
import { assembleSchedulePrompt, createBlogScheduleRunner } from './blogScheduleRun.js';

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

interface ChatCall {
  messages: ChatMessage[];
  params: ChatParams;
}

function capturingClient(reply: (call: ChatCall, i: number) => string): {
  client: LlmClient;
  calls: ChatCall[];
} {
  const client = new LlmClient({
    baseUrl: 'http://127.0.0.1:1',
    apiKey: 'test',
    defaultModel: 'test',
  });
  const calls: ChatCall[] = [];
  client.chat = async (messages, params = {}) => {
    const call: ChatCall = { messages, params };
    calls.push(call);
    return reply(call, calls.length - 1);
  };
  return { client, calls };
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
  const blog = db.getBlogBySlug('nevsky-hram')!;
  store.replaceForBlog(blog.id, [
    { dayOfWeek: 6, timeLocal: '10:00', topic: 'Субботняя заметка', variants: 2 },
  ]);
  return { dir, db, store, blog, now: new Date('2026-10-24T07:02:00Z') };
}

// --- Preset-инфраструктура (I1 seed) ---

const TEST_DAY: ChurchDay = {
  date: '2026-12-12',
  weekday: 'суббота',
  feast: 'Тестовый праздник (fixture)',
  rank: 'feast',
  afterfeastOf: null,
  fasting: null,
  saints: ['тестовый святой'],
  readings: [],
};

function presetSetup(): {
  dir: string;
  db: BlogDb;
  store: BlogScheduleStore;
  blog: BlogRow;
  task: BlogScheduleRow;
  now: Date;
} {
  const dir = mkdtempSync(path.join(tmpdir(), 'sched-preset-'));
  const db = new BlogDb(path.join(dir, 'blog.sqlite'));
  const store = new BlogScheduleStore(path.join(dir, 'schedule.sqlite'));
  const blog = db.getBlogBySlug('nevsky-hram')!;
  ensureTempleSchedulePresets(store, blog.id);
  const task = store.list(blog.id).find((t) => t.preset_key === 'temple-saturday')!;
  // 2026-12-12T07:05:00Z = суббота 10:05 Europe/Moscow — слот 10:00 due.
  return { dir, db, store, blog, task, now: new Date('2026-12-12T07:05:00Z') };
}

function cleanup(s: { dir: string; db: BlogDb; store: BlogScheduleStore }): void {
  s.store.close();
  s.db.close();
  safeRm(s.dir);
}

function fakeCalendar(onLookup?: (date: string) => void, day: ChurchDay = TEST_DAY): ChurchCalendarLookup {
  return {
    lookup(date) {
      onLookup?.(date);
      if (date !== day.date) {
        throw new ChurchCalendarError(`Нет записи календаря на ${date}`, 'missing-day');
      }
      return day;
    },
  };
}

function blessingFromSystem(system: string): string {
  const m = system.match(/=== НАПУТСТВИЕ \(заверши пост ровно этой фразой\) ===\n([^\n]+)/);
  return m?.[1] ?? '';
}

function validPost(system: string): string {
  return `Заголовок дня\n\nКороткая притча. Спасибо за Литургию.\n\n${blessingFromSystem(system)}`;
}

const MODEL_ENV_KEYS = [
  'LLM_MODEL_ALLOWLIST',
  'DEEPSEEK_API_KEY',
  'DEEPSEEK_MODEL',
  'OPENROUTER_API_KEY',
  'OPENROUTER_MODEL',
  'LOCAL_LLM_BASE_URL',
  'LOCAL_LLM_MODEL',
] as const;

function setModelEnv(values: Partial<Record<(typeof MODEL_ENV_KEYS)[number], string>>): () => void {
  const saved = new Map<string, string | undefined>();
  for (const key of MODEL_ENV_KEYS) {
    saved.set(key, process.env[key]);
    const value = values[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return () => {
    for (const key of MODEL_ENV_KEYS) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

// --- Существующие DI-тесты (генерация/auto_publish/идемпотентность/ретрай) ---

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
    assert.match(calls[0].content, /^Невский храм/);
  } finally {
    store.close();
    db.close();
    safeRm(dir);
  }
});

test('scheduleRun: сбой публикации ретраится тем же постом, без дубля черновика', async () => {
  const { dir, db, store, blog, now } = setup();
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
      now: () => now,
    });

    const [failed] = await runner.runDue();
    assert.equal(failed.status, 'error');
    assert.match(failed.message, /tg down/);
    const postId = failed.postId;
    assert.notEqual(postId, null);
    assert.equal(db.recentPosts(10, blog.id).length, 1);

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

test('scheduleRun: сбой генерации ретраится ровно MAX_ATTEMPTS раз', async () => {
  const { dir, db, store, blog, now } = setup();
  try {
    const client = fakeClient();
    client.chat = async () => {
      throw new Error('LLM unavailable');
    };
    const runner = createBlogScheduleRunner({
      blogDb: db,
      store,
      client,
      getRule: () => null,
      now: () => now,
    });

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const [outcome] = await runner.runDue();
      assert.equal(outcome.status, 'error', `attempt ${attempt}`);
      assert.equal(outcome.postId, null);
    }
    assert.deepEqual(await runner.runDue(), [], 'лимит попыток исчерпан');
    assert.equal(db.recentPosts(10, blog.id).length, 0);
    assert.equal(store.listRuns(5)[0].attempts, MAX_ATTEMPTS);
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

// --- Prompt: runner≡preview, порядок блоков, verbatim ---

test('scheduleRun: runner≡preview на одних входах; PINNED-порядок; verbatim без шапки/угла', async () => {
  const s = presetSetup();
  try {
    // Один прошлый пост — recent-блок присутствует в промпте.
    s.db.insertPost('Прошлый пост: зачин и финал.', null, null, s.blog.id, 'Прошлая тема', 0);
    const calendar = fakeCalendar();
    const when = { localDate: '2026-12-12', seedKey: `${s.blog.id}:${s.task.id}:2026-12-12:10:00` };
    const preview = assembleSchedulePrompt(s.db, s.blog, s.task, when, calendar, 'preview');
    assert.equal(preview.calendarStatus, 'ok');
    assert.equal(preview.renderMode, 'verbatim');
    assert.ok(preview.blessing);

    const sys = preview.system;
    const iInstr = sys.indexOf('=== ИНСТРУКЦИИ ЗАДАЧИ (выполнять дословно) ===');
    const iCal = sys.indexOf('=== ЦЕРКОВНЫЙ КАЛЕНДАРЬ НА 2026-12-12 (суббота) ===');
    const iBless = sys.indexOf('=== НАПУТСТВИЕ (заверши пост ровно этой фразой) ===');
    const iRecent = sys.indexOf('=== ПОСЛЕДНИЕ ПОСТЫ (не повторяй притчи, зачины и финалы) ===');
    assert.ok(iInstr >= 0 && iCal > iInstr && iBless > iCal, 'инструкции → календарь → напутствие');
    assert.ok(iRecent > iBless, 'recent в конце system');
    assert.ok(sys.includes('1. Прошлый пост: зачин и финал.'), 'recent 8 head+tail вставлен');
    assert.ok(sys.includes('Тестовый праздник (fixture)'), 'календарь вставлен');
    assert.ok(!sys.includes('КАНАЛ (обязательно)'), 'verbatim без шапки');
    assert.ok(!sys.includes('Угол:'), 'verbatim без угла');
    assert.ok(!sys.includes('Подпись в конце'), 'verbatim без подписи');
    assert.ok(sys.includes('- Табу:') && sys.includes('- Язык:'), 'табу/язык сохранены');
    assert.ok(preview.instructionsHash.length === 8);

    const { client, calls } = capturingClient((call) => validPost(call.messages[0].content));
    let publishCalls = 0;
    const runner = createBlogScheduleRunner({
      blogDb: s.db,
      store: s.store,
      client,
      getRule: () => null,
      calendar,
      publish: async (): Promise<PublishResult> => {
        publishCalls++;
        return { ok: true, messageId: 1 };
      },
      now: () => s.now,
    });
    const [outcome] = await runner.runDue();
    assert.equal(outcome.status, 'success');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].messages[0].content, preview.system, 'system раннера ≡ preview');
    assert.equal(calls[0].messages[1].content, preview.user, 'user раннера ≡ preview');
    assert.equal(calls[0].params.temperature, 0.7, 'verbatim: фиксированная 0.7');
    assert.equal(calls[0].params.maxTokens, 2000);
    assert.equal(publishCalls, 0);
    assert.ok(outcome.message.length <= 500);
    assert.match(outcome.message, /model=default/);
    assert.match(outcome.message, /calendar=ok/);
    assert.match(outcome.message, /instructions=[0-9a-f]{8}/);
    assert.match(outcome.message, /durationMs=\d+/);
    const post = s.db.getPost(outcome.postId!);
    assert.ok(post?.content.endsWith(preview.blessing!), 'финал = серверное напутствие');
    assert.equal(post?.verdict, churchValidationVerdict([]));
  } finally {
    cleanup(s);
  }
});

test('scheduleRun: ассемблер — blessing-окно recentPosts(14, blogId), финалы окна исключены', () => {
  const s = presetSetup();
  try {
    // 15 постов, 7 различных напутствий (каждое ≥2 раз): любое окно 14 (при ties
    // created_at порядок не гарантирован) содержит все 7 использованных финалов,
    // кандидаты — оставшиеся 7. Робастно к порядку, проверяет окно на уровне ассемблера.
    const used = CHURCH_BLESSINGS.slice(0, 7);
    const unused = CHURCH_BLESSINGS.slice(7);
    for (let i = 0; i < 15; i++) {
      const finale = used[i % 7];
      s.db.insertPost(`Заголовок ${i}\n\nТело поста.\n\n${finale}`, null, null, s.blog.id, 'Тема', 0);
    }
    const calls: Array<[number, number | null | undefined]> = [];
    const original = s.db.recentPosts.bind(s.db);
    s.db.recentPosts = (limit = 10, blogId?: number | null) => {
      calls.push([limit, blogId]);
      return original(limit, blogId);
    };
    const seedKey = `${s.blog.id}:${s.task.id}:2026-12-12:10:00`;
    const preview = assembleSchedulePrompt(
      s.db,
      s.blog,
      s.task,
      { localDate: '2026-12-12', seedKey },
      fakeCalendar(),
      'preview',
    );
    assert.deepEqual(calls, [[14, s.blog.id]], 'ассемблер запрашивает recentPosts(14, blogId)');
    const blessing = preview.blessing;
    assert.ok(blessing, 'напутствие выбрано');
    assert.ok(unused.includes(blessing), 'выбрано из неиспользованных в окне 14');
    assert.ok(!used.includes(blessing), 'использованные в окне финалы исключены');
  } finally {
    cleanup(s);
  }
});

test('scheduleRun: ассемблер — recent-блок ровно 8 head+tail excerpts при 9 постах', () => {
  const s = presetSetup();
  try {
    // 9 длинных постов (>440 симв.) — recent-блок обязан содержать ровно 8 excerpts.
    for (let i = 0; i < 9; i++) {
      s.db.insertPost(`Пост ${i}. ${'а'.repeat(500)} конец ${i}`, null, null, s.blog.id, 'Тема', 0);
    }
    const preview = assembleSchedulePrompt(
      s.db,
      s.blog,
      s.task,
      { localDate: '2026-12-12', seedKey: 'g2:recent8' },
      fakeCalendar(),
      'preview',
    );
    const marker = '=== ПОСЛЕДНИЕ ПОСТЫ (не повторяй притчи, зачины и финалы) ===';
    const iRecent = preview.system.indexOf(marker);
    assert.ok(iRecent >= 0, 'recent-блок присутствует');
    const recentBlock = preview.system.slice(iRecent + marker.length).replace(/^\n/, '');
    const lines = recentBlock.split('\n').filter((l) => l.trim() !== '');
    assert.equal(lines.length, 8, 'ровно 8 excerpts при 9 постах в БД');
    lines.forEach((line, idx) => {
      assert.ok(line.startsWith(`${idx + 1}. `), `нумерация ${idx + 1}`);
      assert.ok(line.includes(' […] '), 'head+tail формат длинного поста');
    });
  } finally {
    cleanup(s);
  }
});

test('scheduleRun: preview-статусы календаря pending/missing/not-required без падения', () => {
  const s = presetSetup();
  try {
    const when = { localDate: '2026-12-12', seedKey: 'preview:test' };
    const pending: ChurchCalendarLookup = {
      lookup() {
        throw new ChurchCalendarError('не утверждены', 'pending');
      },
    };
    const p1 = assembleSchedulePrompt(s.db, s.blog, s.task, when, pending, 'preview');
    assert.equal(p1.calendarStatus, 'pending');
    assert.match(p1.system, /Данные календаря на 2026-12-12 не утверждены\/отсутствуют \(issue #353\)\. Прогон будет остановлен \(fail-closed\)\./);
    const p2 = assembleSchedulePrompt(s.db, s.blog, s.task, when, null, 'preview');
    assert.equal(p2.calendarStatus, 'missing');
    // run с pending → throw ДО генерации.
    assert.throws(() => assembleSchedulePrompt(s.db, s.blog, s.task, when, pending, 'run'), ChurchCalendarError);
    assert.throws(() => assembleSchedulePrompt(s.db, s.blog, s.task, when, null, 'run'), ChurchCalendarError);
  } finally {
    cleanup(s);
  }
  const c = setup();
  try {
    const task = c.store.list(c.blog.id)[0];
    const p = assembleSchedulePrompt(
      c.db,
      c.blog,
      task,
      { localDate: '2026-10-24', seedKey: 'preview:custom' },
      null,
      'preview',
    );
    assert.equal(p.calendarStatus, 'not-required');
    assert.equal(p.renderMode, 'default');
    assert.equal(p.blessing, null);
    assert.ok(!p.system.includes('ЦЕРКОВНЫЙ КАЛЕНДАРЬ'));
  } finally {
    cleanup(c);
  }
});

// --- Календарь fail-closed ---

test('scheduleRun: отказ календаря (pending/битый/вне coverage/weekday/missing) → error без поста', async () => {
  for (const reason of ['pending', 'invalid', 'coverage', 'weekday', 'missing-day'] as const) {
    const s = presetSetup();
    try {
      let publishCalls = 0;
      const calendar: ChurchCalendarLookup = {
        lookup() {
          throw new ChurchCalendarError('тестовый отказ календаря', reason);
        },
      };
      const { client, calls } = capturingClient(() => 'не должно вызываться');
      const runner = createBlogScheduleRunner({
        blogDb: s.db,
        store: s.store,
        client,
        getRule: () => rule(true),
        calendar,
        publish: async (): Promise<PublishResult> => {
          publishCalls++;
          return { ok: true, messageId: 1 };
        },
        now: () => s.now,
      });
      const [outcome] = await runner.runDue();
      assert.equal(outcome.status, 'error', reason);
      assert.equal(outcome.postId, null, reason);
      assert.equal(calls.length, 0, `генерация не вызывалась (${reason})`);
      assert.equal(s.db.recentPosts(10, s.blog.id).length, 0, reason);
      assert.equal(publishCalls, 0, reason);
      assert.match(outcome.message, /календар/, reason);
    } finally {
      cleanup(s);
    }
  }
});

test('scheduleRun: без DI-календаря production-placeholder → fail-closed error', async () => {
  const s = presetSetup();
  try {
    const runner = createBlogScheduleRunner({
      blogDb: s.db,
      store: s.store,
      client: fakeClient(),
      getRule: () => null,
      now: () => s.now,
    });
    const [outcome] = await runner.runDue();
    assert.equal(outcome.status, 'error');
    assert.equal(outcome.postId, null);
    assert.equal(s.db.recentPosts(10, s.blog.id).length, 0);
    assert.match(outcome.message, /не утверждены/);
  } finally {
    cleanup(s);
  }
});

test('scheduleRun: lookup по slot.localDate (вчерашний сдвиг окна), не по сегодня сервера', async () => {
  const s = presetSetup();
  try {
    s.store.updateSchedule(s.blog.id, s.task.id, { timeLocal: '23:30' });
    const task = s.store.getSchedule(s.blog.id, s.task.id)!;
    const dates: string[] = [];
    const calendar = fakeCalendar((d) => dates.push(d));
    // 2026-12-12T21:10:00Z = воскресенье 13.12 00:10 MSK; субботний слот 23:30 в окне.
    const now = new Date('2026-12-12T21:10:00Z');
    const { client } = capturingClient((call) => validPost(call.messages[0].content));
    const runner = createBlogScheduleRunner({
      blogDb: s.db,
      store: s.store,
      client,
      getRule: () => null,
      calendar,
      now: () => now,
    });
    const [outcome] = await runner.runDue();
    assert.equal(outcome.status, 'success');
    assert.deepEqual(dates, ['2026-12-12'], 'вчерашняя локальная дата слота');
    assert.equal(outcome.slotKey, `${s.blog.id}:${task.id}:2026-12-12:23:30`);
  } finally {
    cleanup(s);
  }
});

// --- Blessing: детерминизм ретрая того же слота ---

test('scheduleRun: ретрай того же слота → то же напутствие (seed от slotKey)', async () => {
  const s = presetSetup();
  try {
    const { client, calls } = capturingClient((call, i) => {
      if (i === 0) throw new Error('LLM unavailable');
      return validPost(call.messages[0].content);
    });
    const runner = createBlogScheduleRunner({
      blogDb: s.db,
      store: s.store,
      client,
      getRule: () => null,
      calendar: fakeCalendar(),
      now: () => s.now,
    });
    const [failed] = await runner.runDue();
    assert.equal(failed.status, 'error');
    const [ok] = await runner.runDue();
    assert.equal(ok.status, 'success');
    assert.equal(calls.length, 2);
    const b1 = blessingFromSystem(calls[0].messages[0].content);
    const b2 = blessingFromSystem(calls[1].messages[0].content);
    assert.ok(b1 !== '');
    assert.equal(b1, b2, 'тот же slotKey → то же напутствие');
    assert.ok(s.db.getPost(ok.postId!)?.content.endsWith(b2));
  } finally {
    cleanup(s);
  }
});

// --- Валидация: провал → corrective-retry → черновик+warning ---

test('scheduleRun: провал валидации → один corrective-retry → черновик+warning, без публикации', async () => {
  const s = presetSetup();
  try {
    s.store.updateSchedule(s.blog.id, s.task.id, { autoPublish: true });
    let publishCalls = 0;
    const { client, calls } = capturingClient(() => 'Заголовок\n\nТело.\n\nЧужой финал.');
    const runner = createBlogScheduleRunner({
      blogDb: s.db,
      store: s.store,
      client,
      getRule: () => rule(true),
      calendar: fakeCalendar(),
      publish: async (): Promise<PublishResult> => {
        publishCalls++;
        return { ok: true, messageId: 1 };
      },
      now: () => s.now,
    });
    const [outcome] = await runner.runDue();
    assert.equal(outcome.status, 'success', 'черновик создан');
    assert.notEqual(outcome.postId, null);
    assert.equal(calls.length, 2, 'ровно один corrective-retry');
    assert.equal(calls[0].messages[0].content, calls[1].messages[0].content, 'тот же system');
    const correctiveUser = calls[1].messages[1].content;
    assert.match(correctiveUser, /=== НАРУШЕНИЯ/);
    assert.match(correctiveUser, /finale-mismatch/);
    const blessing = blessingFromSystem(calls[0].messages[0].content);
    assert.ok(correctiveUser.includes(`Заверши пост ровно фразой: ${blessing}`));
    assert.equal(publishCalls, 0, 'warning-verdict блокирует публикацию даже при override=1');
    const post = s.db.getPost(outcome.postId!)!;
    assert.deepEqual(JSON.parse(post.verdict!), {
      kind: 'church-validation',
      status: 'warning',
      violations: ['finale-mismatch'],
    });
    assert.match(outcome.message, /warning: finale-mismatch/);
    assert.ok(outcome.message.length <= 500);
  } finally {
    cleanup(s);
  }
});

test('scheduleRun: ретрай слота НЕ публикует warned-черновик при override=1', async () => {
  const s = presetSetup();
  try {
    s.store.updateSchedule(s.blog.id, s.task.id, { autoPublish: true });
    // Симуляция прошлой попытки: пост создан (warning), run завершился error.
    const warnedId = s.db.insertPost(
      'Заголовок\n\nТело.\n\nЧужой финал.',
      null,
      churchValidationVerdict(['finale-mismatch']),
      s.blog.id,
      s.task.title,
      0,
    );
    const slot = s.store.due(s.now, 180)[0];
    const runId = s.store.claim(slot, s.now);
    assert.ok(runId !== null);
    s.store.finish(runId, 'error', warnedId, 'tg down', s.now);

    let publishCalls = 0;
    const runner = createBlogScheduleRunner({
      blogDb: s.db,
      store: s.store,
      client: fakeClient(),
      getRule: () => rule(true),
      calendar: fakeCalendar(),
      publish: async (): Promise<PublishResult> => {
        publishCalls++;
        return { ok: true, messageId: 1 };
      },
      now: () => s.now,
    });
    const [outcome] = await runner.runDue();
    assert.equal(outcome.status, 'success');
    assert.equal(outcome.postId, warnedId);
    assert.equal(publishCalls, 0, 'warned-черновик не публикуется ретраем');
    assert.match(outcome.message, /warning валидации/);
    assert.equal(s.db.recentPosts(10, s.blog.id).length, 1, 'дубля нет');
  } finally {
    cleanup(s);
  }
});

// --- auto_publish override: наследование null/0/1 в обоих путях ---

async function overrideRunScenario(
  autoPublish: boolean | null,
  ruleAuto: boolean | null,
): Promise<number> {
  const s = setup();
  try {
    s.store.replaceForBlog(s.blog.id, [{ dayOfWeek: 6, timeLocal: '10:00', topic: 'Праздник', variants: 1 }]);
    const task = s.store.list(s.blog.id)[0];
    s.store.updateSchedule(s.blog.id, task.id, { autoPublish });
    let publishCalls = 0;
    const runner = createBlogScheduleRunner({
      blogDb: s.db,
      store: s.store,
      client: fakeClient(),
      getRule: () => (ruleAuto === null ? null : rule(ruleAuto)),
      publish: async (): Promise<PublishResult> => {
        publishCalls++;
        return { ok: true, messageId: 1 };
      },
      now: () => s.now,
    });
    const [outcome] = await runner.runDue();
    assert.equal(outcome.status, 'success');
    return publishCalls;
  } finally {
    cleanup(s);
  }
}

test('scheduleRun: override null наследует правило, 0 защищает, 1 публикует (runSlot)', async () => {
  assert.equal(await overrideRunScenario(null, true), 1, 'null + правило 1 → публикуем');
  assert.equal(await overrideRunScenario(false, true), 0, '0 + правило 1 → черновик');
  assert.equal(await overrideRunScenario(true, false), 1, '1 + правило 0 → публикуем');
  assert.equal(await overrideRunScenario(true, null), 1, '1 + нет правила → публикуем');
  assert.equal(await overrideRunScenario(null, null), 0, 'null + нет правила → черновик');
});

async function overrideRetryScenario(autoPublish: boolean, ruleAuto: boolean): Promise<{
  publishCalls: number;
  message: string;
}> {
  const s = setup();
  try {
    s.store.replaceForBlog(s.blog.id, [{ dayOfWeek: 6, timeLocal: '10:00', topic: 'Праздник', variants: 1 }]);
    const task = s.store.list(s.blog.id)[0];
    s.store.updateSchedule(s.blog.id, task.id, { autoPublish });
    const postId = s.db.insertPost('Невский храм на Доваторцев: Текст', null, null, s.blog.id, 'Праздник', 0);
    const slot = s.store.due(s.now, 180)[0];
    const runId = s.store.claim(slot, s.now);
    assert.ok(runId !== null);
    s.store.finish(runId, 'error', postId, 'tg down', s.now);
    let publishCalls = 0;
    const runner = createBlogScheduleRunner({
      blogDb: s.db,
      store: s.store,
      client: fakeClient(),
      getRule: () => rule(ruleAuto),
      publish: async (): Promise<PublishResult> => {
        publishCalls++;
        return { ok: true, messageId: 1 };
      },
      now: () => s.now,
    });
    const [outcome] = await runner.runDue();
    assert.equal(outcome.status, 'success');
    assert.equal(outcome.postId, postId);
    return { publishCalls, message: outcome.message };
  } finally {
    cleanup(s);
  }
}

test('scheduleRun: override в retryExistingPost (0 защищает от правила 1; 1 публикует)', async () => {
  const guarded = await overrideRetryScenario(false, true);
  assert.equal(guarded.publishCalls, 0);
  assert.equal(guarded.message, 'Черновик уже создан (без автопубликации)');
  const published = await overrideRetryScenario(true, false);
  assert.equal(published.publishCalls, 1);
  assert.equal(published.message, 'Ранее созданный вариант опубликован в TG');
});

// --- Per-task модель ---

test('scheduleRun: cloud-модель — bare-id дошёл до chat params.model', async () => {
  const restore = setModelEnv({ LLM_MODEL_ALLOWLIST: 'cloud:test-model' });
  const s = setup();
  try {
    s.store.replaceForBlog(s.blog.id, [{ dayOfWeek: 6, timeLocal: '10:00', topic: 'Праздник', variants: 1 }]);
    const task = s.store.list(s.blog.id)[0];
    s.store.updateSchedule(s.blog.id, task.id, { model: 'cloud:test-model' });
    const { client, calls } = capturingClient(() => 'Текст');
    const runner = createBlogScheduleRunner({
      blogDb: s.db,
      store: s.store,
      client,
      getRule: () => null,
      now: () => s.now,
    });
    const [outcome] = await runner.runDue();
    assert.equal(outcome.status, 'success');
    assert.equal(calls[0].params.model, 'test-model');
    assert.match(outcome.message, /model=cloud:test-model/);
  } finally {
    cleanup(s);
    restore();
  }
});

test('scheduleRun: local-модель — DI-фабрика получает задачу (модель в конструкторе)', async () => {
  const restore = setModelEnv({ LLM_MODEL_ALLOWLIST: 'local:test-local' });
  const s = setup();
  try {
    s.store.replaceForBlog(s.blog.id, [{ dayOfWeek: 6, timeLocal: '10:00', topic: 'Праздник', variants: 1 }]);
    const task = s.store.list(s.blog.id)[0];
    s.store.updateSchedule(s.blog.id, task.id, { model: 'local:test-local' });
    const seen: Array<string | null> = [];
    const { client, calls } = capturingClient(() => 'Текст');
    const runner = createBlogScheduleRunner({
      blogDb: s.db,
      store: s.store,
      // Фабрика (web: pickTaskLlmClient) конструирует клиент С моделью задачи.
      client: (t: BlogScheduleRow) => {
        seen.push(t.model);
        return client;
      },
      getRule: () => null,
      now: () => s.now,
    });
    const [outcome] = await runner.runDue();
    assert.equal(outcome.status, 'success');
    assert.deepEqual(seen, ['local:test-local'], 'фабрика вызвана с задачей, не zero-arg');
    assert.equal(calls[0].params.model, 'test-local', 'для local параметр безвреден');
  } finally {
    cleanup(s);
    restore();
  }
});

test('scheduleRun: модель вне allowlist → fail-closed error, поста нет', async () => {
  const restore = setModelEnv({ LLM_MODEL_ALLOWLIST: 'cloud:good-model' });
  const s = setup();
  try {
    s.store.replaceForBlog(s.blog.id, [{ dayOfWeek: 6, timeLocal: '10:00', topic: 'Праздник', variants: 1 }]);
    const task = s.store.list(s.blog.id)[0];
    s.store.updateSchedule(s.blog.id, task.id, { model: 'cloud:evil-model' });
    const { client, calls } = capturingClient(() => 'Текст');
    const runner = createBlogScheduleRunner({
      blogDb: s.db,
      store: s.store,
      client,
      getRule: () => rule(true),
      now: () => s.now,
    });
    const [outcome] = await runner.runDue();
    assert.equal(outcome.status, 'error');
    assert.equal(outcome.postId, null);
    assert.equal(calls.length, 0);
    assert.equal(s.db.recentPosts(10, s.blog.id).length, 0);
    assert.match(outcome.message, /allowlist/);
  } finally {
    cleanup(s);
    restore();
  }
});

// --- runNow: manual-слот, всегда черновик ---

test('scheduleRun: runNow — manual slot_key, черновик при override=1, календарный claim проходит', async () => {
  const s = setup();
  try {
    s.store.replaceForBlog(s.blog.id, [{ dayOfWeek: 6, timeLocal: '10:00', topic: 'Праздник', variants: 1 }]);
    const task = s.store.list(s.blog.id)[0];
    s.store.updateSchedule(s.blog.id, task.id, { autoPublish: true });
    let publishCalls = 0;
    const runner = createBlogScheduleRunner({
      blogDb: s.db,
      store: s.store,
      client: fakeClient(),
      getRule: () => rule(true),
      publish: async (): Promise<PublishResult> => {
        publishCalls++;
        return { ok: true, messageId: 1 };
      },
      now: () => s.now,
    });
    const manual = await runner.runNow(s.blog.id, task.id);
    assert.equal(manual.status, 'success');
    assert.equal(manual.slotKey, `manual:${task.id}:${s.now.getTime()}`);
    assert.notEqual(manual.postId, null);
    assert.equal(publishCalls, 0, 'forceDraft: publish не вызывается никогда');
    assert.equal(s.db.recentPosts(10, s.blog.id).length, 1);

    // Календарный слот не занят manual-ключом: claim проходит.
    const [due] = await runner.runDue();
    assert.equal(due.status, 'success');
    assert.equal(due.slotKey, `${s.blog.id}:${task.id}:2026-10-24:10:00`);
    assert.equal(s.db.recentPosts(10, s.blog.id).length, 2);
    assert.equal(publishCalls, 1, 'календарный прогон публикует по override=1');
  } finally {
    cleanup(s);
  }
});

test('scheduleRun: runNow preset — календарь по сегодняшней localDate, forceDraft', async () => {
  const s = presetSetup();
  try {
    s.store.updateSchedule(s.blog.id, s.task.id, { autoPublish: true });
    const dates: string[] = [];
    let publishCalls = 0;
    const { client } = capturingClient((call) => validPost(call.messages[0].content));
    const runner = createBlogScheduleRunner({
      blogDb: s.db,
      store: s.store,
      client,
      getRule: () => rule(true),
      calendar: fakeCalendar((d) => dates.push(d)),
      publish: async (): Promise<PublishResult> => {
        publishCalls++;
        return { ok: true, messageId: 1 };
      },
      now: () => s.now,
    });
    const manual = await runner.runNow(s.blog.id, s.task.id);
    assert.equal(manual.status, 'success');
    assert.deepEqual(dates, ['2026-12-12'], 'сегодняшняя localDate');
    assert.equal(publishCalls, 0);
    assert.equal(s.db.getPost(manual.postId!)?.verdict, churchValidationVerdict([]));
  } finally {
    cleanup(s);
  }
});

test('scheduleRun: canary-publish бросает → run=error (тройная защита оператора)', async () => {
  const s = setup();
  try {
    s.store.replaceForBlog(s.blog.id, [{ dayOfWeek: 6, timeLocal: '10:00', topic: 'Праздник', variants: 1 }]);
    const task = s.store.list(s.blog.id)[0];
    s.store.updateSchedule(s.blog.id, task.id, { autoPublish: true });
    const runner = createBlogScheduleRunner({
      blogDb: s.db,
      store: s.store,
      client: fakeClient(),
      getRule: () => rule(true),
      publish: async (): Promise<PublishResult> => {
        throw new Error('canary-publish: публикация запрещена');
      },
      now: () => s.now,
    });
    const [outcome] = await runner.runDue();
    assert.equal(outcome.status, 'error');
    assert.notEqual(outcome.postId, null, 'пост создан, публикация упала');
    assert.match(outcome.message, /canary-publish/);
  } finally {
    cleanup(s);
  }
});

test('scheduleRun: runNow disabled/archived/missing → typed conflict', async () => {
  const s = setup();
  try {
    const task = s.store.list(s.blog.id)[0];
    const runner = createBlogScheduleRunner({
      blogDb: s.db,
      store: s.store,
      client: fakeClient(),
      getRule: () => null,
      now: () => s.now,
    });
    s.store.updateSchedule(s.blog.id, task.id, { enabled: false });
    await assert.rejects(() => runner.runNow(s.blog.id, task.id), ScheduleConflictError);
    await assert.rejects(() => runner.runNow(s.blog.id, 99999), ScheduleConflictError);

    s.store.updateSchedule(s.blog.id, task.id, { enabled: true });
    s.db.setBlogArchived(s.blog.id, true);
    await assert.rejects(() => runner.runNow(s.blog.id, task.id), ScheduleConflictError);
    s.db.setBlogArchived(s.blog.id, false);

    // Осиротевшая задача чужого блога: блог не найден → ScheduleNotFoundError.
    s.store.replaceForBlog(999, [{ dayOfWeek: 6, timeLocal: '10:00', variants: 1 }]);
    const orphan = s.store.list(999)[0];
    await assert.rejects(() => runner.runNow(999, orphan.id), ScheduleNotFoundError);
    assert.equal(s.db.recentPosts(10, s.blog.id).length, 0, 'никаких постов');
  } finally {
    cleanup(s);
  }
});

test('scheduleRun: message ошибки retryExistingPost обрезается до 500 (L2)', async () => {
  const s = setup();
  try {
    s.store.replaceForBlog(s.blog.id, [{ dayOfWeek: 6, timeLocal: '10:00', topic: 'Праздник', variants: 1 }]);
    const task = s.store.list(s.blog.id)[0];
    s.store.updateSchedule(s.blog.id, task.id, { autoPublish: true });
    const postId = s.db.insertPost('Невский храм на Доваторцев: Текст', null, null, s.blog.id, 'Праздник', 0);
    const slot = s.store.due(s.now, 180)[0];
    const runId = s.store.claim(slot, s.now);
    assert.ok(runId !== null);
    s.store.finish(runId, 'error', postId, 'tg down', s.now);
    const longError = 'ошибка публикации '.repeat(60); // > 500 символов
    const runner = createBlogScheduleRunner({
      blogDb: s.db,
      store: s.store,
      client: fakeClient(),
      getRule: () => rule(true),
      publish: async (): Promise<PublishResult> => {
        throw new Error(longError);
      },
      now: () => s.now,
    });
    const [outcome] = await runner.runDue();
    assert.equal(outcome.status, 'error');
    assert.equal(outcome.postId, postId);
    assert.equal(outcome.message.length, 500, 'outcome.message симметрично finish/runSlot');
  } finally {
    cleanup(s);
  }
});
