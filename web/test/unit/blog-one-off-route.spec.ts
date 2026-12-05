// Unit: /api/blogs/[slug]/one-off-posts — разовые праздничные посты.
// Auth реальный (cookie); db и schedule-сервис замоканы как границы.
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

process.env.WEB_AUTH_SECRET = 'test-secret-for-vitest';
process.env.WEB_ADMIN_PASSWORD = 'test-password';

const mocks = vi.hoisted(() => ({
  getBlogBySlug: vi.fn(),
  listOneOff: vi.fn(),
  listOneOffRuns: vi.fn(),
  createOneOff: vi.fn(),
  deleteOneOff: vi.fn(),
}));

vi.mock('../../lib/server/db', () => ({
  getBlogDb: vi.fn(() => ({ getBlogBySlug: mocks.getBlogBySlug })),
  withDb: vi.fn((fn: () => unknown) => fn()),
}));

vi.mock('../../lib/server/blog-schedule-service', () => ({
  getBlogScheduleStore: vi.fn(() => ({
    listOneOff: mocks.listOneOff,
    listOneOffRuns: mocks.listOneOffRuns,
    createOneOff: mocks.createOneOff,
    deleteOneOff: mocks.deleteOneOff,
  })),
}));

let GET: (req: NextRequest, ctx: { params: Promise<{ slug: string }> }) => Promise<Response>;
let POST: (req: NextRequest, ctx: { params: Promise<{ slug: string }> }) => Promise<Response>;
let DELETE: (req: NextRequest, ctx: { params: Promise<{ slug: string }> }) => Promise<Response>;
let createSessionValue: () => string;

beforeAll(async () => {
  ({ GET, POST, DELETE } = await import('../../app/api/blogs/[slug]/one-off-posts/route'));
  ({ createSessionValue } = await import('../../lib/auth'));
});

const BLOG = { id: 7, slug: 'nevsky-hram', name: 'Невский храм' };

const ROW = {
  id: 1,
  blog_id: 7,
  run_date_local: '2027-01-07',
  time_local: '09:00',
  timezone: 'Europe/Moscow',
  topic: 'Рождество',
  comment: 'служба в 9:00',
  variants: 1,
  auto_publish: 1,
  enabled: 1,
  created_at: '2026-12-01 10:00:00',
  updated_at: '2026-12-01 10:00:00',
};

const BODY = {
  runDate: '2027-01-07',
  timeLocal: '09:00',
  timezone: 'Europe/Moscow',
  topic: 'Рождество',
  comment: 'служба в 9:00',
  variants: 1,
  autoPublish: true,
};

beforeEach(() => {
  mocks.getBlogBySlug.mockReset().mockReturnValue(BLOG);
  mocks.listOneOff.mockReset().mockReturnValue([ROW]);
  mocks.listOneOffRuns.mockReset().mockReturnValue([]);
  mocks.createOneOff.mockReset().mockReturnValue(ROW);
  mocks.deleteOneOff.mockReset().mockReturnValue(true);
});

function req(method: string, body?: unknown, auth = true, query = ''): NextRequest {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (auth) headers.cookie = `admin_session=${createSessionValue()}`;
  return new NextRequest(
    `http://127.0.0.1:3000/api/blogs/nevsky-hram/one-off-posts${query}`,
    {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    },
  );
}

function ctx(slug = 'nevsky-hram') {
  return { params: Promise.resolve({ slug }) };
}

describe('/api/blogs/[slug]/one-off-posts', () => {
  it('GET без auth → 401', async () => {
    const res = await GET(req('GET', undefined, false), ctx());
    expect(res.status).toBe(401);
  });

  it('GET неизвестный блог → 404', async () => {
    mocks.getBlogBySlug.mockReturnValue(null);
    const res = await GET(req('GET'), ctx('ghost'));
    expect(res.status).toBe(404);
  });

  it('GET отдаёт разовые посты в camelCase', async () => {
    const res = await GET(req('GET'), ctx());
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      ok: true,
      oneOffs: [
        {
          id: 1,
          runDate: '2027-01-07',
          timeLocal: '09:00',
          timezone: 'Europe/Moscow',
          topic: 'Рождество',
          autoPublish: true,
          enabled: true,
        },
      ],
      runs: [],
    });
    expect(mocks.listOneOff).toHaveBeenCalledWith(7);
  });

  it('POST невалидная тема → 400, без записи', async () => {
    const res = await POST(req('POST', { ...BODY, topic: 'x' }), ctx());
    expect(res.status).toBe(400);
    expect(mocks.createOneOff).not.toHaveBeenCalled();
  });

  it('POST дубль → 409', async () => {
    mocks.createOneOff.mockImplementation(() => {
      throw new RangeError('duplicate one-off slot');
    });
    const res = await POST(req('POST', BODY), ctx());
    expect(res.status).toBe(409);
  });

  it('POST создаёт разовый пост → 201', async () => {
    const res = await POST(req('POST', BODY), ctx());
    expect(res.status).toBe(201);
    await expect(res.json()).resolves.toMatchObject({
      ok: true,
      oneOff: { id: 1, runDate: '2027-01-07', autoPublish: true },
    });
  });

  it('DELETE без id → 400', async () => {
    const res = await DELETE(req('DELETE'), ctx());
    expect(res.status).toBe(400);
    expect(mocks.deleteOneOff).not.toHaveBeenCalled();
  });

  it('DELETE неизвестный пост → 404', async () => {
    mocks.deleteOneOff.mockReturnValue(false);
    const res = await DELETE(req('DELETE', undefined, true, '?id=9'), ctx());
    expect(res.status).toBe(404);
  });

  it('DELETE уже запускавшийся пост → 400', async () => {
    mocks.deleteOneOff.mockImplementation(() => {
      throw new RangeError('one-off already started');
    });
    const res = await DELETE(req('DELETE', undefined, true, '?id=1'), ctx());
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      error: 'Пост уже запускался — удалить его нельзя',
    });
  });

  it('DELETE успешно → 200', async () => {
    const res = await DELETE(req('DELETE', undefined, true, '?id=1'), ctx());
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ ok: true, deleted: 1 });
  });
});
