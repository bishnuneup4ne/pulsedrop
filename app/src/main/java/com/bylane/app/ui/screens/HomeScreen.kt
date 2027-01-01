package com.bylane.app.ui.screens

import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.wrapContentWidth
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.ArrowForward
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Description
import androidx.compose.material.icons.filled.Error
import androidx.compose.material.icons.filled.ScreenShare
import androidx.compose.material.icons.filled.QrCodeScanner
import androidx.compose.material.icons.filled.Radar
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.Download
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.bylane.app.data.TransferHistoryEntity
import com.bylane.app.model.PairedDevice
import com.bylane.app.model.PeerDevice
import com.bylane.app.model.PendingUploadInfo
import com.bylane.app.model.SharedFile
import com.bylane.app.model.TransferDirection
import com.bylane.app.model.TransferItem
import com.bylane.app.model.TransferStatus
import com.bylane.app.ui.UiServerState
import com.bylane.app.ui.components.ActiveTransfersCard
import com.bylane.app.ui.components.LaneButton
import com.bylane.app.ui.components.LaneButtonTone
import com.bylane.app.ui.components.LaneCard
import com.bylane.app.ui.components.LaneChip
import com.bylane.app.ui.components.LaneSearchField
import com.bylane.app.ui.components.LaneInlineBanner
import com.bylane.app.ui.components.LaneRow
import com.bylane.app.ui.components.LaneRowDivider
import com.bylane.app.ui.components.LaneRowLabel
import com.bylane.app.ui.components.LaneSection
import com.bylane.app.ui.components.LaneStatusTone
import com.bylane.app.ui.components.RadarHero
import com.bylane.app.ui.components.laneNavy
import com.bylane.app.ui.theme.LocalLaneColors
import com.bylane.app.ui.theme.LaneSpacing
import com.bylane.app.update.UpdateInfo
import com.bylane.app.util.NetworkUtils
import android.graphics.Bitmap

/**
 * Home, in the order a person actually asks things: is the server up, what is the address,
 * what needs a decision, who is connected, what is moving, what is hosted. Every section is
 * the same Instagram-style list: a small gray label, rows of icon + title + subtitle, and a
 * hairline between rows that starts where the text starts.
 */
@Composable
fun HomeScreen(
    serverState: UiServerState,
    qrBitmap: Bitmap?,
    sharedFiles: List<SharedFile>,
    activeTransfers: List<TransferItem>,
    history: List<TransferHistoryEntity>,
    pairedDevices: List<PairedDevice>,
    peersCount: Int,
    nearbyPeers: List<PeerDevice> = emptyList(),
    onScanQr: () -> Unit = {},
    pendingUploads: List<PendingUploadInfo>,
    incomingPairCount: Int,
    relayHostName: String?,
    callInProgress: Boolean,
    isSharingScreen: Boolean,
    updateInfo: UpdateInfo?,
    onToggleServer: () -> Unit,
    onAddFiles: (List<Uri>) -> Unit,
    onRemoveFile: (String) -> Unit,
    onClearFiles: () -> Unit,
    onAcceptUpload: (String) -> Unit,
    onDeclineUpload: (String) -> Unit,
    onToggleScreenShare: () -> Unit,
    onUpdateCheck: () -> Unit,
    onNavigate: (LaneSection) -> Unit,
    onOpenTransferDetails: ((String) -> Unit)? = null,
    modifier: Modifier = Modifier
) {
    val c = LocalLaneColors.current

    val documentPickerLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.OpenMultipleDocuments()
    ) { uris ->
        if (uris.isNotEmpty()) onAddFiles(uris)
    }

    val inflight = activeTransfers.filter {
        it.status == TransferStatus.QUEUED || it.status == TransferStatus.IN_PROGRESS
    }
    val failed = activeTransfers.filter { it.status == TransferStatus.FAILED }
    val hostedBytes = sharedFiles.sumOf { it.size }

    LazyColumn(
        modifier = modifier
            .fillMaxSize()
            .padding(horizontal = LaneSpacing.lg.dp),
        verticalArrangement = Arrangement.spacedBy(LaneSpacing.lg.dp)
    ) {
        // v6 radar hero: Share My Lane QR at the centre, nearby badges at the corners.
        item {
            RadarHero(
                serverState = serverState,
                qrBitmap = qrBitmap,
                nearbyNames = (nearbyPeers.map { it.name } + pairedDevices.map { it.name })
                    .distinct(),
                onToggleServer = onToggleServer,
                onOpenDevices = { onNavigate(LaneSection.DEVICES) },
                relayHostName = relayHostName
            )
        }

        // Action pills (v7): Send Files navy + Receive outline. Scan lives in the nav.
        item {
            val (navy, onNavy) = laneNavy()
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(12.dp)
            ) {
                androidx.compose.material3.Button(
                    onClick = { onNavigate(LaneSection.SEND_FILES) },
                    modifier = Modifier
                        .weight(1f)
                        .height(46.dp)
                        .testTag("home_send_btn"),
                    shape = androidx.compose.foundation.shape.RoundedCornerShape(26.dp),
                    colors = androidx.compose.material3.ButtonDefaults.buttonColors(
                        containerColor = navy, contentColor = onNavy
                    )
                ) {
                    Icon(
                        Icons.AutoMirrored.Filled.Send,
                        contentDescription = null,
                        modifier = Modifier.size(19.dp)
                    )
                    Spacer(Modifier.width(7.dp))
                    Text("Send Files", fontWeight = FontWeight.SemiBold, maxLines = 1)
                }
                androidx.compose.material3.OutlinedButton(
                    onClick = { onNavigate(LaneSection.RECEIVE_FILES) },
                    modifier = Modifier
                        .weight(1f)
                        .height(46.dp)
                        .testTag("home_receive_btn"),
                    shape = androidx.compose.foundation.shape.RoundedCornerShape(24.dp)
                ) {
                    Icon(Icons.Default.Download, contentDescription = null, modifier = Modifier.size(19.dp))
                    Spacer(Modifier.width(6.dp))
                    Text("Receive", color = c.textPrimary, fontWeight = FontWeight.SemiBold, maxLines = 1)
                }
            }
        }

        if (callInProgress) {
            item {
                LaneChip(
                    label = if (isSharingScreen) "Stop sharing" else "Share screen",
                    leadingIcon = Icons.Default.ScreenShare,
                    selected = isSharingScreen,
                    onClick = onToggleScreenShare,
                    modifier = Modifier.testTag("home_share_chip")
                )
            }
        }

        // Live Activity: decisions + in-flight transfers in one v6 card.
        if (pendingUploads.isNotEmpty() || inflight.isNotEmpty()) {
            item {
                LiveActivityCard(
                    pendingUploads = pendingUploads,
                    inflight = inflight,
                    onAcceptUpload = onAcceptUpload,
                    onDeclineUpload = onDeclineUpload,
                    onOpenTransferDetails = onOpenTransferDetails
                )
            }
        }

        // Unified search across devices, hosted files and recent activity.
        item {
            var query by androidx.compose.runtime.remember { androidx.compose.runtime.mutableStateOf("") }
            Column {
                LaneSearchField(
                    value = query,
                    onValueChange = { query = it },
                    placeholder = "Search devices, files, activity",
                    modifier = Modifier.testTag("home_search")
                )
                if (query.isNotBlank()) {
                    val q = query.trim().lowercase()
                    nearbyPeers.filter { it.name.lowercase().contains(q) }.take(3).forEach { peer ->
                        LaneRow(title = peer.name, subtitle = "Nearby device · ${peer.ip}",
                            icon = Icons.Default.Radar, iconTint = c.accent,
                            onClick = { onNavigate(LaneSection.DEVICES) })
                    }
                    pairedDevices.filter { it.name.lowercase().contains(q) }.take(3).forEach { device ->
                        LaneRow(title = device.name,
                            subtitle = if (device.verified) "Paired · verified" else "Paired · not verified",
                            icon = Icons.Default.CheckCircle, iconTint = c.success,
                            onClick = { onNavigate(LaneSection.DEVICES) })
                    }
                    sharedFiles.filter { it.name.lowercase().contains(q) }.take(3).forEach { file ->
                        LaneRow(title = file.name, subtitle = "Hosted file",
                            icon = Icons.Default.Description, iconTint = c.accent,
                            onClick = { onNavigate(LaneSection.FILES) })
                    }
                    history.filter { it.fileName.lowercase().contains(q) }.take(3).forEach { item ->
                        LaneRow(title = item.fileName, subtitle = "Activity · ${item.remoteDevice}",
                            icon = Icons.Default.Description, iconTint = c.textTertiary,
                            onClick = { onNavigate(LaneSection.TRANSFERS) })
                    }
                }
            }
        }

        // Decisions waiting on the phone. Only rendered when something really is.
        if (incomingPairCount > 0 ||
            failed.isNotEmpty() || updateInfo != null
        ) {
            item {
                Column(verticalArrangement = Arrangement.spacedBy(LaneSpacing.sm.dp)) {
                    if (incomingPairCount > 0) {
                        LaneInlineBanner(
                            text = "$incomingPairCount device${if (incomingPairCount == 1) "" else "s"} " +
                                "want${if (incomingPairCount == 1) "s" else ""} to pair",
                            tone = LaneStatusTone.Warning,
                            action = {
                                TextButton(
                                    onClick = { onNavigate(LaneSection.DEVICES) },
                                    modifier = Modifier.wrapContentWidth()
                                ) { Text("View", style = MaterialTheme.typography.labelLarge) }
                            }
                        )
                    }
                    if (failed.isNotEmpty()) {
                        LaneInlineBanner(
                            text = "${failed.size} transfer${if (failed.size == 1) "" else "s"} failed" +
                                (failed.lastOrNull()?.errorMessage?.let { " — $it" } ?: ""),
                            tone = LaneStatusTone.Negative,
                            action = {
                                TextButton(
                                    onClick = { onNavigate(LaneSection.TRANSFERS) },
                                    modifier = Modifier.wrapContentWidth()
                                ) { Text("History", style = MaterialTheme.typography.labelLarge) }
                            }
                        )
                    }
                    if (updateInfo != null) {
                        LaneInlineBanner(
                            text = "ByLane ${updateInfo.versionName} is available",
                            tone = LaneStatusTone.Active,
                            action = {
                                TextButton(
                                    onClick = onUpdateCheck,
                                    modifier = Modifier.wrapContentWidth()
                                ) { Text("Review", style = MaterialTheme.typography.labelLarge) }
                            }
                        )
                    }
                }
            }
        }

        // 3 ── Devices: who is reachable, who is trusted.
        item {
            Column {
                LaneRowLabel("Devices") {
                    Text(
                        "$peersCount nearby • ${pairedDevices.size} paired",
                        style = MaterialTheme.typography.labelMedium,
                        color = c.textTertiary
                    )
                    Spacer(Modifier.width(8.dp))
                    TextButton(
                        onClick = { onNavigate(LaneSection.DEVICES) },
                        modifier = Modifier.testTag("home_manage_devices_btn")
                    ) { Text("Manage all", style = MaterialTheme.typography.labelLarge) }
                }
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp)
                ) {
                    com.bylane.app.ui.components.ProfileAvatar(name = serverState.deviceName, size = 40.dp)
                    Spacer(Modifier.width(12.dp))
                    Column(Modifier.weight(1f)) {
                        Text(
                            "You · ${serverState.deviceName}",
                            style = MaterialTheme.typography.titleSmall,
                            color = c.textPrimary,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                        Text(
                            if (serverState.isRunning) "Visible on this network" else "Not serving",
                            style = MaterialTheme.typography.bodySmall,
                            color = c.textSecondary
                        )
                    }
                }
                LaneRowDivider(insetStart = 68)
                nearbyPeers.take(3).forEachIndexed { index, peer ->
                    if (index > 0) LaneRowDivider(insetStart = 52)
                    LaneRow(
                        title = peer.name,
                        subtitle = if (peer.appKind == "Browser") "Browser on this network"
                            else "Nearby · tap to pair or send",
                        icon = Icons.Default.Radar,
                        iconTint = c.accent,
                        detail = peer.ip,
                        onClick = { onNavigate(LaneSection.DEVICES) }
                    )
                }
                if (nearbyPeers.isNotEmpty() && pairedDevices.isNotEmpty()) {
                    LaneRowDivider(insetStart = 52)
                }
                pairedDevices.take(3).forEachIndexed { index, device ->
                    if (index > 0) LaneRowDivider(insetStart = 52)
                    DeviceRow(device) { onNavigate(LaneSection.DEVICES) }
                }
                if (pairedDevices.size > 3) {
                    LaneRow(
                        title = "+${pairedDevices.size - 3} more",
                        icon = null,
                        showChevron = false,
                        onClick = { onNavigate(LaneSection.DEVICES) }
                    )
                }
            }
        }

        // 4 ── Transfers: in flight first, then what recently finished. One section.
        item {
            Column {
                LaneRowLabel("Transfers") {
                    if (inflight.isNotEmpty()) {
                        Text(
                            "In transit • ${inflight.size}",
                            style = MaterialTheme.typography.labelMedium,
                            color = c.textTertiary
                        )
                        Spacer(Modifier.width(8.dp))
                    }
                    TextButton(
                        onClick = { onNavigate(LaneSection.TRANSFERS) },
                        modifier = Modifier.testTag("home_all_transfers_btn")
                    ) { Text("View all", style = MaterialTheme.typography.labelLarge) }
                }
                if (inflight.isEmpty()) {
                    Text(
                        "Nothing in transit",
                        style = MaterialTheme.typography.bodyMedium,
                        color = c.textSecondary,
                        modifier = Modifier.padding(start = 16.dp, bottom = 4.dp)
                    )
                } else {
                    ActiveTransfersCard(
                        activeTransfers = inflight,
                        onRowClick = onOpenTransferDetails
                    )
                    Spacer(Modifier.height(4.dp))
                }
                if (history.isNotEmpty()) {
                    history.take(3).forEachIndexed { index, item ->
                        if (index > 0) LaneRowDivider(insetStart = 52)
                        ActivityRow(item, onClick = {
                            if (onOpenTransferDetails != null) onOpenTransferDetails(item.id)
                            else onNavigate(LaneSection.TRANSFERS)
                        })
                    }
                }
            }
        }

        // 5 ── Files & storage.
        item {
            Column {
                LaneRowLabel("Files & storage") {
                    Text(
                        if (sharedFiles.isEmpty()) "Nothing hosted"
                        else "${sharedFiles.size} file${if (sharedFiles.size == 1) "" else "s"} • " +
                            NetworkUtils.formatBytes(hostedBytes),
                        style = MaterialTheme.typography.labelMedium,
                        color = c.textTertiary
                    )
                    Spacer(Modifier.width(8.dp))
                    LaneButton(
                        label = "Add",
                        icon = Icons.Default.Add,
                        tone = LaneButtonTone.Quiet,
                        onClick = { documentPickerLauncher.launch(arrayOf("*/*")) },
                        modifier = Modifier.testTag("home_add_files_btn")
                    )
                }
                if (sharedFiles.isEmpty()) {
                    Text(
                        "No files hosted",
                        style = MaterialTheme.typography.bodyMedium,
                        color = c.textSecondary,
                        modifier = Modifier.padding(start = 16.dp, bottom = 8.dp)
                    )
                } else {
                    sharedFiles.take(3).forEachIndexed { index, file ->
                        if (index > 0) LaneRowDivider(insetStart = 52)
                        HostedFileRow(file = file, onRemove = { onRemoveFile(file.id) })
                    }
                    if (sharedFiles.size > 3) {
                        LaneRowDivider(insetStart = 52)
                        LaneRow(
                            title = "+${sharedFiles.size - 3} more on the server",
                            showChevron = false,
                            onClick = { onNavigate(LaneSection.RECEIVE_FILES) }
                        )
                    }
                    LaneRowDivider(insetStart = 52)
                    LaneRow(
                        title = "Clear all",
                        icon = Icons.Default.Delete,
                        titleColor = c.danger,
                        showChevron = false,
                        onClick = onClearFiles,
                        modifier = Modifier.testTag("home_clear_files_btn")
                    )
                }
            }
        }

        item { Spacer(modifier = Modifier.height(LaneSpacing.xl.dp)) }
    }
}

@Composable
private fun DeviceRow(device: PairedDevice, onClick: () -> Unit) {
    val c = LocalLaneColors.current
    LaneRow(
        title = device.name,
        // Trust is stated in words, never left to the colour of an icon.
        subtitle = if (device.verified) "Verified" else "Not verified",
        icon = if (device.verified) Icons.Default.CheckCircle else Icons.Default.Warning,
        iconTint = if (device.verified) c.success else c.warning,
        detail = device.originIp,
        onClick = onClick
    )
}

@Composable
private fun ActivityRow(item: TransferHistoryEntity, onClick: () -> Unit) {
    val c = LocalLaneColors.current
    val isIncoming = item.direction == TransferDirection.INCOMING.name
    val failed = item.status == "FAILED"
    LaneRow(
        title = item.fileName,
        subtitle = (if (failed) "Failed" else if (isIncoming) "Received" else "Sent") +
            " · ${item.remoteDevice}",
        icon = when {
            failed -> Icons.Default.Error
            isIncoming -> Icons.AutoMirrored.Filled.ArrowBack
            else -> Icons.AutoMirrored.Filled.ArrowForward
        },
        iconTint = if (failed) c.danger else c.textTertiary,
        detail = agoOf(item.timestamp),
        showChevron = false,
        onClick = onClick
    )
}

@Composable
private fun HostedFileRow(file: SharedFile, onRemove: () -> Unit) {
    val c = LocalLaneColors.current
    LaneRow(
        title = file.name,
        subtitle = NetworkUtils.formatBytes(file.size),
        icon = Icons.Default.Description,
        iconTint = c.accent,
        showChevron = false,
        trailing = {
            TextButton(
                onClick = onRemove,
                modifier = Modifier.testTag("home_remove_file_${file.id}")
            ) {
                Icon(
                    Icons.Default.Delete,
                    contentDescription = "Remove ${file.name}",
                    tint = c.textTertiary,
                    modifier = Modifier.size(16.dp)
                )
            }
        }
    )
}

private fun agoOf(timestamp: Long): String {
    val minutes = (System.currentTimeMillis() - timestamp) / 60_000L
    return when {
        minutes < 1 -> "just now"
        minutes < 60 -> "${minutes}m ago"
        minutes < 60 * 24 -> "${minutes / 60}h ago"
        else -> "${minutes / (60 * 24)}d ago"
    }
}



/**
 * v6 LIVE ACTIVITY card: pending decisions first (Accept navy / Decline light pills),
 * then in-flight transfers with the blue-to-green gradient progress bar.
 */
@Composable
private fun LiveActivityCard(
    pendingUploads: List<PendingUploadInfo>,
    inflight: List<TransferItem>,
    onAcceptUpload: (String) -> Unit,
    onDeclineUpload: (String) -> Unit,
    onOpenTransferDetails: ((String) -> Unit)?
) {
    val c = LocalLaneColors.current
    val (navy, onNavy) = laneNavy()
    LaneCard(modifier = Modifier.fillMaxWidth().testTag("live_activity_card")) {
        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(
                "LIVE ACTIVITY",
                style = MaterialTheme.typography.labelMedium,
                fontWeight = FontWeight.SemiBold,
                letterSpacing = 1.2f.let { androidx.compose.ui.unit.TextUnit(it, androidx.compose.ui.unit.TextUnitType.Sp) },
                color = c.textSecondary
            )
            pendingUploads.take(3).forEachIndexed { index, upload ->
                if (index > 0) LaneRowDivider(insetStart = 0)
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Icon(
                        Icons.Default.Description,
                        contentDescription = null,
                        tint = androidx.compose.ui.graphics.Color(0xFF0E9F8A),
                        modifier = Modifier.size(22.dp)
                    )
                    Spacer(Modifier.width(10.dp))
                    Column(Modifier.weight(1f)) {
                        Text(
                            "${upload.fileName} · ${NetworkUtils.formatBytes(upload.fileSize)}",
                            style = MaterialTheme.typography.titleSmall,
                            color = c.textPrimary,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                        Text(
                            "from ${upload.fromDevice}",
                            style = MaterialTheme.typography.bodySmall,
                            color = c.textSecondary,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                    Spacer(Modifier.width(8.dp))
                    androidx.compose.material3.Button(
                        onClick = { onAcceptUpload(upload.id) },
                        modifier = Modifier
                            .height(32.dp)
                            .testTag("accept_upload_${upload.id}"),
                        shape = androidx.compose.foundation.shape.RoundedCornerShape(16.dp),
                        colors = androidx.compose.material3.ButtonDefaults.buttonColors(
                            containerColor = navy, contentColor = onNavy
                        ),
                        contentPadding = androidx.compose.foundation.layout.PaddingValues(horizontal = 14.dp)
                    ) { Text("Accept", fontWeight = FontWeight.SemiBold) }
                    Spacer(Modifier.width(6.dp))
                    androidx.compose.material3.Button(
                        onClick = { onDeclineUpload(upload.id) },
                        modifier = Modifier
                            .height(32.dp)
                            .testTag("decline_upload_${upload.id}"),
                        shape = androidx.compose.foundation.shape.RoundedCornerShape(16.dp),
                        colors = androidx.compose.material3.ButtonDefaults.buttonColors(
                            containerColor = c.highlight, contentColor = c.textPrimary
                        ),
                        contentPadding = androidx.compose.foundation.layout.PaddingValues(horizontal = 12.dp)
                    ) { Text("Decline", fontWeight = FontWeight.SemiBold) }
                }
            }
            inflight.take(3).forEachIndexed { index, item ->
                if (index > 0 || pendingUploads.isNotEmpty()) LaneRowDivider(insetStart = 0)
                val pct = (item.progress.coerceIn(0f, 1f) * 100).toInt()
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .then(
                            if (onOpenTransferDetails != null)
                                Modifier.clickable { onOpenTransferDetails(item.id) }
                            else Modifier
                        )
                ) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Icon(
                            Icons.Default.Description,
                            contentDescription = null,
                            tint = androidx.compose.ui.graphics.Color(0xFF0E9F8A),
                            modifier = Modifier.size(22.dp)
                        )
                        Spacer(Modifier.width(10.dp))
                        Column(Modifier.weight(1f)) {
                            Text(
                                item.fileName,
                                style = MaterialTheme.typography.titleSmall,
                                color = c.textPrimary,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                            Text(
                                (if (item.direction == TransferDirection.INCOMING) "Receiving" else "Sending") +
                                    " · $pct% · ${NetworkUtils.formatBytes(item.speedBytesPerSec)}/s",
                                style = MaterialTheme.typography.bodySmall,
                                color = c.textSecondary,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                        }
                        Text(
                            "$pct%",
                            style = MaterialTheme.typography.bodySmall,
                            color = c.textSecondary
                        )
                    }
                    Spacer(Modifier.height(8.dp))
                    Box(
                        Modifier
                            .fillMaxWidth()
                            .height(4.dp)
                            .clip(androidx.compose.foundation.shape.RoundedCornerShape(2.dp))
                            .background(c.borderSubtle)
                    ) {
                        Box(
                            Modifier
                                .fillMaxWidth(item.progress.coerceIn(0f, 1f))
                                .height(4.dp)
                                .clip(androidx.compose.foundation.shape.RoundedCornerShape(2.dp))
                                .background(
                                    androidx.compose.ui.graphics.Brush.horizontalGradient(
                                        listOf(
                                            androidx.compose.ui.graphics.Color(0xFF162E63),
                                            androidx.compose.ui.graphics.Color(0xFF1AB394)
                                        )
                                    )
                                )
                        )
                    }
                }
            }
        }
    }
}
