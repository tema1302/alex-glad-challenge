// DTO блог-поверхностей web API (#146): /api/blogs, /api/blog/posts, style,
// digest/generate, news/scout (SSE), pipeline, blogs/{slug}/schedule.
// Поля — как в ответах сервера: snake_case через @SerialName, camelCase как есть.
// Контракты сверены с web/app/api/blog/** и web/app/api/blogs/**.
package ru.memo7.artel.data.api

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/* ---------- Блоги ---------- */

/**
 * GET /api/blogs (строка списка) и GET/PATCH /api/blogs/{slug} (деталь).
 * Деталь добавляет tgChatId/systemPrompt/contextPrompt/sources — в списке их нет,
 * дефолты закрывают оба случая одним классом.
 */
@Serializable
data class BlogCountsDto(
    val posts: Int = 0,
    val news: Int = 0,
    val styleSamples: Int = 0,
    val postsLast7Days: Int = 0,
    val lastPostAt: String? = null,
)

@Serializable
data class BlogDto(
    val id: Long,
    val slug: String,
    val name: String,
    val profile: String? = null,
    val hasProfile: Boolean = false,
    val sourcesCount: Int = 0,
    val tgChatIdSet: Boolean = false,
    val tgChatId: String? = null,
    val stylePreset: String = "default",
    val systemPrompt: String? = null,
    val contextPrompt: String? = null,
    val sources: List<String> = emptyList(),
    val status: String = "active",
    val archivedAt: String? = null,
    val counts: BlogCountsDto = BlogCountsDto(),
    val lastPostAt: String? = null,
    val agentPromptsCount: Int = 0,
    val readyForNews: Boolean = false,
    val createdAt: String = "",
)

@Serializable
data class BlogsResponse(
    val blogs: List<BlogDto> = emptyList(),
)

@Serializable
data class BlogDetailResponse(
    val blog: BlogDto,
)

/** PATCH /api/blogs/{slug}. null у profile/systemPrompt/contextPrompt/sources — сброс;
 * tgChatId "" — сброс (маппинг на сервере). Кодирование тела — с explicitNulls=true. */
@Serializable
data class PatchBlogRequest(
    val name: String? = null,
    val profile: String? = null,
    val tgChatId: String? = null,
    val stylePreset: String? = null,
    val systemPrompt: String? = null,
    val contextPrompt: String? = null,
    val sources: List<String>? = null,
)

@Serializable
data class PatchBlogResponse(
    val ok: Boolean,
    val blog: BlogDto,
)

/** POST /api/blogs — создание; null-поля не отправляются (ApiFactory.json). */
@Serializable
data class BlogCreateRequest(
    val slug: String,
    val name: String,
    val profile: String? = null,
    val tgChatId: String? = null,
    val stylePreset: String? = null,
    val sources: List<String>? = null,
)

@Serializable
data class BlogCreateResponse(
    val ok: Boolean = false,
    val blog: BlogDto,
)

/** GET /api/blogs/{slug}/agent-prompts — один агент реестра. */
@Serializable
data class BlogAgentPromptDto(
    val agent: String,
    val label: String = "",
    val description: String = "",
    val group: String = "content",
    val defaultPrompt: String = "",
    val prompt: String? = null,
    val effectivePrompt: String = "",
    val source: String = "default",
    val isOverridden: Boolean = false,
    val updatedAt: String? = null,
    val maxLength: Int = 8000,
    val editableScope: String = "",
)

@Serializable
data class BlogAgentPromptsResponse(
    val blog: BlogRefDto? = null,
    val prompts: List<BlogAgentPromptDto> = emptyList(),
)

@Serializable
data class BlogRefDto(
    val slug: String = "",
    val name: String = "",
)

/** PUT /api/blogs/{slug}/agent-prompts; prompt=null — сброс. */
@Serializable
data class PutBlogAgentPromptRequest(
    val agent: String,
    val prompt: String? = null,
)

@Serializable
data class PutBlogAgentPromptResponse(
    val ok: Boolean = false,
    val blog: BlogRefDto? = null,
    val prompt: BlogAgentPromptDto,
)

/** GET /api/blog/pulse — сводка для dashboard. */
@Serializable
data class BlogPulseTotalsDto(
    val blogs: Int = 0,
    val active: Int = 0,
    val needsAttention: Int = 0,
    val posts: Int = 0,
    val postsLast7Days: Int = 0,
    val customPrompts: Int = 0,
)

@Serializable
data class BlogPulseItemDto(
    val id: Long,
    val slug: String,
    val name: String,
    val hasProfile: Boolean = false,
    val sourcesCount: Int = 0,
    val readyForNews: Boolean = false,
    val counts: BlogCountsDto = BlogCountsDto(),
    val lastPostAt: String? = null,
    val agentPromptsCount: Int = 0,
)

@Serializable
data class BlogPulseResponse(
    val generatedAt: String = "",
    val totals: BlogPulseTotalsDto = BlogPulseTotalsDto(),
    val blogs: List<BlogPulseItemDto> = emptyList(),
)

/* ---------- Посты ---------- */

/** PostRow из core db.ts — колонки posts буквально. */
@Serializable
data class PostDto(
    val id: Long,
    @SerialName("news_id") val newsId: Long? = null,
    val content: String,
    val verdict: String? = null,
    val topic: String? = null,
    val variant: Int = 0,
    @SerialName("created_at") val createdAt: String,
    @SerialName("blog_id") val blogId: Long? = null,
)

/** blog поста: список отдаёт {id,slug,name}, деталь добавляет tgChatId. */
@Serializable
data class PostBlogRefDto(
    val id: Long,
    val slug: String,
    val name: String,
    val tgChatId: String? = null,
)

/** Последняя TG-публикация поста из outbox (status ok|error). */
@Serializable
data class PostTgDto(
    val status: String,
    val messageId: Long? = null,
    val createdAt: String,
    val error: String? = null,
)

/** GET /api/blog/posts — PostRow & {blog, tg}. */
@Serializable
data class PostListItemDto(
    val id: Long,
    @SerialName("news_id") val newsId: Long? = null,
    val content: String,
    val verdict: String? = null,
    val topic: String? = null,
    val variant: Int = 0,
    @SerialName("created_at") val createdAt: String,
    @SerialName("blog_id") val blogId: Long? = null,
    val blog: PostBlogRefDto? = null,
    val tg: PostTgDto? = null,
)

@Serializable
data class BlogPostsResponse(
    val posts: List<PostListItemDto> = emptyList(),
)

/** GET /api/blog/posts/{id} — post, blog и tg лежат рядом, не вложены. */
@Serializable
data class BlogPostResponse(
    val post: PostDto,
    val blog: PostBlogRefDto? = null,
    val tg: PostTgDto? = null,
)

/** PATCH /api/blog/posts/{id} — контент 1..8000. */
@Serializable
data class PatchPostRequest(
    val content: String,
)

@Serializable
data class PatchPostResponse(
    val ok: Boolean,
    val post: PostDto,
)

/** POST /api/blog/posts/{id}/publish. force — осознанный повтор после ambiguous. */
@Serializable
data class PublishBlogPostRequest(
    val force: Boolean? = null,
)

/** Успех 200 {ok,messageId,deduped?}; 400/429/502 — {ok:false,error,errorKind?,retryAfter?}. */
@Serializable
data class PublishPostResponse(
    val ok: Boolean,
    val messageId: Long? = null,
    val deduped: Boolean? = null,
    val error: String? = null,
    val errorKind: String? = null,
    val retryAfter: Long? = null,
)

/* ---------- Генерация по теме ---------- */

/** POST /api/blogs/{slug}/posts — topic 3..500, comment ≤1000, variants 1..3. */
@Serializable
data class GeneratePostsRequest(
    val topic: String,
    val comment: String? = null,
    val variants: Int? = null,
    val publishNow: Boolean? = null,
)

@Serializable
data class GeneratedPostDto(
    val id: Long,
    val variant: Int,
    val angle: String? = null,
    val content: String,
)

/** Результат publishNow: TgPublishOutcome сервера (ok/error/errorKind/retryAfter). */
@Serializable
data class PublishedOutcomeDto(
    val ok: Boolean,
    val messageId: Long? = null,
    val error: String? = null,
    val errorKind: String? = null,
    val retryAfter: Long? = null,
)

/** 201 {ok, posts, published}; published=null, если publishNow не задан. */
@Serializable
data class GeneratePostsResponse(
    val ok: Boolean,
    val posts: List<GeneratedPostDto> = emptyList(),
    val published: PublishedOutcomeDto? = null,
)

/* ---------- Стиль ---------- */

/** StyleSampleRow core db.ts: id, text, created_at, blog_id. */
@Serializable
data class StyleSampleDto(
    val id: Long,
    val text: String,
    @SerialName("created_at") val createdAt: String,
    @SerialName("blog_id") val blogId: Long? = null,
)

@Serializable
data class StyleSamplesResponse(
    val samples: List<StyleSampleDto> = emptyList(),
)

/** POST /api/blog/style — text 1..4000. 201 {ok:true,duplicated:false} /
 * 200 {ok:false,duplicated:true} — дубликат UNIQUE, не ошибка. */
@Serializable
data class AddStyleSampleRequest(
    val text: String,
    val blog: String? = null,
)

@Serializable
data class AddStyleSampleResponse(
    val ok: Boolean,
    val duplicated: Boolean = false,
)

/* ---------- Дайджест ---------- */

/** POST /api/blog/digest/generate — days 1..30 (дефолт сервера 7). */
@Serializable
data class DigestGenerateRequest(
    val days: Int? = null,
    val blog: String? = null,
)

@Serializable
data class DigestSourceDto(
    val title: String,
    val url: String,
)

/** 200 {ok,digest,newsCount,sources,truncated}; 409 empty-window; 502 LLM. */
@Serializable
data class DigestResponse(
    val ok: Boolean,
    val digest: String = "",
    val newsCount: Int = 0,
    val sources: List<DigestSourceDto> = emptyList(),
    val truncated: Boolean = false,
)

/* ---------- News (SSE) ---------- */

/** POST /api/blog/news — hours 1..168, top 1..50, forIndex ≥0, llm local|cloud. */
@Serializable
data class BlogNewsRequest(
    val hours: Int? = null,
    val top: Int? = null,
    val forIndex: Int? = null,
    val llm: String? = null,
    val blog: String? = null,
)

/** post в done-событии news: {id, content} либо null. */
@Serializable
data class NewsPostDto(
    val id: Long,
    val content: String,
)

/** POST /api/blog/news/from-item — пост по выбранной новости. */
@Serializable
data class NewsPostCreateRequest(
    val newsId: Long,
    val llm: String? = null,
    val blog: String? = null,
)

@Serializable
data class NewsPostCreateResponse(
    val ok: Boolean = false,
    val post: NewsPostDto,
    val verdict: String? = null,
)

@Serializable
data class TopNewsDto(
    val id: Long? = null,
    val title: String,
    val score: Double = 0.0,
    val why: String = "",
)

/** Сырое SSE-событие news: stage {step} / done {post,topNews,verdict,notice?} / error {message}. */
@Serializable
data class BlogNewsEventDto(
    val type: String,
    val step: String? = null,
    val post: NewsPostDto? = null,
    val topNews: List<TopNewsDto> = emptyList(),
    val verdict: String? = null,
    val notice: String? = null,
    val message: String? = null,
)

/* ---------- Scout (SSE) ---------- */

/** POST /api/blog/scout — hours 1..168, topK 1..10, query ≤500;
 * enableTelegram по умолчанию выключен (MTProto), enableForum — включён.
 * Twitter opt-in: handles без @ ([A-Za-z0-9_]{1,15}, до 5), окно 3 дня,
 * ранжирование authorHype — просмотры поста vs среднее блогера. */
@Serializable
data class BlogScoutRequest(
    val hours: Int? = null,
    val topK: Int? = null,
    val query: String? = null,
    val blog: String? = null,
    val enableTelegram: Boolean? = null,
    val enableForum: Boolean? = null,
    val enableTwitter: Boolean? = null,
    val twitterHandles: List<String>? = null,
    val twitterRefresh: Boolean? = null,
    val twitterRanking: String? = null,
    val twitterWindowDays: Int? = null,
    val llm: String? = null,
)

@Serializable
data class ScoutRankedDto(
    val title: String,
    val source: String,
    val hypeScore: Double = 0.0,
    val hypeReason: String = "",
    val orchestratorScore: Double = 0.0,
    val orchestratorReason: String = "",
    val url: String? = null,
)

/** Кандидат агента до ранжирования: порядок полей как в SSE done.agents[].topics. */
@Serializable
data class ScoutAgentTopicDto(
    val title: String,
    val url: String? = null,
    val source: String = "",
)

@Serializable
data class ScoutAgentDto(
    val agent: String,
    val count: Int = 0,
    val error: String? = null,
    val topics: List<ScoutAgentTopicDto> = emptyList(),
)

/** Сырое SSE-событие scout: stage {step} / done {ranked,agents} / error {message}. */
@Serializable
data class BlogScoutEventDto(
    val type: String,
    val step: String? = null,
    val ranked: List<ScoutRankedDto> = emptyList(),
    val agents: List<ScoutAgentDto> = emptyList(),
    val message: String? = null,
)

/* ---------- Пайплайн (FSM) ---------- */

/** Элемент history FSM: переход со стадии на стадию. */
@Serializable
data class PipelineHistoryEntryDto(
    val stage: String,
    val step: String,
    val timestamp: String,
    val detail: String,
)

/**
 * GET/POST /api/blog/pipeline отдают проекцию состояния напрямую (без {ok}):
 * stage/step/expectedAction/allowed/revisionCount/history/labels[/sandbox:true].
 * sandbox:true — гостевой режим (запросы без записи на диск).
 */
@Serializable
data class BlogPipelineDto(
    val stage: String,
    val step: String,
    val expectedAction: String,
    val allowed: List<String> = emptyList(),
    val revisionCount: Int = 0,
    val history: List<PipelineHistoryEntryDto> = emptyList(),
    val labels: Map<String, String> = emptyMap(),
    val sandbox: Boolean = false,
)

// action обязателен: ApiFactory.json не кодирует дефолты, а сервер ждёт literal "transition".
@Serializable
data class BlogPipelineTransitionRequest(
    val action: String,
    val to: String,
    val from: String? = null,
    val detail: String? = null,
)

// action обязателен: ApiFactory.json не кодирует дефолты, а сервер ждёт literal "reset".
@Serializable
data class BlogPipelineResetRequest(
    val action: String,
)

/* ---------- Расписание ---------- */

@Serializable
data class BlogScheduleDto(
    val id: Long,
    val dayOfWeek: Int,
    val timeLocal: String,
    val timezone: String,
    val topic: String? = null,
    val variants: Int = 1,
    /** null = наследовать auto_publish правила блога. */
    val autoPublish: Boolean? = null,
    /** human | short | reflection; null = автоматический порядок. */
    val angle: String? = null,
    /** v2: название задачи; '' у legacy-строк. */
    val title: String = "",
    /** v2: дословные инструкции; '' у legacy-строк. */
    val instructions: String = "",
    /** v2: cloud:<id>/local:<id>; null = дефолт провайдера. */
    val model: String? = null,
    /** v2: temple-saturday|temple-sunday; server-managed, read-only. */
    val presetKey: String? = null,
    val enabled: Boolean = true,
    val createdAt: String,
    val updatedAt: String,
)

/** GET-фича-флаги расписания; старый сервер без поля → задачи v2 выключены. */
@Serializable
data class BlogScheduleFeaturesDto(
    val tasksV2: Boolean = false,
)

@Serializable
data class BlogScheduleRunDto(
    val id: Long,
    val scheduleId: Long,
    val status: String,
    val attempts: Int = 0,
    val postId: Long? = null,
    val message: String? = null,
    val startedAt: String? = null,
    val finishedAt: String? = null,
)

/** GET /api/blogs/{slug}/schedule → {ok,blog,schedules,runs,features}. */
@Serializable
data class BlogScheduleResponse(
    val ok: Boolean,
    val blog: PostBlogRefDto? = null,
    val schedules: List<BlogScheduleDto> = emptyList(),
    val runs: List<BlogScheduleRunDto> = emptyList(),
    val features: BlogScheduleFeaturesDto = BlogScheduleFeaturesDto(),
)

/** PATCH /api/blogs/{slug}/schedule/{id} → {ok,schedule}. */
@Serializable
data class BlogScheduleTaskResponse(
    val ok: Boolean = true,
    val schedule: BlogScheduleDto,
)

/** GET /api/models → allowlist имён (cloud:<id>/local:<id>) + метка дефолта. */
@Serializable
data class ModelsResponse(
    val models: List<String> = emptyList(),
    val defaultLabel: String? = null,
)

/** PUT /api/blogs/{slug}/schedule — ПОЛНАЯ замена, max 14 entries. */
@Serializable
data class BlogScheduleEntryDto(
    val dayOfWeek: Int,
    val timeLocal: String,
    val timezone: String? = null,
    val topic: String? = null,
    val variants: Int? = null,
    /** Explicit-режим: inherit | draft | publish; null = сохранить прежнее. */
    val autoPublishMode: String? = null,
    /** human | short | reflection; null/"" = auto, null = сохранить прежнее. */
    val angle: String? = null,
    val enabled: Boolean? = null,
)

@Serializable
data class PutBlogScheduleRequest(
    val entries: List<BlogScheduleEntryDto>,
)

@Serializable
data class PutBlogScheduleResponse(
    val ok: Boolean,
    val schedules: List<BlogScheduleDto> = emptyList(),
)

/* ---------- Разовые посты ---------- */

@Serializable
data class BlogOneOffDto(
    val id: Long,
    val runDate: String,
    val timeLocal: String,
    val timezone: String,
    val topic: String,
    val comment: String = "",
    val variants: Int = 1,
    val autoPublish: Boolean = true,
    /** human | short | reflection; null = автоматический порядок. */
    val angle: String? = null,
    val enabled: Boolean = true,
    val createdAt: String = "",
    val updatedAt: String = "",
)

@Serializable
data class BlogOneOffRunDto(
    val id: Long,
    val oneOffId: Long,
    val status: String,
    val attempts: Int = 0,
    val postId: Long? = null,
    val message: String? = null,
    val startedAt: String? = null,
    val finishedAt: String? = null,
)

/** GET /api/blogs/{slug}/one-off-posts → {ok,blog,oneOffs,runs}. */
@Serializable
data class BlogOneOffResponse(
    val ok: Boolean = true,
    val blog: PostBlogRefDto? = null,
    val oneOffs: List<BlogOneOffDto> = emptyList(),
    val runs: List<BlogOneOffRunDto> = emptyList(),
)

@Serializable
data class BlogOneOffCreateRequest(
    val runDate: String,
    val timeLocal: String,
    val timezone: String? = null,
    val topic: String,
    val comment: String? = null,
    val variants: Int? = null,
    val autoPublish: Boolean? = null,
    val angle: String? = null,
)

@Serializable
data class BlogOneOffCreateResponse(
    val ok: Boolean = false,
    val oneOff: BlogOneOffDto,
)
