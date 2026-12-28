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
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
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

class MainActivity : ComponentActivity() {
    private var link by mutableStateOf<Pair<String, String>?>(null) // adresse et code venus du QR code
    private var tab by mutableStateOf("etat")

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        if (savedInstanceState == null) read(intent)
        setContent {
            AppTheme {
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
    Column(Modifier.fillMaxSize().imePadding()) {
        StatusBar("ok")
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState())) {
        Hero("ok", "Associer ce téléphone", "Pour recevoir les alertes et approuver les réparations.")
        Column(Modifier.navigationBarsPadding().padding(20.dp, 24.dp), Arrangement.spacedBy(16.dp)) {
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
            }, shape = RoundedCornerShape(10.dp)) { Text(if (busy) "Association…" else "Associer") }
            if (canCancel) TextButton(onCancel) { Text("Annuler") }
        }
        }
        }
    }
}

private class Tab(val id: String, val title: String, val path: String, val icon: Int)
private val TABS = listOf(Tab("etat", "État", "/api/status", R.drawable.ic_etat), Tab("alertes", "Alertes", "/api/alerts", R.drawable.ic_alertes), Tab("reparations", "Réparations", "/api/proposals", R.drawable.ic_reparations), Tab("resumes", "Résumés", "/api/summaries", R.drawable.ic_resumes))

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

    val d = data[current.id]
    val state = if (d is JSONObject) overall(d) else "ok"
    Column(Modifier.fillMaxSize()) {
        StatusBar(state)
        PullToRefreshBox(loading, { scope.launch { loading = true; load(); loading = false } }, Modifier.weight(1f).fillMaxWidth()) {
            LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(bottom = 24.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                item(key = "hero-${current.id}") {
                    val menuButton = @Composable {
                        Box {
                            TextButton({ menu = true }, colors = ButtonDefaults.textButtonColors(contentColor = LocalContentColor.current)) { Text("Menu") }
                            DropdownMenu(menu, { menu = false }) { DropdownMenuItem({ Text("Dissocier ce téléphone") }, { menu = false; forget = true }) }
                        }
                    }
                    if (d is JSONObject) StatusHero(d, state, menuButton) { onTab("reparations") }
                    else Hero("ok", current.title, when (current.id) {
                        "alertes" -> "Les 7 derniers jours."; "reparations" -> "L'IA propose, vous décidez."; "resumes" -> "Un point par jour sur votre infrastructure."; else -> ""
                    }, menuButton)
                }
                item { Side { Permissions() } }
                if (error.isNotEmpty()) item { Side { Text(error, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.titleSmall) } }
                when (d) {
                    null -> if (error.isEmpty()) item { Side { LinearProgressIndicator(Modifier.fillMaxWidth()) } }
                    is JSONObject -> {
                        val sources = d.getJSONArray("sources").objects()
                        val groups = listOf("host" to "Machines", "proxmox" to "Proxmox", "site" to "Sites et API").map { (kind, title) -> title to sources.filter { it.getString("kind") == kind }.sortedBy { rank(it) } }
                        if (sources.isEmpty()) item { Side { Text("Rien à surveiller pour le moment. Ajoutez une machine ou un site depuis le site alwaysProtected.") } }
                        groups.filter { it.second.isNotEmpty() }.sortedBy { rank(it.second[0]) }.forEach { (title, list) ->
                            item(key = title) {
                                Side {
                                    Text(title, Modifier.padding(top = 8.dp, bottom = 10.dp), style = MaterialTheme.typography.titleLarge)
                                    Panel { list.forEachIndexed { i, x -> if (i > 0) HorizontalDivider(); Source(x, d) } }
                                }
                            }
                        }
                    }
                    is JSONArray -> {
                        val list = d.objects()
                        if (list.isEmpty()) item { Side { Text(when (current.id) { "alertes" -> "Aucune alerte ces 7 derniers jours."; "reparations" -> "Aucune réparation proposée."; else -> "Le premier résumé arrivera à l'heure choisie sur le site." }) } }
                        items(list, key = { "${current.id}${it.getLong("id")}" }) {
                            Side {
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
        NavigationBar(containerColor = MaterialTheme.colorScheme.surfaceContainer) {
            TABS.forEach { t -> NavigationBarItem(t == current, { onTab(t.id) }, { Icon(painterResource(t.icon), null) }, label = { Text(t.title, maxLines = 1) }) }
        }
    }
    if (forget) AlertDialog({ forget = false }, title = { Text("Dissocier ce téléphone ?") }, text = { Text("Il ne recevra plus d'alertes. Pensez aussi à le révoquer sur le site.") },
        confirmButton = { TextButton({ forget = false; onForget() }) { Text("Dissocier") } }, dismissButton = { TextButton({ forget = false }) { Text("Annuler") } })
}

@Composable
private fun Side(content: @Composable ColumnScope.() -> Unit) = Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp), content = content)

private val RANK = listOf("critical", "warning", "unknown", "ok")
private fun rank(s: JSONObject) = RANK.indexOf(s.getString("state"))
private fun overall(d: JSONObject): String = d.getJSONArray("sources").objects().minByOrNull { rank(it) }?.getString("state") ?: "ok"
private fun plural(n: Int, one: String, many: String = "${one}s") = "$n ${if (n > 1) many else one}"
private fun JSONObject.marks(prefix: String = ""): List<Mark> = optJSONArray("alerts")?.objects().orEmpty()
    .map { Mark(it.getString("severity"), prefix + it.getString("title"), it.getLong("opened"), if (it.isNull("resolved")) null else it.getLong("resolved")) }

@Composable
private fun StatusHero(d: JSONObject, state: String, menu: @Composable () -> Unit, onRepairs: () -> Unit) {
    val sources = d.getJSONArray("sources").objects()
    val touched = sources.filter { it.getString("state") == state }
    val title = when {
        sources.isEmpty() -> "Rien à surveiller"
        state == "critical" -> plural(touched.size, "problème en cours", "problèmes en cours")
        state == "warning" -> plural(touched.size, "point à surveiller", "points à surveiller")
        touched.size == sources.size && state == "unknown" -> "En attente des premières mesures"
        else -> "Tout va bien"
    }
    val n = d.getInt("open_alerts")
    val lead = if (n == 0) "Aucune alerte en cours" else plural(n, "alerte") + " en cours : " + sources.filter { rank(it) < 2 }.sortedBy { rank(it) }.joinToString { it.getString("name") }
    val (back, front) = heroColors(state)
    Hero(state, title, lead, menu) {
        val pending = d.getInt("pending")
        if (pending > 0) Button(onRepairs, Modifier.padding(top = 16.dp).heightIn(min = 48.dp), shape = RoundedCornerShape(10.dp), colors = ButtonDefaults.buttonColors(front, back)) { Text(plural(pending, "réparation") + " à approuver") }
        val now = d.optLong("now") // absent des serveurs antérieurs à la 0.2
        if (now > 0) {
            Text("Alertes des dernières 24 heures", Modifier.padding(top = 20.dp, bottom = 8.dp), style = MaterialTheme.typography.bodySmall)
            Strip(sources.flatMap { it.marks("${it.getString("name")} : ") }, now, height = 36, single = front)
            Row(Modifier.fillMaxWidth().padding(top = 6.dp), Arrangement.SpaceBetween) {
                for (t in listOf(hour(now - DAY), hour(now - DAY / 2), "maintenant")) Text(t, style = MaterialTheme.typography.labelMedium)
            }
        }
    }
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
    Panel {
        Column(Modifier.padding(16.dp), Arrangement.spacedBy(8.dp)) {
            Text("Pour recevoir les alertes à temps", style = MaterialTheme.typography.titleMedium)
            if (!allowed) Button({
                if (Build.VERSION.SDK_INT >= 33) ask.launch(Manifest.permission.POST_NOTIFICATIONS)
                else context.startActivity(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName))
            }, shape = RoundedCornerShape(10.dp)) { Text("Autoriser les notifications") }
            if (!unrestricted) Button({ context.startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, "package:${context.packageName}".toUri())) }, shape = RoundedCornerShape(10.dp)) { Text("Autoriser en arrière-plan") }
        }
    }
}

@Composable
private fun InfoCard(title: String, state: String, label: String, content: @Composable ColumnScope.() -> Unit) = Panel {
    Column(Modifier.padding(16.dp), Arrangement.spacedBy(8.dp)) {
        if (state.isEmpty()) Soft(label) else StateLabel(state, label)
        Text(title, style = MaterialTheme.typography.titleMedium)
        content()
    }
}

@Composable
private fun Soft(text: String) = Text(text, color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.bodySmall)

@Composable
private fun Advice(label: String, text: String) = Surface(Modifier.fillMaxWidth(), RoundedCornerShape(8.dp), MaterialTheme.colorScheme.surfaceContainerLow) {
    Column(Modifier.padding(12.dp)) { Text(label, style = MaterialTheme.typography.titleSmall); Text(text, style = MaterialTheme.typography.bodyMedium) }
}

/** Jauges sur deux colonnes. */
@Composable
private fun Gauges(list: List<@Composable (Modifier) -> Unit>) = list.chunked(2).forEach { pair ->
    Row(horizontalArrangement = Arrangement.spacedBy(20.dp)) { pair.forEach { it(Modifier.weight(1f)) }; if (pair.size == 1) Spacer(Modifier.weight(1f)) }
}

@Composable
private fun Source(s: JSONObject, status: JSONObject) {
    val state = s.getString("state")
    val d = s.optJSONObject("data")
    val limits = status.optJSONObject("thresholds")
    fun limit(name: String) = limits?.optDouble(name)?.takeUnless { it.isNaN() }
    fun gauge(label: String, percent: Double, limit: Double? = null, worse: Double? = null): @Composable (Modifier) -> Unit = { m -> Gauge(label, percent, m, limit, worse) }
    Column(Modifier.padding(16.dp), Arrangement.spacedBy(10.dp)) {
        Column {
            Text(s.getString("name"), style = MaterialTheme.typography.titleMedium)
            StateLabel(state, when (state) { "ok" -> "Tout va bien"; "warning" -> "À surveiller"; "critical" -> "Problème"; else -> "En attente de données" })
        }
        val marks = s.marks()
        if (marks.isNotEmpty() && status.optLong("now") > 0) Strip(marks, status.getLong("now"))
        marks.filter { it.resolved == null }.forEach { Text(it.title, style = MaterialTheme.typography.titleSmall) }
        if (d == null) return@Column
        when (s.getString("kind")) {
            "host" -> {
                Gauges(listOf(gauge("CPU", d.getDouble("cpu"), limit("cpu")), gauge("Mémoire", d.getDouble("memory"), limit("memory"))) +
                    d.getJSONArray("disks").objects().map { gauge("Disque ${it.getString("mount")}", it.getDouble("percent"), limit("disk"), limit("disk_critical")) })
                val c = d.getJSONArray("containers").objects()
                val up = d.optJSONObject("updates")
                Soft(listOfNotNull(d.getString("os"), if (c.isEmpty()) null else "${c.count { it.getString("state") == "running" }} conteneurs actifs sur ${c.size}",
                    up?.takeIf { it.getInt("total") > 0 }?.let { "${plural(it.getInt("total"), "mise")} à jour dont ${it.getInt("security")} de sécurité" }, if (d.getBoolean("reboot_required")) "redémarrage nécessaire" else null).joinToString())
            }
            "site" -> {
                Text(if (d.getBoolean("up")) "Répond en ${d.getLong("latency_ms")} ms" else d.getString("error"))
                Soft(d.getString("url"))
                if (!d.isNull("cert_expires")) Soft("Certificat valable jusqu'au ${DateFormat.getDateInstance(DateFormat.SHORT).format(Date(d.getLong("cert_expires")))}")
            }
            else -> if (d.getString("error").isNotEmpty()) Text(d.getString("error")) else {
                Gauges(d.getJSONArray("nodes").objects().flatMap { listOf(gauge("${it.getString("name")}, CPU", it.getDouble("cpu")), gauge("${it.getString("name")}, mémoire", it.getDouble("memory"))) } +
                    d.getJSONArray("storages").objects().map { gauge("Stockage ${it.getString("name")}", it.getDouble("percent")) })
                val g = d.getJSONArray("guests").objects()
                Soft("${g.count { it.getString("status") == "running" }} VM et conteneurs actifs sur ${g.size}")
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
        if (a.getString("advice").isNotEmpty()) Advice("Avis de l'IA", a.getString("advice"))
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
        "pending" -> "warning" to "À approuver"; "approved" -> "unknown" to "Approuvée, en attente de la machine"; "running" -> "unknown" to "En cours"
        "done" -> "ok" to "Effectuée"; "failed" -> "critical" to "Échec"; "rejected" -> "unknown" to "Refusée"; else -> "unknown" to "Expirée"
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
        Advice("Avis de l'IA", p.getString("reason"))
        Soft("Effet : ${p.getString("effect")}")
        if (p.getString("result").isNotEmpty()) Advice("Résultat", p.getString("result"))
        Soft(time(p.getLong("created")) + p.getString("decided_by").let { if (it.isEmpty()) "" else ", décidée par $it" })
        if (error.isNotEmpty()) Text(error, color = MaterialTheme.colorScheme.error)
        if (p.getString("status") == "pending") Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Button({ confirm = true }, Modifier.weight(1f).heightIn(min = 48.dp), !busy, RoundedCornerShape(10.dp)) { Text("Approuver") }
            OutlinedButton({ decide(false) }, Modifier.weight(1f).heightIn(min = 48.dp), !busy, RoundedCornerShape(10.dp)) { Text("Refuser") }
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
