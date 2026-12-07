package ru.memo7.artel.data

import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

/**
 * B16: async/credential-слой на JVM. Keystore в plain-JUnit недоступен, поэтому
 * шифр подменяется детерминированным FakeCipher; проверяем контракт хранилища:
 * roundtrip, отсутствие plaintext-токена в файле, clearTokenIf по значению.
 */
class CredentialsStoreTest {

    @get:Rule
    val tmp = TemporaryFolder()

    private class FakeCipher : TokenCipher {
        override fun encrypt(plain: String): String = "v1:enc($plain)"

        override fun decrypt(stored: String): String? =
            stored.removePrefix("v1:enc(").removeSuffix(")").takeIf { stored.startsWith("v1:enc(") }
    }

    private fun store(file: File) = CredentialsStore(file, FakeCipher())

    @Test
    fun `saveCredentials roundtrips and stores no plaintext token`() = runTest {
        val file = tmp.newFile("artel_settings.preferences_pb")
        val store = store(file)

        store.saveCredentials(Credentials("https://artel.example.com", "secret-token-123"))

        assertEquals("secret-token-123", store.settings.first().credentials?.token)
        val raw = file.readBytes().toString(Charsets.ISO_8859_1)
        assertFalse("токен не должен лежать открытым текстом", raw.contains("secret-token-123"))
        assertTrue(raw.contains("v1:enc("))
    }

    @Test
    fun `clearTokenIf ignores late 401 for an old token`() = runTest {
        val store = store(tmp.newFile("artel_settings.preferences_pb"))
        store.saveCredentials(Credentials("https://artel.example.com", "new-token"))

        store.clearTokenIf("old-token")
        assertEquals("new-token", store.settings.first().credentials?.token)

        store.clearTokenIf("new-token")
        assertNull(store.settings.first().credentials?.token)
        assertTrue(store.settings.first().sessionExpired)
    }
}
