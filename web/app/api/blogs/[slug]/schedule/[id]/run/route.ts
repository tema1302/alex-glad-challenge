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
import { parseScheduleId } from '../../../../../../../lib/shared/schedule';
import {
  getBlogScheduleRunner,
  getBlogScheduleStore,
} from '../../../../../../../lib/server/blog-schedule-service';
import { getBlogDb, withDb } from '../../../../../../../lib/server/db';
import { isBlogTasksV2Enabled } from '../../../../../../../lib/server/env';
import { jsonError, jsonOk } from '../../../../../../../lib/server/http';
import { safeMessage } from '../../../../../../../lib/server/safe-message';
import { scheduleRouteError } from '../../../../../../../lib/server/schedule-route-error';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type RunPrecheck =
  | { kind: 'ok'; blogId: number }
  | { kind: 'no-blog' }
  | { kind: 'archived'; blogName: string }
  | { kind: 'no-task' }
  | { kind: 'disabled' };

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ slug: string; id: string }> },
): Promise<Response> {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  if (!isBlogTasksV2Enabled()) return jsonError('Задачи v2 выключены (BLOG_TASKS_V2=0)', 503);

  const { slug, id: idRaw } = await params;
  const id = parseScheduleId(idRaw);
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

    return jsonOk(
      {
        runId: outcome.runId,
        status: outcome.status,
        postId: outcome.postId,
        message: safeMessage(outcome.message),
      },
      202,
    );
  } catch (e) {
    return scheduleRouteError(e, 'schedule run failed');
  }
}
