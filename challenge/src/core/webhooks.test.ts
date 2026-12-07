import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  WebhookDb,
  validateWebhookUrl,
  signPayload,
  verifySignature,
  deliverEvent,
} from './webhooks.js';

test('webhooks: validateWebhookUrl отклоняет небезопасные URL', () => {
  assert.throws(() => validateWebhookUrl('not-a-url'), RangeError);
  assert.throws(() => validateWebhookUrl('ftp://x/y'), RangeError);
  assert.throws(() => validateWebhookUrl('https://user:pass@x/y'), RangeError);
  assert.throws(() => validateWebhookUrl('http://169.254.169.254/latest'), RangeError);
  // B4: SSRF — loopback/private/link-local/внутренние имена запрещены на входе.
  assert.throws(() => validateWebhookUrl('http://127.0.0.1:9000/h'), RangeError);
  assert.throws(() => validateWebhookUrl('http://localhost:9000/h'), RangeError);
  assert.throws(() => validateWebhookUrl('http://10.0.0.1/h'), RangeError);
  assert.throws(() => validateWebhookUrl('http://192.168.1.5/h'), RangeError);
  assert.throws(() => validateWebhookUrl('http://172.16.0.1/h'), RangeError);
  assert.throws(() => validateWebhookUrl('http://[::1]/h'), RangeError);
  // IPv4-mapped IPv6 (hex-форма, как её сериализует URL) — тоже private.
  assert.throws(() => validateWebhookUrl('http://[::ffff:7f00:1]/h'), RangeError);
  assert.throws(() => validateWebhookUrl('http://[::ffff:a9fe:a9fe]/h'), RangeError);
  assert.throws(() => validateWebhookUrl('http://metadata.google.internal/h'), RangeError);
  assert.equal(validateWebhookUrl('https://example.com/hook'), 'https://example.com/hook');
});

test('webhooks: подпись и проверка HMAC', () => {
  const sig = signPayload('secret', '{"a":1}');
  assert.equal(verifySignature('secret', '{"a":1}', sig), true);
  assert.equal(verifySignature('other', '{"a":1}', sig), false);
  assert.equal(verifySignature('secret', '{"a":2}', sig), false);
  // Fail-closed (аудит #98): пустой секрет (DEFAULT '' в схеме) не аутентифицирует.
  assert.equal(verifySignature('', '{"a":1}', signPayload('', '{"a":1}')), false);
});

test('webhooks: подпись по сырым байтам (Uint8Array) — BOM и битый UTF-8 (issue #98)', () => {
  const bomBody = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"a":1}')]);
  const bomSig = signPayload('secret', bomBody);
  assert.equal(verifySignature('secret', bomBody, bomSig), true);
  // Строка без BOM — другие байты: подпись байт с BOM не подходит.
  assert.equal(verifySignature('secret', '{"a":1}', bomSig), false);
  const brokenBody = Buffer.concat([Buffer.from('{"a":"'), Buffer.from([0xff]), Buffer.from('"}')]);
  const brokenSig = signPayload('secret', brokenBody);
  assert.equal(verifySignature('secret', brokenBody, brokenSig), true);
  // Декодированная строка (0xFF → U+FFFD) — другие байты.
  const decoded = new TextDecoder().decode(brokenBody);
  assert.equal(verifySignature('secret', decoded, brokenSig), false);
});

test('webhooks: deliverEvent доставляет только подписанным на событие', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'webhook-'));
  try {
    const db = new WebhookDb(path.join(dir, 'w.sqlite'));
    db.create({ name: 'a', url: 'https://hooks.example.com/a', events: ['post_published'], secret: 'outbound-secret-a' });
    db.create({ name: 'b', url: 'https://hooks.example.com/b', events: ['todo_completed'], enabled: false });
    db.create({ name: 'c', url: 'https://hooks.example.com/c', events: ['automation_run'] });

    const received: string[] = [];
    const captured: Array<{ body: string; signature: string | undefined }> = [];
    const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
      received.push(String(url));
      captured.push({
        body: typeof init?.body === 'string' ? init.body : '',
        signature: (init?.headers as Record<string, string> | undefined)?.['x-artel-signature'],
      });
      return new Response('ok', { status: 200 });
    }) as typeof fetch;

    const delivered = await deliverEvent(db, 'post_published', { id: 1 }, {
      fetchFn,
      resolveHost: async () => ['93.184.216.34'],
    });
    assert.equal(delivered, 1);
    assert.deepEqual(received, ['https://hooks.example.com/a']);

    // Контракт outbound→inbound (issue #98): подпись доставленного тела валидна
    // при проверке по байтам — тем же путём, что и inbound-роут.
    assert.ok(captured[0]?.signature);
    assert.equal(
      verifySignature('outbound-secret-a', new TextEncoder().encode(captured[0].body), captured[0].signature),
      true,
    );

    const deliveries = db.listDeliveries();
    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0].event, 'post_published');
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('webhooks: deliverEvent блокирует DNS-rebinding в private IP', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'webhook-'));
  try {
    const db = new WebhookDb(path.join(dir, 'w.sqlite'));
    db.create({ name: 'a', url: 'https://rebind.example.com/a', events: ['post_published'] });
    let fetched = false;
    const fetchFn = (async () => {
      fetched = true;
      return new Response('ok', { status: 200 });
    }) as typeof fetch;
    const delivered = await deliverEvent(db, 'post_published', {}, {
      fetchFn,
      resolveHost: async () => ['10.0.0.1'],
    });
    assert.equal(delivered, 0);
    assert.equal(fetched, false);
    assert.equal(db.listDeliveries()[0].status, 'error');
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('webhooks: deliverEvent не следует redirect (B4)', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'webhook-'));
  try {
    const db = new WebhookDb(path.join(dir, 'w.sqlite'));
    db.create({ name: 'a', url: 'https://hooks.example.com/a', events: ['post_published'] });
    const fetchFn = (async () =>
      new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } })) as typeof fetch;
    const delivered = await deliverEvent(db, 'post_published', {}, {
      fetchFn,
      resolveHost: async () => ['93.184.216.34'],
    });
    assert.equal(delivered, 0);
    assert.equal(db.listDeliveries()[0].status, 'error');
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('webhooks: ошибка сети фиксируется как error, не бросается наружу', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'webhook-'));
  try {
    const db = new WebhookDb(path.join(dir, 'w.sqlite'));
    db.create({ name: 'a', url: 'https://hooks.example.com/a', events: ['post_published'] });
    const fetchFn = (async () => {
      throw new Error('ECONNREFUSED');
    }) as typeof fetch;
    const delivered = await deliverEvent(db, 'post_published', {}, {
      fetchFn,
      resolveHost: async () => ['93.184.216.34'],
    });
    assert.equal(delivered, 0);
    assert.equal(db.listDeliveries()[0].status, 'error');
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
