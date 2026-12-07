// Unit: Route Handler PATCH /api/blogs/[slug] — второй auth-слой (requireApiAuth):
// cookie-сессия ИЛИ мобильный Bearer-токен (стиль пресета ставится с телефона).
// db (getBlogDb/withDb) и chokepoint (ProfileManager/dataPath) мокаются как
// граница; auth — реальный (HMAC-cookie и MOBILE_API_TOKEN на тестовых env).
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

process.env.WEB_AUTH_SECRET = 'test-secret-for-vitest';
process.env.WEB_ADMIN_PASSWORD = 'test-password';
process.env.MOBILE_API_TOKEN = 'test-mobile-token';

const MOBILE_TOKEN = 'test-mobile-token';

const mocks = vi.hoisted(() => ({
  getBlogBySlug: vi.fn(),
  updateBlog: vi.fn(),
  setBlogArchived: vi.fn(),
  blogStats: vi.fn(),
  agentPromptsCount: vi.fn(),
  listProfiles: vi.fn(),
  markPauseBoundary: vi.fn(),
}));

vi.mock('../../lib/server/db', () => ({
  getBlogDb: vi.fn(() => ({
    getBlogBySlug: mocks.getBlogBySlug,
    updateBlog: mocks.updateBlog,
    setBlogArchived: mocks.setBlogArchived,
    blogStats: mocks.blogStats,
    agentPromptsCount: mocks.agentPromptsCount,
  })),
  withDb: vi.fn((fn: () => unknown) => fn()),
}));

vi.mock('../../lib/server/challenge', () => ({
  ProfileManager: class {
    list = mocks.listProfiles;
  },
  dataPath: vi.fn((p: string) => p),
}));

vi.mock('../../lib/server/blog-schedule-service', () => ({
  getBlogScheduleStore: vi.fn(() => ({ markPauseBoundary: mocks.markPauseBoundary })),
}));

let GET: (req: NextRequest, ctx: { params: Promise<{ slug: string }> }) => Promise<Response>;
let PATCH: (req: NextRequest, ctx: { params: Promise<{ slug: string }> }) => Promise<Response>;
let createSessionValue: () => string;

// Динамический импорт обязателен: vi.mock выше должен примениться ДО оценки
// route-модуля (канонический паттерн route-тестов, AGENTS §9.4).
beforeAll(async () => {
  ({ GET, PATCH } = await import('../../app/api/blogs/[slug]/route'));
  ({ createSessionValue } = await import('../../lib/auth'));
});

beforeEach(() => {
  mocks.getBlogBySlug.mockReset();
  mocks.updateBlog.mockReset();
  mocks.setBlogArchived.mockReset();
  mocks.blogStats.mockReset();
  mocks.agentPromptsCount.mockReset();
  mocks.listProfiles.mockReset();
  mocks.markPauseBoundary.mockReset();
  // Дефолт: блог найден, updateBlog «сохраняет» — getBlogBySlug отдаёт патченный блог.
  const blog = {
    id: 1,
    slug: 'main',
    name: 'Главный',
    profile: null,
    style_preset: 'default',
    tg_chat_id: null,
    sources: null,
    system_prompt: null,
    context_prompt: null,
    archived_at: null as string | null,
    created_at: '2026-01-01T00:00:00Z',
  };
  mocks.listProfiles.mockReturnValue([]);
  mocks.blogStats.mockReturnValue({
    posts: 0,
    news: 0,
    styleSamples: 0,
    postsLast7Days: 0,
    lastPostAt: null,
  });
  mocks.agentPromptsCount.mockReturnValue(0);
  mocks.getBlogBySlug.mockImplementation(() => blog);
  mocks.updateBlog.mockImplementation((_id: number, patch: Record<string, unknown>) => {
    Object.assign(blog, patch);
  });
  mocks.setBlogArchived.mockImplementation((_id: number, archived: boolean) => {
    blog.archived_at = archived ? '2026-11-10T00:00:00.000Z' : null;
  });
});

function cookie(): string {
  return `admin_session=${createSessionValue()}`;
}

type Ctx = { params: Promise<{ slug: string }> };

function ctx(slug: string): Ctx {
  return { params: Promise.resolve({ slug }) };
}

function patchReq(
  body: unknown,
  auth: { bearer?: boolean; cookie?: boolean } = { bearer: true },
  slug = 'main',
): NextRequest {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (auth.bearer) headers.authorization = `Bearer ${MOBILE_TOKEN}`;
  if (auth.cookie) headers.cookie = cookie();
  return new NextRequest(`http://127.0.0.1:3000/api/blogs/${slug}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify(body),
  });
}

describe('PATCH /api/blogs/[slug] — auth', () => {
  it('без auth (нет cookie и Bearer) → 401, БД не трогается', async () => {
    const res = await PATCH(patchReq({ stylePreset: 'antonov' }, {}), ctx('main'));
    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toMatchObject({ error: 'unauthorized' });
    expect(mocks.updateBlog).not.toHaveBeenCalled();
  });

  it('чужой Bearer-токен → 401', async () => {
    const req = new NextRequest('http://127.0.0.1:3000/api/blogs/main', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: 'Bearer wrong-token' },
      body: JSON.stringify({ stylePreset: 'antonov' }),
    });
    const res = await PATCH(req, ctx('main'));
    expect(res.status).toBe(401);
    expect(mocks.updateBlog).not.toHaveBeenCalled();
  });

  it('мобильный Bearer-токен принят → 200, style_preset патчится', async () => {
    const res = await PATCH(patchReq({ stylePreset: 'antonov' }), ctx('main'));
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ ok: true });
    expect(mocks.updateBlog).toHaveBeenCalledWith(1, { style_preset: 'antonov' });
  });

  it('cookie-сессия по-прежнему принимается (второй слой не ослаблен)', async () => {
    const res = await PATCH(patchReq({ stylePreset: 'default' }, { cookie: true }), ctx('main'));
    expect(res.status).toBe(200);
    expect(mocks.updateBlog).toHaveBeenCalledWith(1, { style_preset: 'default' });
  });
});

describe('PATCH /api/blogs/[slug] — контракт', () => {
  it('невалидный stylePreset (не enum) → 400, БД не трогается', async () => {
    const res = await PATCH(patchReq({ stylePreset: 'nope' }), ctx('main'));
    expect(res.status).toBe(400);
    expect(mocks.updateBlog).not.toHaveBeenCalled();
  });

  it('неизвестный slug → 404', async () => {
    mocks.getBlogBySlug.mockReturnValue(null);
    const res = await PATCH(patchReq({ stylePreset: 'antonov' }), ctx('ghost'));
    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toMatchObject({ error: 'Блог «ghost» не найден' });
  });

  it('несуществующий профиль голоса → 400 человекочитаемый', async () => {
    mocks.listProfiles.mockReturnValue([]);
    const res = await PATCH(patchReq({ profile: 'ghost-voice' }), ctx('main'));
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ error: 'Профиль «ghost-voice» не найден — создайте его в /chat' });
  });

  it('sources: [] → sources=null в БД (сброс на дефолтные фиды)', async () => {
    const res = await PATCH(patchReq({ sources: [] }), ctx('main'));
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ ok: true });
    expect(mocks.updateBlog).toHaveBeenCalledWith(1, { sources: null });
  });

  it('sources: [http-url] → JSON-строка массива в БД', async () => {
    const res = await PATCH(patchReq({ sources: ['https://a.example/rss'] }), ctx('main'));
    expect(res.status).toBe(200);
    expect(mocks.updateBlog).toHaveBeenCalledWith(1, {
      sources: JSON.stringify(['https://a.example/rss']),
    });
  });

  it("tgChatId: '' → tg_chat_id=null (очистка привязки чата)", async () => {
    const res = await PATCH(patchReq({ tgChatId: '' }), ctx('main'));
    expect(res.status).toBe(200);
    expect(mocks.updateBlog).toHaveBeenCalledWith(1, { tg_chat_id: null });
  });

  it('пустое тело {} → 200 no-op: updateBlog с пустым патчем', async () => {
    const res = await PATCH(patchReq({}), ctx('main'));
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ ok: true });
    expect(mocks.updateBlog).toHaveBeenCalledTimes(1);
    expect(mocks.updateBlog).toHaveBeenCalledWith(1, {});
  });

  it('systemPrompt/contextPrompt → snake_case в БД', async () => {
    const res = await PATCH(
      patchReq({ systemPrompt: 'Ты храмовой автор.', contextPrompt: 'Аудитория — прихожане.' }),
      ctx('main'),
    );
    expect(res.status).toBe(200);
    expect(mocks.updateBlog).toHaveBeenCalledWith(1, {
      system_prompt: 'Ты храмовой автор.',
      context_prompt: 'Аудитория — прихожане.',
    });
  });

  it('пустые промпты → null (очистка override)', async () => {
    const res = await PATCH(patchReq({ systemPrompt: '', contextPrompt: '   ' }), ctx('main'));
    expect(res.status).toBe(200);
    expect(mocks.updateBlog).toHaveBeenCalledWith(1, {
      system_prompt: null,
      context_prompt: null,
    });
  });
});

describe('GET /api/blogs/[slug] — полный конфиг', () => {
  function getReq(auth: { bearer?: boolean } = { bearer: true }): NextRequest {
    const headers: Record<string, string> = {};
    if (auth.bearer) headers.authorization = `Bearer ${MOBILE_TOKEN}`;
    return new NextRequest('http://127.0.0.1:3000/api/blogs/main', { method: 'GET', headers });
  }

  it('без auth → 401', async () => {
    const res = await GET(getReq({}), ctx('main'));
    expect(res.status).toBe(401);
  });

  it('возвращает промпты и разобранные источники', async () => {
    mocks.listProfiles.mockReturnValue(['main']);
    mocks.getBlogBySlug.mockReturnValue({
      id: 1,
      slug: 'main',
      name: 'Главный',
      profile: 'main',
      style_preset: 'default',
      tg_chat_id: '-100123',
      sources: JSON.stringify(['https://a.example/rss']),
      system_prompt: 'Пиши тепло.',
      context_prompt: 'Не выдумывай цитаты.',
      created_at: '2026-01-01T00:00:00Z',
    });
    const res = await GET(getReq(), ctx('main'));
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      blog: {
        slug: 'main',
        hasProfile: true,
        systemPrompt: 'Пиши тепло.',
        contextPrompt: 'Не выдумывай цитаты.',
        sources: ['https://a.example/rss'],
      },
    });
  });

  it('неизвестный slug → 404', async () => {
    mocks.getBlogBySlug.mockReturnValue(null);
    const res = await GET(getReq(), ctx('ghost'));
    expect(res.status).toBe(404);
  });
});

describe('PATCH /api/blogs/[slug] — новый DTO и статус', () => {
  it('PATCH возвращает camelCase BlogDto, а не raw BlogRow', async () => {
    const res = await PATCH(patchReq({ name: 'Новое имя' }), ctx('main'));
    expect(res.status).toBe(200);
    const json = (await res.json()) as { blog: Record<string, unknown> };
    expect(json.blog).toMatchObject({
      slug: 'main',
      name: 'Новое имя',
      status: 'active',
      sources: [],
      systemPrompt: null,
      counts: { posts: 0, news: 0, styleSamples: 0, postsLast7Days: 0, lastPostAt: null },
    });
    expect(json.blog).not.toHaveProperty('style_preset');
    expect(json.blog).not.toHaveProperty('created_at');
  });

  it('status=archived вызывает setBlogArchived(true) и фиксирует pause boundary', async () => {
    const res = await PATCH(patchReq({ status: 'archived' }), ctx('main'));
    expect(res.status).toBe(200);
    expect(mocks.setBlogArchived).toHaveBeenCalledWith(1, true);
    expect(mocks.markPauseBoundary).toHaveBeenCalledWith(1, expect.any(Date));
    await expect(res.json()).resolves.toMatchObject({ blog: { status: 'archived' } });
  });

  it('status=active возвращает блог из архива', async () => {
    mocks.setBlogArchived(1, true); // состояние до PATCH: блог уже архивный
    mocks.markPauseBoundary.mockClear();
    const res = await PATCH(patchReq({ status: 'active' }), ctx('main'));
    expect(res.status).toBe(200);
    expect(mocks.setBlogArchived).toHaveBeenCalledWith(1, false);
    expect(mocks.markPauseBoundary).toHaveBeenCalledWith(1, expect.any(Date));
  });

  it('status=active после archived сдвигает boundary ещё раз', async () => {
    await PATCH(patchReq({ status: 'archived' }), ctx('main'));
    mocks.markPauseBoundary.mockClear();
    const res = await PATCH(patchReq({ status: 'active' }), ctx('main'));
    expect(res.status).toBe(200);
    expect(mocks.setBlogArchived).toHaveBeenLastCalledWith(1, false);
    expect(mocks.markPauseBoundary).toHaveBeenCalledWith(1, expect.any(Date));
  });

  it('повторный PATCH того же статуса не двигает boundary', async () => {
    const res = await PATCH(patchReq({ status: 'active' }), ctx('main'));
    expect(res.status).toBe(200);
    expect(mocks.markPauseBoundary).not.toHaveBeenCalled();
  });
});
