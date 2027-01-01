package com.bylane.app.ui.screens

import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.os.Build
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.BugReport
import androidx.compose.material.icons.filled.Call
import androidx.compose.material.icons.filled.CallEnd
import androidx.compose.material.icons.filled.Notifications
import androidx.compose.material.icons.filled.ScreenShare
import androidx.compose.material.icons.filled.Wifi
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import com.bylane.app.ui.components.LaneButton
import com.bylane.app.ui.components.LaneButtonTone
import com.bylane.app.ui.components.LaneCard
import com.bylane.app.ui.components.LaneRow
import com.bylane.app.ui.components.LaneRowDivider
import com.bylane.app.ui.components.LaneRowGroup
import com.bylane.app.ui.components.LaneRowLabel
import com.bylane.app.ui.components.LaneStatus
import com.bylane.app.ui.components.LaneStatusTone
import com.bylane.app.ui.theme.LocalLaneColors
import com.bylane.app.ui.theme.LaneSpacing

// ── What this app actually posts ──────────────────────────────────────────

internal data class NotificationFact(
    val id: String,
    val label: String,
    val whenItAppears: String,
    val defaultImportance: Int
)

/**
 * Every notification channel the code creates, and only these. A sixth row would be a
 * capability the app does not have; the server, share, call, ended-call and crash channels
 * are all of it.
 */
internal val NOTIFICATION_FACTS = listOf(
    NotificationFact(
        id = "webdrop_server_channel",
        label = "Server running",
        whenItAppears = "Persistent while the server is on, showing its address.",
        defaultImportance = NotificationManager.IMPORTANCE_LOW
    ),
    NotificationFact(
        id = "localdrop_screen_share",
        label = "Screen sharing",
        whenItAppears = "Stays while the screen is shared, with a stop control.",
        defaultImportance = NotificationManager.IMPORTANCE_LOW
    ),
    NotificationFact(
        id = "bylane_call",
        label = "Calls",
        whenItAppears = "Rings when a call arrives and stays while it runs.",
        defaultImportance = NotificationManager.IMPORTANCE_HIGH
    ),
    NotificationFact(
        id = "bylane_call_ended",
        label = "Ended calls",
        whenItAppears = "Posted once when a call ends, with its duration.",
        defaultImportance = NotificationManager.IMPORTANCE_DEFAULT
    ),
    NotificationFact(
        id = "bylane_crash",
        label = "Crash reports",
        whenItAppears = "Only after an unexpected stop, pointing at the saved report.",
        defaultImportance = NotificationManager.IMPORTANCE_HIGH
    )
)

internal fun importanceLabel(importance: Int): String = when (importance) {
    NotificationManager.IMPORTANCE_NONE -> "Turned off"
    NotificationManager.IMPORTANCE_MIN -> "Minimal"
    NotificationManager.IMPORTANCE_LOW -> "Silent"
    NotificationManager.IMPORTANCE_DEFAULT -> "Default"
    NotificationManager.IMPORTANCE_HIGH -> "Alerting"
    else -> "Unknown to this app"
}

/**
 * A channel that has never been created is not "off" — it just has not existed yet, because
 * its event never happened. Saying otherwise would invent a state.
 *
 * Below API 26 there are no channels at all, and `name`/`importance` are methods the platform
 * does not have: the same sentence would promise a channel that never arrives, and calling it
 * would crash an Android 7 device on the way to the screen.
 */
internal fun channelStateLine(fact: NotificationFact, channel: NotificationChannel?): String = when {
    Build.VERSION.SDK_INT < Build.VERSION_CODES.O ->
        "This Android version has no channels — control is per app in system settings."
    channel == null -> "Not created yet — it appears the first time this happens."
    else -> "${channel.name}: ${importanceLabel(channel.importance)}"
}

/** The leading icon for a channel, chosen from what that channel actually announces. */
internal fun channelIcon(id: String): ImageVector = when (id) {
    "webdrop_server_channel" -> Icons.Default.Wifi
    "localdrop_screen_share" -> Icons.Default.ScreenShare
    "bylane_call" -> Icons.Default.Call
    "bylane_call_ended" -> Icons.Default.CallEnd
    "bylane_crash" -> Icons.Default.BugReport
    else -> Icons.Default.Notifications
}

// ── Screen ────────────────────────────────────────────────────────────────

@Composable
fun NotificationScreen(
    permissionGranted: Boolean,
    onRequestPermission: () -> Unit,
    onOpenSystemSettings: () -> Unit
) {
    val c = LocalLaneColors.current
    val context = LocalContext.current

    // Channel state is read live: the user can change any of it in system settings without
    // the app knowing, so the screen re-reads when asked rather than caching at startup.
    var readTick by remember { mutableIntStateOf(0) }
    val channels = remember(readTick, context) {
        // `getNotificationChannel` is API 26: on Android 7 the method does not exist, so the answer
        // here is "nothing to report per channel", not an exception caught on the way past.
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) emptyMap()
        else {
            val manager = context.getSystemService(NotificationManager::class.java)
            NOTIFICATION_FACTS.associate { fact -> fact.id to manager?.getNotificationChannel(fact.id) }
        }
    }

    LazyColumn(
        modifier = Modifier
            .fillMaxSize()
            .testTag("notif_list"),
        contentPadding = PaddingValues(
            start = LaneSpacing.lg.dp,
            end = LaneSpacing.lg.dp,
            bottom = LaneSpacing.xl.dp
        ),
        verticalArrangement = Arrangement.spacedBy(LaneSpacing.md.dp)
    ) {
        item {
            Column(
                Modifier
                    .fillMaxWidth()
                    .padding(top = LaneSpacing.lg.dp)
                    .testTag("notif_header")
            ) {
                LaneButton(
                    label = "Read channel states again",
                    onClick = { readTick++ },
                    tone = LaneButtonTone.Neutral,
                    icon = Icons.Filled.Notifications,
                    modifier = Modifier
                        .padding(top = LaneSpacing.md.dp)
                        .testTag("notif_recheck")
                )
            }
        }

        // ── Permission ─────────────────────────────────────────────────────
        item { LaneRowLabel("Permission") }

        item {
            LaneCard(modifier = Modifier.fillMaxWidth().testTag("notif_permission_card")) {
                Column(verticalArrangement = Arrangement.spacedBy(LaneSpacing.sm.dp)) {
                    LaneStatus(
                        text = if (permissionGranted) "Notifications allowed" else "Notifications blocked",
                        tone = if (permissionGranted) LaneStatusTone.Positive else LaneStatusTone.Negative,
                        modifier = Modifier.testTag("notif_permission_status")
                    )
                    Text(
                        if (permissionGranted) {
                            "Each channel below can still be turned off in system settings."
                        } else {
                            "Android 13+ hides every notification this app posts, including " +
                                "the persistent server one."
                        },
                        style = MaterialTheme.typography.bodySmall,
                        color = c.textSecondary
                    )
                    LaneButton(
                        label = "Ask Android again",
                        onClick = onRequestPermission,
                        enabled = !permissionGranted,
                        disabledReason = "Already allowed — change it in system settings instead.",
                        tone = LaneButtonTone.Neutral,
                        modifier = Modifier.testTag("notif_ask")
                    )
                    LaneButton(
                        label = "System notification settings",
                        onClick = onOpenSystemSettings,
                        tone = LaneButtonTone.Quiet,
                        modifier = Modifier.testTag("notif_system")
                    )
                }
            }
        }

        // ── Channels ───────────────────────────────────────────────────────
        item { LaneRowLabel("What this app notifies about") }

        item {
            LaneRowGroup {
                NOTIFICATION_FACTS.forEachIndexed { index, fact ->
                    if (index > 0) LaneRowDivider(insetStart = 52)
                    val channel = channels[fact.id]
                    val turnedOff = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
                        channel?.importance == NotificationManager.IMPORTANCE_NONE
                    LaneRow(
                        title = fact.label,
                        icon = channelIcon(fact.id),
                        iconTint = if (turnedOff) c.danger else c.textSecondary,
                        subtitle = fact.whenItAppears,
                        detail = channelStateLine(fact, channel),
                        showChevron = false,
                        modifier = Modifier.testTag("notif_channel_${fact.id}")
                    )
                }
            }
        }

        // ── What never notifies ────────────────────────────────────────────
        item { LaneRowLabel("What never sends a notification") }

        item {
            LaneCard(modifier = Modifier.fillMaxWidth().testTag("notif_silence_card")) {
                Column(verticalArrangement = Arrangement.spacedBy(LaneSpacing.xs.dp)) {
                    Text(
                        "• Chat messages: the app only refreshes chats while it is open.",
                        style = MaterialTheme.typography.bodySmall,
                        color = c.textSecondary
                    )
                    Text(
                        "• Finished transfers: announced only in the server notification.",
                        style = MaterialTheme.typography.bodySmall,
                        color = c.textSecondary
                    )
                    Text(
                        "• Updates and pairing requests: shown in-app only.",
                        style = MaterialTheme.typography.bodySmall,
                        color = c.textSecondary
                    )
                }
            }
        }

        // ── No history ─────────────────────────────────────────────────────
        item { LaneRowLabel("History") }

        item {
            LaneCard(modifier = Modifier.fillMaxWidth().testTag("notif_history_card")) {
                Column(verticalArrangement = Arrangement.spacedBy(LaneSpacing.sm.dp)) {
                    Text(
                        "ByLane keeps no log of the notifications it posted. The events it " +
                            "does record are on the Transfers page.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = c.textSecondary
                    )
                }
            }
        }
    }
}
