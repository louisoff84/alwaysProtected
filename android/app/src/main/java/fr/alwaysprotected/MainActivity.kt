package fr.alwaysprotected

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import androidx.activity.ComponentActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.core.net.toUri
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.text.DateFormat
import java.util.Date
import kotlin.math.roundToInt

class MainActivity : ComponentActivity() {
    private var link by mutableStateOf<Pair<String, String>?>(null) // adresse et code venus du QR code
    private var tab by mutableStateOf("etat")

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        if (savedInstanceState == null) read(intent)
        setContent {
            MaterialTheme(if (isSystemInDarkTheme()) darkColorScheme(primary = Color(0xFF4FD1C0), onPrimary = Color(0xFF06201D), secondaryContainer = Color(0xFF1F4B46))
                else lightColorScheme(primary = Color(0xFF0F766E), secondaryContainer = Color(0xFFCDEBE7))) {
                Surface(Modifier.fillMaxSize()) {
                    val store = remember { Store(this) }
                    var paired by remember { mutableStateOf(store.paired) }
                    if (!paired || link != null) {
                        PairScreen(store, link, canCancel = paired, onCancel = { link = null }) { paired = true; link = null; tab = "etat" }
                    } else {
                        MainScreen(store, tab, { tab = it }) { stopWatching(this); store.clear(); paired = false }
                    }
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        read(intent)
    }

    override fun onStart() {
        super.onStart()
        startWatching(this)
    }

    private fun read(intent: Intent) {
        intent.getStringExtra("tab")?.let { tab = it }
        val u = intent.data ?: return
        // Un lien ne fait que préremplir l'écran : l'association demande toujours une confirmation.
        if (u.scheme == "alwaysprotected") link = (u.getQueryParameter("url") ?: "") to (u.getQueryParameter("code") ?: "")
    }
}

@Composable
private fun PairScreen(store: Store, link: Pair<String, String>?, canCancel: Boolean, onCancel: () -> Unit, onPaired: () -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var url by remember(link) { mutableStateOf(link?.first ?: "") }
    var code by remember(link) { mutableStateOf(link?.second ?: "") }
    var error by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    Column(Modifier.safeDrawingPadding().imePadding().verticalScroll(rememberScrollState()).padding(24.dp), Arrangement.spacedBy(16.dp)) {
        Text("Associer ce téléphone", style = MaterialTheme.typography.headlineSmall)
        Text("Sur le site alwaysProtected, ouvrez Configuration, puis Téléphones et Associer. Scannez le code affiché avec l'appareil photo, ou saisissez-le ici.")
        if (canCancel) Text("Ce téléphone est déjà associé à ${store.url}. Continuer remplacera ce serveur.", color = MaterialTheme.colorScheme.error)
        OutlinedTextField(url, { url = it }, Modifier.fillMaxWidth(), label = { Text("Adresse du serveur") }, singleLine = true, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri))
        OutlinedTextField(code, { code = it }, Modifier.fillMaxWidth(), label = { Text("Code") }, singleLine = true, keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Characters, autoCorrectEnabled = false))
        if (error.isNotEmpty()) Text(error, color = MaterialTheme.colorScheme.error)
        Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Button(enabled = !busy && url.isNotBlank() && code.isNotBlank(), onClick = {
                busy = true
                error = ""
                scope.launch {
                    try {
                        val base = Api.checkUrl(url)
                        val r = withContext(Dispatchers.IO) { Api(base).post("/api/pair", JSONObject().put("code", code).put("name", "${Build.MANUFACTURER} ${Build.MODEL}")) as JSONObject }
                        stopWatching(context)
                        store.save(base, r.getString("token"), r.getLong("last_event_id"))
                        startWatching(context)
                        onPaired()
                    } catch (e: Exception) { error = message(e) }
                    busy = false
                }
            }) { Text(if (busy) "Association…" else "Associer") }
            if (canCancel) TextButton(onCancel) { Text("Annuler") }
        }
    }
}

private class Tab(val id: String, val title: String, val path: String)
private val TABS = listOf(Tab("etat", "État", "/api/status"), Tab("alertes", "Alertes", "/api/alerts"), Tab("reparations", "Réparations", "/api/proposals"), Tab("resumes", "Résumés", "/api/summaries"))

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun MainScreen(store: Store, tab: String, onTab: (String) -> Unit, onForget: () -> Unit) {
    val api = remember { Api(store.url, store.token) }
    val scope = rememberCoroutineScope()
    val owner = LocalLifecycleOwner.current
    val data = remember { mutableStateMapOf<String, Any>() }
    var error by remember { mutableStateOf("") }
    var loading by remember { mutableStateOf(false) }
    var menu by remember { mutableStateOf(false) }
    var forget by remember { mutableStateOf(false) }
    val current = TABS.first { t -> t.id == (tab.takeIf { id -> TABS.any { it.id == id } } ?: "etat") }

    suspend fun load() {
        try {
            data[current.id] = withContext(Dispatchers.IO) { api.get(current.path) }
            error = ""
        } catch (e: Exception) {
            error = if (e is ApiException && e.code == 401) "Ce téléphone n'est plus autorisé. Associez-le à nouveau depuis le site." else message(e)
        }
    }
    LaunchedEffect(current) { owner.repeatOnLifecycle(Lifecycle.State.STARTED) { while (true) { load(); delay(10_000) } } }

    Scaffold(
        topBar = {
            TopAppBar({ Text(current.title) }, actions = {
                TextButton({ menu = true }) { Text("Menu") }
                DropdownMenu(menu, { menu = false }) {
                    DropdownMenuItem({ Text("Dissocier ce téléphone") }, { menu = false; forget = true })
                }
            })
        },
        bottomBar = {
            Surface(tonalElevation = 3.dp) {
                PrimaryScrollableTabRow(TABS.indexOf(current), Modifier.navigationBarsPadding(), edgePadding = 0.dp) {
                    TABS.forEach { t -> Tab(t == current, { onTab(t.id) }, text = { Text(t.title) }) }
                }
            }
        },
    ) { padding ->
        PullToRefreshBox(loading, { scope.launch { loading = true; load(); loading = false } }, Modifier.padding(padding).fillMaxSize()) {
            LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                item { Permissions() }
                if (error.isNotEmpty()) item { Text(error, color = MaterialTheme.colorScheme.error) }
                when (val d = data[current.id]) {
                    null -> if (error.isEmpty()) item { LinearProgressIndicator(Modifier.fillMaxWidth()) }
                    is JSONObject -> {
                        val n = d.getInt("open_alerts")
                        item { Text(if (n == 0) "Aucune alerte en cours" else "$n alerte${if (n > 1) "s" else ""} en cours", style = MaterialTheme.typography.titleLarge) }
                        val pending = d.getInt("pending")
                        if (pending > 0) item { Button({ onTab("reparations") }) { Text("$pending réparation${if (pending > 1) "s" else ""} à approuver") } }
                        items(d.getJSONArray("sources").objects(), key = { it.getString("source") }) { SourceCard(it) }
                    }
                    is JSONArray -> {
                        val list = d.objects()
                        if (list.isEmpty()) item { Text(when (current.id) { "alertes" -> "Aucune alerte ces 7 derniers jours."; "reparations" -> "Aucune réparation proposée."; else -> "Le premier résumé arrivera à l'heure choisie sur le site." }) }
                        items(list, key = { "${current.id}${it.getLong("id")}" }) {
                            when (current.id) {
                                "alertes" -> AlertCard(it)
                                "reparations" -> ProposalCard(it, api) { load() }
                                else -> SummaryCard(it)
                            }
                        }
                    }
                }
            }
        }
    }
    if (forget) AlertDialog({ forget = false }, title = { Text("Dissocier ce téléphone ?") }, text = { Text("Il ne recevra plus d'alertes. Pensez aussi à le révoquer sur le site.") },
        confirmButton = { TextButton({ forget = false; onForget() }) { Text("Dissocier") } }, dismissButton = { TextButton({ forget = false }) { Text("Annuler") } })
}

/** Sans ces deux autorisations, les alertes n'arrivent pas ou arrivent en retard. */
@SuppressLint("BatteryLife") // application personnelle, hors Play Store : recevoir les alertes est sa raison d'être
@Composable
private fun Permissions() {
    val context = LocalContext.current
    val owner = LocalLifecycleOwner.current
    val nm = context.getSystemService(android.app.NotificationManager::class.java)
    val power = context.getSystemService(PowerManager::class.java)
    var allowed by remember { mutableStateOf(nm.areNotificationsEnabled()) }
    var unrestricted by remember { mutableStateOf(power.isIgnoringBatteryOptimizations(context.packageName)) }
    LaunchedEffect(owner) { owner.repeatOnLifecycle(Lifecycle.State.RESUMED) { allowed = nm.areNotificationsEnabled(); unrestricted = power.isIgnoringBatteryOptimizations(context.packageName) } }
    val ask = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { ok ->
        allowed = ok
        if (!ok) context.startActivity(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName))
    }
    if (allowed && unrestricted) return
    Card(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(16.dp), Arrangement.spacedBy(8.dp)) {
            Text("Pour recevoir les alertes à temps", fontWeight = FontWeight.SemiBold)
            if (!allowed) Button({
                if (Build.VERSION.SDK_INT >= 33) ask.launch(Manifest.permission.POST_NOTIFICATIONS)
                else context.startActivity(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName))
            }) { Text("Autoriser les notifications") }
            if (!unrestricted) Button({ context.startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, "package:${context.packageName}".toUri())) }) { Text("Autoriser en arrière-plan") }
        }
    }
}

@Composable
private fun InfoCard(title: String, state: String, label: String, content: @Composable ColumnScope.() -> Unit) {
    val dark = isSystemInDarkTheme()
    val color = when (state) {
        "ok" -> if (dark) Color(0xFF5FD38A) else Color(0xFF15803D)
        "warning" -> if (dark) Color(0xFFF5B056) else Color(0xFFA35200)
        "critical" -> if (dark) Color(0xFFFF8A8A) else Color(0xFFC0262D)
        else -> MaterialTheme.colorScheme.onSurfaceVariant
    }
    OutlinedCard(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(16.dp), Arrangement.spacedBy(6.dp)) {
            if (label.isNotEmpty()) Text(label, color = color, style = MaterialTheme.typography.labelLarge)
            Text(title, style = MaterialTheme.typography.titleMedium)
            content()
        }
    }
}

@Composable
private fun Soft(text: String) = Text(text, color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.bodySmall)

@Composable
private fun Gauge(label: String, percent: Double) = Column {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Text(label, Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
        Text("${percent.roundToInt()} %", style = MaterialTheme.typography.bodyMedium)
    }
    LinearProgressIndicator({ (percent / 100).toFloat().coerceIn(0f, 1f) }, Modifier.fillMaxWidth())
}

@Composable
private fun SourceCard(s: JSONObject) {
    val state = s.getString("state")
    val d = s.optJSONObject("data")
    InfoCard(s.getString("name"), state, when (state) { "ok" -> "Tout va bien"; "warning" -> "À surveiller"; "critical" -> "Problème"; else -> "En attente de données" }) {
        if (d == null) return@InfoCard
        when (s.getString("kind")) {
            "host" -> {
                Gauge("CPU", d.getDouble("cpu"))
                Gauge("Mémoire", d.getDouble("memory"))
                d.getJSONArray("disks").objects().forEach { Gauge("Disque ${it.getString("mount")}", it.getDouble("percent")) }
                val c = d.getJSONArray("containers").objects()
                val up = d.optJSONObject("updates")
                Soft(listOfNotNull(d.getString("os"), if (c.isEmpty()) null else "${c.count { it.getString("state") == "running" }}/${c.size} conteneurs actifs",
                    up?.takeIf { it.getInt("total") > 0 }?.let { "${it.getInt("total")} mises à jour, dont ${it.getInt("security")} de sécurité" }, if (d.getBoolean("reboot_required")) "redémarrage nécessaire" else null).joinToString(" · "))
            }
            "site" -> {
                Text(if (d.getBoolean("up")) "Répond en ${d.getLong("latency_ms")} ms" else d.getString("error"))
                Soft(d.getString("url"))
                if (!d.isNull("cert_expires")) Soft("Certificat valable jusqu'au ${DateFormat.getDateInstance(DateFormat.SHORT).format(Date(d.getLong("cert_expires")))}")
            }
            else -> if (d.getString("error").isNotEmpty()) Text(d.getString("error")) else {
                d.getJSONArray("nodes").objects().forEach { Gauge("${it.getString("name")} : CPU", it.getDouble("cpu")); Gauge("${it.getString("name")} : mémoire", it.getDouble("memory")) }
                d.getJSONArray("storages").objects().forEach { Gauge("Stockage ${it.getString("name")}", it.getDouble("percent")) }
                val g = d.getJSONArray("guests").objects()
                Soft("${g.count { it.getString("status") == "running" }}/${g.size} VM et LXC actifs")
            }
        }
        Soft("Dernière mesure : ${time(s.getLong("seen"))}")
    }
}

@Composable
private fun AlertCard(a: JSONObject) {
    val open = a.isNull("resolved")
    InfoCard(a.getString("title"), if (open) a.getString("severity") else "ok", if (!open) "Résolue" else if (a.getString("severity") == "critical") "Problème" else "À surveiller") {
        Text(a.getString("detail"))
        if (a.getString("advice").isNotEmpty()) Text("Avis de l'IA : ${a.getString("advice")}")
        Soft("Depuis le ${time(a.getLong("opened"))}" + if (open) "" else ", jusqu'au ${time(a.getLong("resolved"))}")
    }
}

@Composable
private fun ProposalCard(p: JSONObject, api: Api, reload: suspend () -> Unit) {
    val scope = rememberCoroutineScope()
    var confirm by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf("") }
    val (state, label) = when (p.getString("status")) {
        "pending" -> "warning" to "À approuver"; "approved" -> "" to "Approuvée, en attente de la machine"; "running" -> "" to "En cours"
        "done" -> "ok" to "Effectuée"; "failed" -> "critical" to "Échec"; "rejected" -> "" to "Refusée"; else -> "" to "Expirée"
    }
    fun decide(approve: Boolean) {
        busy = true
        scope.launch {
            error = try {
                withContext(Dispatchers.IO) { api.post("/api/proposals/${p.getLong("id")}/decision", JSONObject().put("approve", approve)) }
                ""
            } catch (e: Exception) { message(e) }
            reload()
            busy = false
        }
    }
    InfoCard(p.getString("title"), state, label) {
        Text("Avis de l'IA : ${p.getString("reason")}")
        Soft("Effet : ${p.getString("effect")}")
        if (p.getString("result").isNotEmpty()) Text("Résultat : ${p.getString("result")}")
        Soft(time(p.getLong("created")) + p.getString("decided_by").let { if (it.isEmpty()) "" else " · décidée par $it" })
        if (error.isNotEmpty()) Text(error, color = MaterialTheme.colorScheme.error)
        if (p.getString("status") == "pending") Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Button({ confirm = true }, enabled = !busy) { Text("Approuver") }
            OutlinedButton({ decide(false) }, enabled = !busy) { Text("Refuser") }
        }
    }
    if (confirm) AlertDialog({ confirm = false }, title = { Text("${p.getString("title")} ?") }, text = { Text(p.getString("effect")) },
        confirmButton = { Button({ confirm = false; decide(true) }) { Text("Approuver") } }, dismissButton = { TextButton({ confirm = false }) { Text("Annuler") } })
}

@Composable
private fun SummaryCard(s: JSONObject) = InfoCard(s.getString("title"), "", time(s.getLong("ts"))) {
    Text(s.getString("body"))
    Soft(if (s.getString("model").isEmpty()) "Rédigé sans IA" else "Rédigé par ${s.getString("model")}")
}

private fun JSONArray.objects(): List<JSONObject> = List(length()) { getJSONObject(it) }
private fun time(ms: Long): String = DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT).format(Date(ms))
private fun message(e: Exception): String = when (e) {
    is ApiException, is IllegalArgumentException -> e.message ?: "Erreur"
    is IOException -> "Serveur injoignable. Vérifiez la connexion et l'adresse."
    else -> "Erreur inattendue : ${e.message}"
}
