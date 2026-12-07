// /api/blogs/[slug]/schedule/[id]/run — ручной прогон задачи расписания (v2).
// Тело {} (K2: confirmToken убран из v1; подтверждение — UI ConfirmDialog + auth).
// 202 {ok, runId, status, postId, message} после выполнения singleton-раннером
// runNow (manual-слот, core forceDraft гарантирует черновик — publish не вызывается).
// Pre-check: блог missing → 404, архив/disabled → 409; BLOG_TASKS_V2=0 → 503.
// Ошибка генерации (LLM/календарь fail-closed) изолируется раннером в outcome
// status='error' — видимый error-run, HTTP остаётся 202 (§4.6, R10).
import 'server-only';
import { NextRequest } from 'next/server';

import { requireApiAuth } from '../../../../../../../lib/auth';
import { blogScheduleRunSchema } from '../../../../../../../lib/shared/forms';
import {
  getBlogScheduleRunner,
  getBlogScheduleStore,
} from '../../../../../../../lib/server/blog-schedule-service';
import {
  ScheduleConflictError,
  ScheduleNotFoundError,
} from '../../../../../../../lib/server/challenge';
import { getBlogDb, withDb } from '../../../../../../../lib/server/db';
import { isBlogTasksV2Enabled } from '../../../../../../../lib/server/env';
import { jsonError, jsonOk } from '../../../../../../../lib/server/http';
import { safeMessage } from '../../../../../../../lib/server/safe-message';
import { humanizeBlogError } from '../../../../../../../lib/shared/blog-errors';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type RunPrecheck =
  | { kind: 'ok'; blogId: number }
  | { kind: 'no-blog' }
  | { kind: 'archived'; blogName: string }
  | { kind: 'no-task' }
  | { kind: 'disabled' };

// Типизированные ошибки core → коды контракта (§3.4): конфликт 409 (в т.ч. claim),
// not-found 404, RangeError и прочее → 400 (humanize — как в main). Наружу — safeMessage.
function scheduleError(e: unknown): Response {
  const message = safeMessage(e instanceof Error ? e.message : 'schedule run failed');
  if (e instanceof ScheduleConflictError) return jsonError(message, 409);
  if (e instanceof ScheduleNotFoundError) return jsonError(message, 404);
  return jsonError(humanizeBlogError(message), 400);
}

function parseId(raw: string): number | null {
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ slug: string; id: string }> },
): Promise<Response> {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  if (!isBlogTasksV2Enabled()) return jsonError('Задачи v2 выключены (BLOG_TASKS_V2=0)', 503);

  const { slug, id: idRaw } = await params;
  const id = parseId(idRaw);
  if (id === null) return jsonError('invalid schedule id', 400);

  const parsed = blogScheduleRunSchema.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) {
    return jsonError(parsed.error.issues[0]?.message ?? 'invalid request', 400);
  }

  const pre = await withDb<RunPrecheck>(() => {
    const blog = getBlogDb().getBlogBySlug(slug);
    if (!blog) return { kind: 'no-blog' };
    if (blog.archived_at) return { kind: 'archived', blogName: blog.name };
    const task = getBlogScheduleStore().getSchedule(blog.id, id);
    if (!task) return { kind: 'no-task' };
    if (task.enabled !== 1) return { kind: 'disabled' };
    return { kind: 'ok', blogId: blog.id };
  });
  if (pre.kind === 'no-blog' || pre.kind === 'no-task') return jsonError('not found', 404);
  if (pre.kind === 'archived') {
    return jsonError(`Блог «${pre.blogName}» в архиве — прогон недоступен`, 409);
  }
  if (pre.kind === 'disabled') {
    return jsonError('Задача выключена — включите её для прогона', 409);
  }

  // LLM-генерация — вне withDb (паттерн executeChat); claim manual-слота синхронен
  // внутри runNow. Черновик гарантирован core forceDraft (publish не вызывается).
  try {
    const outcome = await getBlogScheduleRunner().runNow(pre.blogId, id);

    // runId: замороженный ScheduleRunOutcome не содержит id запуска — резолвим
    // свежий manual-run по слот-ключу `manual:<scheduleId>:<epochMs>` (listRuns
    // отсортирован id DESC; первый совпавший — текущий прогон).
    const runId = await withDb(() => {
      const run = getBlogScheduleStore()
        .listRuns(50, pre.blogId)
        .find((r) => r.schedule_id === id && r.slot_key.startsWith('manual:'));
      return run?.id ?? null;
    });

    return jsonOk(
      {
        runId,
        status: outcome.status,
        postId: outcome.postId,
        message: safeMessage(outcome.message),
      },
      202,
    );
  } catch (e) {
    return scheduleError(e);
  }
}
