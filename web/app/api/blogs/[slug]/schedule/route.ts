// /api/blogs/[slug]/schedule — недельное расписание постов блога.
// GET → {blog, schedules, runs, features} (аддитивно: старые поля Android-контракта
// целы, topic/angle/autoPublishMode-совместимость сохраняются); POST → создание
// задачи (v2, BLOG_TASKS_V2=1); PUT {entries:[...]} → legacy-замена (store
// preserve-by-slot: совпавшие слоты сохраняют id/created_at и новые поля;
// absent→preserve / null→clear / value→apply).
// Слоты хранятся в schedule.sqlite (core BlogScheduleStore); due-слоты выполняет
// instrumentation-runner тем же тиком, что и интервальная автоматизация.
import 'server-only';
import { NextRequest } from 'next/server';

import { requireApiAuth } from '../../../../../lib/auth';
import { blogScheduleSchema, blogScheduleTaskCreateSchema } from '../../../../../lib/shared/forms';
import { toScheduleTaskDto } from '../../../../../lib/server/blog-schedule-dto';
import { getBlogScheduleStore } from '../../../../../lib/server/blog-schedule-service';
import { getBlogDb, withDb } from '../../../../../lib/server/db';
import { getModelAllowlist, isBlogTasksV2Enabled } from '../../../../../lib/server/env';
import { jsonError, jsonOk } from '../../../../../lib/server/http';
import { scheduleRouteError } from '../../../../../lib/server/schedule-route-error';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ slug: string }> },
): Promise<Response> {
  const denied = requireApiAuth(req);
  if (denied) return denied;

  const { slug } = await params;
  const data = await withDb(() => {
    const blog = getBlogDb().getBlogBySlug(slug);
    if (!blog) return null;
    const store = getBlogScheduleStore();
    return {
      blog: { id: blog.id, slug: blog.slug, name: blog.name },
      schedules: store.list(blog.id).map(toScheduleTaskDto),
      runs: store.listRuns(10, blog.id).map((r) => ({
        id: r.id,
        scheduleId: r.schedule_id,
        status: r.status,
        attempts: r.attempts,
        postId: r.post_id,
        message: r.message,
        startedAt: r.started_at,
        finishedAt: r.finished_at,
      })),
    };
  });
  if (!data) return jsonError('not found', 404);
  return jsonOk({ ...data, features: { tasksV2: isBlogTasksV2Enabled() } });
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ slug: string }> },
): Promise<Response> {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  if (!isBlogTasksV2Enabled()) return jsonError('Задачи v2 выключены (BLOG_TASKS_V2=0)', 503);

  const { slug } = await params;
  const parsed = blogScheduleTaskCreateSchema.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) {
    return jsonError(parsed.error.issues[0]?.message ?? 'invalid request', 400);
  }
  const input = parsed.data;
  // Membership в allowlist — только на сервере (forms.ts проверяет лишь формат).
  if (typeof input.model === 'string' && !getModelAllowlist().includes(input.model)) {
    return jsonError(`Модель «${input.model}» не в allowlist`, 400);
  }

  try {
    const row = await withDb(() => {
      const blog = getBlogDb().getBlogBySlug(slug);
      if (!blog) return null;
      return getBlogScheduleStore().createSchedule(blog.id, input);
    });
    if (!row) return jsonError('not found', 404);
    return jsonOk({ schedule: toScheduleTaskDto(row) }, 201);
  } catch (e) {
    return scheduleRouteError(e);
  }
}

export async function PUT(
  req: NextRequest,
  { params }: { params: Promise<{ slug: string }> },
): Promise<Response> {
  const denied = requireApiAuth(req);
  if (denied) return denied;

  const { slug } = await params;
  const parsed = blogScheduleSchema.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) {
    return jsonError(parsed.error.issues[0]?.message ?? 'invalid request', 400);
  }

  try {
    // autoPublishMode — мобильный explicit-режим (JSON null не отправляется):
    // mode перекрывает autoPublish; undefined сохраняет прежнее значение.
    const entries = parsed.data.entries.map(({ autoPublishMode, ...entry }) => ({
      ...entry,
      ...(autoPublishMode === undefined
        ? {}
        : {
            autoPublish:
              autoPublishMode === 'inherit' ? null : autoPublishMode === 'publish',
          }),
    }));
    const rows = await withDb(() => {
      const blog = getBlogDb().getBlogBySlug(slug);
      if (!blog) return null;
      return getBlogScheduleStore().replaceForBlog(blog.id, entries);
    });
    if (!rows) return jsonError('not found', 404);
    return jsonOk({ schedules: rows.map(toScheduleTaskDto) });
  } catch (e) {
    return scheduleRouteError(e);
  }
}
