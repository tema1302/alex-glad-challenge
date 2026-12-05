// /api/blogs/[slug]/one-off-posts — разовые праздничные посты на дату.
// GET → {blog, oneOffs, runs}; POST {runDate,timeLocal,timezone?,topic,comment?,
// variants?,autoPublish?} → 201 {oneOff}; DELETE ?id=N — только ещё не
// запускавшийся пост. Даты/время проверяет core (BlogScheduleStore), здесь —
// zod на границе и archived-guard. Публикацию выполняет общий schedule-runner.
import 'server-only';
import { NextRequest } from 'next/server';

import { requireApiAuth } from '../../../../../lib/auth';
import { blogOneOffCreateSchema } from '../../../../../lib/shared/forms';
import { blogArchivedError } from '../../../../../lib/server/blogs';
import { getBlogScheduleStore } from '../../../../../lib/server/blog-schedule-service';
import { getBlogDb, withDb } from '../../../../../lib/server/db';
import { jsonError, jsonOk } from '../../../../../lib/server/http';
import { safeMessage } from '../../../../../lib/server/safe-message';
import { humanizeBlogError } from '../../../../../lib/shared/blog-errors';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface OneOffDto {
  id: number;
  runDate: string;
  timeLocal: string;
  timezone: string;
  topic: string;
  comment: string;
  variants: number;
  autoPublish: boolean;
  /** human | short | reflection; null = автоматический порядок. */
  angle: string | null;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

function toDto(r: {
  id: number;
  run_date_local: string;
  time_local: string;
  timezone: string;
  topic: string;
  comment: string;
  variants: number;
  auto_publish: number;
  angle: string | null;
  enabled: number;
  created_at: string;
  updated_at: string;
}): OneOffDto {
  return {
    id: r.id,
    runDate: r.run_date_local,
    timeLocal: r.time_local,
    timezone: r.timezone,
    topic: r.topic,
    comment: r.comment,
    variants: r.variants,
    autoPublish: r.auto_publish === 1,
    angle: r.angle ?? null,
    enabled: r.enabled === 1,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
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
      oneOffs: store.listOneOff(blog.id).map(toDto),
      runs: store.listOneOffRuns(100, blog.id).map((r) => ({
        id: r.id,
        oneOffId: r.one_off_id,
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
  return jsonOk({ ...data });
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ slug: string }> },
): Promise<Response> {
  const denied = requireApiAuth(req);
  if (denied) return denied;

  const { slug } = await params;
  const parsed = blogOneOffCreateSchema.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) {
    return jsonError(parsed.error.issues[0]?.message ?? 'invalid request', 400);
  }

  try {
    const result = await withDb(
      (): { oneOff: OneOffDto } | { error: string; status: number } => {
        const blog = getBlogDb().getBlogBySlug(slug);
        if (!blog) return { error: 'not found', status: 404 };
        const archived = blogArchivedError(blog);
        if (archived) return { error: archived, status: 400 };
        const row = getBlogScheduleStore().createOneOff(blog.id, parsed.data);
        return { oneOff: toDto(row) };
      },
    );
    if ('error' in result) return jsonError(result.error, result.status);
    return jsonOk({ oneOff: result.oneOff }, 201);
  } catch (e) {
    const message = humanizeBlogError(
      safeMessage(e instanceof Error ? e.message : 'one-off save failed'),
    );
    const status = /уже запланирован/i.test(message) ? 409 : 400;
    return jsonError(message, status);
  }
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ slug: string }> },
): Promise<Response> {
  const denied = requireApiAuth(req);
  if (denied) return denied;

  const { slug } = await params;
  const id = Number(req.nextUrl.searchParams.get('id'));
  if (!Number.isInteger(id) || id <= 0) return jsonError('invalid id', 400);

  try {
    const deleted = await withDb(() => {
      const blog = getBlogDb().getBlogBySlug(slug);
      if (!blog) return null;
      return getBlogScheduleStore().deleteOneOff(blog.id, id);
    });
    if (deleted === null) return jsonError('not found', 404);
    if (!deleted) return jsonError('one-off not found', 404);
    return jsonOk({ deleted: id });
  } catch (e) {
    return jsonError(
      humanizeBlogError(safeMessage(e instanceof Error ? e.message : 'one-off delete failed')),
      400,
    );
  }
}
