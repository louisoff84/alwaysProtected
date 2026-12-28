package fr.alwaysprotected

import android.app.Application
import android.app.NotificationManager
import android.content.Context
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasScrollToNodeAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performTextInput
import androidx.test.core.app.ApplicationProvider
import androidx.work.testing.WorkManagerTestInitHelper
import com.sun.net.httpserver.HttpServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.ExternalResource
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.net.InetSocketAddress
import java.util.concurrent.CopyOnWriteArrayList

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28, 35])
class AppTest {
    private val requests = CopyOnWriteArrayList<String>()
    private var status = "pending"
    private var events = """{"events":[],"last_event_id":7}"""
    private val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply {
        createContext("/") { x ->
            val body = x.requestBody.readBytes().decodeToString()
            val path = x.requestURI.toString()
            requests += "${x.requestMethod} $path ${x.requestHeaders.getFirst("Authorization")} $body"
            val reply = when {
                path == "/api/pair" -> """{"token":"jeton","last_event_id":7}"""
                path == "/api/status" -> """{"now":1700000000000,"thresholds":{"cpu":90,"memory":90,"disk":85,"disk_critical":95},"open_alerts":1,"pending":1,"sources":[
                    {"source":"host/1","kind":"host","name":"raspberry","state":"warning","seen":1700000000000,"alerts":[{"severity":"warning","title":"Disque / à 86 %","opened":1699990000000,"resolved":null}],"data":{"cpu":12.5,"memory":40,"os":"Debian","disks":[{"mount":"/","percent":86}],"containers":[{"state":"running"}],"updates":null,"reboot_required":true}},
                    {"source":"site/1","kind":"site","name":"blog","state":"ok","seen":1700000000000,"data":{"up":true,"latency_ms":42,"error":"","url":"https://example.com","cert_expires":null}},
                    {"source":"site/2","kind":"site","name":"nouveau","state":"unknown","seen":null,"data":null}]}"""
                path == "/api/proposals" -> """[{"id":3,"title":"Redémarrer web","status":"$status","reason":"Boucle","effect":"Coupure brève","result":"","created":1700000000000,"decided_by":""}]"""
                path.endsWith("/decision") -> { status = "approved"; """{"ok":true}""" }
                path.startsWith("/api/events") -> events
                else -> "[]"
            }.toByteArray()
            x.sendResponseHeaders(200, reply.size.toLong())
            x.responseBody.use { it.write(reply) }
        }
        start()
    }
    private val url = "http://127.0.0.1:${server.address.port}"

    @get:Rule(order = 0) val work = object : ExternalResource() {
        override fun before() = WorkManagerTestInitHelper.initializeTestWorkManager(ApplicationProvider.getApplicationContext())
    }
    @get:Rule(order = 1) val ui = createAndroidComposeRule<MainActivity>()

    @After fun stop() = server.stop(0)

    private fun waitFor(text: String) = ui.waitUntil(10_000) { ui.onAllNodesWithText(text, substring = true).fetchSemanticsNodes().isNotEmpty() }

    @Test fun associerPuisApprouver() {
        ui.onNode(hasText("Adresse du serveur")).performTextInput(url)
        ui.onNode(hasText("Code")).performTextInput("ABCDEFGHJK")
        ui.onNodeWithText("Associer").performScrollTo().performClick()
        waitFor("1 alerte en cours")
        waitFor("1 point à surveiller")
        for (text in listOf("Disque / à 86 %", "blog", "nouveau")) {
            ui.onNode(hasScrollToNodeAction()).performScrollToNode(hasText(text))
            ui.onNodeWithText(text).assertExists()
        }
        ui.onNode(hasScrollToNodeAction()).performScrollToNode(hasText("1 réparation à approuver"))
        assertTrue(requests.any { it.startsWith("GET /api/status Bearer jeton") })

        ui.onNodeWithText("1 réparation à approuver").performClick()
        waitFor("Redémarrer web")
        ui.onNodeWithText("Approuver").performScrollTo().performClick()
        waitFor("Redémarrer web ?")
        assertTrue("rien ne part avant la confirmation", requests.none { "/decision" in it })
        ui.onAllNodesWithText("Approuver")[1].performClick()
        waitFor("en attente de la machine")
        assertTrue(requests.any { it == """POST /api/proposals/3/decision Bearer jeton {"approve":true}""" })
        ui.onNodeWithText("Redémarrer web").assertIsDisplayed()
    }

    @Test fun notificationsSansDoublon() {
        val context: Context = ApplicationProvider.getApplicationContext<Application>()
        val store = Store(context)
        store.save(url, "jeton", 7)
        events = """{"events":[{"id":8,"kind":"proposal","severity":"warning","title":"À approuver","body":"x"},{"id":9,"kind":"summary","severity":"info","title":"Tout va bien","body":"y"}],"last_event_id":9}"""
        Events.fetch(context, 0)
        val shown = shadowOf(context.getSystemService(NotificationManager::class.java))
        assertEquals(2, shown.size())
        assertEquals(9L, store.lastEvent)
        context.getSystemService(NotificationManager::class.java).cancelAll()
        Events.fetch(context, 0)
        assertEquals(0, shown.size())
        events = """{"events":[],"last_event_id":0}""" // base du serveur recréée
        Events.fetch(context, 0)
        assertEquals(0L, store.lastEvent)
    }

    @Test fun adresses() {
        assertEquals("https://m.example.com", Api.checkUrl(" m.example.com/ "))
        for (ok in listOf("http://192.168.1.5:8420", "http://pi.local:8420", "http://raspberrypi")) assertEquals(ok, Api.checkUrl(ok))
        for (bad in listOf("http://example.com", "http://10.example.com", "ftp://pi", "")) assertThrows(bad, IllegalArgumentException::class.java) { Api.checkUrl(bad) }
    }
}
