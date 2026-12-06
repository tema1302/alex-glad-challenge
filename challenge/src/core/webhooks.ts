// Интеграции с внешними сервисами: исходящие webhook-подписки + доставка.
// Инварианты: URL http(s) без userinfo и без metadata-endpoint; подпись —
// HMAC-SHA256 над сырым телом; доставка с таймаутом; история статусов в БД.
// fetch инжектится — тесты без сети.

import { createHmac, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { lookup } from 'node:dns/promises';
import path from 'node:path';

export type WebhookEvent =
  | 'post_published'
  | 'todo_completed'
  | 'automation_run'
  | 'notification';

export interface WebhookRow {
  id: number;
  name: string;
  url: string;
  secret: string;
  events: string;
  enabled: number;
  created_at: string;
}

export interface WebhookDeliveryRow {
  id: number;
  webhook_id: number;
  event: string;
  status: string;
  response_code: number | null;
  error: string | null;
  created_at: string;
}

export interface WebhookInput {
  readonly name: string;
  readonly url: string;
  readonly secret?: string;
  readonly events?: ReadonlyArray<WebhookEvent>;
  readonly enabled?: boolean;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS webhooks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  secret TEXT NOT NULL DEFAULT '',
  events TEXT NOT NULL DEFAULT '[]',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  webhook_id INTEGER NOT NULL,
  event TEXT NOT NULL,
  status TEXT NOT NULL,
  response_code INTEGER,
  error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_hook ON webhook_deliveries(webhook_id);
`;

function stripBrackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

function parseIPv4(host: string): [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  if (parts.some((p) => p > 255)) return null;
  return parts as [number, number, number, number];
}

/** B4: loopback/private/link-local/multicast/reserved — не публичные адреса. */
export function isPrivateIp(raw: string): boolean {
  const ip = stripBrackets(raw).toLowerCase();
  const v4 = parseIPv4(ip);
  if (v4) {
    const [a, b] = v4;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // link-local + cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast / reserved / broadcast
    return false;
  }
  if (ip === '::' || ip === '::1') return true;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (mapped) return isPrivateIp(mapped[1]);
  if (/^f[cd][0-9a-f]{2}:/.test(ip)) return true; // fc00::/7 unique-local
  if (/^fe[89ab][0-9a-f]:/.test(ip)) return true; // fe80::/10 link-local
  return false;
}

/** B4: hostname, который нельзя резолвить наружу. */
export function isBlockedHost(raw: string): boolean {
  const host = stripBrackets(raw.trim().toLowerCase()).replace(/\.$/, '');
  if (!host) return true;
  if (isPrivateIp(host)) return true;
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.internal') ||
    host.endsWith('.local') ||
    host.endsWith('.home.arpa') ||
    host === 'metadata.google.internal'
  );
}

export function validateWebhookUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new RangeError('url must be a valid absolute URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new RangeError('url must be http(s)');
  }
  if (url.username || url.password) throw new RangeError('url must not contain credentials');
  if (isBlockedHost(url.hostname)) {
    throw new RangeError('url host is not allowed (private/loopback/link-local)');
  }
  return url.toString();
}

// body — байты, которые реально ушли в сеть (Uint8Array/Buffer), либо строка:
// строка кодируется в UTF-8, поэтому эквивалентна байтам только для валидного
// UTF-8 без BOM. Отправитель с нестандартными байтами (BOM, битая кодировка)
// подписывает сырые байты — сервер обязан проверять те же байты (issue #98).
export function signPayload(secret: string, body: string | Uint8Array): string {
  return createHmac('sha256', secret).update(body).digest('hex');
}

export function verifySignature(secret: string, body: string | Uint8Array, signature: string): boolean {
  // Fail-closed: пустой секрет (DEFAULT '' в схеме БД) не аутентифицирует —
  // иначе HMAC('', body) валиден, и хук без секрета принимал бы подделки.
  if (secret === '') return false;
  const expected = signPayload(secret, body);
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && timingSafeEqual(a, b);
}

export class WebhookDb {
  private db: DatabaseSync;

  constructor(dbPath: string, existing?: DatabaseSync) {
    if (existing) {
      this.db = existing;
    } else {
      mkdirSync(path.dirname(dbPath), { recursive: true });
      this.db = new DatabaseSync(dbPath);
      this.db.exec('PRAGMA journal_mode = WAL');
    }
    this.db.exec('PRAGMA busy_timeout = 5000');
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  create(input: WebhookInput): number {
    const result = this.db
      .prepare('INSERT INTO webhooks (name, url, secret, events, enabled) VALUES (?, ?, ?, ?, ?)')
      .run(
        input.name.trim(),
        validateWebhookUrl(input.url),
        input.secret ?? '',
        JSON.stringify(input.events ?? []),
        input.enabled === false ? 0 : 1,
      );
    return Number(result.lastInsertRowid);
  }

  list(): WebhookRow[] {
    return this.db.prepare('SELECT * FROM webhooks ORDER BY id').all() as unknown as WebhookRow[];
  }

  get(id: number): WebhookRow | null {
    const row = this.db.prepare('SELECT * FROM webhooks WHERE id = ?').get(id);
    return (row as unknown as WebhookRow | undefined) ?? null;
  }

  delete(id: number): boolean {
    return this.db.prepare('DELETE FROM webhooks WHERE id = ?').run(id).changes > 0;
  }

  recordDelivery(
    webhookId: number,
    event: string,
    status: string,
    responseCode: number | null,
    error: string | null,
  ): void {
    this.db
      .prepare(
        'INSERT INTO webhook_deliveries (webhook_id, event, status, response_code, error) VALUES (?, ?, ?, ?, ?)',
      )
      .run(webhookId, event, status, responseCode, error);
  }

  listDeliveries(limit = 50): WebhookDeliveryRow[] {
    return this.db
      .prepare('SELECT * FROM webhook_deliveries ORDER BY id DESC LIMIT ?')
      .all(limit) as unknown as WebhookDeliveryRow[];
  }
}

export interface WebhookDeliveryOptions {
  readonly fetchFn?: typeof fetch;
  readonly timeoutMs?: number;
  /** B4: DNS-резолвер для повторной проверки адреса перед fetch (тесты — без сети). */
  readonly resolveHost?: (host: string) => Promise<string[]>;
}

async function resolveAddresses(host: string): Promise<string[]> {
  const addrs = await lookup(host, { all: true, verbatim: true });
  return addrs.map((a) => a.address);
}

/** Доставляет событие всем включённым webhook'ам, подписанным на него. */
export async function deliverEvent(
  db: WebhookDb,
  event: WebhookEvent,
  payload: unknown,
  opts: WebhookDeliveryOptions = {},
): Promise<number> {
  const fetchFn = opts.fetchFn ?? fetch;
  const resolveHost = opts.resolveHost ?? resolveAddresses;
  const timeoutMs = opts.timeoutMs ?? 5_000;
  const body = JSON.stringify({ event, payload, sentAt: new Date().toISOString() });
  let delivered = 0;
  for (const hook of db.list()) {
    if (hook.enabled !== 1) continue;
    const events = safeEventList(hook.events);
    if (!events.includes(event)) continue;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (hook.secret) headers['x-artel-signature'] = signPayload(hook.secret, body);
    try {
      // B4: URL мог быть вставлен в БД в обход create(); проверяем схему и адрес
      // заново, включая DNS-резолв (защита от DNS-rebinding на публичное имя).
      const target = new URL(validateWebhookUrl(hook.url));
      const host = stripBrackets(target.hostname);
      if (!isPrivateIp(host)) {
        const addresses = await resolveHost(host);
        if (addresses.length === 0 || addresses.some(isPrivateIp)) {
          throw new Error('webhook host resolves to a non-public address');
        }
      }
      const res = await fetchFn(hook.url, {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      db.recordDelivery(hook.id, event, res.ok ? 'ok' : 'http-error', res.status, null);
      if (res.ok) delivered += 1;
    } catch (e) {
      db.recordDelivery(hook.id, event, 'error', null, e instanceof Error ? e.message : 'network error');
    }
  }
  return delivered;
}

function safeEventList(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.map(String);
  } catch {
    return [];
  }
}
