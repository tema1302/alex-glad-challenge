// Ежедневная уборка истории: runs расписания/one-off/автоматизации, outbox и
// безопасные error-claims. Вызывается из существующего scheduler-тика, без
// второго таймера; маркер в schedule.sqlite переживает рестарт. ok-claims не
// удаляются — иначе повторная публикация старого поста создаст дубль.
import 'server-only';

import { getAutomation } from './automation-service';
import { getBlogScheduleStore } from './blog-schedule-service';
import { getOutboxDb } from './outbox';

const RETENTION_KEY = 'retention:last_pruned';
const DAY_MS = 86_400_000;

export interface RetentionResult {
  readonly skipped: boolean;
  readonly weekly: number;
  readonly oneOff: number;
  readonly automation: number;
  readonly outbox: number;
  readonly claims: number;
  readonly stale: number;
}

export function runRetentionIfDue(now = new Date()): RetentionResult {
  const store = getBlogScheduleStore();
  const last = store.getMeta(RETENTION_KEY);
  if (last && Number.isFinite(Date.parse(last)) && now.getTime() - Date.parse(last) < DAY_MS) {
    return { skipped: true, weekly: 0, oneOff: 0, automation: 0, outbox: 0, claims: 0, stale: 0 };
  }

  const schedule = store.pruneRuns(now);
  const automation = getAutomation().pruneRuns(now);
  const outbox = getOutboxDb().prune(now);
  // Маркер двигаем только после успешной уборки: сбой повторится на следующем тике.
  store.setMeta(RETENTION_KEY, now.toISOString());
  return {
    skipped: false,
    weekly: schedule.weekly,
    oneOff: schedule.oneOff,
    automation,
    outbox: outbox.outbox,
    claims: outbox.claims,
    stale: outbox.stale,
  };
}
