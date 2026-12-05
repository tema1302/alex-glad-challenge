// Plain JVM unit-тесты тел запросов с обязательным action/reset: ApiFactory.json
// не кодирует дефолты (encodeDefaults=false), поэтому эти поля объявлены без
// дефолта и обязаны попадать в JSON. Порядок ключей не проверяем.
package ru.memo7.artel.data.api

import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test
import ru.memo7.artel.core.network.ApiFactory

class ActionRequestJsonTest {

    private val json = ApiFactory.json

    private inline fun <reified T> encode(value: T): JsonObject =
        json.parseToJsonElement(json.encodeToString(value)).jsonObject

    @Test
    fun `automation run отправляет action run и blogId`() {
        val body = encode(AutomationRunRequest(action = "run", blogId = 7L))

        assertEquals("run", body.getValue("action").jsonPrimitive.content)
        assertEquals(7L, body.getValue("blogId").jsonPrimitive.long)
    }

    @Test
    fun `automation configure отправляет action configure и все поля`() {
        val body = encode(
            AutomationConfigureRequest(
                action = "configure",
                blogId = 7L,
                enabled = true,
                intervalMinutes = 60,
                autoPublish = false,
            ),
        )

        assertEquals("configure", body.getValue("action").jsonPrimitive.content)
        assertEquals(7L, body.getValue("blogId").jsonPrimitive.long)
        assertEquals(true, body.getValue("enabled").jsonPrimitive.boolean)
        assertEquals(60, body.getValue("intervalMinutes").jsonPrimitive.int)
        assertEquals(false, body.getValue("autoPublish").jsonPrimitive.boolean)
    }

    @Test
    fun `pipeline transition отправляет action transition и to без null detail`() {
        val body = encode(BlogPipelineTransitionRequest(action = "transition", to = "planning"))

        assertEquals("transition", body.getValue("action").jsonPrimitive.content)
        assertEquals("planning", body.getValue("to").jsonPrimitive.content)
        assertFalse("null detail не должен уходить в JSON", body.containsKey("detail"))
        assertFalse("null from не должен уходить в JSON", body.containsKey("from"))
    }

    @Test
    fun `pipeline reset отправляет ровно action reset`() {
        val body = encode(BlogPipelineResetRequest(action = "reset"))

        assertEquals(JsonObject(mapOf("action" to JsonPrimitive("reset"))), body)
    }

    @Test
    fun `chat и joker reset отправляют ровно reset true`() {
        val expected = JsonObject(mapOf("reset" to JsonPrimitive(true)))

        assertEquals(expected, encode(ChatResetRequest(reset = true)))
        assertEquals(expected, encode(JokerResetRequest(reset = true)))
    }
}
