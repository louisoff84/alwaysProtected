package fr.alwaysprotected

import android.app.Activity
import androidx.annotation.DrawableRes
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.SideEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.view.WindowCompat
import java.text.DateFormat
import java.util.Date
import kotlin.math.roundToInt

private val Barlow = FontFamily(Font(R.font.barlow_400), Font(R.font.barlow_600, FontWeight.SemiBold))
private fun text(size: Int, line: Int, strong: Boolean = false, spacing: Double = 0.0) = TextStyle(fontFamily = Barlow, fontSize = size.sp, lineHeight = line.sp,
    fontWeight = if (strong) FontWeight.SemiBold else FontWeight.Normal, letterSpacing = spacing.sp, fontFeatureSettings = "tnum")
private val Type = Typography(displaySmall = text(38, 40, true, -0.8), headlineSmall = text(24, 28, true), titleLarge = text(21, 26, true), titleMedium = text(18, 23, true), titleSmall = text(16, 21, true),
    bodyLarge = text(17, 25), bodyMedium = text(16, 23), bodySmall = text(15, 21), labelLarge = text(16, 21, true), labelMedium = text(13, 17), labelSmall = text(12, 16))

private val Light = lightColorScheme(primary = Color(0xFF3A49C9), onPrimary = Color.White, secondaryContainer = Color(0xFFDDE1FA), onSecondaryContainer = Color(0xFF20265E),
    background = Color(0xFFE8EBF4), onBackground = Color(0xFF151936), surface = Color(0xFFE8EBF4), onSurface = Color(0xFF151936), onSurfaceVariant = Color(0xFF535A7A),
    surfaceContainerLowest = Color.White, surfaceContainerLow = Color(0xFFF3F5FA), surfaceContainer = Color.White, surfaceContainerHigh = Color.White, surfaceContainerHighest = Color(0xFFDFE3F0),
    outline = Color(0xFF7F87A8), outlineVariant = Color(0xFFD3D8E8), error = Color(0xFFB81F2C), surfaceTint = Color.Transparent)
private val Dark = darkColorScheme(primary = Color(0xFFA9B5FF), onPrimary = Color(0xFF11132A), secondaryContainer = Color(0xFF30365F), onSecondaryContainer = Color(0xFFE9EBF8),
    background = Color(0xFF11132A), onBackground = Color(0xFFE9EBF8), surface = Color(0xFF11132A), onSurface = Color(0xFFE9EBF8), onSurfaceVariant = Color(0xFFA9B0D2),
    surfaceContainerLowest = Color(0xFF1A1E3D), surfaceContainerLow = Color(0xFF13162F), surfaceContainer = Color(0xFF1A1E3D), surfaceContainerHigh = Color(0xFF1F2447), surfaceContainerHighest = Color(0xFF30365F),
    outline = Color(0xFF727BA8), outlineVariant = Color(0xFF30365F), error = Color(0xFFFF8E95), surfaceTint = Color.Transparent)

@Composable
fun AppTheme(content: @Composable () -> Unit) = MaterialTheme(if (isSystemInDarkTheme()) Dark else Light, typography = Type, content = content)

@Composable
fun stateColor(state: String): Color = if (isSystemInDarkTheme()) when (state) { "ok" -> Color(0xFF5DD497); "warning" -> Color(0xFFF7C04A); "critical" -> Color(0xFFFF8E95); else -> Color(0xFFA9B0D2) }
    else when (state) { "ok" -> Color(0xFF137A45); "warning" -> Color(0xFF8A5300); "critical" -> Color(0xFFB81F2C); else -> Color(0xFF535A7A) }
@Composable
private fun markColor(severity: String): Color = if (severity == "critical") Color(if (isSystemInDarkTheme()) 0xFFF2616B else 0xFFD32F3C) else Color(if (isSystemInDarkTheme()) 0xFFF5B731 else 0xFFE39A00)

/** Couleurs du bandeau : elles disent l'état général. */
@Composable
fun heroColors(state: String): Pair<Color, Color> = when (state) {
    "critical" -> Color(0xFFB81F2C) to Color.White
    "warning" -> Color(0xFFF5B731) to Color(0xFF2A1D00)
    else -> Color(if (isSystemInDarkTheme()) 0xFF2B3380 else 0xFF20265E) to Color.White
}

/** Peint l'arrière de la barre d'état du téléphone et y garde des icônes lisibles. */
@Composable
fun StatusBar(state: String) {
    val (back, front) = heroColors(state)
    val view = LocalView.current
    SideEffect { (view.context as? Activity)?.let { WindowCompat.getInsetsController(it.window, view).isAppearanceLightStatusBars = front != Color.White } }
    Spacer(Modifier.fillMaxWidth().background(back).windowInsetsTopHeight(WindowInsets.statusBars))
}

@Composable
fun Hero(state: String, title: String, lead: String, action: @Composable () -> Unit = {}, content: @Composable ColumnScope.() -> Unit = {}) {
    val (back, front) = heroColors(state)
    CompositionLocalProvider(LocalContentColor provides front) {
        Column(Modifier.fillMaxWidth().background(back).padding(20.dp, 4.dp, 20.dp, 24.dp)) {
            Row(Modifier.fillMaxWidth().heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
                Text("alwaysProtected", Modifier.weight(1f), style = MaterialTheme.typography.titleMedium)
                action()
            }
            Spacer(Modifier.height(12.dp))
            Text(title, style = MaterialTheme.typography.displaySmall)
            if (lead.isNotEmpty()) Text(lead, Modifier.padding(top = 8.dp), style = MaterialTheme.typography.bodyLarge)
            content()
        }
    }
}

@Composable
fun Panel(content: @Composable ColumnScope.() -> Unit) =
    Surface(Modifier.fillMaxWidth(), RoundedCornerShape(14.dp), MaterialTheme.colorScheme.surfaceContainerLowest) { Column(content = content) }

@Composable
fun StateLabel(state: String, label: String) = Row(verticalAlignment = Alignment.CenterVertically) {
    val color = stateColor(state)
    @DrawableRes val icon = when (state) { "ok" -> R.drawable.ic_ok; "warning" -> R.drawable.ic_warning; "critical" -> R.drawable.ic_critical; else -> R.drawable.ic_unknown }
    Icon(painterResource(icon), null, Modifier.size(20.dp), color)
    Text(label, Modifier.padding(start = 6.dp), color, style = MaterialTheme.typography.labelLarge)
}

class Mark(val severity: String, val title: String, val opened: Long, val resolved: Long?)

/** Alertes des dernières 24 heures : une alerte grave occupe toute la hauteur, une alerte simple la moitié. */
@Composable
fun Strip(marks: List<Mark>, now: Long, modifier: Modifier = Modifier, height: Int = 20, single: Color? = null) {
    val track = single?.copy(alpha = 0.18f) ?: MaterialTheme.colorScheme.surfaceContainerHighest
    val critical = single ?: markColor("critical")
    val warning = single ?: markColor("warning")
    val label = if (marks.isEmpty()) "Aucune alerte sur 24 heures" else "Alertes sur 24 heures : " + marks.joinToString(" ; ") { "${it.title}, ${if (it.resolved == null) "en cours" else "résolue à ${hour(it.resolved)}"}" }
    Canvas(modifier.fillMaxWidth().height(height.dp).clip(RoundedCornerShape(if (height > 30) 8.dp else 5.dp)).background(track).semantics { contentDescription = label }) {
        fun at(ms: Long) = ((ms - now + DAY).toFloat() / DAY).coerceIn(0f, 1f) * size.width
        for (m in marks.sortedBy { it.severity == "critical" }) {
            val x = at(m.opened).coerceAtMost(size.width - 4.dp.toPx())
            val h = if (m.severity == "critical") size.height else size.height / 2
            drawRect(if (m.severity == "critical") critical else warning, Offset(x, size.height - h), Size((at(m.resolved ?: now) - x).coerceAtLeast(4.dp.toPx()), h))
        }
    }
}
const val DAY = 86_400_000L
fun hour(ms: Long): String = DateFormat.getTimeInstance(DateFormat.SHORT).format(Date(ms))

/** Jauge avec un repère au seuil d'alerte. */
@Composable
fun Gauge(label: String, percent: Double, modifier: Modifier = Modifier, limit: Double? = null, worse: Double? = null) {
    val severity = if (worse != null && percent >= worse) "critical" else if (limit != null && percent >= limit) "warning" else ""
    val fill = if (severity.isEmpty()) MaterialTheme.colorScheme.primary else markColor(severity)
    val track = MaterialTheme.colorScheme.surfaceContainerHighest
    val tick = MaterialTheme.colorScheme.onSurface
    Column(modifier.semantics(mergeDescendants = true) {}) {
        Row(Modifier.fillMaxWidth()) {
            Text(label, Modifier.weight(1f), MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.bodySmall)
            Text("${percent.roundToInt()} %", color = if (severity.isEmpty()) tick else stateColor(severity), style = MaterialTheme.typography.titleSmall)
        }
        Canvas(Modifier.fillMaxWidth().padding(top = 2.dp).height(14.dp)) {
            val h = 8.dp.toPx()
            val top = (size.height - h) / 2
            val r = androidx.compose.ui.geometry.CornerRadius(h / 2)
            drawRoundRect(track, Offset(0f, top), Size(size.width, h), r)
            drawRoundRect(fill, Offset(0f, top), Size(size.width * (percent / 100).toFloat().coerceIn(0f, 1f), h), r)
            if (limit != null) drawRect(tick, Offset(size.width * (limit / 100).toFloat().coerceIn(0f, 1f) - 1.dp.toPx(), 0f), Size(2.dp.toPx(), size.height))
        }
    }
}
