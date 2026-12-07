// Unit: GET /api/models — allowlist моделей задач расписания + defaultLabel.
// Auth реальный (cookie); web-env замоканы как граница. Наружу только имена
// моделей и метка активной модели — никогда значения ключей.
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

process.env.WEB_AUTH_SECRET = 'test-secret-for-vitest';
process.env.WEB_ADMIN_PASSWORD = 'test-password';

const mocks = vi.hoisted(() => ({
  getModelAllowlist: vi.fn(),
  getDefaultModelLabel: vi.fn(),
}));

vi.mock('../../lib/server/env', () => ({
  getModelAllowlist: mocks.getModelAllowlist,
  getDefaultModelLabel: mocks.getDefaultModelLabel,
}));

let GET: (req: NextRequest) => Promise<Response>;
let createSessionValue: () => string;

beforeAll(async () => {
  ({ GET } = await import('../../app/api/models/route'));
  ({ createSessionValue } = await import('../../lib/auth'));
}, 30_000);

beforeEach(() => {
  mocks.getModelAllowlist.mockReset().mockReturnValue(['cloud:deepseek-chat', 'local:qwen3.5:4b']);
  mocks.getDefaultModelLabel.mockReset().mockReturnValue('deepseek-chat');
});

function req(auth = true): NextRequest {
  const headers: Record<string, string> = {};
  if (auth) headers.cookie = `admin_session=${createSessionValue()}`;
  return new NextRequest('http://127.0.0.1:3000/api/models', { method: 'GET', headers });
}

describe('GET /api/models', () => {
  it('без auth → 401', async () => {
    const res = await GET(req(false));
    expect(res.status).toBe(401);
    expect(mocks.getModelAllowlist).not.toHaveBeenCalled();
  });

  it('отдаёт имена allowlist и метку активной модели (не значения)', async () => {
    const res = await GET(req());
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    await expect(res.json()).resolves.toEqual({
      ok: true,
      models: ['cloud:deepseek-chat', 'local:qwen3.5:4b'],
      defaultLabel: 'deepseek-chat',
    });
  });

  it('пустой allowlist → models: [], defaultLabel: null', async () => {
    mocks.getModelAllowlist.mockReturnValue([]);
    mocks.getDefaultModelLabel.mockReturnValue(null);
    const res = await GET(req());
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ ok: true, models: [], defaultLabel: null });
  });

  it('Bearer-автоматизация (mobile token) принимается', async () => {
    process.env.MOBILE_API_TOKEN = 'test-mobile-token';
    try {
      const res = await GET(
        new NextRequest('http://127.0.0.1:3000/api/models', {
          method: 'GET',
          headers: { authorization: 'Bearer test-mobile-token' },
        }),
      );
      expect(res.status).toBe(200);
    } finally {
      delete process.env.MOBILE_API_TOKEN;
    }
  });
});
