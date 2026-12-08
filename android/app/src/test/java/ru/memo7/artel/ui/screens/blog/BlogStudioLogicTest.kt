package ru.memo7.artel.ui.screens.blog

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import ru.memo7.artel.data.api.BlogDto
import ru.memo7.artel.data.api.BlogScheduleDto
import ru.memo7.artel.data.api.autoPublishFromMode
import ru.memo7.artel.data.api.autoPublishModeOf

class BlogStudioLogicTest {

    private fun blog(
        id: Long,
        slug: String,
        hasProfile: Boolean,
        sources: Int,
        status: String = "active",
    ) = BlogDto(
        id = id,
        slug = slug,
        name = slug,
        hasProfile = hasProfile,
        sourcesCount = sources,
        status = status,
    )

    @Test
    fun `slugifyRu транслитерирует и чистит`() {
        assertEquals("nevskiy-hram-na-dovatortsev", slugifyRu("Невский храм на Доваторцев"))
        assertEquals("privet-mir", slugifyRu("  Привет, мир!  "))
        assertEquals("", slugifyRu("!!!"))
    }

    @Test
    fun `newsReady требует профиль и источники`() {
        assertTrue(newsReady(true, 1))
        assertFalse(newsReady(true, 0))
        assertFalse(newsReady(false, 3))
        assertFalse(newsReady(false, 0))
    }

    @Test
    fun `hub summary игнорирует архив`() {
        val summary = blogHubSummary(
            listOf(
                blog(1, "ready", hasProfile = true, sources = 2),
                blog(2, "half", hasProfile = true, sources = 0),
                blog(3, "archived", hasProfile = true, sources = 2, status = "archived"),
            ),
        )
        assertEquals(2, summary.total)
        assertEquals(1, summary.ready)
        assertEquals(1, summary.attention)
    }

    @Test
    fun `readinessHint объясняет чего не хватает`() {
        assertEquals("Нет профиля и RSS", readinessHint(blog(1, "a", false, 0)))
        assertEquals("Нет профиля голоса", readinessHint(blog(2, "b", false, 2)))
        assertEquals("Нет RSS-источников", readinessHint(blog(3, "c", true, 0)))
        assertEquals("Готов к news", readinessHint(blog(4, "d", true, 1)))
    }

    @Test
    fun `runStatusMeta переводит серверные статусы и не падает на unknown`() {
        assertEquals(RunStatusMeta("готово", RunTone.OK), runStatusMeta("success"))
        assertEquals(RunStatusMeta("ошибка", RunTone.ERR), runStatusMeta("error"))
        assertEquals(RunStatusMeta("выполняется", RunTone.DIM), runStatusMeta("running"))
        assertEquals(RunStatusMeta("пропущен", RunTone.WARN), runStatusMeta("missed"))
        assertEquals(RunStatusMeta("paused", RunTone.DIM), runStatusMeta("paused"))
    }

    @Test
    fun `angleLabel и scheduleSlotLabel человекочитаемы`() {
        assertEquals("как обычно", angleLabel(null))
        assertEquals("короткий факт", angleLabel("short"))
        assertEquals("размышление", angleLabel("reflection"))
        assertEquals("неизвестный", angleLabel("неизвестный"))
        assertEquals("Сб 10:00", scheduleSlotLabel(6, "10:00"))
        assertEquals("? 10:00", scheduleSlotLabel(99, "10:00"))
    }

    @Test
    fun `scheduleTaskTitle падает в topic, затем в Без названия`() {
        assertEquals("Утреннее слово", scheduleTaskTitle(" Утреннее слово ", "тема"))
        assertEquals("тема", scheduleTaskTitle("", " тема "))
        assertEquals("Без названия", scheduleTaskTitle("   ", null))
    }

    @Test
    fun `autoPublish mode round-trip inherit draft publish`() {
        assertEquals("inherit", autoPublishModeOf(null))
        assertEquals("draft", autoPublishModeOf(false))
        assertEquals("publish", autoPublishModeOf(true))

        assertNull(autoPublishFromMode("inherit"))
        assertEquals(false, autoPublishFromMode("draft"))
        assertEquals(true, autoPublishFromMode("publish"))
        assertEquals("inherit", autoPublishModeOf(autoPublishFromMode("inherit")))
        assertEquals("draft", autoPublishModeOf(autoPublishFromMode("draft")))
        assertEquals("publish", autoPublishModeOf(autoPublishFromMode("publish")))
    }

    @Test
    fun `presetBadgeLabel знает храмовые пресеты и игнорирует неизвестные`() {
        assertEquals("храмовый пресет · суббота", presetBadgeLabel("temple-saturday"))
        assertEquals("храмовый пресет · воскресенье", presetBadgeLabel("temple-sunday"))
        assertNull(presetBadgeLabel(null))
        assertNull(presetBadgeLabel("temple-future"))
    }

    @Test
    fun `scheduleTaskHasV2Content защищает только задачи с v2-полями`() {
        assertFalse(scheduleTaskHasV2Content(scheduleTask()))
        assertTrue(scheduleTaskHasV2Content(scheduleTask(title = "Название")))
        assertTrue(scheduleTaskHasV2Content(scheduleTask(instructions = "Инструкции")))
        assertTrue(scheduleTaskHasV2Content(scheduleTask(presetKey = "temple-saturday")))
        assertTrue(scheduleTaskHasV2Content(scheduleTask(model = "cloud:x")))
    }

    @Test
    fun `autoPublishLabel человекочитаем, неизвестный режим — как у блога`() {
        assertEquals("как у блога", autoPublishLabel("inherit"))
        assertEquals("только черновик", autoPublishLabel("draft"))
        assertEquals("публиковать", autoPublishLabel("publish"))
        assertEquals("как у блога", autoPublishLabel("unknown"))
    }

    private fun scheduleTask(
        title: String = "",
        instructions: String = "",
        model: String? = null,
        presetKey: String? = null,
    ) = BlogScheduleDto(
        id = 1,
        dayOfWeek = 6,
        timeLocal = "10:00",
        timezone = "Europe/Moscow",
        title = title,
        instructions = instructions,
        model = model,
        presetKey = presetKey,
        createdAt = "2026-12-01 00:00:00",
        updatedAt = "2026-12-01 00:00:00",
    )
}
