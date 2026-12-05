// JSON-контракт POST /api/blog/scout: Twitter-поля уходят только когда заданы.
// Schema: web/lib/shared/forms.ts scoutOptsSchema.
package ru.memo7.artel.data.api

import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test
import ru.memo7.artel.core.network.ApiFactory

class ScoutRequestJsonTest {

    @Test
    fun `twitter-поля сериализуются в json`() {
        val body = ApiFactory.json.encodeToString(
            BlogScoutRequest.serializer(),
            BlogScoutRequest(
                enableTwitter = true,
                twitterHandles = listOf("markrstats"),
                twitterRefresh = true,
                twitterRanking = "authorHype",
                twitterWindowDays = 3,
            ),
        )
        val json = ApiFactory.json.parseToJsonElement(body).jsonObject

        assertEquals(true, json.getValue("enableTwitter").jsonPrimitive.boolean)
        assertEquals(
            listOf("markrstats"),
            json.getValue("twitterHandles").jsonArray.map { it.jsonPrimitive.content },
        )
        assertEquals(true, json.getValue("twitterRefresh").jsonPrimitive.boolean)
        assertEquals("authorHype", json.getValue("twitterRanking").jsonPrimitive.content)
        assertEquals(3, json.getValue("twitterWindowDays").jsonPrimitive.int)
    }

    @Test
    fun `null twitter-поля не уходят в json`() {
        val body = ApiFactory.json.encodeToString(
            BlogScoutRequest.serializer(),
            BlogScoutRequest(enableTelegram = false),
        )
        val json = ApiFactory.json.parseToJsonElement(body).jsonObject

        assertEquals(false, json.getValue("enableTelegram").jsonPrimitive.boolean)
        assertFalse(json.containsKey("enableTwitter"))
        assertFalse(json.containsKey("twitterHandles"))
        assertFalse(json.containsKey("twitterRefresh"))
        assertFalse(json.containsKey("twitterRanking"))
        assertFalse(json.containsKey("twitterWindowDays"))
    }
}
