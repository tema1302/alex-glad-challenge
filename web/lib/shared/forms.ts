// Zod-схемы форм/Route-параметров. Доступны клиенту (без server-only, без core/).
// P1+: RAG-query + todo. Валидация на границе — инвариант CLAUDE.md.

import { z } from 'zod';

export const ragQuerySchema = z.object({
  query: z.string().trim().min(1, 'Введите вопрос').max(2000, 'Слишком длинный запрос'),
  // 'notes' — партиция заметок владельца (/rag/ingest): Retriever принимает её
  // как ChunkingStrategy, ChatSourceFilter остаётся только для 'telegram'.
  strategy: z.enum(['fixed', 'structure', 'telegram', 'notes']).optional(),
  k: z.coerce.number().int().min(1).max(20).optional(),
  llm: z.enum(['local', 'cloud']).optional(),
  noRag: z.boolean().optional(),
});
export type RagQueryInput = z.infer<typeof ragQuerySchema>;

export const todoAddSchema = z.object({
  text: z.string().trim().min(1, 'Текст обязателен').max(500),
  recurring: z.enum(['daily', 'weekly', 'hourly']).nullable().optional(),
  // Для recurring='hourly': интервал в часах. По умолчанию 1 (наследует getDueTodos-логику).
  intervalHours: z.coerce.number().int().min(1).max(168).optional(),
});
export type TodoAddInput = z.infer<typeof todoAddSchema>;

// Day-10: переключение локальной LLM (POST /api/local-model). "base" = сброс
// на дефолт env; иначе — точное имя Ollama-модели (валидация на сервере
// против allowlist base/tuned).
export const localModelSetSchema = z.object({
  model: z.string().trim().min(1, 'model обязателен').max(128),
});
export type LocalModelSetInput = z.infer<typeof localModelSetSchema>;

// --- P2: Chat-агент ---

// Стратегия контекста (зеркало repl.ts STRATEGY_NAMES).
export const strategyNameSchema = z.enum(['full', 'sliding', 'sticky', 'branching']);
export type StrategyName = z.infer<typeof strategyNameSchema>;

// POST /api/chat/[sessionId] — отправить реплику (SSE-стрим).
export const chatSendSchema = z.object({
  text: z.string().trim().min(1, 'Введите сообщение').max(8000, 'Слишком длинное сообщение'),
  llm: z.enum(['local', 'cloud']).optional(),
});
export type ChatSendInput = z.infer<typeof chatSendSchema>;

// POST /api/joke/session — шутник (llm жёстко local на сервере, поле не принимается).
export const jokeSendSchema = z.object({
  text: z.string().trim().min(1, 'Введите сообщение').max(8000, 'Слишком длинное сообщение'),
  temperature: z.coerce.number().min(0.3, 'temp: 0.3..1.2').max(1.2, 'temp: 0.3..1.2').optional(),
});
export type JokeSendInput = z.infer<typeof jokeSendSchema>;

// PATCH /api/joke/session — сброс истории.
export const jokeResetSchema = z.object({
  reset: z.boolean().optional(),
});
export type JokeResetInput = z.infer<typeof jokeResetSchema>;

// POST /api/todos/[id] — действие над задачей.
export const todoActionSchema = z.object({
  action: z.enum(['complete', 'dismiss', 'delete']),
});
export type TodoActionInput = z.infer<typeof todoActionSchema>;

// POST /api/evolute/agent — RAG-ответ по чату Evolute (SSE).
const evoluteHistoryItemSchema = z.object({
  role: z.enum(['user', 'assistant']),
  content: z.string().max(8000, 'Слишком длинная реплика в истории'),
});
export const evoluteAgentSchema = z.object({
  query: z.string().trim().min(1, 'Введите вопрос').max(2000, 'Слишком длинный запрос'),
  history: z.array(evoluteHistoryItemSchema).max(20, 'Слишком длинная история').optional(),
  k: z.coerce.number().int().min(1).max(8).optional(),
  llm: z.enum(['local', 'cloud']).optional(),
  noRag: z.boolean().optional(),
});
export type EvoluteAgentInput = z.infer<typeof evoluteAgentSchema>;

// POST /api/chat — создать сессию.
export const chatSessionCreateSchema = z.object({
  strategy: strategyNameSchema.optional(),
  system: z.string().trim().max(2000).optional(),
  windowSize: z.coerce.number().int().min(1).max(100).optional(),
  memoryEnabled: z.boolean().optional(),
});
export type ChatSessionCreateInput = z.infer<typeof chatSessionCreateSchema>;

// PATCH /api/chat/[sessionId] — обновить настройки сессии (без mutations памяти — это P2b).
export const chatSessionUpdateSchema = z.object({
  strategy: strategyNameSchema.optional(),
  system: z.string().trim().max(2000).optional(),
  windowSize: z.coerce.number().int().min(1).max(100).optional(),
  memoryEnabled: z.boolean().optional(),
  reset: z.boolean().optional(),
});
export type ChatSessionUpdateInput = z.infer<typeof chatSessionUpdateSchema>;

// --- P2b: Chat-фичи — mutations (memory/branch/profile/constraints) ---

export const constraintTypeSchema = z.enum(['architecture', 'tech_decision', 'stack', 'business', 'custom']);
export type ConstraintTypeInput = z.infer<typeof constraintTypeSchema>;

// POST /api/chat/[sessionId]/memory
export const memoryActionSchema = z.object({
  action: z.enum(['remember', 'forget', 'task', 'task-add', 'task-clear', 'fact-rm', 'on', 'off']),
  key: z.string().trim().min(1).max(200).optional(),
  value: z.string().trim().max(2000).optional(),
  description: z.string().trim().max(2000).optional(),
});
export type MemoryActionInput = z.infer<typeof memoryActionSchema>;

// POST /api/chat/[sessionId]/branch
export const branchActionSchema = z.object({
  action: z.enum(['checkpoint', 'switch']),
  label: z.string().trim().min(1).max(100).optional(),
  id: z.coerce.number().int().min(0).optional(),
});
export type BranchActionInput = z.infer<typeof branchActionSchema>;

// POST /api/chat/[sessionId]/profile
// B3: имя профиля — имя файла; режем path traversal на границе (core проверяет ещё раз).
const profileNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[\p{L}\p{N}_-]+$/u, 'Имя профиля: только буквы, цифры, "_" и "-" (до 64 символов)');

export const profileActionSchema = z.object({
  action: z.enum(['use', 'edit', 'new', 'copy', 'delete', 'reset', 'note']),
  name: profileNameSchema.optional(),
  base: profileNameSchema.optional(),
  instruction: z.string().trim().min(1).max(2000).optional(),
  text: z.string().trim().min(1).max(2000).optional(),
  llm: z.enum(['local', 'cloud']).optional(),
});
export type ProfileActionInput = z.infer<typeof profileActionSchema>;

// POST /api/chat/[sessionId]/constraints
export const constraintsActionSchema = z.object({
  action: z.enum(['add', 'rm']),
  type: constraintTypeSchema.optional(),
  title: z.string().trim().min(1).max(200).optional(),
  description: z.string().trim().max(2000).optional(),
  id: z.string().trim().min(1).max(100).optional(),
});
export type ConstraintsActionInput = z.infer<typeof constraintsActionSchema>;

// --- P3a: RAG-chat (DialogDb session) + TG top (read-only) + chat-alias catalog ---

// POST /api/rag/chat — создать DialogDb-чат.
export const ragChatCreateSchema = z.object({
  title: z.string().trim().max(120).optional(),
});
export type RagChatCreateInput = z.infer<typeof ragChatCreateSchema>;

// POST /api/rag/chat/[dialogChatId] — RAG-реплика (SSE-стрим).
// strategy='telegram' включает ChatSourceFilter (нужен chatKey; topicId опц.).
export const ragChatSendSchema = z.object({
  text: z.string().trim().min(1, 'Введите сообщение').max(8000, 'Слишком длинное сообщение'),
  // 'notes' — партиция заметок владельца (/rag/ingest), поиск по базе знаний.
  strategy: z.enum(['fixed', 'structure', 'telegram', 'notes']).optional(),
  k: z.coerce.number().int().min(1).max(20).optional(),
  llm: z.enum(['local', 'cloud']).optional(),
  chatKey: z.string().trim().max(200).optional(),
  topicId: z.coerce.number().int().min(0).optional(),
  // P3b: /norag — ответ без RAG-стадий (answerNoRag + chatStream). Зеркало /api/rag/query.
  noRag: z.boolean().optional(),
});
export type RagChatSendInput = z.infer<typeof ragChatSendSchema>;

// PATCH /api/rag/chat/[dialogChatId] — переименование + task state (/-команды).
// task — задать goal (task state остаётся: terms/constraints не трогаем здесь);
// taskClear — сбросить весь task state.
export const ragChatPatchSchema = z.object({
  title: z.string().trim().max(120).optional(),
  task: z.string().trim().max(500).optional(),
  taskClear: z.boolean().optional(),
});
export type RagChatPatchInput = z.infer<typeof ragChatPatchSchema>;

// GET /api/tg/top — топ-сообщения топика (read-only).
export const tgTopSchema = z.object({
  chatKey: z.string().trim().min(1, 'chatKey обязателен').max(200),
  topicId: z.coerce.number().int().min(0).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  by: z.enum(['reactions', 'date']).optional(),
});
export type TgTopInput = z.infer<typeof tgTopSchema>;

// POST /api/rag/chats — alias add/rm.
export const aliasActionSchema = z.object({
  action: z.enum(['add', 'rm']),
  name: z.string().trim().min(1, 'Имя alias обязательно').max(100),
  chatKey: z.string().trim().max(200).optional(),
  topicId: z.coerce.number().int().min(0).optional(),
});
export type AliasActionInput = z.infer<typeof aliasActionSchema>;

// --- P4a: Блог-ядро (news pipeline + posts + style) ---

// POST /api/blog/news (SSE) — news-pipeline opts. Зеркало cli runNewsCommand flags
// (--hours/--top/--for). Поле `forIndex` соответствует `writeForIndex` в runNewsPipeline
// (имя `for` зарезервировано, не используем как ключ-деструктуризацию).
// blog — slug блога (мульти-блог): определяет RSS-источники, профиль голоса и
// штамп blog_id; отсутствует → легаси-режим (блог по умолчанию на сервере).
export const newsOptsSchema = z.object({
  hours: z.coerce.number().int().min(1, 'hours: 1..168').max(168).optional(),
  top: z.coerce.number().int().min(1, 'top: 1..50').max(50).optional(),
  forIndex: z.coerce.number().int().min(0).optional(),
  llm: z.enum(['local', 'cloud']).optional(),
  blog: z.string().trim().min(1).max(100).optional(),
  // Тема для ранжирования (полный конвейер: тема разведки scout → news).
  // Пользовательский ввод → промпт: роут санитизирует clean() до передачи в core.
  topic: z.string().trim().min(1).max(200).optional(),
});
export type NewsOptsInput = z.infer<typeof newsOptsSchema>;

// POST /api/blog/news/from-item — пост по уже выбранной новости из топ-списка.
export const newsFromItemSchema = z.object({
  newsId: z.coerce.number().int().positive('newsId обязателен'),
  llm: z.enum(['local', 'cloud']).optional(),
  blog: z.string().trim().min(1).max(100).optional(),
});
export type NewsFromItemInput = z.infer<typeof newsFromItemSchema>;

// PATCH /api/blog/posts/[id] — обновить контент поста.
export const postUpdateSchema = z.object({
  content: z.string().trim().min(1, 'Контент обязателен').max(8000, 'Слишком длинный пост'),
});
export type PostUpdateInput = z.infer<typeof postUpdateSchema>;

// POST /api/blog/style — образец стиля. blog — slug блога (few-shot пул блога);
// отсутствует → легаси-общий пул (blog_id NULL).
export const styleSampleSchema = z.object({
  text: z.string().trim().min(1, 'Текст обязателен').max(4000, 'Слишком длинный образец'),
  blog: z.string().trim().min(1).max(100).optional(),
});
export type StyleSampleInput = z.infer<typeof styleSampleSchema>;

// --- P4b: FSM pipeline-state + scout ---

// 6 стадий FSM (зеркало core/agents/stateMachine.ts PipelineStage).
export const pipelineStageSchema = z.enum([
  'idle',
  'planning',
  'execution',
  'validation',
  'revision',
  'done',
]);
export type PipelineStageInput = z.infer<typeof pipelineStageSchema>;

// POST /api/blog/pipeline — transition | reset. `to` обязателен для transition.
// `from` — для гостевого sandbox-режима: клиент заявляет свою текущую стадию,
// сервер валидирует переход от неё (боевой pipeline-state.json не читается/не пишется).
export const pipelineActionSchema = z
  .object({
    action: z.enum(['transition', 'reset']),
    to: pipelineStageSchema.optional(),
    from: pipelineStageSchema.optional(),
    detail: z.string().trim().max(500).optional(),
  })
  .refine((d) => d.action !== 'transition' || d.to !== undefined, {
    message: 'Стадия назначения (to) обязательна для transition',
    path: ['to'],
  });
export type PipelineActionInput = z.infer<typeof pipelineActionSchema>;

// X/Twitter handle: 1..15 символов, только латиница/цифры/подчёркивание, без '@'.
// Нормализация (снятие '@', lowercase) — на границе route/core, не в схеме:
// transform усложнил бы тип ScoutOptsInput для клиента.
export const TWEET_HANDLE_RE = /^[A-Za-z0-9_]{1,15}$/;

// POST /api/blog/scout (SSE) — opts для runSourceAgents. enableTelegram по умолчанию
// выключен на уровне route (MTProto/TG_SESSION — credential-тяжёлый путь); соцсети/форумы — вкл.
// X/Twitter: live-таймлайн по блогерам (до 5 handle'ов), окно по умолчанию 3 дня.
export const scoutOptsSchema = z.object({
  hours: z.coerce.number().int().min(1, 'hours: 1..168').max(168).optional(),
  topK: z.coerce.number().int().min(1, 'topK: 1..10').max(10).optional(),
  query: z.string().trim().max(500).optional(),
  enableTelegram: z.boolean().optional(),
  enableForum: z.boolean().optional(),
  enableTwitter: z.boolean().optional(),
  twitterHandles: z
    .array(z.string().trim().regex(TWEET_HANDLE_RE, 'Handle: 1..15 символов, латиница/цифры/_, без @'))
    .max(5, 'Блогеров X — не больше 5')
    .optional(),
  twitterRefresh: z.boolean().optional(),
  twitterRanking: z.enum(['popularity', 'authorHype']).optional(),
  twitterWindowDays: z.coerce.number().int().min(1).max(30).optional(),
  llm: z.enum(['local', 'cloud']).optional(),
  blog: z.string().trim().min(1).max(100).optional(),
});
export type ScoutOptsInput = z.infer<typeof scoutOptsSchema>;

// --- Twitter-источник статистических постов (блогеры → ранжирование → пост Антонова) ---

// POST /api/blog/tweets/ingest — ингест твита: по URL/ID (fxtwitter) или manual (author+text).
export const tweetIngestSchema = z
  .object({
    url: z.string().trim().max(300, 'URL/ID — до 300 символов').optional(),
    author: z.string().trim().max(15, 'handle — до 15 символов').optional(),
    name: z.string().trim().max(120).optional(),
    text: z.string().trim().max(4000, 'Текст — до 4000 символов').optional(),
    date: z.string().trim().max(40).optional(),
    likes: z.coerce.number().int().min(0).optional(),
    retweets: z.coerce.number().int().min(0).optional(),
    replies: z.coerce.number().int().min(0).optional(),
    quotes: z.coerce.number().int().min(0).optional(),
    views: z.coerce.number().int().min(0).optional(),
    bookmarks: z.coerce.number().int().min(0).optional(),
    blog: z.string().trim().min(1).max(100).optional(),
  })
  .refine((d) => Boolean(d.url) || Boolean(d.author && d.text), {
    message: 'Нужен url/ID твита или author+text (manual)',
  });
export type TweetIngestInput = z.infer<typeof tweetIngestSchema>;

// GET /api/blog/tweets — ранжирование твитов за окно (дни): popularity|discussion|recent.
export const tweetListSchema = z.object({
  author: z.string().trim().max(15).optional(),
  window: z.coerce.number().min(0.01, 'window: >0 дней').max(3650).optional(),
  sort: z.enum(['popularity', 'discussion', 'recent']).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  blog: z.string().trim().min(1).max(100).optional(),
});
export type TweetListInput = z.infer<typeof tweetListSchema>;

// GET /api/blog/tweets/authors — активность авторов за окно (кол-во твитов).
export const tweetAuthorsSchema = z.object({
  window: z.coerce.number().min(0.01, 'window: >0 дней').max(3650).optional(),
});
export type TweetAuthorsInput = z.infer<typeof tweetAuthorsSchema>;

// POST /api/blog/tweets/post — пост в стиле Антонова из сохранённого твита.
export const tweetPostSchema = z.object({
  tweet: z.string().trim().min(1, 'Укажите id или URL твита').max(300),
  blog: z.string().trim().min(1).max(100).optional(),
  llm: z.enum(['local', 'cloud']).optional(),
  factCheck: z.boolean().optional(),
  chart: z.string().trim().max(2000, 'Описание графика — до 2000 символов').optional(),
});
export type TweetPostInput = z.infer<typeof tweetPostSchema>;

// --- P5: MCP admin + agent + summary + settings ---

// POST /api/mcp/call — generic вызов MCP-инструмента. args = user-supplied JSON, идёт
// КАК ДАННЫЕ (JSON-RPC params в McpHttpClient.callTool), не исполняется как код.
export const mcpCallSchema = z.object({
  tool: z.string().trim().min(1, 'Имя инструмента обязательно').max(200),
  args: z.record(z.string(), z.unknown()).optional(),
});
export type McpCallInput = z.infer<typeof mcpCallSchema>;

// POST /api/agent — single-shot вопрос LLM через core/Agent (stateless, без сессии).
export const agentSchema = z.object({
  prompt: z.string().trim().min(1, 'Введите вопрос').max(8000, 'Слишком длинный промпт'),
  llm: z.enum(['local', 'cloud']).optional(),
});
export type AgentInput = z.infer<typeof agentSchema>;

// POST /api/summary — опубликовать сводку ожидающих задач в TG-канал.
// publish:true + isTelegramConfigured() → publishPost(summary). Иначе — только текст.
export const summaryPublishSchema = z.object({
  publish: z.boolean().optional(),
});
export type SummaryPublishInput = z.infer<typeof summaryPublishSchema>;

// POST /api/settings — preference client→cookie. MCP_URL НЕ принимается (read-only, §8 SSRF).
export const settingsSchema = z.object({
  modelPref: z.enum(['local', 'cloud']).optional(),
});
export type SettingsInput = z.infer<typeof settingsSchema>;

// --- P3b: TG collect + RAG index/index-tg + TG publish ---

// POST /api/tg/collect (SSE) — single-topic MTProto-сбор в tg.sqlite. Зеркало cli tg-collect.
// topicId опционален: resolveChatTopic бросает понятную ошибку, если он не извлекается
// из chatRef (t.me/<chat>/<topicId>) и не задан явно (кли требует topicId для forum).
export const tgCollectSchema = z.object({
  chatRef: z.string().trim().min(1, 'chatRef обязателен').max(200),
  topicId: z.coerce.number().int().min(0).optional(),
  limit: z.coerce.number().int().min(1, 'limit: 1..5000').max(5000).optional(),
  reset: z.boolean().optional(),
});
export type TgCollectInput = z.infer<typeof tgCollectSchema>;

// POST /api/rag/index (SSE) — индексация docs (fixed/structure). Мутирует rag.sqlite.
// strategies обязательно и непустое: web = destructive-action, полный reindex без явного
// выбора запрещён (memory-инвариант «индекс собран вручную, не реиндексировать без запроса»).
export const ragIndexSchema = z.object({
  strategies: z.array(z.enum(['fixed', 'structure'])).min(1, 'Укажите хотя бы одну стратегию'),
});
export type RagIndexInput = z.infer<typeof ragIndexSchema>;

// POST /api/rag/index-tg (SSE) — индексация telegram. ⚠️ LANDMINE:
// single-topic (topicId задан) при reset:true чистит ВСЮ telegram-партицию (clearStrategy).
// whole-chat (topicId не задан) чистит только чат (clearBySourcePrefix) — безопаснее.
export const ragIndexTgSchema = z.object({
  chatRef: z.string().trim().min(1, 'chatRef обязателен').max(200),
  topicId: z.coerce.number().int().min(0).optional(),
  reset: z.boolean().optional(),
  limit: z.coerce.number().int().min(1, 'limit: 1..5000').max(5000).optional(),
  wholeChat: z.boolean().optional(),
  top: z.coerce.number().int().min(1, 'top: 1..5000').max(5000).optional(),
});
export type RagIndexTgInput = z.infer<typeof ragIndexTgSchema>;

// POST /api/telegram/publish — отправка текста в TG-канал (Bot API). Реальный внешний эффект.
// parseMode: 'HTML' (дефолт) | 'none' — без разметки; sanitize — на сервере (tg-html.ts).
export const tgPublishSchema = z.object({
  text: z.string().trim().min(1, 'Текст обязателен').max(4096, 'TG: до 4096 символов'),
  parseMode: z.enum(['HTML', 'none']).optional(),
  // S5: slug блога — сервер сам резолвит blogs.tg_chat_id (chat_id из тела
  // клиента — никогда: адресация отправки только из БД).
  blog: z.string().trim().min(1).max(64).optional(),
});
export type TgPublishInput = z.infer<typeof tgPublishSchema>;

// POST /api/blog/digest/generate — окно дайджеста в днях по published_at (включая
// used). Дефолт 7 — на сервере (контракт П-1: поле оставляет расширение окна UI
// без ломки контракта). blog — slug блога: новости и голос канала этого блога.
export const digestGenerateSchema = z.object({
  days: z.coerce.number().int().min(1).max(30).optional(),
  blog: z.string().trim().min(1).max(100).optional(),
});
export type DigestGenerateInput = z.infer<typeof digestGenerateSchema>;

// PATCH /api/blogs/[slug] — настройка блога (имя, профиль голоса, TG-чат,
// RSS-источники, пресет стиля, per-blog промпты). profile: имя из /chat-профилей
// или null (сброс). sources: массив http(s)-URL (≤20); [] сбрасывает на дефолтные
// фиды (null в БД). stylePreset: значения синхронны с core stylePreset.ts (shared
// не импортирует core). systemPrompt/contextPrompt: null или '' очищают значение.
export const blogPatchSchema = z.object({
  name: z.string().trim().min(1, 'Имя обязательно').max(120).optional(),
  profile: z.string().trim().max(100).nullable().optional(),
  tgChatId: z.string().trim().max(100).nullable().optional(),
  stylePreset: z.enum(['default', 'antonov']).optional(),
  status: z.enum(['active', 'archived']).optional(),
  systemPrompt: z.string().max(8000, 'System prompt: до 8000 символов').nullable().optional(),
  contextPrompt: z.string().max(8000, 'Context prompt: до 8000 символов').nullable().optional(),
  sources: z
    .array(
      z
        .string()
        .trim()
        .max(500)
        .regex(/^https?:\/\//, 'Источник должен быть http(s)-URL')
        .refine((u) => {
          try {
            const parsed = new URL(u);
            return parsed.username === '' && parsed.password === '';
          } catch {
            return false;
          }
        }, 'URL источника не должен содержать логин/пароль'),
    )
    .max(20, 'Источников — не больше 20')
    .optional(),
});
export type BlogPatchInput = z.infer<typeof blogPatchSchema>;

// Слаг стабилен после создания: он входит в URL/Telegram-команды, поэтому
// переименование допускается только через имя, слаг — нет.
export const BLOG_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const blogCreateSchema = z.object({
  slug: z
    .string()
    .trim()
    .min(2, 'Slug: минимум 2 символа')
    .max(64, 'Slug: до 64 символов')
    .regex(BLOG_SLUG_RE, 'Slug: только латиница, цифры и дефис (например, nevsky-hram)')
    .refine((s) => !/^\d+$/.test(s), 'Slug не может состоять только из цифр — это похоже на id'),
  name: z.string().trim().min(1, 'Имя обязательно').max(120, 'Имя: до 120 символов'),
  profile: z.string().trim().max(100).nullable().optional(),
  tgChatId: z.string().trim().max(100).nullable().optional(),
  stylePreset: z.enum(['default', 'antonov']).optional(),
  sources: z
    .array(
      z
        .string()
        .trim()
        .max(500)
        .regex(/^https?:\/\//, 'Источник должен быть http(s)-URL')
        .refine((u) => {
          try {
            const parsed = new URL(u);
            return parsed.username === '' && parsed.password === '';
          } catch {
            return false;
          }
        }, 'URL источника не должен содержать логин/пароль'),
    )
    .max(20, 'Источников — не больше 20')
    .optional(),
});
export type BlogCreateInput = z.infer<typeof blogCreateSchema>;

// id синхронны с core blogAgentPrompts.ts; shared не импортирует core.
export const BLOG_AGENT_IDS = [
  'post.writer',
  'post.topic',
  'scout.news',
  'scout.orchestrator',
  'factcheck.reasoning',
  'factcheck.verdict',
  'digest.weekly',
] as const;
export type BlogAgentId = (typeof BLOG_AGENT_IDS)[number];

export const blogAgentPromptPutSchema = z.object({
  agent: z.enum(BLOG_AGENT_IDS, { message: 'Неизвестный агент' }),
  prompt: z.string().max(8000, 'Промпт: до 8000 символов').nullable(),
});
export type BlogAgentPromptPutInput = z.infer<typeof blogAgentPromptPutSchema>;

// POST /api/blogs/[slug]/posts — ручной/праздничный пост по теме (без RSS).
// variants: 1..3 разных подачи; publishNow — реальная отправка первого варианта
// в Telegram-канал блога (без него остаются черновики).
export const blogTopicPostSchema = z.object({
  topic: z.string().trim().min(3, 'Тема: минимум 3 символа').max(500, 'Тема: до 500 символов'),
  comment: z.string().trim().max(1000, 'Комментарий: до 1000 символов').optional(),
  variants: z.number().int().min(1).max(3).optional(),
  publishNow: z.boolean().optional(),
});
export type BlogTopicPostInput = z.infer<typeof blogTopicPostSchema>;

// PUT /api/blogs/[slug]/schedule — legacy-замена недельного расписания блога
// (store сохраняет id/created_at/новые поля совпавших слотов — preserve-by-slot).
// dayOfWeek: 0=Sunday .. 6=Saturday; timeLocal строго HH:MM; timezone — IANA
// (core проверит Intl); variants 1..3; enabled=false оставляет слот в списке,
// но не запускает его. Новые поля (title/instructions/model/autoPublish):
// absent → сохранить, null → очистить, значение → применить (лимиты защищает core).
// presetKey клиенту недоступен (read-only, единственный writer — seed): в схемах
// отсутствует, zod strip. Client-safe: только формат; membership модели в
// allowlist проверяет сервер (route через web-env bridge).
export const blogScheduleEntrySchema = z.object({
  dayOfWeek: z.number().int().min(0).max(6),
  timeLocal: z
    .string()
    .trim()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Время: строго HH:MM'),
  timezone: z.string().trim().min(1).max(64).optional(),
  topic: z.string().trim().max(500, 'Тема: до 500 символов').optional(),
  variants: z.number().int().min(1).max(3).optional(),
  enabled: z.boolean().optional(),
  title: z.string().trim().max(50, 'Название: до 50 символов').nullable().optional(),
  instructions: z.string().max(8000, 'Инструкции: до 8000 символов').nullable().optional(),
  model: z
    .string()
    .regex(/^(cloud|local):\S+$/, 'Модель: формат cloud:<id> или local:<id>')
    .nullable()
    .optional(),
  // null = наследовать automation_rules.auto_publish; undefined = сохранить
  // прежнее значение слота (старые Android/web-клиенты при полной замене).
  autoPublish: z.boolean().nullable().optional(),
  // Мобильный explicit-режим: explicitNulls=false не умеет отправлять null,
  // поэтому inherit/draft/publish передаётся строкой (undefined = preserve).
  autoPublishMode: z.enum(['inherit', 'draft', 'publish']).optional(),
  // Стабильный id угла; ''/null = auto, undefined = сохранить прежний.
  angle: z
    .union([z.enum(['human', 'short', 'reflection']), z.literal('')])
    .nullable()
    .optional(),
});
export const blogScheduleSchema = z.object({
  entries: z.array(blogScheduleEntrySchema).max(14, 'Расписание: не больше 14 слотов'),
});
export type BlogScheduleEntryInput = z.infer<typeof blogScheduleEntrySchema>;
export type BlogScheduleUpdateInput = z.infer<typeof blogScheduleSchema>;

// POST /api/blogs/[slug]/schedule — создание задачи расписания (v2).
// title обязателен; instructions/topic/timezone/model/variants/enabled/autoPublish
// опциональны (дефолты защищает core). Модель — только формат, allowlist — сервер.
// presetKey клиенту недоступен (server-managed, zod strip).
export const blogScheduleTaskCreateSchema = z.object({
  title: z.string().trim().min(1, 'Название обязательно').max(50, 'Название: до 50 символов'),
  instructions: z.string().max(8000, 'Инструкции: до 8000 символов').optional(),
  dayOfWeek: z.number().int().min(0).max(6),
  timeLocal: z
    .string()
    .trim()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Время: строго HH:MM'),
  timezone: z.string().trim().min(1).max(64).optional(),
  topic: z.string().trim().max(500, 'Тема: до 500 символов').optional(),
  model: z
    .string()
    .regex(/^(cloud|local):\S+$/, 'Модель: формат cloud:<id> или local:<id>')
    .nullable()
    .optional(),
  variants: z.number().int().min(1).max(3).optional(),
  enabled: z.boolean().optional(),
  autoPublish: z.boolean().nullable().optional(),
});
export type BlogScheduleTaskCreateInput = z.infer<typeof blogScheduleTaskCreateSchema>;

// PATCH /api/blogs/[slug]/schedule/[id] — точечное обновление задачи (v2).
// Tri-state новых полей: absent → без изменений, null → очистить, значение →
// применить. Минимум один ключ; смена dayOfWeek/timeLocal на занятый слот → 409.
export const blogScheduleTaskPatchSchema = z
  .object({
    title: z.string().trim().max(50, 'Название: до 50 символов').nullable().optional(),
    instructions: z.string().max(8000, 'Инструкции: до 8000 символов').nullable().optional(),
    dayOfWeek: z.number().int().min(0).max(6).optional(),
    timeLocal: z
      .string()
      .trim()
      .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Время: строго HH:MM')
      .optional(),
    timezone: z.string().trim().min(1).max(64).optional(),
    topic: z.string().trim().max(500, 'Тема: до 500 символов').optional(),
    model: z
      .string()
      .regex(/^(cloud|local):\S+$/, 'Модель: формат cloud:<id> или local:<id>')
      .nullable()
      .optional(),
    variants: z.number().int().min(1).max(3).optional(),
    enabled: z.boolean().optional(),
    autoPublish: z.boolean().nullable().optional(),
  })
  .refine((d) => Object.keys(d).length > 0, {
    message: 'Укажите хотя бы одно поле для изменения',
  });
export type BlogScheduleTaskPatchInput = z.infer<typeof blogScheduleTaskPatchSchema>;

// POST /api/blogs/[slug]/schedule/[id]/run — ручной прогон задачи. Тело v1 = {}
// (auth + UI-подтверждение; confirmToken оператор живёт внутри /api/operator).
export const blogScheduleRunSchema = z.object({});
export type BlogScheduleRunInput = z.infer<typeof blogScheduleRunSchema>;

// POST /api/blogs/[slug]/one-off-posts — разовый праздничный пост на дату.
// runDate — локальная дата YYYY-MM-DD в таймзоне; core отклоняет прошлое и дубль.
export const blogOneOffCreateSchema = z.object({
  runDate: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Дата: строго YYYY-MM-DD'),
  timeLocal: z
    .string()
    .trim()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Время: строго HH:MM'),
  timezone: z.string().trim().min(1).max(64).optional(),
  topic: z.string().trim().min(3, 'Тема: минимум 3 символа').max(500, 'Тема: до 500 символов'),
  comment: z.string().trim().max(1000, 'Комментарий: до 1000 символов').optional(),
  variants: z.number().int().min(1).max(3).optional(),
  autoPublish: z.boolean().optional(),
  angle: z
    .union([z.enum(['human', 'short', 'reflection']), z.literal('')])
    .nullable()
    .optional(),
  enabled: z.boolean().optional(),
});
export type BlogOneOffCreateInput = z.infer<typeof blogOneOffCreateSchema>;

// POST /api/blog/posts/[id]/publish — force только для осознанного повтора
// после ambiguous/сетевого таймаута (владелец проверил канал).
export const blogPostPublishSchema = z.object({
  force: z.boolean().optional(),
});
export type BlogPostPublishInput = z.infer<typeof blogPostPublishSchema>;

// --- Day 36: admin-auth ---

// POST /api/auth/login — пароль единственного админа. Без .trim(): пробелы в
// пароле легальны (граница = длина, валидация — на сервере).
export const loginSchema = z.object({
  password: z.string().min(1, 'Введите пароль').max(200),
});
export type LoginInput = z.infer<typeof loginSchema>;

// --- Meetup: публичный генератор Jira-задач (/jira) ---

// POST /api/jira/generate — описание фичи своими словами. Публичный LLM-endpoint:
// cap длины здесь + rate-limit в роуте. clean() на сервере перед промптом.

// Формат выходного контракта генератора: 'user-story' (7 блоков, дефолт на сервере)
// | 'star' (6 секций S/T/A/R + Gherkin-AC + Scope). Enum в shared — виден обоим
// берегам без server-only (прецедент strategyNameSchema); сервер потребляет в jira-persona.
export const jiraFormatSchema = z.enum(['user-story', 'star']);
export type JiraFormat = z.infer<typeof jiraFormatSchema>;

export const jiraGenerateSchema = z.object({
  description: z
    .string()
    .trim()
    .min(20, 'Опишите фичу подробнее — минимум 20 символов')
    .max(2000, 'Слишком длинное описание — максимум 2000 символов'),
  llm: z.enum(['local', 'cloud']).optional(),
  format: jiraFormatSchema.optional(),
});
export type JiraGenerateInput = z.infer<typeof jiraGenerateSchema>;

// --- Demo: публичный RAG (/demo) ---

// POST /api/demo/rag — вопрос гостя к публичной базе знаний (партиция structure).
// Публичный LLM+RAG-endpoint: cap 300 здесь + rate-limit в роуте. Полей llm/strategy/k
// в схеме НЕТ — сервер фиксирует всё сам (замороженный контракт, план §2).
export const demoRagSchema = z.object({
  question: z
    .string()
    .trim()
    .min(1, 'Введите вопрос')
    .max(300, 'Слишком длинный вопрос — максимум 300 символов'),
});
export type DemoRagInput = z.infer<typeof demoRagSchema>;

// POST /api/style/rewrite — «Антоновайзер»: переписать текст в стиле
// канала-инсайдера (публичный LLM-endpoint: cap 2000 + rate-limit в роуте).
// mode/format/signature — предпочтения подачи; llm — выбор движка (облако или
// локальная Ollama, оба настроены сервером). Промпт и модели фиксирует сервер.
export const styleRewriteSchema = z.object({
  text: z
    .string()
    .trim()
    .min(1, 'Введите текст')
    .max(2000, 'Слишком длинный текст — максимум 2000 символов'),
  mode: z.enum(['soft', 'normal', 'hard']).default('normal'),
  format: z.enum(['auto', 'post', 'essay', 'guide', 'calm']).default('auto'),
  signature: z.boolean().default(false),
  llm: z.enum(['cloud', 'local']).default('cloud'),
});
export type StyleRewriteInput = z.infer<typeof styleRewriteSchema>;

// POST /api/antonov/rewrite — студия канала /antonov (авторизованный роут,
// НЕ публичный): те же поля подачи, что у /api/style/rewrite, но кап хозяина —
// текст до 15000 (длинная статья с запасом). Лимиты запросов задаёт роут
// (шире публичных).
export const antonovRewriteSchema = styleRewriteSchema.extend({
  text: z
    .string()
    .trim()
    .min(1, 'Введите текст')
    .max(15000, 'Слишком длинный текст — максимум 15000 символов'),
});
export type AntonovRewriteInput = z.infer<typeof antonovRewriteSchema>;

// POST /api/antonov/thread — агент «Поток-перевод» (авторизованный роут): чужой
// разбор → серия постов ТГ с рамкой переводчика (пост 1 — рамка, середина —
// голос автора, последний — «прим. переводчика» + источник). Кап исходника —
// как у студии (15000). author/source идут в рамку первого и последнего поста;
// images — описания картинок (по одному на элемент), модель раскладывает их
// маркерами [📸: …] по постам по смыслу.
export const antonovThreadSchema = z.object({
  text: z
    .string()
    .trim()
    .min(1, 'Введите текст')
    .max(15000, 'Слишком длинный текст — максимум 15000 символов'),
  author: z.string().trim().max(120, 'Имя автора — до 120 символов').default(''),
  source: z.string().trim().max(300, 'Ссылка на источник — до 300 символов').default(''),
  images: z
    .array(z.string().trim().min(1).max(200, 'Описание картинки — до 200 символов'))
    .max(12, 'Картинок — не больше 12')
    .default([]),
  mode: z.enum(['soft', 'normal', 'hard']).default('normal'),
  llm: z.enum(['cloud', 'local']).default('cloud'),
});
export type AntonovThreadInput = z.infer<typeof antonovThreadSchema>;

// --- rag-ingest: «База знаний» /rag/ingest (партиция 'notes') ---

// POST /api/rag/notes — заметка владельца (JSON-ветка). Границы по замороженному
// контракту (план §1); clean() применяется на сервере ПОВЕРХ схемы (tainted).
export const noteIngestSchema = z.object({
  title: z.string().trim().min(1, 'Введите заголовок заметки').max(120, 'Заголовок — до 120 символов'),
  text: z.string().trim().min(1, 'Введите текст заметки').max(20000, 'Текст — до 20000 символов'),
});
export type NoteIngestInput = z.infer<typeof noteIngestSchema>;

// DELETE /api/rag/notes — удалить заметку по source. Сервер ДО SQL дополнительно
// проверяет префикс note:// (deleteBySource — exact-match по (strategy, source),
// без префикс-чека можно удалить чужую партицию по точному source).
export const noteDeleteSchema = z.object({
  source: z.string().trim().min(1, 'source обязателен').max(200),
});
export type NoteDeleteInput = z.infer<typeof noteDeleteSchema>;

// Файл-ветка POST /api/rag/notes (multipart): поле file — чистый текст ≤ 512 КБ.
// Константы + чистая функция — единый источник текстов ошибок для клиентской
// превалидации (П-3) и сервера (роут); без server-only — импортируется клиентом.
export const NOTE_FILE_MAX_BYTES = 512 * 1024;
export const NOTE_FILE_EXT: readonly string[] = ['.txt', '.md', '.markdown'];

/** null = файл ок; иначе человекочитаемая причина отказа (ext проверяется первым). */
export function noteFileError(name: string, size: number): string | null {
  const lower = name.toLowerCase();
  if (!NOTE_FILE_EXT.some((ext) => lower.endsWith(ext))) {
    return 'Поддерживаются только файлы .txt, .md и .markdown';
  }
  if (size > NOTE_FILE_MAX_BYTES) {
    return 'Файл слишком большой — максимум 512 КБ';
  }
  return null;
}

// --- number-draft (S4 «Инпуты»): строковый state числовых полей форм ---

// Границы зеркалят zod-схемы выше (newsOptsSchema hours/top/forIndex,
// scoutOptsSchema hours/topK/twitterWindowDays, ragQuerySchema/ragChatSendSchema k);
// zod — авторитет, пин синхронности — test/unit/forms.spec.ts. forIndex без max
// (≥0). Без server-only — импортируется клиентом.
export const NUMBER_FIELD_LIMITS = {
  hours: { min: 1, max: 168 },
  top: { min: 1, max: 50 },
  topK: { min: 1, max: 10 },
  forIndex: { min: 0 },
  k: { min: 1, max: 20 },
  twitterWindowDays: { min: 1, max: 30 },
} as const;

/**
 * null = значение ок ИЛИ пусто (пустое поле не уходит в body — дефолт сервера);
 * иначе — человекочитаемая причина (единый источник текстов, канон noteFileError).
 */
export function intFieldError(
  raw: string,
  opts: { min: number; max?: number; label: string },
): string | null {
  if (raw.trim() === '') return null;
  const n = Number(raw);
  const range = opts.max !== undefined ? `${opts.min}–${opts.max}` : `от ${opts.min}`;
  if (!Number.isFinite(n) || !Number.isInteger(n)) return `${opts.label}: ожидается целое число ${range}`;
  if (n < opts.min || (opts.max !== undefined && n > opts.max)) {
    return `${opts.label}: ожидается целое число ${range}`;
  }
  return null;
}

// --- Token estimate: POST /api/tokens/estimate ---

// Грубая оценка токенов по UTF-8-байтам (bytes / 4) — без токенизатора.
// content НЕ trim'ится: оценка должна отражать реальный промпт, включая пробелы.
// Границы защищают event loop от гигантских JSON-тел (200 × 100k символов).
export const tokenEstimateMessageSchema = z.object({
  role: z.enum(['system', 'user', 'assistant']),
  content: z.string().max(100_000, 'Сообщение — до 100000 символов'),
});
export type TokenEstimateMessageInput = z.infer<typeof tokenEstimateMessageSchema>;

export const tokenEstimateSchema = z.object({
  messages: z.array(tokenEstimateMessageSchema).max(200, 'Сообщений — не больше 200'),
  budget: z
    .number()
    .int('Бюджет должен быть целым числом')
    .nonnegative('Бюджет не может быть отрицательным')
    .optional(),
});
export type TokenEstimateInput = z.infer<typeof tokenEstimateSchema>;

// --- Product: workspace (проекты/папки/элементы) ---

export const workspaceProjectSchema = z.object({
  name: z.string().trim().min(1, 'Название обязательно').max(120),
  description: z.string().trim().max(1000).optional(),
  color: z.string().trim().max(20).optional(),
});
export type WorkspaceProjectInput = z.infer<typeof workspaceProjectSchema>;

export const workspaceProjectPatchSchema = workspaceProjectSchema
  .partial()
  .extend({ status: z.enum(['active', 'archived']).optional() });
export type WorkspaceProjectPatchInput = z.infer<typeof workspaceProjectPatchSchema>;

export const workspaceFolderSchema = z.object({
  projectId: z.number().int().positive(),
  name: z.string().trim().min(1).max(120),
  parentId: z.number().int().positive().nullable().optional(),
});
export type WorkspaceFolderInput = z.infer<typeof workspaceFolderSchema>;

export const workspaceItemSchema = z.object({
  projectId: z.number().int().positive(),
  folderId: z.number().int().positive().nullable().optional(),
  kind: z.enum(['note', 'task', 'link']).optional(),
  title: z.string().trim().min(1, 'Заголовок обязателен').max(500),
  body: z.string().trim().max(20000).optional(),
  url: z.string().trim().max(2000).optional(),
  dueAt: z.string().trim().max(40).optional(),
});
export type WorkspaceItemInput = z.infer<typeof workspaceItemSchema>;

export const workspaceItemPatchSchema = z.object({
  id: z.number().int().positive(),
  done: z.boolean().optional(),
  title: z.string().trim().min(1).max(500).optional(),
  body: z.string().trim().max(20000).optional(),
  dueAt: z.string().trim().max(40).nullable().optional(),
});
export type WorkspaceItemPatchInput = z.infer<typeof workspaceItemPatchSchema>;

// --- Product: уведомления ---

export const notificationActionSchema = z.object({
  action: z.enum(['markAllRead', 'markRead']),
  id: z.number().int().positive().optional(),
});
export type NotificationActionInput = z.infer<typeof notificationActionSchema>;

// --- Product: автоматизация ---

export const automationConfigureSchema = z.object({
  action: z.literal('configure'),
  blogId: z.number().int().positive(),
  enabled: z.boolean().optional(),
  intervalMinutes: z.number().int().min(5).optional(),
  autoPublish: z.boolean().optional(),
});
export type AutomationConfigureInput = z.infer<typeof automationConfigureSchema>;

export const automationRunSchema = z.object({
  action: z.literal('run'),
  blogId: z.number().int().positive(),
});
export type AutomationRunInput = z.infer<typeof automationRunSchema>;

// --- Product: интеграции (webhooks) ---

export const webhookSchema = z.object({
  name: z.string().trim().min(1).max(120),
  url: z.string().trim().min(1).max(2000),
  secret: z.string().max(200).optional(),
  events: z
    .array(z.enum(['post_published', 'todo_completed', 'automation_run', 'notification']))
    .max(20)
    .optional(),
});
export type WebhookInputSchema = z.infer<typeof webhookSchema>;

// Входящие webhooks: POST /api/integrations/inbound — создать хук (секрет генерит сервер).
export const inboundHookCreateSchema = z.object({
  name: z.string().trim().min(1, 'Название обязательно').max(120),
  target: z.enum(['notification', 'todo']),
});
export type InboundHookCreateInput = z.infer<typeof inboundHookCreateSchema>;

// POST /api/integrations/inbound/[id] — событие от внешнего сервиса (публичный роут,
// авторизация — HMAC-подпись сырого тела, не сессия). Границы защищают от гигантских тел.
export const inboundEventSchema = z.object({
  title: z.string().trim().min(1, 'title обязателен').max(200),
  body: z.string().trim().max(2000).optional(),
  // B10: в href только внутренний путь или http(s); `javascript:`/`data:` — 400.
  href: z
    .string()
    .trim()
    .max(500)
    .refine(
      (v) =>
        v === '' ||
        (!v.includes('\\') &&
          (/^https?:\/\//i.test(v) || (v.startsWith('/') && !v.startsWith('//')))),
      'href должен быть внутренним путём или http(s)-ссылкой',
    )
    .optional(),
});
export type InboundEventInput = z.infer<typeof inboundEventSchema>;

// --- Product: поддержка ---

export const supportTicketSchema = z.object({
  subject: z.string().trim().min(1, 'Тема обязательна').max(200),
  body: z.string().trim().min(1, 'Опишите проблему').max(5000),
  contact: z.string().trim().max(200).optional(),
});
export type SupportTicketInput = z.infer<typeof supportTicketSchema>;

// --- Product: ИИ-помощник ---

export const assistantSchema = z.object({
  message: z.string().trim().min(1, 'Вопрос не может быть пустым').max(2000),
});
export type AssistantInput = z.infer<typeof assistantSchema>;

// --- Product: календарь (sync) ---

export const calendarSyncSchema = z.object({
  days: z.number().int().min(1).max(90).optional(),
});
export type CalendarSyncInput = z.infer<typeof calendarSyncSchema>;

// --- Product: геймификация ---

// Ответ GET /api/gamification (docs/api-contracts.md): xp/level/прогресс
// вложены в `stats`, достижения и журнал — top-level. Плоский View + слепой
// каст на /gamification прятали рассинхрон (issue #79) — ответ парсится по
// схеме на границе. levelProgress — ДОЛЯ 0..1, не процент (клиент ×100 сам).
export const gamificationViewSchema = z.object({
  stats: z.object({
    xp: z.number(),
    level: z.number(),
    levelProgress: z.number(),
    nextLevelXp: z.number(),
    streak: z.number(),
    bestStreak: z.number(),
  }),
  achievements: z.array(
    z.object({
      code: z.string(),
      title: z.string(),
      description: z.string(),
      unlocked: z.boolean(),
    }),
  ),
  events: z.array(
    z.object({
      id: z.number(),
      type: z.string(),
      points: z.number(),
      createdAt: z.string(),
    }),
  ),
});
export type GamificationView = z.infer<typeof gamificationViewSchema>;
