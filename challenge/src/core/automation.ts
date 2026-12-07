// Автоматизация блогов: правила-расписания per blog + история запусков.
// BlogAutomation — DI-сервис: runBlog инжектится (тесты без сети/LLM), расписание —
// чистая функция. Инварианты: interval >= 5 минут; ошибка запуска фиксируется
// в run-записи и не останавливает остальные правила.

import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

/** Кросс-процессная аренда runNow/runDue (web и TG-бот делят automation.sqlite). */
export const AUTOMATION_LEASE_MINUTES = 15;

export type AutomationRunStatus = 'success' | 'error' | 'skipped';

export interface AutomationRuleRow {
  blog_id: number;
  enabled: number;
  interval_minutes: number;
  auto_publish: number;
  last_run_at: string | null;
  next_run_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface AutomationRunRow {
  id: number;
  blog_id: number;
  status: AutomationRunStatus;
  post_id: number | null;
  message: string;
  started_at: string;
  finished_at: string | null;
}

export interface AutomationRuleInput {
  readonly enabled?: boolean;
  readonly intervalMinutes?: number;
  readonly autoPublish?: boolean;
}

export interface BlogRunOutcome {
  readonly postId?: number | null;
  readonly message: string;
}

export interface AutomationRunResult {
  readonly blogId: number;
  readonly status: AutomationRunStatus;
  readonly message: string;
  readonly postId: number | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS automation_rules (
  blog_id INTEGER PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 0,
  interval_minutes INTEGER NOT NULL DEFAULT 360,
  auto_publish INTEGER NOT NULL DEFAULT 0,
  last_run_at TEXT,
  next_run_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS automation_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  blog_id INTEGER NOT NULL,
  status TEXT NOT NULL,
  post_id INTEGER,
  message TEXT NOT NULL DEFAULT '',
  started_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_automation_runs_blog ON automation_runs(blog_id);

CREATE TABLE IF NOT EXISTS automation_leases (
  blog_id INTEGER PRIMARY KEY,
  token TEXT NOT NULL,
  owner TEXT NOT NULL DEFAULT '',
  acquired_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_automation_runs_open
  ON automation_runs(started_at) WHERE finished_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_automation_runs_finished
  ON automation_runs(finished_at);
`;

export function nextRunAfter(
  lastRunAt: string | null,
  intervalMinutes: number,
  now: Date,
): string {
  // Без последнего запуска правило должно сработать сразу (due now), а не через интервал.
  if (!lastRunAt) return now.toISOString();
  const base = Date.parse(lastRunAt);
  if (Number.isNaN(base)) return now.toISOString();
  return new Date(base + intervalMinutes * 60_000).toISOString();
}

export interface BlogAutomationOptions {
  /** Запускает конвейер поста для блога; бросает при ошибке. */
  readonly runBlog: (blogId: number) => Promise<BlogRunOutcome>;
  readonly blogExists: (blogId: number) => boolean;
  readonly now?: () => Date;
  /** Диагностика аренды: 'web' | 'tg' и т.п.; на поведение не влияет. */
  readonly owner?: string;
  /** Инъекция для тестов; по умолчанию crypto.randomUUID. */
  readonly token?: () => string;
  readonly leaseMinutes?: number;
}

export class BlogAutomation {
  private db: DatabaseSync;
  private readonly runBlog: (blogId: number) => Promise<BlogRunOutcome>;
  private readonly blogExists: (blogId: number) => boolean;
  private readonly now: () => Date;
  private readonly owner: string;
  private readonly token: () => string;
  private readonly leaseMs: number;
  private readonly inFlight = new Set<number>();

  constructor(dbPath: string, opts: BlogAutomationOptions) {
    mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL');
    // automation.sqlite делят web-планировщик и TG-бот.
    this.db.exec('PRAGMA busy_timeout = 5000');
    this.db.exec(SCHEMA);
    this.runBlog = opts.runBlog;
    this.blogExists = opts.blogExists;
    this.now = opts.now ?? (() => new Date());
    this.owner = opts.owner ?? '';
    this.token = opts.token ?? (() => randomUUID());
    const leaseMinutes = opts.leaseMinutes ?? AUTOMATION_LEASE_MINUTES;
    if (!Number.isInteger(leaseMinutes) || leaseMinutes < 1) {
      throw new RangeError('leaseMinutes must be an integer >= 1');
    }
    this.leaseMs = leaseMinutes * 60_000;
  }

  close(): void {
    this.db.close();
  }

  upsertRule(blogId: number, input: AutomationRuleInput): boolean {
    if (!this.blogExists(blogId)) throw new RangeError('blog not found');
    const existing = this.getRule(blogId);
    const enabled = input.enabled ?? (existing ? existing.enabled === 1 : false);
    const intervalMinutes = input.intervalMinutes ?? existing?.interval_minutes ?? 360;
    if (!Number.isInteger(intervalMinutes) || intervalMinutes < 5) {
      throw new RangeError('intervalMinutes must be an integer >= 5');
    }
    const autoPublish = input.autoPublish ?? (existing ? existing.auto_publish === 1 : false);
    const now = this.now().toISOString();
    this.db
      .prepare(
        `INSERT INTO automation_rules (blog_id, enabled, interval_minutes, auto_publish, next_run_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(blog_id) DO UPDATE SET
           enabled = excluded.enabled,
           interval_minutes = excluded.interval_minutes,
           auto_publish = excluded.auto_publish,
           updated_at = datetime('now')`,
      )
      .run(
        blogId,
        enabled ? 1 : 0,
        intervalMinutes,
        autoPublish ? 1 : 0,
        nextRunAfter(existing?.last_run_at ?? null, intervalMinutes, new Date(now)),
      );
    return true;
  }

  getRule(blogId: number): AutomationRuleRow | null {
    const row = this.db.prepare('SELECT * FROM automation_rules WHERE blog_id = ?').get(blogId);
    return (row as unknown as AutomationRuleRow | undefined) ?? null;
  }

  listRules(): AutomationRuleRow[] {
    return this.db.prepare('SELECT * FROM automation_rules ORDER BY blog_id').all() as unknown as AutomationRuleRow[];
  }

  listRuns(limit = 30): AutomationRunRow[] {
    return this.db.prepare('SELECT * FROM automation_runs ORDER BY id DESC LIMIT ?').all(limit) as unknown as AutomationRunRow[];
  }

  /** Запускает все включённые правила, чей next_run_at наступил. */
  async runDue(): Promise<AutomationRunResult[]> {
    const now = this.now();
    this.releaseStaleRuns(now);
    const nowIso = now.toISOString();
    const due = this.listRules().filter(
      (r) => r.enabled === 1 && r.next_run_at !== null && r.next_run_at <= nowIso,
    );
    const results: AutomationRunResult[] = [];
    for (const rule of due) {
      if (this.inFlight.has(rule.blog_id)) continue;
      // Свежий now на каждый блог: предыдущий run мог занять минуты, а
      // протухшая с первого же момента аренда сразу пустила бы второй процесс.
      const tickNow = this.now();
      // Аренда берётся ДО сдвига next_run_at: если другой процесс уже
      // выполняет блог, правило остаётся due и следующий тик повторит.
      const token = this.acquireLease(rule.blog_id, tickNow);
      if (!token) continue;
      let claimed = false;
      try {
        // Атомарно сдвигаем next_run_at до запуска: два процесса/два тика не
        // создадут два поста по одному правилу. Ошибка прогона не откатывает
        // сдвиг — следующий шанс через interval, без дубля.
        claimed = this.claimDueRule(rule, tickNow);
        if (claimed) results.push(await this.runOne(rule.blog_id, token));
      } finally {
        if (!claimed) this.releaseLease(rule.blog_id, token);
      }
    }
    return results;
  }

  private claimDueRule(rule: AutomationRuleRow, now: Date): boolean {
    if (rule.enabled !== 1 || rule.next_run_at === null) return false;
    if (rule.next_run_at > now.toISOString()) return false;
    const next = nextRunAfter(now.toISOString(), rule.interval_minutes, now);
    const res = this.db
      .prepare(
        `UPDATE automation_rules
            SET next_run_at = ?, updated_at = datetime('now')
          WHERE blog_id = ? AND enabled = 1 AND next_run_at = ?`,
      )
      .run(next, rule.blog_id, rule.next_run_at);
    return Number(res.changes) === 1;
  }

  async runNow(blogId: number): Promise<AutomationRunResult> {
    if (!this.blogExists(blogId)) throw new RangeError('blog not found');
    if (this.inFlight.has(blogId)) {
      return { blogId, status: 'skipped', message: 'Прогон уже выполняется', postId: null };
    }
    const token = this.acquireLease(blogId, this.now());
    if (!token) {
      return { blogId, status: 'skipped', message: 'Прогон уже выполняется', postId: null };
    }
    return this.runOne(blogId, token);
  }

  /**
   * Кросс-процессная аренда: web и TG-бот пишут в один automation.sqlite.
   * Просроченную аренду можно перехватить; живая — skipped. Токен — fencing:
   * старый воркер не завершит чужой прогон и не сдвинет правило.
   */
  private acquireLease(blogId: number, now: Date): string | null {
    const token = this.token();
    const acquiredAt = now.toISOString();
    const expiresAt = new Date(now.getTime() + this.leaseMs).toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const res = this.db
        .prepare(
          `INSERT INTO automation_leases
             (blog_id, token, owner, acquired_at, expires_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(blog_id) DO UPDATE SET
             token = excluded.token,
             owner = excluded.owner,
             acquired_at = excluded.acquired_at,
             expires_at = excluded.expires_at
           WHERE automation_leases.expires_at <= excluded.acquired_at`,
        )
        .run(blogId, token, this.owner, acquiredAt, expiresAt);
      if (Number(res.changes) !== 1) {
        this.db.exec('COMMIT');
        return null;
      }
      // Предыдущий владелец умер, не закрыв run-запись: фиксируем error,
      // чтобы история не висела «выполняется» вечно.
      this.db
        .prepare(
          `UPDATE automation_runs
              SET status = 'error',
                  message = 'Прогон завис: аренда истекла, результат неизвестен',
                  finished_at = ?
            WHERE blog_id = ? AND finished_at IS NULL`,
        )
        .run(acquiredAt, blogId);
      this.db.exec('COMMIT');
      return token;
    } catch (e) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // no active transaction
      }
      throw e;
    }
  }

  private releaseLease(blogId: number, token: string): void {
    this.db
      .prepare('DELETE FROM automation_leases WHERE blog_id = ? AND token = ?')
      .run(blogId, token);
  }

  /** Закрыть open-run без живой аренды: crash не должен оставлять «выполняется». */
  releaseStaleRuns(now: Date): number {
    const nowIso = now.toISOString();
    const res = this.db
      .prepare(
        `UPDATE automation_runs
            SET status = 'error',
                message = 'Прогон завис: аренда истекла, результат неизвестен',
                finished_at = ?
          WHERE finished_at IS NULL
            AND started_at < ?
            AND NOT EXISTS (
              SELECT 1 FROM automation_leases l
               WHERE l.blog_id = automation_runs.blog_id AND l.expires_at > ?
            )`,
      )
      .run(nowIso, new Date(now.getTime() - this.leaseMs).toISOString(), nowIso);
    return Number(res.changes);
  }

  private async runOne(blogId: number, token: string): Promise<AutomationRunResult> {
    if (this.inFlight.has(blogId)) {
      this.releaseLease(blogId, token);
      return { blogId, status: 'skipped', message: 'Прогон уже выполняется', postId: null };
    }
    this.inFlight.add(blogId);
    try {
      const startedAt = this.now().toISOString();
      const insertId = Number(
        this.db
          .prepare(
            "INSERT INTO automation_runs (blog_id, status, message, started_at) VALUES (?, 'skipped', 'Прогон выполняется', ?)",
          )
          .run(blogId, startedAt).lastInsertRowid,
      );
      try {
        const outcome = await this.runBlog(blogId);
        const finishedAt = this.now().toISOString();
        const res = this.db
          .prepare(
            `UPDATE automation_runs SET status = 'success', post_id = ?, message = ?, finished_at = ?
             WHERE id = ? AND finished_at IS NULL`,
          )
          .run(outcome.postId ?? null, outcome.message, finishedAt, insertId);
        if (Number(res.changes) !== 1) {
          // Аренду перехватил другой процесс; его результат — источник истины.
          return {
            blogId,
            status: 'skipped',
            message: 'Прогон перехвачен другим процессом',
            postId: null,
          };
        }
        this.touchRule(blogId, startedAt, token);
        return { blogId, status: 'success', message: outcome.message, postId: outcome.postId ?? null };
      } catch (e) {
        const finishedAt = this.now().toISOString();
        const message = e instanceof Error ? e.message : 'automation failed';
        const res = this.db
          .prepare(
            "UPDATE automation_runs SET status = 'error', message = ?, finished_at = ? WHERE id = ? AND finished_at IS NULL",
          )
          .run(message, finishedAt, insertId);
        if (Number(res.changes) !== 1) {
          return {
            blogId,
            status: 'skipped',
            message: 'Прогон перехвачен другим процессом',
            postId: null,
          };
        }
        this.touchRule(blogId, startedAt, token);
        return { blogId, status: 'error', message, postId: null };
      }
    } finally {
      this.inFlight.delete(blogId);
      this.releaseLease(blogId, token);
    }
  }

  private touchRule(blogId: number, lastRunAt: string, token: string): void {
    const rule = this.getRule(blogId);
    const interval = rule?.interval_minutes ?? 360;
    const next = nextRunAfter(lastRunAt, interval, this.now());
    this.db
      .prepare(
        `UPDATE automation_rules
            SET last_run_at = ?, next_run_at = ?, updated_at = datetime('now')
          WHERE blog_id = ?
            AND EXISTS (
              SELECT 1 FROM automation_leases WHERE blog_id = ? AND token = ?
            )`,
      )
      .run(lastRunAt, next, blogId, blogId, token);
  }

  /** Retention завершённых прогонов; open-run закрывает releaseStaleRuns. */
  pruneRuns(now: Date, keepDays = 90): number {
    if (!Number.isInteger(keepDays) || keepDays < 1 || keepDays > 3650) {
      throw new RangeError('keepDays must be an integer 1..3650');
    }
    const cutoff = new Date(now.getTime() - keepDays * 86_400_000).toISOString();
    const res = this.db
      .prepare(
        `DELETE FROM automation_runs
          WHERE finished_at IS NOT NULL AND finished_at < ?`,
      )
      .run(cutoff);
    return Number(res.changes);
  }
}
