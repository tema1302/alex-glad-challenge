package ru.memo7.artel.data

import androidx.datastore.core.DataStore
import androidx.datastore.core.handlers.ReplaceFileCorruptionHandler
import androidx.datastore.preferences.core.MutablePreferences
import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.emptyPreferences
import androidx.datastore.preferences.core.stringPreferencesKey
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.map
import java.io.File
import java.io.IOException

/** Visual theme preference. */
enum class ThemeMode { SYSTEM, DARK, LIGHT }

/** Server connection entered by the user. Never bundled with the app. */
data class Credentials(
    val baseUrl: String,
    val token: String,
) {
    /** Normalized origin with scheme and trailing slash, ready for Retrofit. */
    fun toRetrofitBaseUrl(): String = normalizeBaseUrl(baseUrl)
}

/** Single URL-normalization rules for both Retrofit clients (token and login). */
fun normalizeBaseUrl(baseUrl: String): String {
    var url = baseUrl.trim().trimEnd('/')
    if (!url.startsWith("http://") && !url.startsWith("https://")) {
        // B9: по умолчанию только https; http — лишь для локальной разработки.
        val host = url.substringBefore('/').substringBefore(':').lowercase()
        val local = host == "localhost" || host == "127.0.0.1" ||
            host == "10.0.2.2" || host == "::1" || host.endsWith(".local")
        url = (if (local) "http://" else "https://") + url
    }
    return "$url/"
}

/** B9: http допустим только для локального dev-сервера. */
fun isCleartextAllowedFor(baseUrl: String): Boolean {
    val trimmed = baseUrl.trim()
    if (!trimmed.startsWith("http://")) return true
    val host = trimmed.removePrefix("http://").substringBefore('/').substringBefore(':').lowercase()
    return host == "localhost" || host == "127.0.0.1" ||
        host == "10.0.2.2" || host == "::1" || host.endsWith(".local")
}

data class AppSettings(
    val credentials: Credentials?,
    val theme: ThemeMode,
    /** true — токен стёрт серверным 401 (не ручным logout): показать «сессия истекла». */
    val sessionExpired: Boolean = false,
)

/**
 * DataStore-backed storage for server URL, bearer token and theme choice.
 */
class CredentialsStore(
    file: File,
    private val tokenCipher: TokenCipher = KeystoreTokenCipher(),
) {

    private val dataStore: DataStore<Preferences> =
        PreferenceDataStoreFactory.create(
            // B14: повреждённый файл настроек — это «нет настроек», а не краш на старте.
            corruptionHandler = ReplaceFileCorruptionHandler { emptyPreferences() },
            produceFile = { file },
        )

    // I/O-ошибка чтения (диск, права) тоже не должна ронять приложение.
    private val safeData: Flow<Preferences> = dataStore.data.catch { e ->
        if (e is IOException) emit(emptyPreferences()) else throw e
    }

    /** Запись best-effort: сбой диска не должен убивать текущий экран. */
    private suspend fun editSafely(block: (MutablePreferences) -> Unit) {
        runCatching { dataStore.edit(block) }
    }

    private object Keys {
        val serverUrl = stringPreferencesKey("server_url")
        val token = stringPreferencesKey("token")
        val theme = stringPreferencesKey("theme")
        val lastServerUrl = stringPreferencesKey("last_server_url")
        val sessionExpired = booleanPreferencesKey("session_expired")
    }

    val settings: Flow<AppSettings> = safeData.map { prefs ->
        val url = prefs[Keys.serverUrl]
        val token = prefs[Keys.token]?.let(tokenCipher::decrypt)
        AppSettings(
            credentials = if (url.isNullOrBlank() || token.isNullOrBlank()) null else Credentials(url, token),
            theme = prefs[Keys.theme]?.let { stored ->
                ThemeMode.entries.firstOrNull { it.name == stored }
            } ?: ThemeMode.SYSTEM,
            sessionExpired = prefs[Keys.sessionExpired] == true,
        )
    }

    /** Last URL that successfully connected — remembered even after logout. */
    val lastServerUrl: Flow<String?> = safeData.map { prefs -> prefs[Keys.lastServerUrl] }

    suspend fun saveCredentials(credentials: Credentials) {
        editSafely { prefs ->
            prefs[Keys.serverUrl] = credentials.baseUrl.trim()
            prefs[Keys.token] = tokenCipher.encrypt(credentials.token.trim())
            prefs[Keys.lastServerUrl] = credentials.baseUrl.trim()
            prefs[Keys.sessionExpired] = false
        }
    }

    suspend fun clearCredentials() {
        editSafely { prefs ->
            prefs.remove(Keys.serverUrl)
            prefs.remove(Keys.token)
            // Ручной logout — не «сессия истекла».
            prefs[Keys.sessionExpired] = false
        }
    }

    /** Истёкшая сессия: удаляем только токен, адрес сервера остаётся подставленным. */
    suspend fun clearToken() {
        editSafely { prefs ->
            prefs.remove(Keys.token)
            prefs[Keys.sessionExpired] = true
        }
    }

    /**
     * Удаляет токен, только если он всё ещё тот, с которым упал запрос.
     * Поздний 401 от старого in-flight запроса не должен стирать свежую сессию.
     */
    suspend fun clearTokenIf(token: String) {
        editSafely { prefs ->
            if (prefs[Keys.token]?.let(tokenCipher::decrypt) == token) {
                prefs.remove(Keys.token)
                prefs[Keys.sessionExpired] = true
            }
        }
    }

    suspend fun setTheme(mode: ThemeMode) {
        editSafely { prefs -> prefs[Keys.theme] = mode.name }
    }
}
