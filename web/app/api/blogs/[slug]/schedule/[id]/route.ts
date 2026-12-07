// /api/blogs/[slug]/schedule/[id] — точечные мутации задачи расписания (v2).
// PATCH: tri-state новых полей (absent → без изменений / null → очистить /
// значение → применить); смена dayOfWeek/timeLocal на занятый слот → 409.
// DELETE: без каскада (runs остаются историей). BLOG_TASKS_V2=0 → 503.
import 'server-only';
import { NextRequest } from 'next/server';

import { requireApiAuth } from '../../../../../../lib/auth';
import { blogScheduleTaskPatchSchema } from '../../../../../../lib/shared/forms';
import { getBlogScheduleStore } from '../../../../../../lib/server/blog-schedule-service';
import {
  autoPublishFromColumn,
  ScheduleConflictError,
  ScheduleNotFoundError,
} from '../../../../../../lib/server/challenge';
import { getBlogDb, withDb } from '../../../../../../lib/server/db';
import { getModelAllowlist, isBlogTasksV2Enabled } from '../../../../../../lib/server/env';
import { jsonError, jsonOk } from '../../../../../../lib/server/http';
import { safeMessage } from '../../../../../../lib/server/safe-message';
import { humanizeBlogError } from '../../../../../../lib/shared/blog-errors';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface BlogScheduleTaskDto {
  id: number;
  title: string;
  instructions: string;
  model: string | null;
  presetKey: 'temple-saturday' | 'temple-sunday' | null;
  dayOfWeek: number;
  timeLocal: string;
  timezone: string;
  topic: string;
  variants: number;
  autoPublish: boolean | null;
  angle: string | null;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

// preset_key в БД — string|null; наружу только литеральный набор (runtime-сужение).
function toPresetKey(v: string | null): 'temple-saturday' | 'temple-sunday' | null {
  return v === 'temple-saturday' || v === 'temple-sunday' ? v : null;
}

function toDto(r: {
  id: number;
  day_of_week: number;
  time_local: string;
  timezone: string;
  topic: string;
  title: string;
  instructions: string;
  model: string | null;
  preset_key: string | null;
  variants: number;
  auto_publish: number;
  angle: string | null;
  enabled: number;
  created_at: string;
  updated_at: string;
}): BlogScheduleTaskDto {
  return {
    id: r.id,
    title: r.title,
    instructions: r.instructions,
    model: r.model,
    presetKey: toPresetKey(r.preset_key),
    dayOfWeek: r.day_of_week,
    timeLocal: r.time_local,
    timezone: r.timezone,
    topic: r.topic,
    variants: r.variants,
    autoPublish: autoPublishFromColumn(r.auto_publish),
    angle: r.angle ?? null,
    enabled: r.enabled === 1,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

// Типизированные ошибки core → коды контракта (§3.4): конфликт 409, not-found 404,
// RangeError/zod и прочее → 400 (humanize — как в main). Наружу — safeMessage.
function scheduleError(e: unknown): Response {
  const message = safeMessage(e instanceof Error ? e.message : 'schedule request failed');
  if (e instanceof ScheduleConflictError) return jsonError(message, 409);
  if (e instanceof ScheduleNotFoundError) return jsonError(message, 404);
  return jsonError(humanizeBlogError(message), 400);
}

function parseId(raw: string): number | null {
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ slug: string; id: string }> },
): Promise<Response> {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  if (!isBlogTasksV2Enabled()) return jsonError('Задачи v2 выключены (BLOG_TASKS_V2=0)', 503);

  const { slug, id: idRaw } = await params;
  const id = parseId(idRaw);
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
    return jsonOk({ schedule: toDto(row) });
  } catch (e) {
    return scheduleError(e);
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
  const id = parseId(idRaw);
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
    return scheduleError(e);
  }
}
