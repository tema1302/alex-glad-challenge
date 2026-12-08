// Частичное тело PATCH /api/blogs/{slug}/schedule/{id}: отправляем только
// изменённые ключи, иначе неизменные поля перезапишутся. Tri-state сервера:
// absent → без изменений, null → очистить. ApiFactory.json с explicitNulls=false
// не умеет отправлять null, поэтому очистка кладётся явным JsonNull, а
// репозиторий кодирует тело через patchJson (explicitNulls=true).
// presetKey server-managed (не отправляется); angle PATCH-схема не принимает —
// он остаётся в legacy-редакторе (PUT). autoPublishMode в PATCH не входит:
// сервер знает только autoPublish: null|false|true.
package ru.memo7.artel.data.api

import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** Поля формы задачи v2; autoPublishMode = inherit | draft | publish. */
internal data class ScheduleTaskDraft(
    val title: String,
    val instructions: String,
    val model: String?,
    val dayOfWeek: Int,
    val timeLocal: String,
    val timezone: String,
    val variants: Int,
    val enabled: Boolean,
    val autoPublishMode: String,
)

/** null = наследовать правило блога. */
internal fun autoPublishModeOf(value: Boolean?): String = when (value) {
    null -> "inherit"
    false -> "draft"
    true -> "publish"
}

/** Неизвестный режим трактуем как inherit: сервер тогда сбрасывает в правило блога. */
internal fun autoPublishFromMode(mode: String): Boolean? = when (mode) {
    "publish" -> true
    "draft" -> false
    else -> null
}

internal fun scheduleTaskPatchJson(
    original: BlogScheduleDto,
    draft: ScheduleTaskDraft,
): JsonObject = buildJsonObject {
    val title = draft.title.trim()
    if (title != original.title) put("title", title)
    if (draft.instructions != original.instructions) {
        if (draft.instructions.isEmpty()) put("instructions", JsonNull) else put("instructions", draft.instructions)
    }
    if (draft.model != original.model) {
        if (draft.model == null) put("model", JsonNull) else put("model", draft.model)
    }
    if (draft.dayOfWeek != original.dayOfWeek) put("dayOfWeek", draft.dayOfWeek)
    val timeLocal = draft.timeLocal.trim()
    if (timeLocal != original.timeLocal) put("timeLocal", timeLocal)
    val timezone = draft.timezone.trim()
    if (timezone != original.timezone) put("timezone", timezone)
    if (draft.variants != original.variants) put("variants", draft.variants)
    if (draft.enabled != original.enabled) put("enabled", draft.enabled)
    if (draft.autoPublishMode != autoPublishModeOf(original.autoPublish)) {
        val value = autoPublishFromMode(draft.autoPublishMode)
        if (value == null) put("autoPublish", JsonNull) else put("autoPublish", value)
    }
}
