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

/** Разворачивает IPv6 (включая :: и embedded IPv4) в 8 групп. */
function ipv6Groups(raw: string): number[] | null {
  const addr = raw.split('%')[0].toLowerCase();
  if (!addr.includes(':')) return null;
  const halves = addr.split('::');
  if (halves.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const out: number[] = [];
    for (const part of side.split(':')) {
      if (/^\d{1,3}(\.\d{1,3}){3}$/.test(part)) {
        const v4 = parseIPv4(part);
        if (!v4) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else if (/^[0-9a-f]{1,4}$/.test(part)) {
        out.push(parseInt(part, 16));
      } else {
        return null;
      }
    }
    return out;
  };

  const head = parseSide(halves[0]);
  const tail = halves.length === 2 ? parseSide(halves[1] ?? '') : [];
  if (!head || !tail) return null;
  if (halves.length === 1 && head.length !== 8) return null;
  const missing = 8 - head.length - tail.length;
  if (missing < 0) return null;
  const groups = [...head, ...Array<number>(missing).fill(0), ...tail];
  return groups.length === 8 ? groups : null;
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
  const g = ipv6Groups(ip);
  if (!g) return false;
  const zeroPrefix = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
  if (zeroPrefix && (g[5] === 0 || g[5] === 0xffff)) {
    // ::, ::1, IPv4-compatible (::a.b.c.d) и IPv4-mapped (::ffff:a.b.c.d).
    const [a, b, c, d] = [g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff];
    if (a === 0 && b === 0 && c === 0 && d <= 1) return true;
    return isPrivateIp(`${a}.${b}.${c}.${d}`);
  }
  if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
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
  private readonly ownsDb: boolean;

  constructor(dbPath: string, existing?: DatabaseSync) {
    this.ownsDb = !existing;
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
    // B29: инжектированное общее соединение закрывает владелец (web/lib/server/db.ts).
    if (this.ownsDb) this.db.close();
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
        // B4: redirects не следуем — 302 на metadata/private обошёл бы проверку URL.
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status >= 300 && res.status < 400) {
        throw new Error(`webhook redirect is not allowed (HTTP ${res.status})`);
      }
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
