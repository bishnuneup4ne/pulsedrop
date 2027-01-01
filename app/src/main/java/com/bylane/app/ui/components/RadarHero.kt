package com.bylane.app.ui.components

import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ContentCopy
import androidx.compose.material.icons.filled.PhoneAndroid
import androidx.compose.material.icons.filled.QrCode2
import androidx.compose.material.icons.filled.Share
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import com.bylane.app.ui.LaneEvents
import com.bylane.app.ui.UiServerState
import com.bylane.app.ui.theme.LocalLaneColors
import kotlinx.coroutines.delay

/**
 * v6 radar hero (screenshots/v6/TOKENS.md, John's reference): concentric green rings,
 * "Share My Lane" + QR at the centre, nearby devices as badges at the circle corners,
 * address + PIN under the code. Everything shown is real state — no badge without a
 * peer, no QR without a running server, PIN only when a PIN is actually required.
 */
private class RadarPalette(
    val rings: List<Color>,
    val ringStroke: Color,
    val navy: Color,
    val onNavy: Color,
    val address: Color,
    val subtitle: Color,
    val dot: Color
)

private fun radarPalette(dark: Boolean) = if (dark) RadarPalette(
    rings = listOf(Color(0xFF10291B), Color(0xFF153A25), Color(0xFF1C4F31), Color(0xFF256B42)),
    ringStroke = Color(0xFF2E7D4F),
    navy = Color(0xFFFFFFFF),
    onNavy = Color(0xFF0B1F3A),
    address = Color(0xFFD7F5E2),
    subtitle = Color(0xFFA9D9BC),
    dot = Color(0xFF30D158)
) else RadarPalette(
    rings = listOf(Color(0xFFE1F6E9), Color(0xFFC6F0D6), Color(0xFFA3E8BC), Color(0xFF7FE3AE)),
    ringStroke = Color(0xFF5CC98A),
    navy = Color(0xFF0B1F3A),
    onNavy = Color(0xFFFFFFFF),
    address = Color(0xFF0E3B22),
    subtitle = Color(0xFF2E6B47),
    dot = Color(0xFF34C759)
)

/** Navy primary used by the v6 action pills and Accept buttons. */
@Composable
fun laneNavy(): Pair<Color, Color> {
    val p = radarPalette(LocalLaneColors.current.isDark)
    return p.navy to p.onNavy
}

@Composable
fun RadarHero(
    serverState: UiServerState,
    qrBitmap: Bitmap?,
    nearbyNames: List<String>,
    onToggleServer: () -> Unit,
    onOpenDevices: () -> Unit,
    relayHostName: String? = null,
    modifier: Modifier = Modifier
) {
    val context = LocalContext.current
    val c = LocalLaneColors.current
    val p = radarPalette(c.isDark)
    var showQrDialog by remember { mutableStateOf(false) }
    var copiedAt by remember { mutableStateOf(0L) }
    LaunchedEffect(copiedAt) {
        if (copiedAt != 0L) {
            delay(2_500)
            copiedAt = 0L
        }
    }

    val running = serverState.isRunning
    val url = serverState.serverUrl

    fun copyUrl() {
        val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
        if (clipboard != null) {
            clipboard.setPrimaryClip(ClipData.newPlainText("ByLane address", url))
            copiedAt = System.currentTimeMillis()
            LaneEvents.post("Address copied")
        } else {
            LaneEvents.post("Could not reach the clipboard — select the address and copy it manually")
        }
    }

    fun shareUrl() {
        val send = Intent(Intent.ACTION_SEND)
            .setType("text/plain")
            .putExtra(Intent.EXTRA_TEXT, url)
        try {
            context.startActivity(Intent.createChooser(send, "Share server address"))
        } catch (e: ActivityNotFoundException) {
            copyUrl()
            LaneEvents.post("No share app here — the address is on your clipboard")
        }
    }

    Column(modifier = modifier.fillMaxWidth().testTag("server_card")) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(404.dp)
        ) {
            // Concentric radar rings, radii 186/156/126/96 at 390pt wide, scaled to fit.
            Canvas(Modifier.fillMaxSize()) {
                val scale = size.width / 390f
                val centre = Offset(size.width / 2f, 202.dp.toPx())
                listOf(186f, 156f, 126f, 96f).forEachIndexed { i, r ->
                    drawCircle(color = p.rings[i], radius = r * scale, center = centre)
                }
                drawCircle(
                    color = p.ringStroke.copy(alpha = 0.35f),
                    radius = 186f * scale,
                    center = centre,
                    style = androidx.compose.ui.graphics.drawscope.Stroke(width = 1.dp.toPx())
                )
            }

            // Nearby badges at the circle corners (real peers only, max four).
            val corners = listOf(
                Alignment.TopStart, Alignment.TopEnd,
                Alignment.BottomStart, Alignment.BottomEnd
            )
            nearbyNames.take(4).forEachIndexed { i, name ->
                NearbyBadge(
                    name = name,
                    palette = p,
                    onClick = onOpenDevices,
                    modifier = Modifier
                        .align(corners[i])
                        .padding(
                            start = if (i % 2 == 0) 6.dp else 0.dp,
                            end = if (i % 2 == 1) 6.dp else 0.dp,
                            top = if (i < 2) 10.dp else 0.dp,
                            bottom = if (i >= 2) 6.dp else 0.dp
                        )
                )
            }

            // Centre: title, QR, address.
            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                modifier = Modifier
                    .align(Alignment.TopCenter)
                    .padding(top = 62.dp)
            ) {
                Text(
                    "Share My Lane",
                    fontSize = 20.sp,
                    fontWeight = FontWeight.Bold,
                    color = c.textPrimary
                )
                Spacer(Modifier.height(10.dp))
                Surface(
                    modifier = Modifier
                        .size(128.dp)
                        .clip(RoundedCornerShape(18.dp))
                        .clickable(enabled = running) { showQrDialog = true }
                        .testTag("open_qr_btn"),
                    color = Color.White,
                    shadowElevation = 2.dp
                ) {
                    Box(contentAlignment = Alignment.Center) {
                        if (running && qrBitmap != null) {
                            Image(
                                bitmap = qrBitmap.asImageBitmap(),
                                contentDescription = "QR code for $url",
                                modifier = Modifier.size(112.dp)
                            )
                        } else {
                            Column(horizontalAlignment = Alignment.CenterHorizontally) {
                                Icon(
                                    Icons.Default.QrCode2,
                                    contentDescription = null,
                                    tint = Color(0xFFAEAEB2),
                                    modifier = Modifier.size(44.dp)
                                )
                                Text(
                                    if (running) "Generating…" else "Server stopped",
                                    fontSize = 11.sp,
                                    color = Color(0xFF6E6E73)
                                )
                            }
                        }
                    }
                }
                Spacer(Modifier.height(12.dp))
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Box(
                        Modifier
                            .size(8.dp)
                            .clip(CircleShape)
                            .background(if (running) p.dot else c.textTertiary)
                    )
                    Spacer(Modifier.width(6.dp))
                    Text(
                        text = buildString {
                            append("${serverState.ipAddress}:${serverState.port}")
                            if (serverState.isPinRequired) append("   PIN ${serverState.pin}")
                        },
                        fontSize = 13.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = p.address,
                        modifier = Modifier
                            .clickable(enabled = running) { copyUrl() }
                            .then(if (running) Modifier.testTag("copy_url_btn") else Modifier)
                    )
                }
                Text(
                    text = when {
                        running -> "Scan to connect instantly"
                        relayHostName != null -> "Chatting through $relayHostName"
                        else -> "Start the server to share your lane"
                    },
                    fontSize = 12.sp,
                    color = p.subtitle
                )
            }

            // Honest status line, top centre above the rings' inner circle.
            Text(
                text = when {
                    running -> "Running · port ${serverState.port}"
                    relayHostName != null -> "Stopped · chatting through $relayHostName"
                    else -> "Stopped"
                },
                style = MaterialTheme.typography.labelMedium,
                color = c.textSecondary,
                modifier = Modifier
                    .align(Alignment.TopCenter)
                    .testTag("server_status_line")
            )
        }

        // Full address (copyable) + server controls, kept from the old card.
        Text(
            text = url,
            style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.SemiBold),
            color = if (running) c.accent else c.textTertiary,
            maxLines = 1,
            softWrap = false,
            overflow = TextOverflow.Ellipsis,
            textAlign = TextAlign.Center,
            modifier = Modifier
                .fillMaxWidth()
                .clickable(enabled = running) { copyUrl() }
                .testTag("server_url_text")
        )
        if (!running) {
            Spacer(Modifier.height(10.dp))
            Button(
                onClick = onToggleServer,
                modifier = Modifier
                    .fillMaxWidth()
                    .height(48.dp)
                    .testTag("toggle_server_action_btn"),
                shape = RoundedCornerShape(24.dp),
                colors = ButtonDefaults.buttonColors(containerColor = p.navy, contentColor = p.onNavy)
            ) {
                Text("Start server", style = MaterialTheme.typography.titleMedium)
            }
        } else {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.Center,
                verticalAlignment = Alignment.CenterVertically
            ) {
                TextButton(onClick = { copyUrl() }) {
                    Icon(Icons.Default.ContentCopy, contentDescription = null, modifier = Modifier.size(15.dp))
                    Spacer(Modifier.width(5.dp))
                    Text(if (copiedAt != 0L) "Copied!" else "Copy address")
                }
                TextButton(
                    onClick = { shareUrl() },
                    modifier = Modifier.testTag("share_url_btn")
                ) {
                    Icon(Icons.Default.Share, contentDescription = null, modifier = Modifier.size(15.dp))
                    Spacer(Modifier.width(5.dp))
                    Text("Share")
                }
                TextButton(
                    onClick = onToggleServer,
                    modifier = Modifier.testTag("stop_server_btn")
                ) {
                    Icon(
                        Icons.Default.Stop,
                        contentDescription = null,
                        tint = c.danger,
                        modifier = Modifier.size(15.dp)
                    )
                    Spacer(Modifier.width(5.dp))
                    Text("Stop server", color = c.danger)
                }
            }
        }
    }

    if (showQrDialog) {
        Dialog(onDismissRequest = { showQrDialog = false }) {
            Surface(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(20.dp)),
                color = c.surface,
                contentColor = c.textPrimary
            ) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(24.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(14.dp)
                ) {
                    Text("Scan to connect", style = MaterialTheme.typography.titleLarge)
                    if (qrBitmap != null) {
                        Surface(
                            modifier = Modifier
                                .size(220.dp)
                                .clip(RoundedCornerShape(16.dp)),
                            color = Color.White
                        ) {
                            Box(
                                modifier = Modifier.fillMaxWidth().padding(10.dp),
                                contentAlignment = Alignment.Center
                            ) {
                                Image(
                                    bitmap = qrBitmap.asImageBitmap(),
                                    contentDescription = "QR code for $url",
                                    modifier = Modifier.size(200.dp)
                                )
                            }
                        }
                    } else {
                        LaneSkeleton(height = 200.dp, fixedWidth = 200.dp)
                        Text(
                            "Generating the code…",
                            style = MaterialTheme.typography.bodySmall,
                            color = c.textTertiary
                        )
                    }
                    Text(
                        text = url,
                        style = MaterialTheme.typography.bodyMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = c.accent
                    )
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        OutlinedButton(
                            onClick = { copyUrl() },
                            modifier = Modifier.weight(1f),
                            shape = RoundedCornerShape(12.dp)
                        ) {
                            Icon(Icons.Default.ContentCopy, contentDescription = null, modifier = Modifier.size(16.dp))
                            Spacer(Modifier.width(6.dp))
                            Text(if (copiedAt != 0L) "Copied!" else "Copy")
                        }
                        OutlinedButton(
                            onClick = { shareUrl() },
                            modifier = Modifier.weight(1f),
                            shape = RoundedCornerShape(12.dp)
                        ) {
                            Icon(Icons.Default.Share, contentDescription = null, modifier = Modifier.size(16.dp))
                            Spacer(Modifier.width(6.dp))
                            Text("Share")
                        }
                    }
                    Button(
                        onClick = { showQrDialog = false },
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(44.dp),
                        shape = RoundedCornerShape(12.dp),
                        colors = ButtonDefaults.buttonColors(containerColor = p.navy, contentColor = p.onNavy)
                    ) { Text("Close") }
                }
            }
        }
    }
}

@Composable
private fun NearbyBadge(
    name: String,
    palette: RadarPalette,
    onClick: () -> Unit,
    modifier: Modifier = Modifier
) {
    val c = LocalLaneColors.current
    Column(
        horizontalAlignment = Alignment.CenterHorizontally,
        modifier = modifier
            .width(76.dp)
            .clickable(onClick = onClick)
    ) {
        Box {
            Box(
                modifier = Modifier
                    .size(64.dp)
                    .clip(CircleShape)
                    .background(c.surface)
                    .border(1.5.dp, palette.ringStroke, CircleShape),
                contentAlignment = Alignment.Center
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Box(
                        modifier = Modifier
                            .size(28.dp)
                            .clip(CircleShape)
                            .background(c.accentTint),
                        contentAlignment = Alignment.Center
                    ) {
                        Text(
                            text = name.trim().take(1).uppercase().ifBlank { "?" },
                            fontSize = 13.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = c.onAccentTint
                        )
                    }
                    Spacer(Modifier.width(3.dp))
                    Icon(
                        Icons.Default.PhoneAndroid,
                        contentDescription = null,
                        tint = c.textSecondary,
                        modifier = Modifier.size(19.dp)
                    )
                }
            }
            Box(
                modifier = Modifier
                    .align(Alignment.TopEnd)
                    .size(10.dp)
                    .clip(CircleShape)
                    .background(palette.dot)
                    .border(1.5.dp, c.background, CircleShape)
            )
        }
        Spacer(Modifier.height(4.dp))
        Text(
            text = name,
            fontSize = 13.sp,
            fontWeight = FontWeight.Medium,
            color = c.textPrimary,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis
        )
    }
}
