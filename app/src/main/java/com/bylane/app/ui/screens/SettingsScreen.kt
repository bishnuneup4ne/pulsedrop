package com.bylane.app.ui.screens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Download
import androidx.compose.material.icons.filled.FolderOpen
import androidx.compose.material.icons.filled.Info
import androidx.compose.material.icons.filled.Key
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Security
import androidx.compose.material.icons.filled.TrendingUp
import androidx.compose.material.icons.filled.HelpOutline
import androidx.compose.material.icons.filled.NotificationsActive
import androidx.compose.material.icons.filled.DarkMode
import androidx.compose.material.icons.filled.Palette
import androidx.compose.material.icons.filled.ContentPaste
import androidx.compose.material.icons.filled.FolderSync
import androidx.compose.material.icons.filled.Link
import androidx.compose.material.icons.filled.Groups
import androidx.compose.material.icons.filled.VerifiedUser
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.bylane.app.BuildConfig
import com.bylane.app.model.PendingUploadInfo
import com.bylane.app.ui.UiServerState
import com.bylane.app.ui.components.LaneButton
import com.bylane.app.ui.components.LaneButtonTone
import com.bylane.app.ui.components.LaneCard
import com.bylane.app.ui.components.LaneRow
import com.bylane.app.ui.components.LaneRowDivider
import com.bylane.app.ui.components.LaneRowGroup
import com.bylane.app.ui.components.LaneRowLabel
import com.bylane.app.ui.components.SecureWindowEffect
import com.bylane.app.ui.theme.LocalLaneColors
import com.bylane.app.ui.theme.LaneSpacing
import com.bylane.app.update.UpdateInfo

private fun bytesLabel(bytes: Long): String = when {
    bytes >= 1_000_000_000 -> String.format("%.1f GB", bytes / 1_000_000_000.0)
    bytes >= 1_000_000 -> String.format("%.1f MB", bytes / 1_000_000.0)
    bytes >= 1_000 -> String.format("%.0f KB", bytes / 1_000.0)
    else -> "$bytes B"
}

/** Instagram's toggle: the switch rides at the end of the row, styled from the semantic palette. */
@Composable
private fun RowSwitch(
    checked: Boolean,
    label: String,
    onCheckedChange: (Boolean) -> Unit
) {
    val c = LocalLaneColors.current
    Switch(
        checked = checked,
        onCheckedChange = onCheckedChange,
        modifier = Modifier.semantics { contentDescription = label },
        colors = SwitchDefaults.colors(
            checkedTrackColor = c.accent,
            checkedThumbColor = c.onAccent,
            uncheckedTrackColor = c.borderStrong,
            uncheckedThumbColor = c.surfaceElevated,
            uncheckedBorderColor = c.borderSubtle
        )
    )
}

/**
 * Every switch here drives a real behaviour: the theme store, the server's upload gate, the
 * PIN the browser sees, the update checker. Nothing decorative, nothing that needs a restart.
 * Laid out as Instagram's "Settings and activity": a small gray label, then rows of
 * icon + title + subtitle with a switch (or a chevron) at the end, hairlines inset to the text.
 */
@Composable
fun SettingsSheet(
    serverState: UiServerState,
    pendingUploads: List<PendingUploadInfo>,
    pairedCount: Int,
    updateInfo: UpdateInfo?,
    updateStatus: String?,
    onAutoAcceptChange: (Boolean) -> Unit,
    onAcceptUpload: (String) -> Unit,
    onDeclineUpload: (String) -> Unit,
    onCheckUpdate: () -> Unit,
    onSetPinRequired: (Boolean) -> Unit,
    onRegeneratePin: () -> Unit,
    onOpenDevices: () -> Unit,
    onOpenServer: () -> Unit,
    onOpenRooms: (() -> Unit)? = null,
    onOpenClipboard: (() -> Unit)? = null,
    onOpenNotifications: (() -> Unit)? = null,
    onOpenHelp: (() -> Unit)? = null,
    onOpenAbout: (() -> Unit)? = null,
    appLockEnabled: Boolean = false,
    onAppLockChange: (Boolean) -> Unit = {},
    modifier: Modifier = Modifier
) {
    val c = LocalLaneColors.current
    // The current browser PIN is printed in a subtitle below; keep it out of
    // screenshots and the recents thumbnail while this sheet is visible.
    if (serverState.isPinRequired) SecureWindowEffect()
    Column(
        modifier = modifier
            .fillMaxWidth()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = LaneSpacing.lg.dp)
            .padding(bottom = LaneSpacing.xl.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp)
    ) {
        // ── Profile ─────────────────────────────────────────────────────────
        val profileContext = androidx.compose.ui.platform.LocalContext.current
        val avatarPicker = androidx.activity.compose.rememberLauncherForActivityResult(
            contract = androidx.activity.result.contract.ActivityResultContracts.OpenDocument()
        ) { uri ->
            if (uri != null) com.bylane.app.ui.components.ProfileStore.save(profileContext, uri)
        }
        LaneRowLabel("Profile")
        LaneRowGroup {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 12.dp)
            ) {
                com.bylane.app.ui.components.ProfileAvatar(
                    name = serverState.deviceName,
                    size = 52.dp,
                    onClick = { avatarPicker.launch(arrayOf("image/*")) }
                )
                Spacer(Modifier.padding(horizontal = 6.dp))
                Column(Modifier.weight(1f)) {
                    Text(
                        serverState.deviceName,
                        style = MaterialTheme.typography.titleMedium,
                        color = c.textPrimary
                    )
                    Text(
                        "Profile picture shown in the header and nearby",
                        style = MaterialTheme.typography.bodySmall,
                        color = c.textSecondary
                    )
                }
                LaneButton(
                    label = "Change photo",
                    tone = LaneButtonTone.Quiet,
                    onClick = { avatarPicker.launch(arrayOf("image/*")) },
                    modifier = Modifier.testTag("settings_change_photo")
                )
            }
        }

        // ── Files ───────────────────────────────────────────────────────────
        LaneRowLabel("Files")
        LaneRowGroup {
            LaneRow(
                title = "Accept files automatically",
                icon = Icons.Default.Download,
                subtitle = "Turn off to approve every file on the phone first",
                onClick = { onAutoAcceptChange(!serverState.autoAcceptTransfers) },
                trailing = {
                    RowSwitch(
                        checked = serverState.autoAcceptTransfers,
                        label = "Accept files automatically",
                        onCheckedChange = onAutoAcceptChange
                    )
                },
                modifier = Modifier.testTag("settings_auto_accept")
            )
        }
        if (pendingUploads.isNotEmpty()) {
            Spacer(Modifier.height(LaneSpacing.xs.dp))
            pendingUploads.forEach { upload ->
                LaneCard(modifier = Modifier.fillMaxWidth()) {
                    Column {
                        Text(
                            text = upload.fileName,
                            style = MaterialTheme.typography.titleSmall,
                            color = c.textPrimary,
                            maxLines = 1
                        )
                        Text(
                            text = "${bytesLabel(upload.fileSize)} · from ${upload.fromDevice}",
                            style = MaterialTheme.typography.bodySmall,
                            color = c.textSecondary
                        )
                        Row(
                            horizontalArrangement = Arrangement.spacedBy(LaneSpacing.sm.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            modifier = Modifier.padding(top = LaneSpacing.sm.dp)
                        ) {
                            LaneButton(
                                label = "Accept",
                                onClick = { onAcceptUpload(upload.id) },
                                modifier = Modifier.testTag("pending_accept_${upload.id}")
                            )
                            LaneButton(
                                label = "Decline",
                                onClick = { onDeclineUpload(upload.id) },
                                tone = LaneButtonTone.Danger,
                                modifier = Modifier.testTag("pending_decline_${upload.id}")
                            )
                        }
                    }
                }
            }
        }

        // ── Security ────────────────────────────────────────────────────────
        LaneRowLabel("Security")
        LaneRowGroup {
            LaneRow(
                title = "Require PIN in browsers",
                icon = Icons.Default.Key,
                subtitle = if (serverState.isPinRequired)
                    "PIN ${serverState.pin} — anyone opening the address must type it"
                else "The address opens without a code",
                onClick = { onSetPinRequired(!serverState.isPinRequired) },
                trailing = {
                    RowSwitch(
                        checked = serverState.isPinRequired,
                        label = "Require PIN in browsers",
                        onCheckedChange = onSetPinRequired
                    )
                },
                modifier = Modifier.testTag("settings_pin_required")
            )
            LaneRowDivider(insetStart = 52)
            LaneRow(
                title = "New PIN",
                icon = Icons.Default.Refresh,
                subtitle = "Replaces the current browser code",
                onClick = onRegeneratePin,
                modifier = Modifier.testTag("settings_regenerate_pin")
            )
            LaneRowDivider(insetStart = 52)
            LaneRow(
                title = "App lock",
                icon = Icons.Default.Security,
                subtitle = if (appLockEnabled)
                    "Biometrics or device PIN guard PIN changes and paired devices"
                else "Off — anyone holding the unlocked phone can change security settings",
                onClick = { onAppLockChange(!appLockEnabled) },
                trailing = {
                    RowSwitch(
                        checked = appLockEnabled,
                        label = "App lock",
                        onCheckedChange = onAppLockChange
                    )
                },
                modifier = Modifier.testTag("settings_app_lock")
            )
            LaneRowDivider(insetStart = 52)
            LaneRow(
                title = "Paired devices",
                icon = Icons.Default.Security,
                subtitle = if (pairedCount == 0)
                    "None yet — pair from Devices on Home"
                else "$pairedCount trusted ${if (pairedCount == 1) "phone" else "phones"}",
                onClick = onOpenDevices,
                modifier = Modifier.testTag("settings_open_devices")
            )
        }

        // ── Server ──────────────────────────────────────────────────────────
        LaneRowLabel("Server")
        LaneRowGroup {
            LaneRow(
                title = "Open the server card",
                icon = Icons.Default.FolderOpen,
                subtitle = "${serverState.ipAddress}:${serverState.port} · ${
                    if (serverState.isRunning) "serving now" else "not serving"
                }",
                onClick = onOpenServer,
                modifier = Modifier.testTag("settings_open_server")
            )
        }

        // ── Updates ─────────────────────────────────────────────────────────
        LaneRowLabel("Updates")
        LaneRowGroup {
            LaneRow(
                title = "ByLane v${BuildConfig.VERSION_NAME} (build ${BuildConfig.VERSION_CODE})",
                icon = Icons.Default.Info,
                subtitle = updateStatus,
                showChevron = false
            )
            if (updateInfo != null) {
                LaneRowDivider(insetStart = 52)
                LaneRow(
                    title = "v${updateInfo.versionName} is available",
                    icon = Icons.Default.TrendingUp,
                    titleColor = c.accent,
                    showChevron = false
                )
            }
            LaneRowDivider(insetStart = 52)
            LaneRow(
                title = "Check for updates",
                icon = Icons.Default.Refresh,
                onClick = onCheckUpdate,
                showChevron = false,
                modifier = Modifier.testTag("settings_check_update")
            )
        }

        // ── Appearance ───────────────────────────────────────────────────────
        val appearancePrefs = androidx.compose.ui.platform.LocalContext.current
            .getSharedPreferences(com.bylane.app.ui.theme.LaneAppearance.PREFS, android.content.Context.MODE_PRIVATE)
        var appearanceTick by androidx.compose.runtime.remember { androidx.compose.runtime.mutableStateOf(0) }
        val themeMode = androidx.compose.runtime.remember(appearanceTick) {
            appearancePrefs.getString("mode", "system") ?: "system"
        }
        val accentName = androidx.compose.runtime.remember(appearanceTick) {
            appearancePrefs.getString("accent", "ByLane blue") ?: "ByLane blue"
        }
        var protocolNote by androidx.compose.runtime.remember { androidx.compose.runtime.mutableStateOf<String?>(null) }
        LaneRowLabel("Appearance")
        LaneRowGroup {
            LaneRow(
                title = "Accent colour",
                icon = Icons.Default.Palette,
                subtitle = accentName,
                onClick = {
                    val names = com.bylane.app.ui.theme.LaneAppearance.accents.map { it.first }
                    val next = names[(names.indexOf(accentName) + 1) % names.size]
                    appearancePrefs.edit().putString("accent", next).apply(); appearanceTick++
                },
                modifier = Modifier.testTag("settings_accent")
            )
        }

        // ── Features ─────────────────────────────────────────────────────────
        LaneRowLabel("Features")
        LaneRowGroup {
            if (onOpenRooms != null) {
                LaneRow(
                    title = "Rooms",
                    icon = Icons.Default.Groups,
                    subtitle = "Group chats and group calls with paired phones",
                    onClick = onOpenRooms,
                    modifier = Modifier.testTag("settings_open_rooms")
                )
                LaneRowDivider(insetStart = 52)
            }
            if (onOpenClipboard != null) {
                LaneRow(
                    title = "Clipboard sync",
                    icon = Icons.Default.ContentPaste,
                    subtitle = "Text shared with paired phones lives in Messages",
                    onClick = onOpenClipboard,
                    modifier = Modifier.testTag("settings_open_clipboard")
                )
                LaneRowDivider(insetStart = 52)
            }
            LaneRow(
                title = "Device trust list",
                icon = Icons.Default.VerifiedUser,
                subtitle = "Verified and unverified paired phones",
                onClick = onOpenDevices,
                modifier = Modifier.testTag("settings_trust_list")
            )
            LaneRowDivider(insetStart = 52)
            LaneRow(
                title = "Watch-folder auto-sync",
                icon = Icons.Default.FolderSync,
                subtitle = "Needs folder-sync protocol support — not in this build yet",
                onClick = { protocolNote = "Watch-folder auto-sync needs a folder-sync protocol between devices, which this build does not have yet. Nothing is synced in the background." },
                modifier = Modifier.testTag("settings_watch_folder")
            )
            LaneRowDivider(insetStart = 52)
            LaneRow(
                title = "Expiring drop links",
                icon = Icons.Default.Link,
                subtitle = "Needs drop-link protocol support — not in this build yet",
                onClick = { protocolNote = "Expiring drop links need server-issued, expiring link tokens, which this build does not have yet. Use the address QR and PIN on Home instead." },
                modifier = Modifier.testTag("settings_drop_links")
            )
        }
        protocolNote?.let { note ->
            androidx.compose.material3.AlertDialog(
                onDismissRequest = { protocolNote = null },
                title = { Text("Not yet available") },
                text = { Text(note) },
                confirmButton = {
                    androidx.compose.material3.TextButton(onClick = { protocolNote = null }) { Text("OK") }
                }
            )
        }

        // ── More ─────────────────────────────────────────────────────────────
        if (onOpenNotifications != null || onOpenHelp != null || onOpenAbout != null) {
            LaneRowLabel("More")
            LaneRowGroup {
                if (onOpenNotifications != null) {
                    LaneRow(
                        title = "Notifications",
                        icon = Icons.Default.NotificationsActive,
                        subtitle = "What ByLane may alert you about",
                        onClick = onOpenNotifications,
                        modifier = Modifier.testTag("settings_open_notifications")
                    )
                }
                if (onOpenHelp != null) {
                    if (onOpenNotifications != null) LaneRowDivider(insetStart = 52)
                    LaneRow(
                        title = "Help & support",
                        icon = Icons.Default.HelpOutline,
                        subtitle = "Guides, hotspot setup, reporting a problem",
                        onClick = onOpenHelp,
                        modifier = Modifier.testTag("settings_open_help")
                    )
                }
                if (onOpenAbout != null) {
                    LaneRowDivider(insetStart = 52)
                    LaneRow(
                        title = "About ByLane",
                        icon = Icons.Default.Info,
                        subtitle = "Version, licence and links",
                        onClick = onOpenAbout,
                        modifier = Modifier.testTag("settings_open_about")
                    )
                }
            }
        }

        Spacer(Modifier.height(8.dp))
    }
}
