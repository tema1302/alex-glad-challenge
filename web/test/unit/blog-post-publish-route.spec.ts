// Unit: POST /api/blog/posts/[id]/publish — auth, rate-limit, force-повтор.
// tg-publish и db мокаются как границы; auth реальный (HMAC-cookie).
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

process.env.WEB_AUTH_SECRET = 'test-secret-for-vitest';
process.env.WEB_ADMIN_PASSWORD = 'test-password';

const mocks = vi.hoisted(() => ({
  getPost: vi.fn(),
  getBlog: vi.fn(),
  publishToTelegram: vi.fn(),
  tgPublishResponse: vi.fn(),
  tgRateLimit: vi.fn(),
  award: vi.fn(),
  addNotification: vi.fn(),
  deliverEvent: vi.fn(),
}));

vi.mock('../../lib/server/tg-publish', () => ({
  publishToTelegram: mocks.publishToTelegram,
  tgPublishResponse: mocks.tgPublishResponse,
  tgRateLimit: mocks.tgRateLimit,
}));

vi.mock('../../lib/server/db', () => ({
  getBlogDb: vi.fn(() => ({ getPost: mocks.getPost, getBlog: mocks.getBlog })),
  getGamificationDb: vi.fn(() => ({ award: mocks.award })),
  getNotificationDb: vi.fn(() => ({ add: mocks.addNotification })),
  getWebhookDb: vi.fn(() => ({})),
  withDb: vi.fn((fn: () => unknown) => fn()),
}));

vi.mock('../../lib/server/challenge', () => ({
  assertPublishableBlog: vi.fn(),
  deliverEvent: mocks.deliverEvent,
}));

vi.mock('../../lib/server/blogs', () => ({
  blogArchivedError: (blog: { archived_at: string | null }) =>
    blog.archived_at ? 'Блог в архиве — верните его из архива' : null,
}));

let POST: (req: NextRequest, ctx: { params: Promise<{ id: string }> }) => Promise<Response>;
let createSessionValue: () => string;

beforeAll(async () => {
  ({ POST } = await import('../../app/api/blog/posts/[id]/publish/route'));
  ({ createSessionValue } = await import('../../lib/auth'));
});

beforeEach(() => {
  mocks.getPost.mockReset().mockReturnValue({ id: 42, content: 'Текст', blog_id: 7 });
  mocks.getBlog.mockReset().mockReturnValue({
    id: 7,
    name: 'Невский храм',
    tg_chat_id: '-100123',
    archived_at: null,
  });
  mocks.publishToTelegram.mockReset().mockResolvedValue({ ok: true, messageId: 5 });
  mocks.tgPublishResponse
    .mockReset()
    .mockImplementation((outcome: { ok: boolean; messageId?: number }) =>
      Response.json(outcome, { status: outcome.ok ? 200 : 502 }),
    );
  mocks.tgRateLimit.mockReset().mockReturnValue({ ok: true });
  mocks.award.mockReset();
  mocks.addNotification.mockReset();
  mocks.deliverEvent.mockReset().mockResolvedValue({ delivered: 0 });
});

function req(body: unknown, auth = true): NextRequest {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (auth) headers.cookie = `admin_session=${createSessionValue()}`;
  return new NextRequest('http://127.0.0.1:3000/api/blog/posts/42/publish', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

function ctx(id = '42') {
  return { params: Promise.resolve({ id }) };
}

describe('POST /api/blog/posts/[id]/publish', () => {
  it('без auth → 401, публикация не вызывается', async () => {
    const res = await POST(req({}, false), ctx());
    expect(res.status).toBe(401);
    expect(mocks.publishToTelegram).not.toHaveBeenCalled();
  });

  it('rate-limit → 429 до claim/send', async () => {
    mocks.tgRateLimit.mockReturnValue({ ok: false, retryAfterSec: 12 });
    const res = await POST(req({}), ctx());
    expect(res.status).toBe(429);
    await expect(res.json()).resolves.toMatchObject({ errorKind: 'rate-limit', retryAfter: 12 });
    expect(mocks.publishToTelegram).not.toHaveBeenCalled();
  });

  it('обычная публикация: force=false (7-й аргумент)', async () => {
    const res = await POST(req({}), ctx());
    expect(res.status).toBe(200);
    expect(mocks.publishToTelegram).toHaveBeenCalledWith(
      'Текст',
      'blog',
      42,
      'HTML',
      '-100123',
      undefined,
      false,
    );
  });

  it('успех → уведомление, XP и событие интеграций', async () => {
    const res = await POST(req({}), ctx());
    expect(res.status).toBe(200);
    expect(mocks.award).toHaveBeenCalledWith('post_published');
    expect(mocks.addNotification).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'post_published', href: '/blog/posts' }),
    );
    expect(mocks.deliverEvent).toHaveBeenCalledWith(
      expect.anything(),
      'post_published',
      expect.objectContaining({ postId: 42 }),
    );
  });

  it('force=true прокидывается после подтверждения владельца', async () => {
    const res = await POST(req({ force: true }), ctx());
    expect(res.status).toBe(200);
    expect(mocks.publishToTelegram).toHaveBeenCalledWith(
      'Текст',
      'blog',
      42,
      'HTML',
      '-100123',
      undefined,
      true,
    );
  });

  it('rate-limit key: мусорная cookie не обходит лимит при валидном Bearer', async () => {
    const token = createSessionValue();
    const bearerReq = (cookie?: string) =>
      new NextRequest('http://127.0.0.1:3000/api/blog/posts/42/publish', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
          ...(cookie ? { cookie } : {}),
        },
        body: JSON.stringify({}),
      });

    await POST(bearerReq(), ctx());
    const cleanKey = mocks.tgRateLimit.mock.calls[0]?.[0];
    mocks.tgRateLimit.mockClear();
    await POST(bearerReq('admin_session=garbage'), ctx());
    const dirtyCookieKey = mocks.tgRateLimit.mock.calls[0]?.[0];

    expect(cleanKey).toBeTruthy();
    expect(dirtyCookieKey).toBe(cleanKey);
  });

  it('force неверного типа → 400, публикация не вызывается', async () => {
    const res = await POST(req({ force: 'yes' }), ctx());
    expect(res.status).toBe(400);
    expect(mocks.publishToTelegram).not.toHaveBeenCalled();
  });

  it('несуществующий пост → 404', async () => {
    mocks.getPost.mockReturnValue(null);
    const res = await POST(req({}), ctx('999'));
    expect(res.status).toBe(404);
    expect(mocks.publishToTelegram).not.toHaveBeenCalled();
  });

  it('архивный блог → 400, публикация не вызывается', async () => {
    mocks.getBlog.mockReturnValue({
      id: 7,
      name: 'Архив',
      tg_chat_id: '-100123',
      archived_at: '2026-11-10T00:00:00Z',
    });
    const res = await POST(req({}), ctx());
    expect(res.status).toBe(400);
    expect(mocks.publishToTelegram).not.toHaveBeenCalled();
  });
});
