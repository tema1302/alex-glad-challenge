package ru.memo7.artel.ui.screens.notifications

import ru.memo7.artel.ui.Routes

/** Куда ведёт href уведомления: маршрут приложения, внешний URL или ничего. */
sealed interface NotificationTarget {
    data class InApp(val route: String) : NotificationTarget
    data class External(val url: String) : NotificationTarget
}

// Сервер кладёт в href относительные пути (/telegram/history, /blog, /todos).
// До этого экран открывал только http(s), поэтому тап «ничего не делал».
// Порядок не важен: пути не пересекаются по границе сегмента.
private val IN_APP_PREFIXES: List<Pair<String, String>> = listOf(
    "/dashboard" to Routes.DASHBOARD,
    "/projects" to Routes.PROJECTS,
    "/automation" to Routes.AUTOMATION,
    "/calendar" to Routes.CALENDAR,
    "/assistant" to Routes.ASSISTANT,
    "/notifications" to Routes.NOTIFICATIONS,
    "/support" to Routes.SUPPORT,
    "/settings" to Routes.SETTINGS,
    "/gamification" to Routes.GAMIFICATION,
    "/todos" to Routes.TODOS,
    "/course" to Routes.COURSE,
    "/chat" to Routes.CHAT,
    "/rag" to Routes.RAG,
    "/telegram" to Routes.TG,
    "/blog" to Routes.BLOG,
    "/mcp" to Routes.MCP,
    "/sys" to Routes.SYS,
    "/integrations" to Routes.INTEGRATIONS,
    "/joker" to Routes.JOKER,
    "/antonov" to Routes.ANTONOV,
)

/** Разбирает href уведомления; неизвестные/битые значения → null (read не ставим). */
fun notificationTarget(href: String?): NotificationTarget? {
    val raw = href?.trim().orEmpty()
    if (raw.isEmpty()) return null
    if (raw.startsWith("http://") || raw.startsWith("https://")) {
        return NotificationTarget.External(raw)
    }
    if (!raw.startsWith("/") || raw.startsWith("//")) return null
    val path = raw.substringBefore('#').substringBefore('?').trimEnd('/').lowercase()
    if (path.isEmpty()) return null
    val route = IN_APP_PREFIXES.firstOrNull { (prefix, _) ->
        path == prefix || path.startsWith("$prefix/")
    }?.second ?: return null
    return NotificationTarget.InApp(route)
}
