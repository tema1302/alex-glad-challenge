package ru.memo7.artel.data

import org.junit.Assert.assertEquals
import org.junit.Test

class SessionResolutionTest {

    private val credentials = Credentials("http://localhost:3000", "token")

    @Test
    fun `credentials win over stale expired flag`() {
        assertEquals(Session.Connected(credentials), resolveSession(credentials, expired = true))
        assertEquals(Session.Connected(credentials), resolveSession(credentials, expired = false))
    }

    @Test
    fun `expired flag explains empty credentials`() {
        assertEquals(Session.Expired, resolveSession(null, expired = true))
        assertEquals(Session.Disconnected, resolveSession(null, expired = false))
    }
}
