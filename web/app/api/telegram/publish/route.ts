// Route Handler: /api/telegram/publish — отправка текста в TG-канал (Bot API, ТЗ §7.1).
// POST → реальная отправка. Путь: requireApiAuth (второй слой) → rate-limit (10/мин на
// сессию) → tgPublishToTelegram('manual') [гейт TG-env → chokepoint publishPost →
// outbox → карта ошибок §7.4]. server-only.
import 'server-only';
import { NextRequest } from 'next/server';
import { createHash } from 'node:crypto';

import { tgPublishSchema } from '../../../../lib/shared/forms';
import { tgVisibleText } from '../../../../lib/shared/tg-html';
import { requireApiAuth, validatedAuthKey } from '../../../../lib/auth';
import { publishToTelegram, tgPublishResponse, tgRateLimit } from '../../../../lib/server/tg-publish';
import { getGamificationDb, getNotificationDb, getWebhookDb, withDb } from '../../../../lib/server/db';
import { blogArchivedError, resolveBlog } from '../../../../lib/server/blogs';
import { deliverEvent } from '../../../../lib/server/challenge';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest): Promise<Response> {
  // Второй auth-слой: реальный внешний эффект — ошибка в middleware-matcher
  // не должна открывать отправку в TG-канал.
  const denied = requireApiAuth(req);
  if (denied) return denied;

  const sessionKey = createHash('sha256')
    .update(validatedAuthKey(req) ?? '')
    .digest('hex')
    .slice(0, 16);
  const rl = tgRateLimit(sessionKey);
  if (!rl.ok) {
    return Response.json(
      {
        ok: false,
        error: `Слишком много отправок. Подождите ${rl.retryAfterSec ?? '?'} с`,
        errorKind: 'rate-limit',
        ...(rl.retryAfterSec !== undefined ? { retryAfter: rl.retryAfterSec } : {}),
      },
      { status: 429 },
    );
  }

  const parsed = tgPublishSchema.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) {
    return Response.json(
      { ok: false, error: parsed.error.issues[0]?.message ?? 'invalid request' },
      { status: 400 },
    );
  }

  // S5: адресация «в канал блога» — только по slug; chat_id резолвится из БД.
  let chatId: string | undefined;
  if (parsed.data.blog) {
    const resolution = await withDb(() => resolveBlog(parsed.data.blog as string));
    if (!resolution.blog) {
      return Response.json({ ok: false, error: resolution.error ?? 'Блог не найден' }, { status: 400 });
    }
    const archived = blogArchivedError(resolution.blog);
    if (archived) {
      return Response.json({ ok: false, error: archived }, { status: 400 });
    }
    if (!resolution.blog.tg_chat_id) {
      return Response.json(
        { ok: false, error: 'У блога не задан TG-канал — задайте его в настройках блога' },
        { status: 400 },
      );
    }
    chatId = resolution.blog.tg_chat_id;
  }

  // Back-compat: без блога вызов остаётся 4-арным (как до S5).
  const outcome = chatId
    ? await publishToTelegram(parsed.data.text, 'manual', undefined, parsed.data.parseMode ?? 'HTML', chatId)
    : await publishToTelegram(parsed.data.text, 'manual', undefined, parsed.data.parseMode ?? 'HTML');
  if (outcome.ok) {
    await withDb(() => {
      getGamificationDb().award('post_published');
      getNotificationDb().add({
        type: 'post_published',
        title: 'Пост опубликован',
        // Тело уведомления — видимый текст с учётом эффективного parse mode:
        // composer присылает TG-HTML (литеральные уголки не вырезаются),
        // при parseMode 'none' текст уже литеральный (кап 160).
        body: tgVisibleText(parsed.data.text, parsed.data.parseMode ?? 'HTML').slice(0, 160),
        href: '/telegram/publish#history',
      });
    });
    // Webhook-payload сознательно raw: machine-потребителям интеграций нужен полный HTML.
    // B29: fire-and-forget обязан иметь catch — иначе unhandled rejection роняет процесс.
    void deliverEvent(getWebhookDb(), 'post_published', { text: parsed.data.text }).catch((e) => {
      console.error('[webhooks] delivery failed:', e instanceof Error ? e.message : 'unknown error');
    });
  }
  return tgPublishResponse(outcome);
}
