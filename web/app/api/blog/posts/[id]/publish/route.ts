// /api/blog/posts/[id]/publish — публикация поста в Telegram-канал (ТЗ §7.3).
// POST → реальная отправка через единый helper publishToTelegram('blog', id)
// [гейт TG-env → chokepoint publishPost → outbox → карта ошибок §7.4].
// requireApiAuth — второй auth-слой (реальный внешний эффект). server-only.
import 'server-only';
import { createHash } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';

import { getBlogDb, withDb } from '../../../../../../lib/server/db';
import { requireApiAuth, validatedAuthKey } from '../../../../../../lib/auth';
import { assertPublishableBlog } from '../../../../../../lib/server/challenge';
import { blogArchivedError } from '../../../../../../lib/server/blogs';
import {
  publishToTelegram,
  tgPublishResponse,
  tgRateLimit,
} from '../../../../../../lib/server/tg-publish';
import { blogPostPublishSchema } from '../../../../../../lib/shared/forms';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const denied = requireApiAuth(req);
  if (denied) return denied;

  // Force — реальный внешний эффект: тот же лимит 10/мин на сессию, что у
  // ручной отправки. Ключ — хэш cookie/Bearer, сырое значение не храним.
  const sessionKey = createHash('sha256')
    .update(validatedAuthKey(req) ?? '')
    .digest('hex')
    .slice(0, 16);
  const rl = tgRateLimit(sessionKey);
  if (!rl.ok) {
    return NextResponse.json(
      {
        ok: false,
        error: `Слишком много отправок. Подождите ${rl.retryAfterSec ?? '?'} с`,
        errorKind: 'rate-limit',
        ...(rl.retryAfterSec !== undefined ? { retryAfter: rl.retryAfterSec } : {}),
      },
      { status: 429 },
    );
  }

  const parsed = blogPostPublishSchema.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? 'invalid request' },
      { status: 400 },
    );
  }
  const force = parsed.data.force === true;

  const { id: idStr } = await params;
  const id = Number(idStr);
  if (!Number.isFinite(id) || id <= 0) {
    return NextResponse.json({ error: 'bad id' }, { status: 400 });
  }

  const post = await withDb(() => getBlogDb().getPost(id));
  if (!post) return NextResponse.json({ error: 'not found' }, { status: 404 });

  // Мульти-блог: пост уходит в TG-чат своего блога (blogs.tg_chat_id),
  // без него — в общий канал из TG_CHAT_ID (fallback внутри publishPost).
  const blog =
    post.blog_id !== null ? await withDb(() => getBlogDb().getBlog(post.blog_id!)) : null;
  if (blog) {
    const archived = blogArchivedError(blog);
    if (archived) return NextResponse.json({ error: archived }, { status: 400 });
    try {
      assertPublishableBlog(blog);
    } catch (e) {
      return NextResponse.json(
        { error: e instanceof Error ? e.message : 'канал не настроен' },
        { status: 400 },
      );
    }
  }

  const outcome = await publishToTelegram(
    post.content,
    'blog',
    id,
    'HTML',
    blog?.tg_chat_id ?? undefined,
    undefined,
    force,
  );
  return tgPublishResponse(outcome);
}
