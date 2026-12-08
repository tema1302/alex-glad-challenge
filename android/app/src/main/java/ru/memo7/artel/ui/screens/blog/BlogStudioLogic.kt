// Чистая логика blog-экранов: slug, готовность к news, сводка хаба.
// Вынесено из Compose, чтобы покрыть JUnit-тестами без Android runtime.
package ru.memo7.artel.ui.screens.blog

import ru.memo7.artel.data.api.BlogDto
import ru.memo7.artel.data.api.BlogScheduleDto

/** Число редактируемых блог-агентов (синхронно с core blogAgentPrompts.ts). */
internal const val BLOG_AGENT_COUNT = 7

private val TRANSLIT = mapOf(
    'а' to "a", 'б' to "b", 'в' to "v", 'г' to "g", 'д' to "d", 'е' to "e", 'ё' to "e",
    'ж' to "zh", 'з' to "z", 'и' to "i", 'й' to "y", 'к' to "k", 'л' to "l", 'м' to "m",
    'н' to "n", 'о' to "o", 'п' to "p", 'р' to "r", 'с' to "s", 'т' to "t", 'у' to "u",
    'ф' to "f", 'х' to "h", 'ц' to "ts", 'ч' to "ch", 'ш' to "sh", 'щ' to "sch",
    'ъ' to "", 'ы' to "y", 'ь' to "", 'э' to "e", 'ю' to "yu", 'я' to "ya",
)

internal fun slugifyRu(value: String): String =
    value.lowercase()
        .flatMap { ch -> TRANSLIT[ch]?.map { it } ?: listOf(ch) }
        .joinToString("")
        .replace(Regex("[^a-z0-9]+"), "-")
        .trim('-')
        .take(64)

internal fun newsReady(hasProfile: Boolean, sourcesCount: Int): Boolean =
    hasProfile && sourcesCount > 0

internal data class BlogHubSummary(
    val total: Int,
    val ready: Int,
    val attention: Int,
)

internal fun blogHubSummary(blogs: List<BlogDto>): BlogHubSummary {
    val active = blogs.filter { it.status != "archived" }
    val ready = active.count { newsReady(it.hasProfile, it.sourcesCount) }
    return BlogHubSummary(total = active.size, ready = ready, attention = active.size - ready)
}

internal fun readinessHint(blog: BlogDto): String = when {
    !blog.hasProfile && blog.sourcesCount == 0 -> "Нет профиля и RSS"
    !blog.hasProfile -> "Нет профиля голоса"
    blog.sourcesCount == 0 -> "Нет RSS-источников"
    else -> "Готов к news"
}

/* ---------- Статусы расписания и углы (чистая логика для JVM-тестов) ---------- */

internal enum class RunTone { OK, ERR, WARN, DIM }

internal data class RunStatusMeta(val label: String, val tone: RunTone)

private val RUN_STATUS_META = mapOf(
    "success" to RunStatusMeta("готово", RunTone.OK),
    "error" to RunStatusMeta("ошибка", RunTone.ERR),
    "running" to RunStatusMeta("выполняется", RunTone.DIM),
    "missed" to RunStatusMeta("пропущен", RunTone.WARN),
)

/** Неизвестный статус не ломает историю: показываем код нейтрально. */
internal fun runStatusMeta(status: String): RunStatusMeta =
    RUN_STATUS_META[status] ?: RunStatusMeta(status, RunTone.DIM)

internal data class AngleOption(val id: String?, val label: String)

internal val BLOG_ANGLE_OPTIONS = listOf(
    AngleOption(null, "как обычно"),
    AngleOption("human", "тёплый человеческий"),
    AngleOption("short", "короткий факт"),
    AngleOption("reflection", "размышление"),
)

internal fun angleLabel(id: String?): String =
    BLOG_ANGLE_OPTIONS.firstOrNull { it.id == id }?.label ?: (id ?: "как обычно")

private val DAY_LABELS = listOf("Вс", "Пн", "Вт", "Ср", "Чт", "Пт", "Сб")

internal fun scheduleSlotLabel(dayOfWeek: Int, timeLocal: String): String {
    val day = DAY_LABELS.getOrNull(dayOfWeek) ?: "?"
    return "$day $timeLocal"
}

/* ---------- Задачи v2: подписи и защита legacy-редактора ---------- */

/** title → topic → «Без названия» (legacy-слоты не имеют title). */
internal fun scheduleTaskTitle(title: String, topic: String?): String = when {
    title.isNotBlank() -> title.trim()
    !topic.isNullOrBlank() -> topic.trim()
    else -> "Без названия"
}

/** У задачи есть v2-содержимое: PUT при смене слота стёр бы его. */
internal fun scheduleTaskHasV2Content(task: BlogScheduleDto): Boolean =
    task.presetKey != null || task.title.isNotEmpty() || task.instructions.isNotEmpty() || task.model != null

/** Известные пресеты; неизвестный ключ не показываем (сервер добавит — обновим UI). */
internal fun presetBadgeLabel(presetKey: String?): String? = when (presetKey) {
    "temple-saturday" -> "храмовый пресет · суббота"
    "temple-sunday" -> "храмовый пресет · воскресенье"
    else -> null
}

internal val BLOG_AUTO_PUBLISH_OPTIONS = listOf(
    "inherit" to "как у блога",
    "draft" to "только черновик",
    "publish" to "публиковать",
)

internal fun autoPublishLabel(mode: String): String =
    BLOG_AUTO_PUBLISH_OPTIONS.firstOrNull { it.first == mode }?.second ?: "как у блога"
