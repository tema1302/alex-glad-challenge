// Outbox — веб-собственная история публикаций в TG (ТЗ §7.2). Без изменений
// challenge/core: singleton над challenge/.data/web-outbox.sqlite, запись только
// через withDb() (serial-очередь web/lib/server/db.ts). Пишется в каждом
// publish-пути (manual/blog/summary) из web/lib/server/tg-publish.ts.
//
// Идемпотентность: tg_publish_claims хранит ключ публикации и аренду sending.
// Ключ = blog:<post_id>:<chat|default>; старый ключ blog:<post_id> читается как
// legacy. Аренда защищает от параллельных отправок; сетевой таймаут помечается
// retryable=0 — автоповтор запрещён, пока владелец не подтвердит force.
import 'server-only';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { dataPath } from './challenge';

export type OutboxSource = 'manual' | 'blog' | 'summary';

export interface OutboxRow {
  id: number;
  text: string;
  source: OutboxSource;
  blog_post_id: number | null;
  message_id: number | null;
  status: 'ok' | 'error';
  error: string | null;
  created_at: string;
}

export interface OutboxInsert {
  text: string;
  source: OutboxSource;
  blogPostId?: number | null;
  messageId?: number | null;
  status: 'ok' | 'error';
  error?: string | null;
}

/** Аренда «отправляется»: после неё зависшую отправку можно повторить. */
export const PUBLISH_LEASE_MS = 5 * 60_000;

export type PublishClaim =
  | { state: 'claimed'; token: string }
  | { state: 'already'; messageId: number | null }
  | { state: 'in-progress' }
  | { state: 'ambiguous' };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tg_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  text TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('manual','blog','summary')),
  blog_post_id INTEGER,
  message_id INTEGER,
  status TEXT NOT NULL CHECK (status IN ('ok','error')),
  error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_outbox_created ON tg_outbox(created_at);
CREATE INDEX IF NOT EXISTS idx_outbox_post ON tg_outbox(blog_post_id);

CREATE TABLE IF NOT EXISTS tg_publish_claims (
  dedupe_key TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('sending','ok','error')),
  message_id INTEGER,
  error TEXT,
  claimed_at TEXT NOT NULL,
  finished_at TEXT,
  chat_id TEXT,
  retryable INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_publish_claims_status ON tg_publish_claims(status);
`;

class OutboxDb {
  private db: DatabaseSync;

  constructor(dbPath: string) {
    mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA busy_timeout = 5000');
    this.db.exec(SCHEMA);
    // Два web-воркера на старом файле: duplicate-column — не ошибка.
    this.ensureColumn('tg_publish_claims', 'chat_id', 'ALTER TABLE tg_publish_claims ADD COLUMN chat_id TEXT');
    this.ensureColumn(
      'tg_publish_claims',
      'retryable',
      'ALTER TABLE tg_publish_claims ADD COLUMN retryable INTEGER NOT NULL DEFAULT 1',
    );
    // Старые ok-публикации уже состоялись: не отправляем их повторно после
    // включения дедупликации. Legacy-ключ без канала читается в claimPublish.
    this.db.exec(
      `INSERT OR IGNORE INTO tg_publish_claims
         (dedupe_key, status, message_id, claimed_at, finished_at, retryable)
       SELECT 'blog:' || blog_post_id, 'ok', message_id, created_at, created_at, 1
         FROM tg_outbox
        WHERE source = 'blog' AND blog_post_id IS NOT NULL AND status = 'ok'`,
    );
  }

  private hasColumn(table: string, column: string): boolean {
    const rows = this.db.prepare(`PRAGMA table_info(${table})`).all() as unknown as Array<{
      name: string;
    }>;
    return rows.some((row) => row.name === column);
  }

  private ensureColumn(table: string, column: string, ddl: string): void {
    if (this.hasColumn(table, column)) return;
    try {
      this.db.exec(ddl);
    } catch (e) {
      if (!(e instanceof Error) || !/duplicate column/i.test(e.message)) throw e;
    }
  }

  insert(row: OutboxInsert): number {
    const result = this.db
      .prepare(
        'INSERT INTO tg_outbox (text, source, blog_post_id, message_id, status, error) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(row.text, row.source, row.blogPostId ?? null, row.messageId ?? null, row.status, row.error ?? null);
    return Number(result.lastInsertRowid);
  }

  recent(limit = 20): OutboxRow[] {
    return this.db
      .prepare('SELECT * FROM tg_outbox ORDER BY id DESC LIMIT ?')
      .all(limit) as unknown as OutboxRow[];
  }

  // Последняя запись по посту (ok ИЛИ error) — для Badge-статуса на странице блога.
  latestForPost(blogPostId: number): OutboxRow | null {
    const row = this.db
      .prepare('SELECT * FROM tg_outbox WHERE blog_post_id = ? ORDER BY id DESC LIMIT 1')
      .get(blogPostId);
    return (row as unknown as OutboxRow) ?? null;
  }

  /** B20: какие посты вообще имеют запись в outbox — один запрос вместо N. */
  postedAmong(blogPostIds: readonly number[]): Set<number> {
    const ids = [...new Set(blogPostIds)];
    if (ids.length === 0) return new Set();
    const placeholders = ids.map(() => '?').join(',');
    const rows = this.db
      .prepare(`SELECT DISTINCT blog_post_id FROM tg_outbox WHERE blog_post_id IN (${placeholders})`)
      .all(...ids) as Array<{ blog_post_id: number }>;
    return new Set(rows.map((r) => Number(r.blog_post_id)));
  }

  private findClaim(dedupeKey: string): {
    status: 'sending' | 'ok' | 'error';
    message_id: number | null;
    claimed_at: string;
    retryable: number;
  } | undefined {
    return this.db
      .prepare('SELECT * FROM tg_publish_claims WHERE dedupe_key = ?')
      .get(dedupeKey) as unknown as
      | {
          status: 'sending' | 'ok' | 'error';
          message_id: number | null;
          claimed_at: string;
          retryable: number;
        }
      | undefined;
  }

  /**
   * Атомарно занять ключ публикации. ok = уже отправлено; sending моложе
   * аренды = кто-то отправляет; error/просроченный sending = можно повторить,
   * кроме ambiguous (таймаут) — только с force.
   */
  claimPublish(
    dedupeKey: string,
    now = new Date(),
    leaseMs = PUBLISH_LEASE_MS,
    force = false,
    legacyKey?: string,
  ): PublishClaim {
    const nowIso = now.toISOString();
    const existing = this.findClaim(dedupeKey);
    if (!existing) {
      // Legacy-запись (до появления chat в ключе): пост уже опубликован, не
      // отправляем повторно. Для нового канала владелец сможет force позже.
      if (legacyKey) {
        const legacy = this.findClaim(legacyKey);
        // Без force legacy-ok блокирует повтор в новый канал; с force владелец
        // осознанно подтвердил отправку — создаём новый claim.
        if (legacy?.status === 'ok' && !force) {
          return { state: 'already', messageId: legacy.message_id };
        }
      }
      try {
        this.db
          .prepare(
            `INSERT INTO tg_publish_claims (dedupe_key, status, claimed_at)
             VALUES (?, 'sending', ?)`,
          )
          .run(dedupeKey, nowIso);
        return { state: 'claimed', token: nowIso };
      } catch (e) {
        if (e instanceof Error && e.message.includes('UNIQUE')) {
          return this.claimPublish(dedupeKey, now, leaseMs, force, legacyKey);
        }
        throw e;
      }
    }
    if (existing.status === 'ok') {
      return { state: 'already', messageId: existing.message_id };
    }
    if (existing.status === 'error') {
      if (existing.retryable !== 1 && !force) return { state: 'ambiguous' };
      const res = this.db
        .prepare(
          `UPDATE tg_publish_claims
              SET status = 'sending', message_id = NULL, error = NULL,
                  claimed_at = ?, finished_at = NULL, retryable = 1
            WHERE dedupe_key = ? AND status = 'error'`,
        )
        .run(nowIso, dedupeKey);
      return Number(res.changes) === 1
        ? { state: 'claimed', token: nowIso }
        : { state: 'in-progress' };
    }
    const claimedAt = Date.parse(existing.claimed_at);
    if (Number.isFinite(claimedAt) && now.getTime() - claimedAt < leaseMs) {
      return { state: 'in-progress' };
    }
    // Процесс мог умереть после sendMessage, но до finishPublish: авто-повтор
    // небезопасен. Только явный force от владельца, проверившего канал.
    if (!force) return { state: 'ambiguous' };
    const res = this.db
      .prepare(
        `UPDATE tg_publish_claims
            SET claimed_at = ?
          WHERE dedupe_key = ? AND status = 'sending' AND claimed_at = ?`,
      )
      .run(nowIso, dedupeKey, existing.claimed_at);
    return Number(res.changes) === 1
      ? { state: 'claimed', token: nowIso }
      : { state: 'in-progress' };
  }

  /**
   * Retention истории отправок. ok-claims и ambiguous-tombstone (retryable=0)
   * не удаляем: это ledger идемпотентности, без него повтор старого поста
   * отправит второе сообщение. Чистим только безопасные error-записи.
   * Из outbox сохраняем последнюю запись каждого поста (badge в карточке).
   */
  prune(now = new Date(), keepDays = 180): { outbox: number; claims: number; stale: number } {
    if (!Number.isInteger(keepDays) || keepDays < 1 || keepDays > 3650) {
      throw new RangeError('keepDays must be an integer 1..3650');
    }
    const nowIso = now.toISOString();
    const isoCutoff = new Date(now.getTime() - keepDays * 86_400_000).toISOString();
    // SQLite datetime('now') пишет 'YYYY-MM-DD HH:MM:SS' (UTC), без T/Z.
    const sqliteCutoff = isoCutoff.slice(0, 19).replace('T', ' ');
    const staleCutoff = new Date(now.getTime() - 24 * 60 * 60_000).toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const stale = this.db
        .prepare(
          `UPDATE tg_publish_claims
              SET status = 'error', retryable = 0, finished_at = ?,
                  error = 'Результат отправки неизвестен: аренда истекла'
            WHERE status = 'sending' AND claimed_at < ?`,
        )
        .run(nowIso, staleCutoff);
      const outbox = this.db
        .prepare(
          `DELETE FROM tg_outbox
            WHERE created_at < ?
              AND (
                blog_post_id IS NULL
                OR EXISTS (
                  SELECT 1 FROM tg_outbox newer
                   WHERE newer.blog_post_id = tg_outbox.blog_post_id
                     AND newer.id > tg_outbox.id
                )
              )`,
        )
        .run(sqliteCutoff);
      const claims = this.db
        .prepare(
          `DELETE FROM tg_publish_claims
            WHERE status = 'error' AND retryable = 1
              AND finished_at IS NOT NULL AND finished_at < ?`,
        )
        .run(isoCutoff);
      this.db.exec('COMMIT');
      return {
        outbox: Number(outbox.changes),
        claims: Number(claims.changes),
        stale: Number(stale.changes),
      };
    } catch (e) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // no active transaction
      }
      throw e;
    }
  }

  /** Завершить только свою аренду; false = запись уже перехвачена другим. */
  finishPublish(
    dedupeKey: string,
    token: string,
    status: 'ok' | 'error',
    messageId: number | null,
    error: string | null,
    retryable = true,
    now = new Date(),
  ): boolean {
    const res = this.db
      .prepare(
        `UPDATE tg_publish_claims
            SET status = ?, message_id = ?, error = ?, finished_at = ?, retryable = ?
          WHERE dedupe_key = ? AND status = 'sending' AND claimed_at = ?`,
      )
      .run(status, messageId, error, now.toISOString(), retryable ? 1 : 0, dedupeKey, token);
    return Number(res.changes) === 1;
  }
}

let instance: OutboxDb | null = null;

export function getOutboxDb(): OutboxDb {
  if (!instance) instance = new OutboxDb(dataPath('web-outbox.sqlite'));
  return instance;
}
