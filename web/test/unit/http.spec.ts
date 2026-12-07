import { describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';

import { jsonOk, jsonError, readCappedJson, DEFAULT_JSON_BODY_LIMIT } from '../../lib/server/http';

function req(
  body: string,
  headers: Record<string, string> = {},
): NextRequest {
  return new NextRequest('http://127.0.0.1:3000/api/x', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
  });
}

describe('http helpers', () => {
  it('jsonOk добавляет ok:true и no-store', () => {
    const res = jsonOk({ id: 1 });
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    void res.json().then((body) => expect(body).toEqual({ ok: true, id: 1 }));
  });

  it('jsonError возвращает {error} с no-store', () => {
    const res = jsonError('bad', 400);
    expect(res.status).toBe(400);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    void res.json().then((body) => expect(body).toEqual({ error: 'bad' }));
  });
});

describe('readCappedJson (B6)', () => {
  it('парсит валидный JSON', async () => {
    const result = await readCappedJson(req('{"a":1}'));
    expect(result).toEqual({ ok: true, data: { a: 1 } });
  });

  it('413 по declared content-length без чтения тела', async () => {
    const result = await readCappedJson(
      req('{}', { 'content-length': String(DEFAULT_JSON_BODY_LIMIT + 1) }),
    );
    expect(result).toEqual({ ok: false, status: 413, error: 'request body too large' });
  });

  it('413, когда реальный поток больше лимита (content-length врёт)', async () => {
    const big = JSON.stringify({ text: 'x'.repeat(DEFAULT_JSON_BODY_LIMIT) });
    const result = await readCappedJson(req(big, { 'content-length': '10' }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe(413);
  });

  it('400 на битый JSON', async () => {
    const result = await readCappedJson(req('{not json'));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe(400);
  });
});
