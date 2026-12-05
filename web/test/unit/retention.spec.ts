// Unit: ежедневная retention-уборка — маркер, состав вызовов, повтор после сбоя.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const meta = new Map<string, string>();
  return {
    meta,
    pruneSchedule: vi.fn(() => ({ weekly: 2, oneOff: 1 })),
    pruneAutomation: vi.fn(() => 3),
    pruneOutbox: vi.fn(() => ({ outbox: 4, claims: 5, stale: 6 })),
  };
});

vi.mock('server-only', () => ({}));

vi.mock('../../lib/server/blog-schedule-service', () => ({
  getBlogScheduleStore: () => ({
    getMeta: (key: string) => mocks.meta.get(key) ?? null,
    setMeta: (key: string, value: string) => {
      mocks.meta.set(key, value);
    },
    pruneRuns: mocks.pruneSchedule,
  }),
}));

vi.mock('../../lib/server/automation-service', () => ({
  getAutomation: () => ({ pruneRuns: mocks.pruneAutomation }),
}));

vi.mock('../../lib/server/outbox', () => ({
  getOutboxDb: () => ({ prune: mocks.pruneOutbox }),
}));

import { runRetentionIfDue } from '../../lib/server/retention';

beforeEach(() => {
  mocks.meta.clear();
  mocks.pruneSchedule.mockClear();
  mocks.pruneAutomation.mockClear();
  mocks.pruneOutbox.mockClear();
});

describe('runRetentionIfDue', () => {
  it('первый запуск чистит всё и ставит маркер', () => {
    const now = new Date('2026-12-05T00:00:00Z');
    const result = runRetentionIfDue(now);

    expect(result).toEqual({
      skipped: false,
      weekly: 2,
      oneOff: 1,
      automation: 3,
      outbox: 4,
      claims: 5,
      stale: 6,
    });
    expect(mocks.pruneSchedule).toHaveBeenCalledWith(now);
    expect(mocks.pruneAutomation).toHaveBeenCalledWith(now);
    expect(mocks.pruneOutbox).toHaveBeenCalledWith(now);
    expect(mocks.meta.get('retention:last_pruned')).toBe(now.toISOString());
  });

  it('в течение суток повторно не чистит', () => {
    const first = new Date('2026-12-05T00:00:00Z');
    runRetentionIfDue(first);
    const second = runRetentionIfDue(new Date(first.getTime() + 60 * 60_000));
    expect(second.skipped).toBe(true);
    expect(mocks.pruneSchedule).toHaveBeenCalledTimes(1);
  });

  it('сбой не двигает маркер — следующий тик повторит', () => {
    mocks.pruneOutbox.mockImplementationOnce(() => {
      throw new Error('db busy');
    });
    const now = new Date('2026-12-05T00:00:00Z');
    expect(() => runRetentionIfDue(now)).toThrow('db busy');
    expect(mocks.meta.has('retention:last_pruned')).toBe(false);
    expect(() => runRetentionIfDue(now)).not.toThrow();
    expect(mocks.meta.get('retention:last_pruned')).toBe(now.toISOString());
  });
});
