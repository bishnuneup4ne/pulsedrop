package com.bylane.app.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.ui.Alignment
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Chat
import androidx.compose.material.icons.filled.Download
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.FolderOpen
import androidx.compose.material.icons.filled.HelpOutline
import androidx.compose.material.icons.filled.Home
import androidx.compose.material.icons.filled.Info
import androidx.compose.material.icons.filled.NotificationsActive
import androidx.compose.material.icons.filled.Radar
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.filled.SwapHoriz
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import com.bylane.app.ui.theme.LocalLaneColors

/**
 * Every place the app can take you. Five of them are bottom tabs (Instagram-style, no drawer);
 * the rest are secondary pages reached from a tab — Devices from Home/Settings, Send/Receive
 * as the two halves of Files, Notifications/Help/About from Settings.
 */
enum class LaneSection(
    val title: String,
    val icon: ImageVector,
    val tag: String
) {
    HOME("Home", Icons.Filled.Home, "section_home"),
    FILES("Files", Icons.Filled.FolderOpen, "section_files"),
    MESSAGES("Messages", Icons.AutoMirrored.Filled.Chat, "section_messages"),
    TRANSFERS("Activity", Icons.Filled.SwapHoriz, "section_transfers"),
    SETTINGS("Settings", Icons.Filled.Settings, "section_settings"),
    DEVICES("Devices", Icons.Filled.Radar, "section_devices"),
    SEND_FILES("Send files", Icons.AutoMirrored.Filled.Send, "section_send"),
    RECEIVE_FILES("Receive files", Icons.Filled.Download, "section_receive"),
    NOTIFICATIONS("Notifications", Icons.Filled.NotificationsActive, "section_notifications"),
    HELP("Help & support", Icons.Filled.HelpOutline, "section_help"),
    ABOUT("About ByLane", Icons.Filled.Info, "section_about");

    val isTab: Boolean get() = this in bottomTabs

    /** The bottom tab that stays highlighted while this section is open. */
    val parentTab: LaneSection
        get() = when (this) {
            DEVICES, TRANSFERS -> HOME
            SEND_FILES, RECEIVE_FILES -> FILES
            NOTIFICATIONS, HELP, ABOUT -> SETTINGS
            else -> this
        }

    companion object {
        val bottomTabs = listOf(HOME, FILES, MESSAGES, SETTINGS)
    }
}

/**
 * v5 Apple/iOS tab bar: translucent surface, hairline top edge, selected tab in iOS blue,
 * unselected grey, and the centre Scan as a raised filled-blue circle (an action, not a
 * destination). Badge only ever carries a real count.
 */
@Composable
fun LaneBottomBar(
    selected: LaneSection,
    badges: Map<LaneSection, Int>,
    liveTransfers: Boolean,
    onSelect: (LaneSection) -> Unit,
    onScan: () -> Unit = {},
    modifier: Modifier = Modifier
) {
    val c = LocalLaneColors.current
    Column(
        modifier = modifier
            .fillMaxWidth()
            .background(c.surface.copy(alpha = 0.92f))
    ) {
        Box(
            Modifier
                .fillMaxWidth()
                .height(1.dp)
                .background(c.borderSubtle)
        )
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(top = 6.dp, bottom = 10.dp),
            verticalAlignment = Alignment.Top
        ) {
            LaneSection.bottomTabs.forEachIndexed { index, tab ->
                if (index == 2) {
                    // Centre Scan: opens the QR scanner, never a selected state.
                    Column(
                        horizontalAlignment = Alignment.CenterHorizontally,
                        modifier = Modifier
                            .weight(1f)
                            .clickable(onClick = onScan)
                            .testTag("tab_scan")
                    ) {
                        Box(
                            modifier = Modifier
                                .offset(y = (-14).dp)
                                .size(56.dp)
                                .clip(CircleShape)
                                .background(c.accent),
                            contentAlignment = Alignment.Center
                        ) {
                            Icon(
                                androidx.compose.material.icons.Icons.Filled.QrCodeScanner,
                                contentDescription = "Scan QR code",
                                tint = c.onAccent,
                                modifier = Modifier.size(26.dp)
                            )
                        }
                        Text(
                            "Scan",
                            fontSize = 10.sp,
                            fontWeight = FontWeight.Medium,
                            color = c.textSecondary,
                            maxLines = 1,
                            modifier = Modifier.offset(y = (-10).dp)
                        )
                    }
                }
                val isSelected = selected.parentTab == tab
                val tint = if (isSelected) c.accent else c.textTertiary
                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    modifier = Modifier
                        .weight(1f)
                        .clickable { onSelect(tab) }
                        .padding(top = 2.dp)
                        .testTag("tab_${tab.name.lowercase()}")
                ) {
                    LaneBadgeBox(
                        count = badges[tab] ?: 0,
                        live = tab == LaneSection.HOME && liveTransfers,
                        icon = tab.icon,
                        tint = tint
                    )
                    Spacer(Modifier.height(2.dp))
                    Text(
                        tab.title,
                        fontSize = 10.sp,
                        fontWeight = FontWeight.Medium,
                        color = tint,
                        maxLines = 1
                    )
                }
            }
        }
    }
}

/** A count over the cap reads "99+" rather than lying about the number. */
@Composable
fun LaneBadgeBox(
    count: Int,
    live: Boolean,
    icon: ImageVector,
    modifier: Modifier = Modifier,
    tint: Color = Color.Unspecified
) {
    BadgedBox(
        modifier = modifier,
        badge = {
            when {
                count > 0 -> Badge(
                    containerColor = LocalLaneColors.current.accent,
                    contentColor = LocalLaneColors.current.onAccent
                ) { Text(if (count > 99) "99+" else count.toString()) }
                live -> Badge(
                    modifier = Modifier.size(10.dp),
                    containerColor = LocalLaneColors.current.success,
                    contentColor = LocalLaneColors.current.onAccent
                )
            }
        }
    ) {
        Icon(icon, contentDescription = null, tint = tint, modifier = Modifier.size(25.dp))
    }
}
