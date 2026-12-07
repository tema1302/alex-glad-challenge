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
import { getBlogScheduleStore } from '../../../../../lib/server/blog-schedule-service';
import {
  autoPublishFromColumn,
  ScheduleConflictError,
  ScheduleNotFoundError,
} from '../../../../../lib/server/challenge';
import { getBlogDb, withDb } from '../../../../../lib/server/db';
import { getModelAllowlist, isBlogTasksV2Enabled } from '../../../../../lib/server/env';
import { jsonError, jsonOk } from '../../../../../lib/server/http';
import { safeMessage } from '../../../../../lib/server/safe-message';
import { humanizeBlogError } from '../../../../../lib/shared/blog-errors';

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
  /** null = наследовать automation_rules.auto_publish. */
  autoPublish: boolean | null;
  /** human | short | reflection; null = автоматический порядок. */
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
      schedules: store.list(blog.id).map(toDto),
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
    return jsonOk({ schedule: toDto(row) }, 201);
  } catch (e) {
    return scheduleError(e);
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
    return jsonOk({ schedules: rows.map(toDto) });
  } catch (e) {
    return scheduleError(e);
  }
}
