// /api/blogs/[slug]/schedule/[id] — точечные мутации задачи расписания (v2).
// PATCH: tri-state новых полей (absent → без изменений / null → очистить /
// значение → применить); смена dayOfWeek/timeLocal на занятый слот → 409.
// DELETE: без каскада (runs остаются историей). BLOG_TASKS_V2=0 → 503.
import 'server-only';
import { NextRequest } from 'next/server';

import { requireApiAuth } from '../../../../../../lib/auth';
import { blogScheduleTaskPatchSchema } from '../../../../../../lib/shared/forms';
import { parseScheduleId } from '../../../../../../lib/shared/schedule';
import { toScheduleTaskDto } from '../../../../../../lib/server/blog-schedule-dto';
import { getBlogScheduleStore } from '../../../../../../lib/server/blog-schedule-service';
import { getBlogDb, withDb } from '../../../../../../lib/server/db';
import { getModelAllowlist, isBlogTasksV2Enabled } from '../../../../../../lib/server/env';
import { jsonError, jsonOk } from '../../../../../../lib/server/http';
import { scheduleRouteError } from '../../../../../../lib/server/schedule-route-error';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ slug: string; id: string }> },
): Promise<Response> {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  if (!isBlogTasksV2Enabled()) return jsonError('Задачи v2 выключены (BLOG_TASKS_V2=0)', 503);

  const { slug, id: idRaw } = await params;
  const id = parseScheduleId(idRaw);
  if (id === null) return jsonError('invalid schedule id', 400);

  const parsed = blogScheduleTaskPatchSchema.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) {
    return jsonError(parsed.error.issues[0]?.message ?? 'invalid request', 400);
  }
  const patch = parsed.data;
  // Membership в allowlist — только на сервере (forms.ts проверяет лишь формат).
  if (typeof patch.model === 'string' && !getModelAllowlist().includes(patch.model)) {
    return jsonError(`Модель «${patch.model}» не в allowlist`, 400);
  }

  try {
    // Tri-state реализует core updateSchedule: absent-ключи не передаются (zod
    // их не добавляет), null очищает, значение применяется. null → 404.
    const row = await withDb(() => {
      const blog = getBlogDb().getBlogBySlug(slug);
      if (!blog) return null;
      return getBlogScheduleStore().updateSchedule(blog.id, id, patch);
    });
    if (!row) return jsonError('not found', 404);
    return jsonOk({ schedule: toScheduleTaskDto(row) });
  } catch (e) {
    return scheduleRouteError(e);
  }
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ slug: string; id: string }> },
): Promise<Response> {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  if (!isBlogTasksV2Enabled()) return jsonError('Задачи v2 выключены (BLOG_TASKS_V2=0)', 503);

  const { slug, id: idRaw } = await params;
  const id = parseScheduleId(idRaw);
  if (id === null) return jsonError('invalid schedule id', 400);

  try {
    const deleted = await withDb(() => {
      const blog = getBlogDb().getBlogBySlug(slug);
      if (!blog) return false;
      return getBlogScheduleStore().deleteSchedule(blog.id, id);
    });
    if (!deleted) return jsonError('not found', 404);
    return jsonOk({});
  } catch (e) {
    return scheduleRouteError(e);
  }
}
