// Граничный маппинг ошибок core-расписания → HTTP-коды контракта (§3.4):
// конфликт 409, not-found 404, RangeError/zod и прочее → 400 (humanize — как в
// main). Наружу — safeMessage. Вынесено из routes, но не смешано с чистым DTO.
import 'server-only';

import { ScheduleConflictError, ScheduleNotFoundError } from './challenge';
import { jsonError } from './http';
import { safeMessage } from './safe-message';
import { humanizeBlogError } from '../shared/blog-errors';

export function scheduleRouteError(e: unknown, fallback = 'schedule request failed'): Response {
  const message = safeMessage(e instanceof Error ? e.message : fallback);
  if (e instanceof ScheduleConflictError) return jsonError(message, 409);
  if (e instanceof ScheduleNotFoundError) return jsonError(message, 404);
  return jsonError(humanizeBlogError(message), 400);
}
