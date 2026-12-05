// SSE Route Handler: блог-scout — 3 source-агента (RSS/соцсети-форумы/TG) → оркестратор (день 28, P4b).
// runtime=nodejs, force-dynamic, server-only. Все импорты core/ — через web/lib/server/*
// chokepoint (client bundle физически не получает core/).
//
// runSourceAgents не имеет onProgress-колбэка (Promise.all + console.log внутри), поэтому
// SSE отдаёт start → [twitter] → sources → done/error (аналог /api/blog/news; twitter —
// live-refresh, sources — сбор RSS/форумов/TG + оркестратор). В done — финальный топ
// оркестратора + сводка по каждому source-агенту (rawResults:
// имя/кол-во тем/ошибка) и до 10 кандидатов агента (title/url/source) для UI.
//
// enableTelegram по умолчанию ВЫКЛЮЧЕН: MTProto-путь (TG_SESSION) credential-тяжёлый и
// требует настроенной сессии. Соцсети/форумы (Mastodon + Lemmy + Sports.ru) по умолчанию ВКЛ
// (HTTP, без credentials). Пользователь
// может явно включить TG чекбоксом.
//
// X/Twitter: live-refresh таймлайнов (FxTwitter v2) выполняется в route ДО withDb —
// сеть не держит сериализованную SQLite-очередь; затем persist + runSourceAgents в одном
// withDb. Partial failure refresh'а не роняет стрим: ошибки уходят в строку twitter-агента.
//
// Контракт событий (web/lib/shared/sse.ts):
//   {type:'stage', step:'start'}
//   {type:'stage', step:'twitter'}
//   {type:'stage', step:'sources'}
//   {type:'done', ranked, agents}
//   {type:'error', message}
import 'server-only';
import { NextRequest } from 'next/server';

import { scoutOptsSchema } from '../../../../lib/shared/forms';
import type { SseBlogScoutEvent } from '../../../../lib/shared/sse';
import { pickLlmClient } from '../../../../lib/server/llm';
import { getBlogDb, withDb } from '../../../../lib/server/db';
import { blogArchivedError, resolveBlog } from '../../../../lib/server/blogs';
import {
  fetchTwitterTimelines,
  persistTwitterTimelines,
  runSourceAgents,
  type BlogRow,
  type TwitterTimelineResult,
} from '../../../../lib/server/challenge';
import { safeMessage } from '../../../../lib/server/safe-message';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Внешние ссылки (RSS/LLM/соцсети) — tainted: в done уходят только абсолютные http(s). */
function httpUrlOrNull(raw: string | null | undefined): string | null {
  const url = raw?.trim() ?? '';
  return url.startsWith('http://') || url.startsWith('https://') ? url : null;
}

export async function POST(req: NextRequest): Promise<Response> {
  const parsed = scoutOptsSchema.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) {
    return new Response(
      JSON.stringify({ error: parsed.error.issues[0]?.message ?? 'invalid request' }),
      { status: 400, headers: { 'Content-Type': 'application/json' } },
    );
  }
  const { hours, topK, query, llm = 'cloud', blog: blogRef } = parsed.data;
  // TG по умолчанию выкл (MTProto), соцсети/форумы по умолчанию вкл — см. шапку.
  const enableTelegram = parsed.data.enableTelegram ?? false;
  const enableForum = parsed.data.enableForum ?? true;
  // Twitter по умолчанию выкл (opt-in): агент читает ингестнутые твиты блогеров из БД.
  const enableTwitter = parsed.data.enableTwitter ?? false;
  const twitterHandles = parsed.data.twitterHandles ?? [];
  const twitterRanking = parsed.data.twitterRanking ?? 'authorHype';
  // authorHype меряет «просмотры vs среднее» за окно 3 дня; popularity сохраняет старое
  // окно из hours (см. refresh ниже), поэтому без явного значения окно не задаём.
  const twitterWindowDays =
    parsed.data.twitterWindowDays ?? (twitterRanking === 'authorHype' ? 3 : undefined);
  const twitterRefresh = parsed.data.twitterRefresh ?? true;
  if (enableTwitter && twitterHandles.length === 0) {
    return new Response(
      JSON.stringify({ error: 'Добавьте хотя бы одного блогера X (Twitter)' }),
      { status: 400, headers: { 'Content-Type': 'application/json' } },
    );
  }

  let blog: BlogRow | null = null;
  if (blogRef) {
    const res = resolveBlog(blogRef);
    if (!res.blog) {
      return new Response(JSON.stringify({ error: res.error ?? 'blog not found' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    const archived = blogArchivedError(res.blog);
    if (archived) {
      return new Response(JSON.stringify({ error: archived }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    blog = res.blog;
  }
  const client = pickLlmClient(llm);

  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (ev: SseBlogScoutEvent): void => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(ev)}\n\n`));
      };
      try {
        send({ type: 'stage', step: 'start' });

        // Live-refresh таймлайнов X — исключительно сеть, строго ДО withDb: синхронный
        // DatabaseSync не должен ждать HTTP. Ошибки по отдельным handle'ам приходят
        // в fetched[].error и не роняют стрим (см. ниже).
        let fetched: TwitterTimelineResult[] | null = null;
        if (enableTwitter && twitterRefresh && twitterHandles.length > 0) {
          send({ type: 'stage', step: 'twitter' });
          // popularity без явного окна меряет «за последние N дней» от hours — не
          // теряем пользовательское окно при refresh.
          const windowDays = twitterWindowDays ?? Math.max(1, Math.ceil((hours ?? 24) / 24));
          fetched = await fetchTwitterTimelines(twitterHandles, undefined, {
            windowDays,
            signal: req.signal,
            limit: 20,
            concurrency: 2,
          });
        }

        // Refresh закончился (или не запускался): дальше — сбор источников и оркестратор.
        // Отдельный step, чтобы UI не показывал «Загружаю посты из X…» до самого done.
        send({ type: 'stage', step: 'sources' });

        // withDb сериализует DatabaseSync-вызовы: persist таймлайнов + runSourceAgents
        // (RssSourceAgent дедуплит новости через BlogDb) в одной очереди.
        const result = await withDb(async () => {
          const db = getBlogDb();
          if (fetched) persistTwitterTimelines(db, fetched, blog?.id ?? null);
          return runSourceAgents(db, client, {
            maxAgeHours: hours,
            topK,
            userQuery: query,
            enableTelegram,
            enableForum,
            enableTwitter,
            twitterHandles,
            twitterRanking,
            twitterWindowDays,
            blog,
            signal: req.signal,
          });
        });

        // Partial failure refresh'а: короткая сводка только в error twitter-агента.
        const refreshErrors: string[] = [];
        for (const r of fetched ?? []) {
          if (r.error) refreshErrors.push(`@${r.handle} — ${safeMessage(r.error)}`);
        }
        const refreshSummary =
          refreshErrors.length > 0 ? `timeline: ${refreshErrors.join('; ')}` : null;

        send({
          type: 'done',
          ranked: result.ranked.map((t) => ({
            title: t.title,
            source: t.source,
            hypeScore: t.hypeScore,
            hypeReason: t.hypeReason,
            orchestratorScore: t.orchestratorScore,
            orchestratorReason: t.orchestratorReason,
            url: httpUrlOrNull(t.url),
          })),
          agents: result.rawResults.map((r) => {
            const errorParts: string[] = [];
            // Любая ошибка агента — внешний текст: чистим URL/ключи/пути, как у refresh.
            if (r.error) errorParts.push(safeMessage(r.error));
            if (r.agent === 'twitter' && refreshSummary) errorParts.push(refreshSummary);
            return {
              agent: r.agent,
              // count — все кандидаты агента; topics — только первые 10 для UI.
              count: r.topics.length,
              error: errorParts.length > 0 ? errorParts.join('; ') : null,
              topics: r.topics.slice(0, 10).map((t) => ({
                title: t.title,
                url: httpUrlOrNull(t.url),
                source: t.source,
              })),
            };
          }),
        });
      } catch (e) {
        const message = e instanceof Error ? safeMessage(e.message) : 'internal error';
        send({ type: 'error', message });
      } finally {
        controller.close();
      }
    },
  });

  return new Response(body, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    },
  });
}
