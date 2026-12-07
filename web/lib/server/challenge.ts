// ЕДИНСТВЕННЫЙ chokepoint импорта @challenge/core/* в web.
//
// `import 'server-only'` гарантирует: любой модуль, импортирующий отсюда, физически
// не может попасть в client bundle (компилятор Next выбросит ошибку сборки). Client
// компоненты обязаны импортировать только из web/lib/shared/* — никогда из core/.
//
// Подмножество для P0: БД-классы + dataPath. P1+ расширит (LlmClient, answerWithRag,
// Retriever, TodoDb-методы и т.д.) — сюда же, не плодя новых chokepoint'ов.
import 'server-only';

export { dataPath, DATA_DIR } from '@challenge/core/paths';
export { BlogDb, DEFAULT_BLOG_SLUG } from '@challenge/core/db';
export type { NewsRow, PostRow, StyleSampleRow, BlogRow, BlogStats, TweetRow, TweetAuthorRow } from '@challenge/core/db';
export {
  BLOG_AGENT_IDS,
  BLOG_AGENT_SPECS,
  BLOG_AGENT_SOURCE_LABELS,
  applyPromptVars,
  findBlogAgentSpec,
  resolveBlogAgentPrompt,
} from '@challenge/core/blogAgentPrompts';
export type {
  BlogAgentId,
  BlogAgentSpec,
  BlogAgentPromptSource,
  ResolvedBlogAgentPrompt,
} from '@challenge/core/blogAgentPrompts';
export { RagStore } from '@challenge/core/rag/store';
export { DialogDb } from '@challenge/core/dialogDb';
export type { ChatRow, MessageRow } from '@challenge/core/dialogDb';
export { TgStore } from '@challenge/core/tg/tgStore';
export { TodoDb } from '@challenge/core/todoDb';
export type { TodoRow } from '@challenge/core/todoDb';
// P1: streaming RAG + Retriever/embedder + guard-константа.
export { Retriever } from '@challenge/core/rag/retriever';
export { makeEmbedder } from '@challenge/core/rag/embedder';
export { answerWithRag, answerNoRag, GUARD_ANSWER } from '@challenge/core/rag/rag';
export type { RagDebug, RagAnswer, RagStage } from '@challenge/core/rag/rag';
export type { ScoredChunk, Quote } from '@challenge/core/rag/types';
export type { ChatMessage, Role, ChatParams } from '@challenge/core/types';
export { msg } from '@challenge/core/types';
// P2: Chat-агент — память, стратегии, профиль, инварианты (consume as-is).
export { Memory } from '@challenge/core/memory';
export type { LongTermEntry, MemorySnapshot } from '@challenge/core/memory';
export { ProfileManager } from '@challenge/core/profile';
export type { UserProfile } from '@challenge/core/profile';
export { Constraints } from '@challenge/core/constraints';
export type { Constraint, ConstraintType } from '@challenge/core/constraints';
export { FullHistory, SlidingWindow, StickyFacts, Branching } from '@challenge/core/strategy';
export type { ContextStrategy } from '@challenge/core/strategy';
// P2b: sanitize tainted-инструкции (profile-edit) перед передачей в LLM.
export { clean, safeSlice } from '@challenge/core/sanitize';
// P3a: RAG-chat каталог + aliases, DialogDb task-state, TG-source filter для Retriever.
export {
  loadChatTitles,
  loadAliases,
  addAlias,
  removeAlias,
  findAliasByName,
  findAliasByChatKey,
} from '@challenge/core/rag/chatCatalog';
export type { ChatAlias } from '@challenge/core/rag/chatCatalog';
export type { SerializedTaskState } from '@challenge/core/dialogDb';
export type { ChatSourceFilter, ChunkingStrategy } from '@challenge/core/rag/types';
// P4a: Блог-pipeline (RSS→3 агента→пост) + публикация в TG-канал.
// publishPost — реальный внешний эффект; route вызывает только при isTelegramConfigured().
export { runNewsPipeline, runPostFromNews } from '@challenge/core/agents/pipeline';
export type { PipelineResult, PostFromNewsResult } from '@challenge/core/agents/pipeline';
export { publishPost, isTelegramConfigured } from '@challenge/core/agents/telegram';
export type { PublishResult } from '@challenge/core/agents/telegram';
// P4b: FSM pipeline-state (stateMachine) + scout (3 source-агента → оркестратор).
// stateMachine тянет только node:fs + type-only (NewsRow/FactCheckResult) — barrel-чистый.
// sourcePipeline тянет agents-barrel через rssSource/forumScanner/telegramScanner/orchestrator
// → seed.ts. С follow-up P4a seed.ts использует path.dirname(fileURLToPath(import.meta.url))
// (webpack-resolvable), поэтому stub в web/ больше не нужен — грузится оригинал.
export { runSourceAgents } from '@challenge/core/agents/sourcePipeline';
export type { OrchestratorResult } from '@challenge/core/agents/orchestrator';
export type { TrendingTopic, SourceAgentResult } from '@challenge/core/agents/sourceAgent';
export {
  STAGE_INFO,
  createInitialState,
  transition,
  saveState,
  loadState,
  clearState,
  allowedTransitions,
  isTransitionAllowed,
  expectedActionFor,
  TransitionError,
} from '@challenge/core/agents/stateMachine';
export type { PipelineStage, PipelineState, PipelineStep } from '@challenge/core/agents/stateMachine';
// P5: generic MCP-клиент (tools/call к настроенному MCP-серверу) + stateful LLM-агент (/agent).
export { McpHttpClient } from '@challenge/core/mcpHttpClient';
export type { McpHttpTool, McpHttpServerInfo } from '@challenge/core/mcpHttpClient';
export { Agent } from '@challenge/core/agent';
// P3b: TG-collect (MTProto) + RAG index/index-tg + TG-publish.
// MTProto-клиент — переиспользуем core/-хелпер (getConnectedRawScanClient), а не плодим
// wrapper: один init/туннель/session на процесс, TG_SESSION в одном месте (security).
// collectTopic имеет onProgress → live SSE; runIndexing — без внешнего onProgress (start→done).
export {
  collectTopic,
  buildTopicChunks,
  messageToChunk,
  resolveChatTopic,
  resolveChatKey,
  listForumTopicIds,
} from '@challenge/core/tg/topicCollector';
export type {
  ChatTopicRef,
  CollectResult,
  CollectOpts,
  TgBuiltChunk,
} from '@challenge/core/tg/topicCollector';
export type { TgMessageRow } from '@challenge/core/tg/tgStore';
export { indexDocuments, runIndexing, RAG_STRATEGIES } from '@challenge/core/rag/pipeline';
export type { IndexingResult } from '@challenge/core/rag/pipeline';
export type { Chunk, Embedder } from '@challenge/core/rag/types';
// rag-ingest: ингест заметок владельца (/rag/ingest) в партицию 'notes'.
// listNotes/deleteBySource/count — методы RagStore (выше), отдельных экспортов не нужно.
export { ingestNote } from '@challenge/core/rag/notesIngest';
export type { NoteIngestResult } from '@challenge/core/rag/notesIngest';
export {
  getConnectedRawScanClient,
  disconnectScanClient,
  isScanConfigured,
} from '@challenge/core/agents/telegramScan';
export type { RawTelegramClient } from '@challenge/core/agents/telegramScan';
export { saveChatTitle } from '@challenge/core/rag/chatCatalog';
// Оценка токенов: чистая эвристика UTF-8 bytes / 4 (POST /api/tokens/estimate).
export { TokenEstimator, DEFAULT_BYTES_PER_TOKEN } from '@challenge/core/tokenEstimator';
export type {
  TokenEstimatorOptions,
  TextEstimate,
  MessageEstimate,
  TokenEstimate,
} from '@challenge/core/tokenEstimator';
// Product: workspace (проекты/папки/элементы).
export { WorkspaceDb } from '@challenge/core/workspaceDb';
export type { ProjectRow, FolderRow, WorkspaceItemRow, ItemInput, ItemFilter } from '@challenge/core/workspaceDb';
// Product: геймификация.
export { GamificationDb, levelForXp, xpForLevel, EVENT_POINTS, ACHIEVEMENTS } from '@challenge/core/gamification';
export type { GamificationStats, AwardResult, Achievement } from '@challenge/core/gamification';
// Product: уведомления.
export { NotificationDb, NotificationService } from '@challenge/core/notifications';
export type { NotificationRow, NotificationInput, NotificationChannel } from '@challenge/core/notifications';
// Product: автоматизация блогов.
export { BlogAutomation, nextRunAfter } from '@challenge/core/automation';
export type { AutomationRuleRow, AutomationRunRow, BlogRunOutcome, AutomationRunResult } from '@challenge/core/automation';
// Общая фабрика прогона блога (pipeline + профиль + публикация по auto_publish).
export { createAutomationRunner } from '@challenge/core/agents/automationRun';
// Ручной/праздничный пост по теме (без RSS) + варианты подачи.
export { TopicPostWriter, TOPIC_VARIANTS } from '@challenge/core/agents/topicWriter';
export type { WrittenTopicPost, TopicVariantSpec } from '@challenge/core/agents/topicWriter';
// Twitter-источник статистических постов: ингест твитов блогеров (fxtwitter/syndication/
// manual) + ранжирование (популярность/активность, окна 1/3/7/30/custom) + пост Антонова.
export {
  ingestTweet,
  ingestManualTweet,
  fetchAuthorTimeline,
  fetchTwitterTimelines,
  persistTwitterTimelines,
  TwitterScannerAgent,
} from '@challenge/core/agents/twitterSource';
export type {
  IngestResult,
  ManualTweetInput,
  TwitterFetcher,
  TwitterScannerOptions,
  TwitterTimelineOptions,
  TwitterTimelineResult,
  TwitterPersistStats,
} from '@challenge/core/agents/twitterSource';
export { writePostFromTweet } from '@challenge/core/agents/statsPost';
export type { TweetPostResult } from '@challenge/core/agents/statsPost';
export {
  rankByPopularity,
  rankByDiscussion,
  authorActivity,
  popularityScore,
  discussionScore,
  authorViewBaselines,
  rankByAuthorHype,
  authorViewHypeScore,
  windowSinceIso,
  parseTweetUrl,
  TWEET_WINDOW_PRESETS,
} from '@challenge/core/tweets';
export type {
  Tweet,
  TweetAuthor,
  TweetMedia,
  AuthorActivity,
  TweetViewRow,
  AuthorViewBaseline,
  AuthorHypeOptions,
  AuthorHypeStats,
} from '@challenge/core/tweets';
// Недельное расписание (Сб/Вс): слоты в таймзоне + идемпотентный прогон.
export {
  BlogScheduleStore,
  DEFAULT_TIMEZONE,
  MAX_ATTEMPTS,
  dueScheduleSlots,
  isValidTimeZone,
  localClock,
  AUTO_PUBLISH_INHERIT,
  WEEKEND_SEED_KEY,
  autoPublishFromColumn,
  autoPublishToColumn,
} from '@challenge/core/blogSchedule';
export type {
  BlogScheduleInput,
  BlogScheduleRow,
  BlogScheduleRunRow,
  ScheduleSlot,
} from '@challenge/core/blogSchedule';
export { assertPublishableBlog } from '@challenge/core/agents/blogChannel';
export { createBlogScheduleRunner, shouldPublishSlot } from '@challenge/core/agents/blogScheduleRun';
export type {
  BlogScheduleRunner,
  SchedulePublish,
  ScheduleRunOutcome,
  BlogScheduleRunnerOptions,
} from '@challenge/core/agents/blogScheduleRun';
// Church regular tasks (plan-01, Wave 1): расширенный store, typed errors (409/404),
// seed v2, payload-hash для confirm re-check; operator-аудит в том же schedule.sqlite.
export {
  ensureTempleSchedulePresets,
  ScheduleConflictError,
  ScheduleNotFoundError,
  schedulePayloadHash,
} from '@challenge/core/blogSchedule';
export type {
  OperatorActionRow,
  OperatorActionInput,
  ScheduleExpected,
} from '@challenge/core/blogSchedule';
export { TEMPLE_PRESETS, CHURCH_BLESSINGS, LEGACY_TEMPLE_TOPICS } from '@challenge/core/churchSchedulePresets';
// I2 (Wave 1): календарь fail-closed, verbatim-пост, ротация напутствий, schedule-промпт.
// Модули создаются I2 параллельно: до барьера W1 эти реэкспорты могут не компилироваться
// (ожидаемо, plan-01 §6 «Интеграционные точки»); чужие файлы не править.
export { loadChurchCalendar, ChurchCalendarError } from '@challenge/core/churchCalendar';
export type { ChurchDay, ChurchCalendarLookup } from '@challenge/core/churchCalendar';
// I5 (Wave 2): generic tool-loop оператора (§5.6/D9) + календарь для schedule_preview.
export { runToolLoop, parseCall } from '@challenge/core/mcpAgentLoop';
export type { ToolSpec, ToolLoopOptions, ParsedCall } from '@challenge/core/mcpAgentLoop';
export { createChurchCalendarLookup, formatChurchDayBlock } from '@challenge/core/churchCalendar';
export { cleanPostPlain, validateChurchPost, pickBlessing } from '@challenge/core/agents/churchPost';
export { buildSchedulePrompt, recentExcerpt, nextOccurrenceLocalDate } from '@challenge/core/agents/schedulePrompt';
export { assembleSchedulePrompt } from '@challenge/core/agents/blogScheduleRun';
// Per-task модель: local — OllamaNativeClient (модель в конструкторе; params.model игнорируется).
export { OllamaNativeClient, localLlmConfig } from '@challenge/core/rag/llm';
// Product: календарь + Google Calendar.
export { buildIcs, deadlineEvent } from '@challenge/core/calendar';
export type { CalendarEvent } from '@challenge/core/calendar';
export { GoogleCalendarClient } from '@challenge/core/googleCalendar';
// Product: интеграции (webhooks).
export { WebhookDb, deliverEvent, validateWebhookUrl, signPayload, verifySignature } from '@challenge/core/webhooks';
export type { WebhookRow, WebhookEvent } from '@challenge/core/webhooks';
// Product: интеграции (входящие webhooks).
export { InboundHookDb, handleInboundEvent } from '@challenge/core/inboundWebhooks';
export type { InboundHookRow, InboundTarget, InboundEvent } from '@challenge/core/inboundWebhooks';
// Product: поддержка.
export { SupportCenterDb, searchFaq, buildSupportContext, ARTEL_FAQ } from '@challenge/core/supportCenter';
export type { FaqMatch, SupportTicketRow } from '@challenge/core/supportCenter';
// Product: ИИ-помощник (контекст).
export { renderAssistantContext, buildAssistantMessages } from '@challenge/core/assistant';
export type { AssistantSnapshot } from '@challenge/core/assistant';
// Product: env-конфиги больше не реэкспортируются из chokepoint (B28) —
// потребители берут их из lib/server/env.ts.
// Course: база знаний по лекциям курса (I2N Challenge): уроки, таймкодс-секции,
// курированные выдержки. Импорт — CLI course-import.
export { CourseDb } from '@challenge/core/courseDb';
export type { LessonRow, SectionRow, ExcerptRow, LessonInput } from '@challenge/core/courseDb';

// channel-preview: внешняя выборка публичной веб-версии канала (t.me/s) —
// только через netFetch (прокси-first + direct-фолбэк), никаких сырых fetch().
export { netFetch } from '@challenge/core/net';
