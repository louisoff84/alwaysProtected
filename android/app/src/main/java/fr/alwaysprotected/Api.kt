package fr.alwaysprotected

import android.content.Context
import android.content.SharedPreferences
import androidx.core.content.edit
import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL

class ApiException(val code: Int, message: String) : IOException(message)

/** Serveur associé, conservé dans l'espace privé de l'application. */
class Store(context: Context) {
    private val prefs: SharedPreferences = context.applicationContext.getSharedPreferences("server", Context.MODE_PRIVATE)
    val url: String get() = prefs.getString("url", "")!!
    val token: String get() = prefs.getString("token", "")!!
    val paired: Boolean get() = token.isNotEmpty()
    var lastEvent: Long
        get() = prefs.getLong("last_event", 0)
        set(v) = prefs.edit { putLong("last_event", v) }
    var lastContact: Long
        get() = prefs.getLong("last_contact", 0)
        set(v) = prefs.edit { putLong("last_contact", v) }
    var outageNotified: Boolean
        get() = prefs.getBoolean("outage", false)
        set(v) = prefs.edit { putBoolean("outage", v) }

    fun save(url: String, token: String, lastEvent: Long) = prefs.edit(commit = true) {
        clear(); putString("url", url); putString("token", token); putLong("last_event", lastEvent); putLong("last_contact", System.currentTimeMillis())
    }
    fun clear() = prefs.edit(commit = true) { clear() }
}

/** Appels bloquants : à lancer hors du fil principal. */
class Api(private val url: String, private val token: String = "") {
    fun get(path: String, readTimeoutMs: Int = 20_000): Any = call("GET", path, null, readTimeoutMs)
    fun post(path: String, body: JSONObject, readTimeoutMs: Int = 20_000): Any = call("POST", path, body, readTimeoutMs)

    private fun call(method: String, path: String, body: JSONObject?, readTimeoutMs: Int): Any {
        val c = URL(url + path).openConnection() as HttpURLConnection
        try {
            c.requestMethod = method
            c.connectTimeout = 15_000
            c.readTimeout = readTimeoutMs
            c.instanceFollowRedirects = false // le jeton ne doit pas suivre une redirection
            if (token.isNotEmpty()) c.setRequestProperty("Authorization", "Bearer $token")
            if (body != null) {
                c.doOutput = true
                c.setRequestProperty("Content-Type", "application/json")
                c.outputStream.use { it.write(body.toString().toByteArray()) }
            }
            val code = c.responseCode
            val text = (if (code < 400) c.inputStream else c.errorStream)?.bufferedReader()?.use { it.readText() }.orEmpty()
            val doc = runCatching { JSONTokener(text).nextValue() }.getOrNull()
            if (code != 200) throw ApiException(code, (doc as? JSONObject)?.optString("error")?.ifEmpty { null } ?: "Le serveur a répondu avec le code $code")
            if (doc !is JSONObject && doc !is JSONArray) throw IOException("Réponse illisible : vérifiez l'adresse")
            return doc
        } finally {
            c.disconnect()
        }
    }

    companion object {
        private val PRIVATE = Regex("""^(localhost|(127|10)(\.\d+){3}|192\.168(\.\d+){2}|172\.(1[6-9]|2\d|3[01])(\.\d+){2}|[^.:]+|.*\.(local|lan|home))$""")

        /** Nettoie l'adresse, ou lève une erreur lisible. HTTP en clair est réservé au réseau local. */
        fun checkUrl(input: String): String {
            val s = input.trim().trimEnd('/').let { if ("://" in it) it else "https://$it" }
            val u = runCatching { URL(s) }.getOrNull()
            require(u != null && u.host.isNotEmpty() && u.protocol in setOf("http", "https")) { "Adresse invalide" }
            require(u.protocol == "https" || PRIVATE.matches(u.host)) { "Utilisez une adresse https:// : cette connexion ne serait pas chiffrée" }
            return s
        }
    }
}
