package ru.memo7.artel.ui.screens.notifications

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import ru.memo7.artel.ui.Routes

class NotificationLinksTest {

    @Test
    fun `relative server paths map to in-app routes`() {
        assertEquals(NotificationTarget.InApp(Routes.TG), notificationTarget("/telegram/history"))
        assertEquals(NotificationTarget.InApp(Routes.BLOG), notificationTarget("/blog"))
        assertEquals(NotificationTarget.InApp(Routes.BLOG), notificationTarget("/blog/posts?x=1"))
        assertEquals(NotificationTarget.InApp(Routes.TODOS), notificationTarget("/todos"))
        assertEquals(NotificationTarget.InApp(Routes.PROJECTS), notificationTarget("/projects/12"))
        assertEquals(NotificationTarget.InApp(Routes.RAG), notificationTarget("/rag/chat/abc#top"))
        assertEquals(NotificationTarget.InApp(Routes.CHAT), notificationTarget("/chat/s-1"))
    }

    @Test
    fun `http links stay external`() {
        assertEquals(
            NotificationTarget.External("https://example.com/x"),
            notificationTarget("https://example.com/x"),
        )
        assertEquals(
            NotificationTarget.External("http://127.0.0.1:3000/todos"),
            notificationTarget("http://127.0.0.1:3000/todos"),
        )
    }

    @Test
    fun `unknown or unsafe hrefs are ignored`() {
        assertNull(notificationTarget(null))
        assertNull(notificationTarget("   "))
        assertNull(notificationTarget("javascript:alert(1)"))
        assertNull(notificationTarget("//evil.example/path"))
        assertNull(notificationTarget("/unknown/section"))
        assertNull(notificationTarget("telegram/history"))
    }
}
