import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { DatabaseSync } from 'node:sqlite';

import { AUTOMATION_LEASE_MINUTES, BlogAutomation, nextRunAfter } from './automation.js';

type RunBlog = (id: number) => Promise<{ postId?: number | null; message: string }>;

function make(dbDir: string, now: () => Date, runBlog?: RunBlog): BlogAutomation {
  return new BlogAutomation(path.join(dbDir, 'auto.sqlite'), {
    runBlog: runBlog ?? (async (id) => ({ postId: id, message: 'ok' })),
    blogExists: (id) => id === 1 || id === 2,
    now,
  });
}

// Windows: WAL-дескрипторы могут пережить close() до GC — EPERM на rmSync
// не является провалом теста.
function safeRm(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== 'EPERM' && code !== 'EBUSY') throw e;
  }
}

test('automation: nextRunAfter считает от последнего запуска или от now', () => {
  const now = new Date('2026-10-23T10:00:00Z');
  assert.equal(nextRunAfter(null, 360, now), now.toISOString()); // новое правило → due now
  assert.equal(new Date(nextRunAfter(now.toISOString(), 60, now)).getTime(), now.getTime() + 60 * 60_000);
});

test('automation: upsertRule валидирует интервал и существование блога', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'auto-'));
  const svc = make(dir, () => new Date('2026-10-23T10:00:00Z'));
  try {
    assert.throws(() => svc.upsertRule(999, { enabled: true }), RangeError);
    assert.throws(() => svc.upsertRule(1, { intervalMinutes: 1 }), RangeError);
    svc.upsertRule(1, { enabled: true, intervalMinutes: 60, autoPublish: true });
    const rule = svc.getRule(1);
    assert.equal(rule?.enabled, 1);
    assert.equal(rule?.auto_publish, 1);
    assert.ok(rule?.next_run_at);
  } finally {
    svc.close();
    safeRm(dir);
  }
});

test('automation: runNow записывает success; ошибка не валит сервис', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'auto-'));
  const svc = make(dir, () => new Date('2026-10-23T10:00:00Z'), async (id) => {
    if (id === 2) throw new Error('rss down');
    return { postId: 7, message: 'published' };
  });
  try {
    svc.upsertRule(1, { enabled: true });
    svc.upsertRule(2, { enabled: true });

    const ok = await svc.runNow(1);
    assert.equal(ok.status, 'success');
    assert.equal(ok.postId, 7);

    const err = await svc.runNow(2);
    assert.equal(err.status, 'error');
    assert.match(err.message, /rss down/);

    const runs = svc.listRuns();
    assert.equal(runs.length, 2);
    assert.equal(new Set(runs.map((r) => r.status)).size, 2);
  } finally {
    svc.close();
    safeRm(dir);
  }
});

test('automation: параллельный runDue не запускает правило дважды', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'auto-'));
  let calls = 0;
  const svc = make(
    dir,
    () => new Date('2026-10-23T10:00:00Z'),
    async (id) => {
      calls++;
      return { postId: id, message: 'ok' };
    },
  );
  try {
    svc.upsertRule(1, { enabled: true, intervalMinutes: 60 });
    const [a, b] = await Promise.all([svc.runDue(), svc.runDue()]);
    assert.equal(calls, 1, 'ровно один прогон');
    assert.equal(a.length + b.length, 1);
  } finally {
    svc.close();
    safeRm(dir);
  }
});

test('automation: runNow не дублирует уже идущий runDue по тому же блогу', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'auto-'));
  let calls = 0;
  let release!: () => void;
  const svc = make(
    dir,
    () => new Date('2026-10-23T10:00:00Z'),
    async (id) => {
      calls++;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return { postId: id, message: 'ok' };
    },
  );
  try {
    svc.upsertRule(1, { enabled: true, intervalMinutes: 60 });
    const due = svc.runDue();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const now = await svc.runNow(1);
    assert.equal(now.status, 'skipped');
    assert.match(now.message, /уже выполняется/);
    release();
    await due;
    assert.equal(calls, 1);
  } finally {
    svc.close();
    safeRm(dir);
  }
});

test('automation: runDue запускает только наступившие правила', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'auto-'));
  let now = new Date('2026-10-23T10:00:00Z');
  const svc = make(dir, () => now, async (id) => ({ postId: null, message: `ran ${id}` }));
  try {
    svc.upsertRule(1, { enabled: true, intervalMinutes: 60 });
    svc.upsertRule(2, { enabled: true, intervalMinutes: 60 });

    // next_run_at = now (last_run null) → оба due
    const results = await svc.runDue();
    assert.equal(results.length, 2);

    // сразу повторно — next_run_at в будущем → ничего
    const second = await svc.runDue();
    assert.equal(second.length, 0);

    // сдвинуть время за интервал → снова due
    now = new Date(now.getTime() + 61 * 60_000);
    const third = await svc.runDue();
    assert.equal(third.length, 2);
  } finally {
    svc.close();
    safeRm(dir);
  }
});

test('automation: DB lease не даёт web и TG запустить один блог одновременно', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'auto-lease-'));
  const now = new Date('2026-10-23T10:00:00Z');
  let calls = 0;
  let release!: () => void;
  const runBlog = async (id: number) => {
    calls++;
    if (calls === 1) {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }
    return { postId: id, message: 'ok' };
  };
  const makeProcess = (owner: string, token: string) =>
    new BlogAutomation(path.join(dir, 'auto.sqlite'), {
      runBlog,
      blogExists: (id) => id === 1,
      now: () => now,
      owner,
      token: () => token,
    });
  const web = makeProcess('web', 'web-token');
  const tg = makeProcess('tg', 'tg-token');
  try {
    const running = web.runNow(1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const second = await tg.runNow(1);
    assert.equal(second.status, 'skipped');
    assert.match(second.message, /уже выполняется/);
    assert.equal(calls, 1, 'второй процесс не генерирует пост');
    release();
    assert.equal((await running).status, 'success');

    // Аренда освобождена — следующий ручной запуск снова разрешён.
    assert.equal((await tg.runNow(1)).status, 'success');
    assert.equal(calls, 2);
  } finally {
    web.close();
    tg.close();
    safeRm(dir);
  }
});

test('automation: просроченную аренду можно перехватить, старый воркер не перезаписывает', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'auto-takeover-'));
  const t0 = new Date('2026-10-23T10:00:00Z');
  const t1 = new Date(t0.getTime() + (AUTOMATION_LEASE_MINUTES + 1) * 60_000);
  let calls = 0;
  let release!: () => void;
  const runBlog = async (id: number) => {
    calls++;
    if (calls === 1) {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }
    return { postId: id, message: 'ok' };
  };
  const first = new BlogAutomation(path.join(dir, 'auto.sqlite'), {
    runBlog,
    blogExists: (id) => id === 1,
    now: () => t0,
    owner: 'web',
    token: () => 'first',
  });
  const second = new BlogAutomation(path.join(dir, 'auto.sqlite'), {
    runBlog,
    blogExists: (id) => id === 1,
    now: () => t1,
    owner: 'tg',
    token: () => 'second',
  });
  try {
    const stale = first.runNow(1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const takeover = await second.runNow(1);
    assert.equal(takeover.status, 'success');
    release();
    const staleResult = await stale;
    assert.equal(staleResult.status, 'skipped', 'старый воркер не рапортует ложный success');

    const runs = second.listRuns(10);
    assert.equal(runs.filter((r) => r.status === 'success').length, 1, 'ровно один успех');
    assert.ok(
      runs.some((r) => r.status === 'error' && /аренда/.test(r.message)),
      'зависшая запись закрыта ошибкой',
    );
  } finally {
    first.close();
    second.close();
    safeRm(dir);
  }
});

test('automation: releaseStaleRuns не трогает блог с живой арендой', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'auto-sweep-'));
  const file = path.join(dir, 'auto.sqlite');
  const svc = make(dir, () => new Date('2026-10-23T10:00:00Z'));
  const now = new Date('2026-10-23T10:00:00Z');
  const db = new DatabaseSync(file);
  try {
    const oldIso = new Date(now.getTime() - 60 * 60_000).toISOString();
    db.prepare(
      "INSERT INTO automation_runs (blog_id, status, message, started_at) VALUES (1, 'skipped', 'Прогон выполняется', ?)",
    ).run(oldIso);
    db.prepare(
      "INSERT INTO automation_runs (blog_id, status, message, started_at) VALUES (2, 'skipped', 'Прогон выполняется', ?)",
    ).run(oldIso);
    db.prepare(
      'INSERT INTO automation_leases (blog_id, token, owner, acquired_at, expires_at) VALUES (?, ?, ?, ?, ?)',
    ).run(
      2,
      'live',
      'web',
      now.toISOString(),
      new Date(now.getTime() + 60_000).toISOString(),
    );
  } finally {
    db.close();
  }
  try {
    assert.equal(svc.releaseStaleRuns(now), 1);
    const runs = svc.listRuns(10);
    assert.equal(runs.find((r) => r.blog_id === 1)?.status, 'error');
    assert.equal(runs.find((r) => r.blog_id === 2)?.status, 'skipped', 'живая аренда не закрыта');
  } finally {
    svc.close();
    safeRm(dir);
  }
});

test('automation: pruneRuns удаляет только завершённые старше срока', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'auto-prune-'));
  const t0 = new Date('2026-10-23T10:00:00Z');
  const svc = make(dir, () => t0, async (id) => ({ postId: id, message: 'ok' }));
  try {
    await svc.runNow(1);
    assert.equal(svc.pruneRuns(new Date(t0.getTime() + 91 * 86_400_000), 90), 1);
    assert.equal(svc.listRuns(10).length, 0);
    assert.throws(() => svc.pruneRuns(t0, 0), /keepDays/);
  } finally {
    svc.close();
    safeRm(dir);
  }
});
