package ru.memo7.artel.data

import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.map

/** Application-level session state derived from stored credentials. */
sealed interface Session {
    data object Loading : Session
    data object Disconnected : Session

    /** Токен стёрт серверным 401 — экран входа должен объяснить, почему. */
    data object Expired : Session
    data class Connected(val credentials: Credentials) : Session
}

/** Чистое правило состояния: credentials важнее флага (после повторного входа — Connected). */
internal fun resolveSession(credentials: Credentials?, expired: Boolean): Session = when {
    credentials != null -> Session.Connected(credentials)
    expired -> Session.Expired
    else -> Session.Disconnected
}

/**
 * Single source of truth for "is the app connected to a server".
 */
class SessionManager(private val store: CredentialsStore) {

    val session: Flow<Session> = store.settings.map { settings ->
        resolveSession(settings.credentials, settings.sessionExpired)
    }
}
