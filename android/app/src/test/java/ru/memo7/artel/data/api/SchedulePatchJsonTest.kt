package ru.memo7.artel.data.api

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SchedulePatchJsonTest {

    // Тот же режим, что ArtelRepository.patchJson: explicit null доезжает до сервера.
    private val patchJson = Json { explicitNulls = true; encodeDefaults = true }

    private fun task(
        title: String = "",
        instructions: String = "",
        model: String? = null,
        presetKey: String? = null,
        dayOfWeek: Int = 6,
        timeLocal: String = "10:00",
        timezone: String = "Europe/Moscow",
        topic: String? = null,
        variants: Int = 1,
        autoPublish: Boolean? = null,
        angle: String? = null,
        enabled: Boolean = true,
    ) = BlogScheduleDto(
        id = 7,
        dayOfWeek = dayOfWeek,
        timeLocal = timeLocal,
        timezone = timezone,
        topic = topic,
        variants = variants,
        autoPublish = autoPublish,
        angle = angle,
        title = title,
        instructions = instructions,
        model = model,
        presetKey = presetKey,
        enabled = enabled,
        createdAt = "2026-12-01 00:00:00",
        updatedAt = "2026-12-01 00:00:00",
    )

    private fun draft(
        original: BlogScheduleDto,
        title: String = original.title,
        instructions: String = original.instructions,
        model: String? = original.model,
        dayOfWeek: Int = original.dayOfWeek,
        timeLocal: String = original.timeLocal,
        timezone: String = original.timezone,
        variants: Int = original.variants,
        enabled: Boolean = original.enabled,
        autoPublishMode: String = autoPublishModeOf(original.autoPublish),
    ) = ScheduleTaskDraft(
        title = title,
        instructions = instructions,
        model = model,
        dayOfWeek = dayOfWeek,
        timeLocal = timeLocal,
        timezone = timezone,
        variants = variants,
        enabled = enabled,
        autoPublishMode = autoPublishMode,
    )

    private fun encode(body: JsonObject): String =
        patchJson.encodeToString(JsonObject.serializer(), body)

    @Test
    fun `изменён только title — в теле только title`() {
        val original = task(title = "Старое")
        val body = scheduleTaskPatchJson(original, draft(original, title = "Новое"))

        assertEquals(setOf("title"), body.keys)
        assertEquals(JsonPrimitive("Новое"), body["title"])
    }

    @Test
    fun `очистка instructions уходит explicit null`() {
        val original = task(instructions = "длинный текст")
        val body = scheduleTaskPatchJson(original, draft(original, instructions = ""))

        assertTrue(body["instructions"] is JsonNull)
        assertEquals(setOf("instructions"), body.keys)
        assertTrue(encode(body).contains("\"instructions\":null"))
    }

    @Test
    fun `сброс model уходит explicit null`() {
        val original = task(model = "cloud:deepseek")
        val body = scheduleTaskPatchJson(original, draft(original, model = null))

        assertTrue(body["model"] is JsonNull)
        assertTrue(encode(body).contains("\"model\":null"))
    }

    @Test
    fun `autoPublish inherit уходит explicit null, draft и publish — boolean`() {
        val inherited = task(autoPublish = true)
        val inheritBody = scheduleTaskPatchJson(inherited, draft(inherited, autoPublishMode = "inherit"))
        assertTrue(inheritBody["autoPublish"] is JsonNull)
        assertTrue(encode(inheritBody).contains("\"autoPublish\":null"))

        val inheritedByDefault = task(autoPublish = null)
        val publishBody = scheduleTaskPatchJson(
            inheritedByDefault,
            draft(inheritedByDefault, autoPublishMode = "publish"),
        )
        assertEquals(JsonPrimitive(true), publishBody["autoPublish"])

        val draftBody = scheduleTaskPatchJson(
            inheritedByDefault,
            draft(inheritedByDefault, autoPublishMode = "draft"),
        )
        assertEquals(JsonPrimitive(false), draftBody["autoPublish"])
    }

    @Test
    fun `неизменённый autoPublish не попадает в тело`() {
        val inherited = task(autoPublish = null)
        assertTrue(scheduleTaskPatchJson(inherited, draft(inherited)).isEmpty())

        val published = task(autoPublish = true)
        assertTrue(scheduleTaskPatchJson(published, draft(published)).isEmpty())
    }

    @Test
    fun `presetKey angle topic и autoPublishMode не отправляются никогда`() {
        val original = task(
            title = "Старое",
            instructions = "Старые",
            model = "cloud:old",
            presetKey = "temple-sunday",
            autoPublish = false,
            angle = "short",
            topic = "старая тема",
        )
        val changed = draft(original).copy(
            title = "Новое",
            instructions = "",
            model = null,
            autoPublishMode = "inherit",
        )

        val body = scheduleTaskPatchJson(original, changed)
        val encoded = encode(body)

        assertFalse(body.containsKey("presetKey"))
        assertFalse(body.containsKey("angle"))
        assertFalse(body.containsKey("topic"))
        assertFalse(body.containsKey("autoPublishMode"))
        assertFalse(encoded.contains("presetKey"))
        assertFalse(encoded.contains("temple-sunday"))
    }

    @Test
    fun `день время timezone variants enabled уходят только при изменении`() {
        val original = task(dayOfWeek = 6, timeLocal = "10:00", timezone = "Europe/Moscow", variants = 1, enabled = true)
        val changed = draft(
            original,
            dayOfWeek = 0,
            timeLocal = "09:30",
            timezone = "Asia/Tokyo",
            variants = 3,
            enabled = false,
        )

        val body = scheduleTaskPatchJson(original, changed)

        assertEquals(setOf("dayOfWeek", "timeLocal", "timezone", "variants", "enabled"), body.keys)
        assertEquals(JsonPrimitive(0), body["dayOfWeek"])
        assertEquals(JsonPrimitive("09:30"), body["timeLocal"])
        assertEquals(JsonPrimitive("Asia/Tokyo"), body["timezone"])
        assertEquals(JsonPrimitive(3), body["variants"])
        assertEquals(JsonPrimitive(false), body["enabled"])
    }

    @Test
    fun `неизменённые поля дают пустое тело`() {
        val original = task(
            title = "Задача",
            instructions = "Инструкции",
            model = "local:qwen",
            presetKey = "temple-saturday",
            autoPublish = false,
        )

        assertTrue(scheduleTaskPatchJson(original, draft(original)).isEmpty())
    }

    @Test
    fun `title тримится перед сравнением и отправкой`() {
        val original = task(title = "Задача")
        val changed = draft(original, title = "  Задача  ")

        assertTrue(scheduleTaskPatchJson(original, changed).isEmpty())

        val renamed = draft(original, title = "  Новая задача  ")
        assertEquals(JsonPrimitive("Новая задача"), scheduleTaskPatchJson(original, renamed)["title"])
    }
}
