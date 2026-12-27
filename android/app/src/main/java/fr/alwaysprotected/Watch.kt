package fr.alwaysprotected

import android.app.Application
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Build
import android.os.IBinder
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

private const val CRITICAL = "critical"
private const val NORMAL = "normal"
private const val SUMMARY = "summary"
private const val SERVICE = "service"
private const val SERVICE_ID = 1
private const val OUTAGE_ID = 2
private const val EVENT_BASE = 1000
private const val OUTAGE_MS = 10 * 60_000L

class App : Application() {
    override fun onCreate() {
        super.onCreate()
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannels(listOf(
            NotificationChannel(CRITICAL, "Problèmes et réparations", NotificationManager.IMPORTANCE_HIGH),
            NotificationChannel(NORMAL, "Avertissements et résolutions", NotificationManager.IMPORTANCE_DEFAULT),
            NotificationChannel(SUMMARY, "Résumé quotidien", NotificationManager.IMPORTANCE_DEFAULT),
            NotificationChannel(SERVICE, "Connexion au serveur", NotificationManager.IMPORTANCE_MIN),
        ))
    }
}

/** Récupère les nouveaux événements et les affiche. Utilisé par le service en direct et par la tâche de secours. */
object Events {
    private val lock = Any()

    fun fetch(context: Context, waitSeconds: Int) {
        val store = Store(context)
        val token = store.token
        val doc = Api(store.url, token).get("/api/events?after=${store.lastEvent}&wait=$waitSeconds", (waitSeconds + 20) * 1000) as JSONObject
        synchronized(lock) {
            if (store.token != token) return // un autre serveur a été associé pendant l'attente
            store.lastContact = System.currentTimeMillis()
            if (store.outageNotified) {
                store.outageNotified = false
                manager(context).cancel(OUTAGE_ID)
            }
            val last = doc.getLong("last_event_id")
            if (last < store.lastEvent) store.lastEvent = last // la base du serveur a été recréée
            val list = doc.getJSONArray("events")
            for (i in 0 until list.length()) {
                val e = list.getJSONObject(i)
                val id = e.getLong("id")
                if (id <= store.lastEvent) continue // déjà affiché par l'autre tâche
                show(context, e)
                store.lastEvent = id
            }
        }
    }

    /** Le serveur ne peut pas signaler sa propre panne : c'est au téléphone de le faire. */
    fun checkOutage(context: Context) = synchronized(lock) {
        val store = Store(context)
        val silence = System.currentTimeMillis() - store.lastContact
        if (!store.paired || store.outageNotified || silence < OUTAGE_MS || !online(context)) return@synchronized
        store.outageNotified = true
        notify(context, OUTAGE_ID, CRITICAL, "Serveur de surveillance injoignable", "Aucune réponse depuis ${silence / 60_000} minutes. Vos machines ne sont plus surveillées.", "etat")
    }

    private fun show(context: Context, e: JSONObject) {
        val kind = e.getString("kind")
        val channel = when {
            kind == "summary" -> SUMMARY
            kind == "proposal" || e.getString("severity") == "critical" -> CRITICAL
            else -> NORMAL
        }
        val tab = when (kind) { "summary" -> "resumes"; "proposal", "action" -> "reparations"; else -> "alertes" }
        notify(context, EVENT_BASE + (e.getLong("id") % 1_000_000).toInt(), channel, e.getString("title"), e.getString("body"), tab)
    }

    private fun notify(context: Context, id: Int, channel: String, title: String, body: String, tab: String) {
        manager(context).notify(id, NotificationCompat.Builder(context, channel)
            .setSmallIcon(R.drawable.ic_notification).setColor(context.getColor(R.color.brand))
            .setContentTitle(title).setContentText(body).setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setPriority(if (channel == CRITICAL) NotificationCompat.PRIORITY_HIGH else NotificationCompat.PRIORITY_DEFAULT)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setContentIntent(open(context, id, tab)).setAutoCancel(true).build())
    }

    fun open(context: Context, id: Int, tab: String): PendingIntent = PendingIntent.getActivity(context, id,
        Intent(context, MainActivity::class.java).putExtra("tab", tab).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)

    private fun manager(context: Context) = context.getSystemService(NotificationManager::class.java)
    private fun online(context: Context): Boolean {
        val cm = context.getSystemService(ConnectivityManager::class.java)
        return cm.getNetworkCapabilities(cm.activeNetwork)?.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) == true
    }
}

/** Garde une connexion ouverte pour recevoir les alertes en quelques secondes, sans passer par Google. */
class WatchService : Service() {
    @Volatile private var worker: Thread? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val notification: Notification = NotificationCompat.Builder(this, SERVICE).setSmallIcon(R.drawable.ic_notification)
            .setContentTitle("Surveillance active").setOngoing(true).setContentIntent(Events.open(this, 0, "etat")).build()
        ServiceCompat.startForeground(this, SERVICE_ID, notification, if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE else 0)
        if (!Store(this).paired) {
            stopSelf()
            return START_NOT_STICKY
        }
        if (worker == null) worker = thread(name = "events") { loop() }
        return START_STICKY
    }

    private fun loop() {
        var pause = 5_000L
        while (worker === Thread.currentThread()) {
            try {
                Events.fetch(this, 50)
                pause = 5_000L
                Thread.sleep(500)
            } catch (_: InterruptedException) {
                return
            } catch (e: Exception) {
                if (worker !== Thread.currentThread()) return
                Log.w("alwaysProtected", "connexion : ${e.message}")
                Events.checkOutage(this)
                try { Thread.sleep(pause) } catch (_: InterruptedException) { return }
                pause = (pause * 2).coerceAtMost(120_000L)
            }
        }
    }

    override fun onDestroy() {
        worker.also { worker = null }?.interrupt()
        super.onDestroy()
    }
}

/** Filet de sécurité si le système a arrêté le service. */
class PollWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
    override fun doWork(): Result {
        if (!Store(applicationContext).paired) return Result.success()
        try { Events.fetch(applicationContext, 0) } catch (_: IOException) { Events.checkOutage(applicationContext) }
        return Result.success()
    }
}

class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == Intent.ACTION_BOOT_COMPLETED || intent.action == Intent.ACTION_MY_PACKAGE_REPLACED) startWatching(context)
    }
}

fun startWatching(context: Context) {
    if (!Store(context).paired) return
    // Le système peut refuser le service en arrière-plan : la tâche périodique prend alors le relais.
    runCatching { ContextCompat.startForegroundService(context, Intent(context, WatchService::class.java)) }
    WorkManager.getInstance(context).enqueueUniquePeriodicWork("poll", ExistingPeriodicWorkPolicy.KEEP,
        PeriodicWorkRequestBuilder<PollWorker>(15, TimeUnit.MINUTES).setConstraints(Constraints(requiredNetworkType = NetworkType.CONNECTED)).build())
}

fun stopWatching(context: Context) {
    context.stopService(Intent(context, WatchService::class.java))
    WorkManager.getInstance(context).cancelUniqueWork("poll")
}
