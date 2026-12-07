// Pipeline этапа 1: параллельный сбор + оркестратор.
// 3 агента работают одновременно (Promise.all),
// каждый видит только свой источник.
// Оркестратор ждёт всех, выбирает финальный топ-3.

import type { BlogDb, BlogRow } from '../db.js';
import type { LlmClient } from '../client.js';
import { resolveBlogAgentPrompt } from '../blogAgentPrompts.js';
import { DATA_DIR } from '../paths.js';
import type { SourceAgent } from './sourceAgent.js';
import { RssSourceAgent } from './rssSource.js';
import { ForumScannerAgent } from './forumScanner.js';
import { TelegramScannerAgent, type AskFn } from './telegramScanner.js';
import { TwitterScannerAgent } from './twitterSource.js';
import { Orchestrator, type OrchestratorResult } from './orchestrator.js';

export async function runSourceAgents(
  db: BlogDb,
  client: LlmClient,
  opts: {
    maxAgeHours?: number;
    userQuery?: string;
    topK?: number;
    enableTelegram?: boolean;
    enableForum?: boolean;
    /** Twitter-агент (opt-in): читает сохранённые твиты блогеров из БД, ранжирует. */
    enableTwitter?: boolean;
    /** Фильтр авторов для Twitter-агента (handles без @); пусто — все сохранённые. */
    twitterHandles?: string[];
    /** Ранжирование Twitter-агента: popularity (default) или authorHype. */
    twitterRanking?: 'popularity' | 'authorHype';
    /** Окно кандидатов, дней. Default: authorHype → 3, popularity → из maxAgeHours. */
    twitterWindowDays?: number;
    /** Окно baseline для authorHype (default — twitterWindowDays). */
    twitterBaselineWindowDays?: number;
    /** authorHype: минимум просмотров у поста (default 1). */
    twitterMinViews?: number;
    /** authorHype: минимум постов автора в baseline (default 2). */
    twitterMinBaselineCount?: number;
    sessionDir?: string;
    ask?: AskFn;
    /** Блог для per-blog промпта оркестратора; null/undefined — legacy default. */
    blog?: BlogRow | null;
    signal?: AbortSignal;
    /** Прогресс в sink вызова (CLI/REPL = console.log). Default — тишина:
     * вызывается из web SSE, шуметь в stdout сервера нельзя (§8.2). */
    log?: (line: string) => void;
  } = {},
): Promise<OrchestratorResult> {
  const maxAgeHours = opts.maxAgeHours ?? 24;
  const topK = opts.topK ?? 3;
  const userQuery = opts.userQuery ?? 'самые горячие футбольные новости';
  const log = opts.log ?? (() => {});

  // Создаём агентов.
  const agents: SourceAgent[] = [
    new RssSourceAgent(db, maxAgeHours, 10),
  ];

  if (opts.enableForum !== false) {
    // Запрос влияет на выбор Mastodon-хештегов; Sports.ru/Lemmy отдают общий топ,
    // финальную релевантность решает оркестратор.
    agents.push(new ForumScannerAgent({ limit: 10, userQuery }));
  }

  if (opts.enableTwitter === true) {
    // Twitter по умолчанию выкл (opt-in): агент читает уже ингестнутые твиты из БД.
    // Сеть здесь НЕ вызывается: live-refresh (FxTwitter v2) — отдельный шаг route
    // ДО withDb, чтобы не держать сериализованную SQLite-очередь на время HTTP.
    const ranking = opts.twitterRanking ?? 'popularity';
    const windowDays =
      opts.twitterWindowDays ??
      (ranking === 'authorHype' ? 3 : Math.max(1, Math.ceil(maxAgeHours / 24)));
    agents.push(
      new TwitterScannerAgent(db, {
        limit: 10,
        windowDays,
        handles: opts.twitterHandles,
        ranking,
        baselineWindowDays: opts.twitterBaselineWindowDays,
        minViews: opts.twitterMinViews,
        minBaselineCount: opts.twitterMinBaselineCount,
      }),
    );
  }

  if (opts.enableTelegram !== false) {
    // sessionDir по умолчанию — DATA_DIR (cwd-независимо, см. paths.ts). Раньше был
    // literal '.data' (cwd-relative) — работал только при запуске из challenge/.
    const tgAgent = new TelegramScannerAgent(opts.sessionDir ?? DATA_DIR, opts.ask);
    agents.push(tgAgent);
  }

  log(`[stage1] Запуск ${agents.length} агентов параллельно...`);

  // Параллельный запуск всех агентов.
  const results = await Promise.all(
    agents.map(async (agent) => {
      log(`[stage1] ${agent.name}: старт...`);
      const result = await agent.fetch();
      log(`[stage1] ${agent.name}: ${result.topics.length} тем${result.error ? ` (ошибка: ${result.error})` : ''}`);
      return result;
    }),
  );

  // Отключаем Telegram-клиент если был.
  for (const agent of agents) {
    if (agent instanceof TelegramScannerAgent) {
      await agent.disconnect();
    }
  }

  // Оркестратор: LLM выбирает финальный топ.
  // follow-up P5 В3: coarse-abort — если клиент ушёл (SSE disconnect) во время сбора,
  // не запускаем тяжёлый LLM-шаг оркестратора. source-агенты не стримят через chatStream,
  // поэтому fetch-abort тут не действует (только guard между стадиями).
  opts.signal?.throwIfAborted();
  log(`[stage1] Оркестратор: выбор топ-${topK}...`);
  const orchestratorPrompt = opts.blog
    ? resolveBlogAgentPrompt(db, opts.blog, 'scout.orchestrator').prompt
    : null;
  const orchestrator = new Orchestrator(client, orchestratorPrompt);
  const orchResult = await orchestrator.decide(results, userQuery, topK);

  log(`[stage1] Оркестратор: выбрано ${orchResult.ranked.length} тем`);
  for (const r of orchResult.ranked) {
    log(`  [${r.orchestratorScore}] (${r.source}) ${r.title}`);
    log(`    ${r.orchestratorReason}`);
  }

  return orchResult;
}
