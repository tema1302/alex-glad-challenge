// Unit: /api/blogs/[slug]/schedule (+ /[id], /[id]/run) — контракт расписания v2.
// Auth реальный (cookie); db/schedule-сервис/env/баррель замоканы как границы.
// GET аддитивен (старые поля Android-контракта целы, autoPublish: boolean|null);
// POST/PATCH/DELETE/run — коды 400/401/404/409/503; PUT preserve-by-slot
// делегируется store (моки границ). Main-регрессии: autoPublishMode/angle,
// missed-статус, humanize ошибок, per-blog listRuns(10, blogId).
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

process.env.WEB_AUTH_SECRET = 'test-secret-for-vitest';
process.env.WEB_ADMIN_PASSWORD = 'test-password';

const mocks = vi.hoisted(() => {
  class ScheduleConflictError extends Error {}
  class ScheduleNotFoundError extends Error {}
  return {
    ScheduleConflictError,
    ScheduleNotFoundError,
    getBlogBySlug: vi.fn(),
    list: vi.fn(),
    listRuns: vi.fn(),
    replaceForBlog: vi.fn(),
    getSchedule: vi.fn(),
    createSchedule: vi.fn(),
    updateSchedule: vi.fn(),
    deleteSchedule: vi.fn(),
    runNow: vi.fn(),
    publishToTelegram: vi.fn(),
    isBlogTasksV2Enabled: vi.fn(),
    getModelAllowlist: vi.fn(),
    // Core-хелпер: -1 → null (inherit), 0 → false, 1 → true.
    autoPublishFromColumn: (v: number): boolean | null =>
      v === 1 ? true : v === 0 ? false : null,
  };
});

vi.mock('../../lib/server/db', () => ({
  getBlogDb: vi.fn(() => ({ getBlogBySlug: mocks.getBlogBySlug })),
  withDb: vi.fn((fn: () => unknown) => fn()),
}));

vi.mock('../../lib/server/blog-schedule-service', () => ({
  getBlogScheduleStore: vi.fn(() => ({
    list: mocks.list,
    listRuns: mocks.listRuns,
    replaceForBlog: mocks.replaceForBlog,
    getSchedule: mocks.getSchedule,
    createSchedule: mocks.createSchedule,
    updateSchedule: mocks.updateSchedule,
    deleteSchedule: mocks.deleteSchedule,
  })),
  getBlogScheduleRunner: vi.fn(() => ({ runNow: mocks.runNow })),
}));

// Баррель — граница: роутам нужны типизированные ошибки core (I1) и DTO-хелпер.
vi.mock('../../lib/server/challenge', () => ({
  ScheduleConflictError: mocks.ScheduleConflictError,
  ScheduleNotFoundError: mocks.ScheduleNotFoundError,
  autoPublishFromColumn: mocks.autoPublishFromColumn,
}));

vi.mock('../../lib/server/env', () => ({
  isBlogTasksV2Enabled: mocks.isBlogTasksV2Enabled,
  getModelAllowlist: mocks.getModelAllowlist,
}));

// Роут не публикует сам: черновик гарантирован core forceDraft внутри runNow.
vi.mock('../../lib/server/tg-publish', () => ({
  publishToTelegram: mocks.publishToTelegram,
}));

type ScheduleCtx = { params: Promise<{ slug: string }> };
type IdCtx = { params: Promise<{ slug: string; id: string }> };

let GET: (req: NextRequest, ctx: ScheduleCtx) => Promise<Response>;
let PUT: (req: NextRequest, ctx: ScheduleCtx) => Promise<Response>;
let POST: (req: NextRequest, ctx: ScheduleCtx) => Promise<Response>;
let PATCH: (req: NextRequest, ctx: IdCtx) => Promise<Response>;
let DELETE: (req: NextRequest, ctx: IdCtx) => Promise<Response>;
let RUN: (req: NextRequest, ctx: IdCtx) => Promise<Response>;
let createSessionValue: () => string;

beforeAll(async () => {
  ({ GET, PUT, POST } = await import('../../app/api/blogs/[slug]/schedule/route'));
  ({ PATCH, DELETE } = await import('../../app/api/blogs/[slug]/schedule/[id]/route'));
  ({ POST: RUN } = await import('../../app/api/blogs/[slug]/schedule/[id]/run/route'));
  ({ createSessionValue } = await import('../../lib/auth'));
}, 30_000);

const BLOG = { id: 7, slug: 'nevsky-hram', name: 'Невский храм' };

const ROW = {
  id: 3,
  blog_id: 7,
  day_of_week: 6,
  time_local: '10:00',
  timezone: 'Europe/Moscow',
  topic: 'Субботняя заметка',
  title: 'Субботний пост',
  instructions: 'Пиши дословно.',
  model: 'cloud:deepseek-chat',
  preset_key: 'temple-saturday',
  variants: 1,
  enabled: 1,
  auto_publish: 0,
  angle: null,
  created_at: '2026-10-01 10:00:00',
  updated_at: '2026-10-01 10:00:00',
};

const MANUAL_RUN = {
  id: 42,
  schedule_id: 3,
  blog_id: 7,
  slot_key: 'manual:3:1765000000000',
  status: 'success',
  attempts: 1,
  post_id: 55,
  message: 'Создано вариантов: 1 (черновики)',
  started_at: '2026-12-07T07:00:00.000Z',
  finished_at: '2026-12-07T07:00:02.000Z',
};

beforeEach(() => {
  mocks.getBlogBySlug.mockReset().mockReturnValue(BLOG);
  mocks.list.mockReset().mockReturnValue([ROW]);
  mocks.listRuns.mockReset().mockImplementation(
    (limit: number, blogId?: number) =>
      [
        {
          id: 9,
          schedule_id: 3,
          blog_id: 7,
          slot_key: '7:3:2026-10-24:10:00',
          status: 'success',
          attempts: 1,
          post_id: 55,
          message: 'Создано вариантов: 1',
          started_at: '2026-10-24T07:00:00.000Z',
          finished_at: '2026-10-24T07:00:02.000Z',
        },
        {
          id: 8,
          schedule_id: 3,
          blog_id: 99,
          slot_key: '99:3:2026-10-24:10:00',
          status: 'error',
          attempts: 1,
          post_id: null,
          message: 'чужой блог',
          started_at: '2026-10-24T07:00:00.000Z',
          finished_at: '2026-10-24T07:00:01.000Z',
        },
      ]
        .filter((r) => (blogId === undefined ? true : r.blog_id === blogId))
        .slice(0, limit),
  );
  // Мок store-замены повторяет контракт preserve-by-slot (семантику защищает core):
  // absent → сохранённое значение, null → очистка, значение → применение.
  mocks.replaceForBlog.mockReset().mockImplementation(
    (_blogId: number, entries: Array<Record<string, unknown>>) =>
      entries.map((e, i) => ({
        ...ROW,
        id: i + 1,
        day_of_week: e.dayOfWeek,
        time_local: e.timeLocal,
        timezone: e.timezone ?? 'Europe/Moscow',
        topic: e.topic ?? '',
        variants: e.variants ?? 1,
        auto_publish: e.autoPublish === true ? 1 : e.autoPublish === false ? 0 : -1,
        angle: (e.angle as string | null | undefined) ?? null,
        enabled: e.enabled === false ? 0 : 1,
        title: e.title === null ? '' : (e.title ?? ROW.title),
        instructions: e.instructions === null ? '' : (e.instructions ?? ROW.instructions),
        model: e.model === null ? null : (e.model ?? ROW.model),
      })),
  );
  mocks.getSchedule.mockReset().mockReturnValue(ROW);
  mocks.createSchedule.mockReset().mockImplementation(
    (_blogId: number, input: Record<string, unknown>) => ({
      ...ROW,
      id: 10,
      day_of_week: input.dayOfWeek,
      time_local: input.timeLocal,
      timezone: input.timezone ?? 'Europe/Moscow',
      topic: input.topic ?? '',
      title: input.title ?? '',
      instructions: input.instructions ?? '',
      model: input.model ?? null,
      preset_key: null,
      variants: input.variants ?? 1,
      enabled: input.enabled === false ? 0 : 1,
      auto_publish: input.autoPublish === true ? 1 : input.autoPublish === false ? 0 : -1,
      angle: (input.angle as string | null | undefined) ?? null,
    }),
  );
  mocks.updateSchedule.mockReset().mockImplementation(
    (_blogId: number, _id: number, patch: Record<string, unknown>) => ({
      ...ROW,
      day_of_week: patch.dayOfWeek ?? ROW.day_of_week,
      time_local: patch.timeLocal ?? ROW.time_local,
      title: patch.title === null ? '' : (patch.title ?? ROW.title),
      instructions: patch.instructions === null ? '' : (patch.instructions ?? ROW.instructions),
      model: patch.model === null ? null : (patch.model ?? ROW.model),
      auto_publish:
        patch.autoPublish === null
          ? -1
          : patch.autoPublish === undefined
            ? ROW.auto_publish
            : patch.autoPublish
              ? 1
              : 0,
      enabled: patch.enabled === undefined ? ROW.enabled : patch.enabled ? 1 : 0,
    }),
  );
  mocks.deleteSchedule.mockReset().mockReturnValue(true);
  mocks.runNow.mockReset().mockResolvedValue({
    kind: 'weekly',
    scheduleId: 3,
    blogId: 7,
    slotKey: 'manual:3:1765000000000',
    status: 'success',
    postId: 55,
    message: 'Создано вариантов: 1 (черновики)',
  });
  mocks.publishToTelegram.mockReset().mockResolvedValue({ ok: true, messageId: 1 });
  mocks.isBlogTasksV2Enabled.mockReset().mockReturnValue(true);
  mocks.getModelAllowlist.mockReset().mockReturnValue(['cloud:deepseek-chat', 'local:qwen3.5:4b']);
});

function req(
  method: string,
  body?: unknown,
  auth = true,
  path = '/api/blogs/nevsky-hram/schedule',
): NextRequest {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (auth) headers.cookie = `admin_session=${createSessionValue()}`;
  return new NextRequest(`http://127.0.0.1:3000${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function ctx(slug = 'nevsky-hram'): ScheduleCtx {
  return { params: Promise.resolve({ slug }) };
}

function idCtx(id = '3', slug = 'nevsky-hram'): IdCtx {
  return { params: Promise.resolve({ slug, id }) };
}

const CREATE_BODY = { title: 'Новая задача', dayOfWeek: 6, timeLocal: '10:00' };

describe('/api/blogs/[slug]/schedule — GET', () => {
  it('GET без auth → 401', async () => {
    const res = await GET(req('GET', undefined, false), ctx());
    expect(res.status).toBe(401);
  });

  it('GET неизвестный блог → 404', async () => {
    mocks.getBlogBySlug.mockReturnValue(null);
    const res = await GET(req('GET'), ctx('ghost'));
    expect(res.status).toBe(404);
  });

  it('GET аддитивен: старые поля целы, новые присутствуют, features.tasksV2', async () => {
    const res = await GET(req('GET'), ctx());
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    await expect(res.json()).resolves.toMatchObject({
      ok: true,
      blog: BLOG,
      schedules: [
        {
          id: 3,
          dayOfWeek: 6,
          timeLocal: '10:00',
          timezone: 'Europe/Moscow',
          topic: 'Субботняя заметка',
          variants: 1,
          autoPublish: false,
          angle: null,
          enabled: true,
          createdAt: '2026-10-01 10:00:00',
          updatedAt: '2026-10-01 10:00:00',
          title: 'Субботний пост',
          instructions: 'Пиши дословно.',
          model: 'cloud:deepseek-chat',
          presetKey: 'temple-saturday',
        },
      ],
      runs: [{ id: 9, status: 'success', postId: 55, attempts: 1 }],
      features: { tasksV2: true },
    });
    // S6: фильтр per-blog ушёл в store (SQL WHERE) — route больше не режет хвост.
    expect(mocks.listRuns).toHaveBeenCalledWith(10, 7);
  });

  it('GET: inherit (-1) маппится в null; angle сохраняется', async () => {
    mocks.list.mockReturnValue([
      { ...ROW, model: null, preset_key: null, auto_publish: -1, angle: 'short' },
    ]);
    const res = await GET(req('GET'), ctx());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.schedules[0]).toMatchObject({
      model: null,
      presetKey: null,
      autoPublish: null,
      angle: 'short',
    });
  });

  it('GET: autoPublish=true и неизвестный preset_key → null', async () => {
    mocks.list.mockReturnValue([{ ...ROW, auto_publish: 1, preset_key: 'custom' }]);
    const res = await GET(req('GET'), ctx());
    const body = await res.json();
    expect(body.schedules[0]).toMatchObject({ autoPublish: true, presetKey: null });
  });

  it('GET при выключенном флаге работает: features.tasksV2=false', async () => {
    mocks.isBlogTasksV2Enabled.mockReturnValue(false);
    const res = await GET(req('GET'), ctx());
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ features: { tasksV2: false } });
  });

  it('GET отдаёт слоты и только запуски этого блога', async () => {
    // Лимит и per-blog фильтр — контракт store (listRuns(10, blogId)); мок
    // границы повторяет его, route не режет хвост повторно.
    mocks.listRuns.mockImplementation((limit: number) =>
      Array.from({ length: 12 }, (_, i) => ({
        id: 100 + i,
        schedule_id: 3,
        blog_id: 7,
        slot_key: `7:3:2026-10-${i}:10:00`,
        status: 'success',
        attempts: 1,
        post_id: null,
        message: '',
        started_at: '2026-10-24T07:00:00.000Z',
        finished_at: null,
      })).slice(0, limit),
    );
    const res = await GET(req('GET'), ctx());
    const body = await res.json();
    expect(body.runs).toHaveLength(10);
    expect(mocks.listRuns).toHaveBeenCalledWith(10, 7);
  });

  // main-регрессия: статус missed отдаётся как есть (UI переводит «пропущен»).
  it('GET отдаёт missed-статус без маппинга', async () => {
    mocks.listRuns.mockReturnValue([
      {
        id: 10,
        schedule_id: 3,
        blog_id: 7,
        slot_key: '7:3:2026-10-24:10:00',
        status: 'missed',
        attempts: 0,
        post_id: null,
        message: 'Слот 2026-10-24 10:00 (Europe/Moscow) пропущен: окно 180 мин истекло',
        started_at: '2026-10-24T10:01:00.000Z',
        finished_at: '2026-10-24T10:01:00.000Z',
      },
    ]);
    const res = await GET(req('GET'), ctx());
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      runs: [
        {
          status: 'missed',
          attempts: 0,
          postId: null,
          message: expect.stringContaining('пропущен'),
        },
      ],
    });
  });
});

describe('/api/blogs/[slug]/schedule — POST create', () => {
  it('POST без auth → 401', async () => {
    const res = await POST(req('POST', CREATE_BODY, false), ctx());
    expect(res.status).toBe(401);
    expect(mocks.createSchedule).not.toHaveBeenCalled();
  });

  it('POST при выключенном флаге → 503, без записи', async () => {
    mocks.isBlogTasksV2Enabled.mockReturnValue(false);
    const res = await POST(req('POST', CREATE_BODY), ctx());
    expect(res.status).toBe(503);
    expect(mocks.createSchedule).not.toHaveBeenCalled();
  });

  it('POST без title → 400', async () => {
    const res = await POST(req('POST', { dayOfWeek: 6, timeLocal: '10:00' }), ctx());
    expect(res.status).toBe(400);
    expect(mocks.createSchedule).not.toHaveBeenCalled();
  });

  it('POST title > 50 → 400', async () => {
    const res = await POST(req('POST', { ...CREATE_BODY, title: 'я'.repeat(51) }), ctx());
    expect(res.status).toBe(400);
  });

  it('POST невалидное время → 400', async () => {
    const res = await POST(req('POST', { ...CREATE_BODY, timeLocal: '9:00' }), ctx());
    expect(res.status).toBe(400);
  });

  it('POST instructions > 8000 → 400 (отказ, не обрезка)', async () => {
    const res = await POST(req('POST', { ...CREATE_BODY, instructions: 'и'.repeat(8001) }), ctx());
    expect(res.status).toBe(400);
  });

  it('POST модель неверного формата → 400', async () => {
    const res = await POST(req('POST', { ...CREATE_BODY, model: 'gpt-4' }), ctx());
    expect(res.status).toBe(400);
    expect(mocks.createSchedule).not.toHaveBeenCalled();
  });

  it('POST модель вне allowlist → 400', async () => {
    const res = await POST(req('POST', { ...CREATE_BODY, model: 'cloud:unknown' }), ctx());
    expect(res.status).toBe(400);
    expect(mocks.createSchedule).not.toHaveBeenCalled();
  });

  it('POST model=null допустим даже при пустом allowlist', async () => {
    mocks.getModelAllowlist.mockReturnValue([]);
    const res = await POST(req('POST', { ...CREATE_BODY, model: null }), ctx());
    expect(res.status).toBe(201);
  });

  it('POST неизвестный блог → 404', async () => {
    mocks.getBlogBySlug.mockReturnValue(null);
    const res = await POST(req('POST', CREATE_BODY), ctx('ghost'));
    expect(res.status).toBe(404);
    expect(mocks.createSchedule).not.toHaveBeenCalled();
  });

  it('POST дубль слота (ScheduleConflictError) → 409', async () => {
    mocks.createSchedule.mockImplementation(() => {
      throw new mocks.ScheduleConflictError('duplicate schedule slot: 6:10:00');
    });
    const res = await POST(req('POST', CREATE_BODY), ctx());
    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({
      error: 'duplicate schedule slot: 6:10:00',
    });
  });

  it('POST RangeError store → 400', async () => {
    mocks.createSchedule.mockImplementation(() => {
      throw new RangeError('invalid timezone: Mars/Olympus');
    });
    const res = await POST(req('POST', { ...CREATE_BODY, timezone: 'Mars/Olympus' }), ctx());
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      error: 'Неизвестная таймзона: Mars/Olympus',
    });
  });

  it('POST создаёт задачу → 201 {ok, schedule}; presetKey клиента игнорируется (zod strip)', async () => {
    const res = await POST(
      req('POST', { ...CREATE_BODY, instructions: 'Пиши.', presetKey: 'temple-sunday' }),
      ctx(),
    );
    expect(res.status).toBe(201);
    expect(mocks.createSchedule).toHaveBeenCalledWith(7, {
      title: 'Новая задача',
      dayOfWeek: 6,
      timeLocal: '10:00',
      instructions: 'Пиши.',
    });
    await expect(res.json()).resolves.toMatchObject({
      ok: true,
      schedule: { id: 10, title: 'Новая задача', dayOfWeek: 6, timeLocal: '10:00', presetKey: null },
    });
  });
});

describe('/api/blogs/[slug]/schedule/[id] — PATCH', () => {
  const PATH = '/api/blogs/nevsky-hram/schedule/3';

  it('PATCH без auth → 401', async () => {
    const res = await PATCH(req('PATCH', { title: 'X' }, false, PATH), idCtx());
    expect(res.status).toBe(401);
    expect(mocks.updateSchedule).not.toHaveBeenCalled();
  });

  it('PATCH при выключенном флаге → 503', async () => {
    mocks.isBlogTasksV2Enabled.mockReturnValue(false);
    const res = await PATCH(req('PATCH', { title: 'X' }, true, PATH), idCtx());
    expect(res.status).toBe(503);
    expect(mocks.updateSchedule).not.toHaveBeenCalled();
  });

  it('PATCH невалидный id → 400', async () => {
    const res = await PATCH(req('PATCH', { title: 'X' }, true, PATH), idCtx('abc'));
    expect(res.status).toBe(400);
  });

  it('PATCH пустой патч → 400 (минимум один ключ)', async () => {
    const res = await PATCH(req('PATCH', {}, true, PATH), idCtx());
    expect(res.status).toBe(400);
    expect(mocks.updateSchedule).not.toHaveBeenCalled();
  });

  it('PATCH только presetKey → 400 (strip → пустой патч; presetKey read-only)', async () => {
    const res = await PATCH(req('PATCH', { presetKey: 'temple-sunday' }, true, PATH), idCtx());
    expect(res.status).toBe(400);
    expect(mocks.updateSchedule).not.toHaveBeenCalled();
  });

  it('PATCH неизвестный блог → 404', async () => {
    mocks.getBlogBySlug.mockReturnValue(null);
    const res = await PATCH(req('PATCH', { title: 'X' }, true, PATH), idCtx());
    expect(res.status).toBe(404);
  });

  it('PATCH несуществующая задача → 404', async () => {
    mocks.updateSchedule.mockReturnValue(null);
    const res = await PATCH(req('PATCH', { title: 'X' }, true, PATH), idCtx('999'));
    expect(res.status).toBe(404);
  });

  it('PATCH tri-state: absent-ключи не передаются в store', async () => {
    const res = await PATCH(req('PATCH', { instructions: 'новые инструкции' }, true, PATH), idCtx());
    expect(res.status).toBe(200);
    expect(mocks.updateSchedule).toHaveBeenCalledWith(7, 3, { instructions: 'новые инструкции' });
  });

  it('PATCH tri-state: null очищает title/instructions/model/autoPublish', async () => {
    const res = await PATCH(
      req('PATCH', { title: null, instructions: null, model: null, autoPublish: null }, true, PATH),
      idCtx(),
    );
    expect(res.status).toBe(200);
    expect(mocks.updateSchedule).toHaveBeenCalledWith(7, 3, {
      title: null,
      instructions: null,
      model: null,
      autoPublish: null,
    });
    await expect(res.json()).resolves.toMatchObject({
      ok: true,
      schedule: { title: '', instructions: '', model: null, autoPublish: null },
    });
  });

  it('PATCH значение применяется → 200 {ok, schedule}', async () => {
    const res = await PATCH(req('PATCH', { title: 'Новый', autoPublish: true }, true, PATH), idCtx());
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      ok: true,
      schedule: { id: 3, title: 'Новый', autoPublish: true },
    });
  });

  it('PATCH смена слота на занятый (ScheduleConflictError) → 409', async () => {
    mocks.updateSchedule.mockImplementation(() => {
      throw new mocks.ScheduleConflictError('duplicate schedule slot: 0:10:00');
    });
    const res = await PATCH(req('PATCH', { dayOfWeek: 0 }, true, PATH), idCtx());
    expect(res.status).toBe(409);
  });

  it('PATCH модель вне allowlist → 400', async () => {
    const res = await PATCH(req('PATCH', { model: 'local:unknown' }, true, PATH), idCtx());
    expect(res.status).toBe(400);
    expect(mocks.updateSchedule).not.toHaveBeenCalled();
  });

  it('PATCH title > 50 → 400', async () => {
    const res = await PATCH(req('PATCH', { title: 'я'.repeat(51) }, true, PATH), idCtx());
    expect(res.status).toBe(400);
  });
});

describe('/api/blogs/[slug]/schedule/[id] — DELETE', () => {
  const PATH = '/api/blogs/nevsky-hram/schedule/3';

  it('DELETE без auth → 401', async () => {
    const res = await DELETE(req('DELETE', undefined, false, PATH), idCtx());
    expect(res.status).toBe(401);
    expect(mocks.deleteSchedule).not.toHaveBeenCalled();
  });

  it('DELETE при выключенном флаге → 503', async () => {
    mocks.isBlogTasksV2Enabled.mockReturnValue(false);
    const res = await DELETE(req('DELETE', undefined, true, PATH), idCtx());
    expect(res.status).toBe(503);
    expect(mocks.deleteSchedule).not.toHaveBeenCalled();
  });

  it('DELETE невалидный id → 400', async () => {
    const res = await DELETE(req('DELETE', undefined, true, PATH), idCtx('0'));
    expect(res.status).toBe(400);
  });

  it('DELETE несуществующая задача → 404', async () => {
    mocks.deleteSchedule.mockReturnValue(false);
    const res = await DELETE(req('DELETE', undefined, true, PATH), idCtx('999'));
    expect(res.status).toBe(404);
  });

  it('DELETE неизвестный блог → 404', async () => {
    mocks.getBlogBySlug.mockReturnValue(null);
    const res = await DELETE(req('DELETE', undefined, true, PATH), idCtx());
    expect(res.status).toBe(404);
  });

  it('DELETE удаляет без каскада → 200 {ok:true}', async () => {
    const res = await DELETE(req('DELETE', undefined, true, PATH), idCtx());
    expect(res.status).toBe(200);
    expect(mocks.deleteSchedule).toHaveBeenCalledWith(7, 3);
    await expect(res.json()).resolves.toMatchObject({ ok: true });
  });
});

describe('/api/blogs/[slug]/schedule — PUT legacy', () => {
  it('PUT невалидное время → 400, без записи', async () => {
    const res = await PUT(
      req('PUT', { entries: [{ dayOfWeek: 6, timeLocal: '9:00' }] }),
      ctx(),
    );
    expect(res.status).toBe(400);
    expect(mocks.replaceForBlog).not.toHaveBeenCalled();
  });

  it('PUT заменяет расписание и возвращает слоты', async () => {
    const entries = [
      { dayOfWeek: 6, timeLocal: '10:00', topic: 'Сб', variants: 2, autoPublish: true, enabled: true },
      { dayOfWeek: 0, timeLocal: '09:30', timezone: 'Europe/Moscow', autoPublish: null, enabled: false },
    ];
    const res = await PUT(req('PUT', { entries }), ctx());
    expect(res.status).toBe(200);
    expect(mocks.replaceForBlog).toHaveBeenCalledWith(7, entries);
    await expect(res.json()).resolves.toMatchObject({
      ok: true,
      schedules: [
        { id: 1, dayOfWeek: 6, timeLocal: '10:00', variants: 2, autoPublish: true, enabled: true },
        { id: 2, dayOfWeek: 0, timeLocal: '09:30', autoPublish: null, enabled: false },
      ],
    });
  });

  // main-регрессия: Android explicit-режим перекрывает autoPublish, angle проходит.
  it('PUT autoPublishMode маппится в boolean/null, angle проходит', async () => {
    const res = await PUT(
      req('PUT', {
        entries: [
          {
            dayOfWeek: 6,
            timeLocal: '10:00',
            autoPublishMode: 'inherit',
            angle: 'short',
          },
        ],
      }),
      ctx(),
    );
    expect(res.status).toBe(200);
    expect(mocks.replaceForBlog).toHaveBeenCalledWith(7, [
      { dayOfWeek: 6, timeLocal: '10:00', autoPublish: null, angle: 'short' },
    ]);
  });

  it('PUT Android-подобное тело (новые поля опущены) → значения сохранены', async () => {
    const entries = [
      { dayOfWeek: 6, timeLocal: '10:00', timezone: 'Europe/Moscow', topic: 'Сб', variants: 1, enabled: true },
    ];
    const res = await PUT(req('PUT', { entries }), ctx());
    expect(res.status).toBe(200);
    // Новые поля не додумываются роутом: entries уходят в store как есть.
    expect(mocks.replaceForBlog).toHaveBeenCalledWith(7, entries);
    await expect(res.json()).resolves.toMatchObject({
      schedules: [
        {
          title: ROW.title,
          instructions: ROW.instructions,
          model: ROW.model,
          presetKey: 'temple-saturday',
        },
      ],
    });
  });

  it('PUT web-UI-подобное тело (null) → очищает; absent сохраняет', async () => {
    const entries = [
      {
        dayOfWeek: 6,
        timeLocal: '10:00',
        topic: 'Сб',
        variants: 1,
        enabled: true,
        title: null,
        instructions: null,
        model: null,
        autoPublish: null,
      },
    ];
    const res = await PUT(req('PUT', { entries }), ctx());
    expect(res.status).toBe(200);
    expect(mocks.replaceForBlog).toHaveBeenCalledWith(7, entries);
    await expect(res.json()).resolves.toMatchObject({
      schedules: [{ title: '', instructions: '', model: null, autoPublish: null }],
    });
  });

  it('PUT при выключенном флаге работает (legacy не гейтится)', async () => {
    mocks.isBlogTasksV2Enabled.mockReturnValue(false);
    const res = await PUT(
      req('PUT', { entries: [{ dayOfWeek: 6, timeLocal: '10:00' }] }),
      ctx(),
    );
    expect(res.status).toBe(200);
  });

  it('PUT неизвестный блог → 404', async () => {
    mocks.getBlogBySlug.mockReturnValue(null);
    const res = await PUT(req('PUT', { entries: [] }), ctx('ghost'));
    expect(res.status).toBe(404);
  });

  it('PUT ошибка store → 400 c safe-сообщением', async () => {
    mocks.replaceForBlog.mockImplementation(() => {
      throw new RangeError('invalid timezone: Mars/Olympus');
    });
    const res = await PUT(
      req('PUT', { entries: [{ dayOfWeek: 6, timeLocal: '10:00', timezone: 'Mars/Olympus' }] }),
      ctx(),
    );
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      error: 'Неизвестная таймзона: Mars/Olympus',
    });
  });
});

describe('/api/blogs/[slug]/schedule/[id]/run', () => {
  const PATH = '/api/blogs/nevsky-hram/schedule/3/run';

  it('run без auth → 401', async () => {
    const res = await RUN(req('POST', {}, false, PATH), idCtx());
    expect(res.status).toBe(401);
    expect(mocks.runNow).not.toHaveBeenCalled();
  });

  it('run при выключенном флаге → 503', async () => {
    mocks.isBlogTasksV2Enabled.mockReturnValue(false);
    const res = await RUN(req('POST', {}, true, PATH), idCtx());
    expect(res.status).toBe(503);
    expect(mocks.runNow).not.toHaveBeenCalled();
  });

  it('run невалидный id → 400', async () => {
    const res = await RUN(req('POST', {}, true, PATH), idCtx('abc'));
    expect(res.status).toBe(400);
  });

  it('run тело не объект → 400', async () => {
    const res = await RUN(req('POST', 'строка', true, PATH), idCtx());
    expect(res.status).toBe(400);
    expect(mocks.runNow).not.toHaveBeenCalled();
  });

  it('run неизвестный блог → 404', async () => {
    mocks.getBlogBySlug.mockReturnValue(null);
    const res = await RUN(req('POST', {}, true, PATH), idCtx());
    expect(res.status).toBe(404);
    expect(mocks.runNow).not.toHaveBeenCalled();
  });

  it('run несуществующая задача → 404', async () => {
    mocks.getSchedule.mockReturnValue(null);
    const res = await RUN(req('POST', {}, true, PATH), idCtx('999'));
    expect(res.status).toBe(404);
    expect(mocks.runNow).not.toHaveBeenCalled();
  });

  it('run выключенной задачи → 409 (pre-check), runNow не вызван', async () => {
    mocks.getSchedule.mockReturnValue({ ...ROW, enabled: 0 });
    const res = await RUN(req('POST', {}, true, PATH), idCtx());
    expect(res.status).toBe(409);
    expect(mocks.runNow).not.toHaveBeenCalled();
  });

  it('run архивного блога → 409 (pre-check), runNow не вызван', async () => {
    mocks.getBlogBySlug.mockReturnValue({ ...BLOG, archived_at: '2026-01-01 00:00:00' });
    const res = await RUN(req('POST', {}, true, PATH), idCtx());
    expect(res.status).toBe(409);
    expect(mocks.runNow).not.toHaveBeenCalled();
  });

  it('run → 202 {ok, runId, status, postId, message}; publish не вызван (черновик)', async () => {
    mocks.listRuns.mockReturnValue([MANUAL_RUN]);
    const res = await RUN(req('POST', {}, true, PATH), idCtx());
    expect(res.status).toBe(202);
    expect(mocks.runNow).toHaveBeenCalledWith(7, 3);
    expect(mocks.publishToTelegram).not.toHaveBeenCalled();
    await expect(res.json()).resolves.toMatchObject({
      ok: true,
      runId: 42,
      status: 'success',
      postId: 55,
      message: 'Создано вариантов: 1 (черновики)',
    });
  });

  it('run без тела (пустой body) → 202', async () => {
    mocks.listRuns.mockReturnValue([MANUAL_RUN]);
    const res = await RUN(req('POST', undefined, true, PATH), idCtx());
    expect(res.status).toBe(202);
  });

  it('run: конфликт claim (ScheduleConflictError из runNow) → 409', async () => {
    mocks.runNow.mockRejectedValue(new mocks.ScheduleConflictError('slot already claimed'));
    const res = await RUN(req('POST', {}, true, PATH), idCtx());
    expect(res.status).toBe(409);
  });

  it('run: ошибка генерации изолирована раннером → 202 status=error (видимый error-run)', async () => {
    mocks.runNow.mockResolvedValue({
      kind: 'weekly',
      scheduleId: 3,
      blogId: 7,
      slotKey: 'manual:3:1765000000000',
      status: 'error',
      postId: null,
      message: 'Календарь не утверждён (fail-closed)',
    });
    mocks.listRuns.mockReturnValue([{ ...MANUAL_RUN, status: 'error', post_id: null }]);
    const res = await RUN(req('POST', {}, true, PATH), idCtx());
    expect(res.status).toBe(202);
    await expect(res.json()).resolves.toMatchObject({
      ok: true,
      runId: 42,
      status: 'error',
      postId: null,
    });
    expect(mocks.publishToTelegram).not.toHaveBeenCalled();
  });
});
