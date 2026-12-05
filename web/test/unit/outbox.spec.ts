// Unit: Outbox (web-outbox.sqlite) — реальный node:sqlite во временной папке
// (CHALLENGE_DATA_DIR переопределяет dataPath до импорта модуля).
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { OutboxInsert, PublishClaim } from '../../lib/server/outbox';
type OutboxDbInstance = {
  insert: (row: OutboxInsert) => number;
  recent: (limit?: number) => OutboxRowT[];
  latestForPost: (id: number) => OutboxRowT | null;
  claimPublish: (
    key: string,
    now?: Date,
    leaseMs?: number,
    force?: boolean,
    legacyKey?: string,
  ) => PublishClaim;
  finishPublish: (
    key: string,
    token: string,
    status: 'ok' | 'error',
    messageId: number | null,
    error: string | null,
    retryable?: boolean,
    now?: Date,
  ) => boolean;
  prune: (now?: Date, keepDays?: number) => { outbox: number; claims: number; stale: number };
};

function tokenOf(claim: PublishClaim): string {
  if (claim.state !== 'claimed') throw new Error(`expected claimed, got ${claim.state}`);
  return claim.token;
}
type OutboxRowT = { id: number; text: string; source: string; blog_post_id: number | null; message_id: number | null; status: 'ok' | 'error'; error: string | null; created_at: string };

let getOutboxDb: () => OutboxDbInstance;
let tmp: string;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), 'outbox-test-'));
  process.env.CHALLENGE_DATA_DIR = tmp;
  ({ getOutboxDb } = await import('../../lib/server/outbox'));
});

afterAll(() => {
  delete process.env.CHALLENGE_DATA_DIR;
});

const base: OutboxInsert = { text: 'текст поста', source: 'manual', status: 'ok' };

describe('OutboxDb', () => {
  it('insert ok-записи: поля на месте (message_id, source, created_at)', () => {
    const db = getOutboxDb();
    db.insert({ ...base, messageId: 42 });
    const [row] = db.recent(1);
    expect(row.status).toBe('ok');
    expect(row.source).toBe('manual');
    expect(row.message_id).toBe(42);
    expect(row.error).toBeNull();
    expect(row.created_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  });

  it('insert error-записи хранит текст ошибки', () => {
    const db = getOutboxDb();
    db.insert({ text: 'x', source: 'blog', blogPostId: 5, status: 'error', error: 'Токен бота недействителен' });
    const [row] = db.recent(1);
    expect(row.status).toBe('error');
    expect(row.blog_post_id).toBe(5);
    expect(row.error).toBe('Токен бота недействителен');
    expect(row.message_id).toBeNull();
  });

  it('recent возвращает последние по id DESC и уважает limit', () => {
    const db = getOutboxDb();
    for (let i = 0; i < 5; i++) db.insert({ ...base, text: `msg-${i}` });
    const rows = db.recent(3);
    expect(rows).toHaveLength(3);
    expect(rows[0].text).toBe('msg-4');
    expect(rows[2].text).toBe('msg-2');
  });

  it('latestForPost: последняя запись по посту (ok или error)', () => {
    const db = getOutboxDb();
    db.insert({ text: 'p', source: 'blog', blogPostId: 777, status: 'ok', messageId: 1 });
    db.insert({ text: 'p', source: 'blog', blogPostId: 777, status: 'error', error: 'retry' });
    const latest = db.latestForPost(777);
    expect(latest?.status).toBe('error');
    expect(latest?.message_id).toBeNull();
    // Чужие посты не смешиваются
    expect(db.latestForPost(12345)).toBeNull();
  });

  it('claimPublish: sending → in-progress, ok → already, error → retry', () => {
    const db = getOutboxDb();
    const key = `blog:${Math.random()}`;
    const token = tokenOf(db.claimPublish(key));
    expect(db.claimPublish(key)).toEqual({ state: 'in-progress' });
    expect(db.finishPublish(key, token, 'ok', 42, null)).toBe(true);
    expect(db.claimPublish(key)).toEqual({ state: 'already', messageId: 42 });

    const failed = `blog:${Math.random()}`;
    const failedToken = tokenOf(db.claimPublish(failed));
    expect(db.finishPublish(failed, failedToken, 'error', null, 'tg down', true)).toBe(true);
    expect(db.claimPublish(failed)).toMatchObject({ state: 'claimed' });
  });

  it('claimPublish: зависший sending после аренды требует force', () => {
    const db = getOutboxDb();
    const key = `blog:${Math.random()}`;
    const t0 = new Date('2026-12-04T10:00:00Z');
    tokenOf(db.claimPublish(key, t0));
    expect(db.claimPublish(key, new Date(t0.getTime() + 60_000))).toEqual({
      state: 'in-progress',
    });
    expect(db.claimPublish(key, new Date(t0.getTime() + 6 * 60_000))).toEqual({
      state: 'ambiguous',
    });
    expect(
      db.claimPublish(key, new Date(t0.getTime() + 6 * 60_000), undefined, true),
    ).toMatchObject({ state: 'claimed' });
  });

  it('claimPublish: сетевой таймаут ambiguous, force снимает блок', () => {
    const db = getOutboxDb();
    const key = `blog:${Math.random()}`;
    const token = tokenOf(db.claimPublish(key));
    expect(db.finishPublish(key, token, 'error', null, 'timeout', false)).toBe(true);
    expect(db.claimPublish(key)).toEqual({ state: 'ambiguous' });
    expect(db.claimPublish(key, new Date(), undefined, true)).toMatchObject({ state: 'claimed' });
  });

  it('finishPublish: старый владелец не перезаписывает новый claim', () => {
    const db = getOutboxDb();
    const key = `blog:${Math.random()}`;
    const t0 = new Date('2026-12-04T10:00:00Z');
    const first = tokenOf(db.claimPublish(key, t0));
    const second = tokenOf(
      db.claimPublish(key, new Date(t0.getTime() + 6 * 60_000), undefined, true),
    );
    expect(db.finishPublish(key, first, 'ok', 1, null)).toBe(false);
    expect(db.finishPublish(key, second, 'ok', 2, null)).toBe(true);
    expect(db.claimPublish(key)).toEqual({ state: 'already', messageId: 2 });
  });

  it('claimPublish: force обходит legacy-ok для нового канала', () => {
    const db = getOutboxDb();
    const postId = 9200 + Math.floor(Math.random() * 1000);
    const legacy = `blog:${postId}`;
    const legacyToken = tokenOf(db.claimPublish(legacy));
    db.finishPublish(legacy, legacyToken, 'ok', 11, null);
    const newKey = `blog:${postId}:newchat:hash`;

    expect(db.claimPublish(newKey, new Date(), undefined, false, legacy)).toEqual({
      state: 'already',
      messageId: 11,
    });
    expect(
      db.claimPublish(newKey, new Date(), undefined, true, legacy),
    ).toMatchObject({ state: 'claimed' });
  });

  it('prune: сохраняет ok/ambiguous claims и последнюю запись поста', () => {
    const db = getOutboxDb();
    const oldPost = 9100 + Math.floor(Math.random() * 1000);
    db.insert({ text: 'old', source: 'blog', blogPostId: oldPost, status: 'ok', messageId: 1 });
    db.insert({ text: 'new', source: 'blog', blogPostId: oldPost, status: 'ok', messageId: 2 });
    db.insert({ text: 'manual-old', source: 'manual', status: 'ok' });

    const okKey = `blog:ok:${Math.random()}`;
    const okToken = tokenOf(db.claimPublish(okKey));
    db.finishPublish(okKey, okToken, 'ok', 10, null);
    const errKey = `blog:err:${Math.random()}`;
    const errToken = tokenOf(db.claimPublish(errKey));
    db.finishPublish(errKey, errToken, 'error', null, 'tg down', true);
    const ambKey = `blog:amb:${Math.random()}`;
    const ambToken = tokenOf(db.claimPublish(ambKey));
    db.finishPublish(ambKey, ambToken, 'error', null, 'timeout', false);
    const staleKey = `blog:stale:${Math.random()}`;
    tokenOf(db.claimPublish(staleKey, new Date('2026-01-01T00:00:00Z')));

    const raw = new DatabaseSync(path.join(tmp, 'web-outbox.sqlite'));
    try {
      raw
        .prepare("UPDATE tg_outbox SET created_at = '2026-01-01 00:00:00' WHERE text IN ('old','manual-old')")
        .run();
      raw
        .prepare(
          "UPDATE tg_publish_claims SET finished_at = '2026-01-01T00:00:00Z' WHERE dedupe_key IN (?, ?, ?)",
        )
        .run(okKey, errKey, ambKey);
    } finally {
      raw.close();
    }

    const now = new Date('2026-12-05T00:00:00Z');
    const pruned = db.prune(now, 180);
    expect(pruned.outbox).toBe(2); // old post row + manual-old
    expect(pruned.claims).toBe(1); // только retryable error
    expect(pruned.stale).toBe(1); // old sending → ambiguous tombstone

    expect(db.latestForPost(oldPost)?.message_id).toBe(2);
    expect(db.recent(100).some((r) => r.text === 'manual-old')).toBe(false);
    expect(db.claimPublish(okKey)).toMatchObject({ state: 'already', messageId: 10 });
    expect(db.claimPublish(ambKey)).toEqual({ state: 'ambiguous' });
    expect(db.claimPublish(staleKey)).toEqual({ state: 'ambiguous' });
    expect(db.claimPublish(errKey)).toMatchObject({ state: 'claimed' }); // error удалён
  });

  it('claimPublish: legacy-ключ без канала читается как already', () => {
    const db = getOutboxDb();
    const legacy = `blog:${Math.random()}`;
    const token = tokenOf(db.claimPublish(legacy));
    db.finishPublish(legacy, token, 'ok', 9, null);
    expect(db.claimPublish(`${legacy}:new-chat`, new Date(), undefined, false, legacy)).toEqual({
      state: 'already',
      messageId: 9,
    });
  });

  it('CHECK-констрейнты: невалидный source/status отклоняется', () => {
    const db = getOutboxDb();
    expect(() =>
      db.insert({ ...base, source: 'carrier-pigeon' as typeof base.source }),
    ).toThrow();
    expect(() => db.insert({ ...base, status: 'pending' as typeof base.status })).toThrow();
  });
});
