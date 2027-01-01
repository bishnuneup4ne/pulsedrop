package com.bylane.app.ui.components

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.rounded.PowerSettingsNew
import androidx.compose.material.icons.rounded.QrCodeScanner
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.bylane.app.R
import com.bylane.app.ui.theme.LocalLaneColors
import com.bylane.app.ui.theme.LaneRadius

/**
 * Instagram-style top bar: the ByLane wordmark on tab pages (back arrow + title on secondary
 * pages), and two actions — scan a pairing QR, and the one switch that matters, whether this
 * phone is serving. No hamburger, no drawer.
 */
@Composable
fun LaneHeader(
    title: String,
    isTopLevel: Boolean,
    subtitle: String = "Local network",
    isRunning: Boolean,
    onBack: () -> Unit,
    onScanQr: () -> Unit,
    onToggleServer: () -> Unit,
    deviceName: String = "ByLane",
    onAvatarClick: (() -> Unit)? = null,
    modifier: Modifier = Modifier
) {
    val c = LocalLaneColors.current

    Row(
        modifier = modifier
            .fillMaxWidth()
            .padding(start = 12.dp, end = 12.dp, top = 6.dp, bottom = 6.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        if (isTopLevel) {
            androidx.compose.foundation.layout.Column(Modifier.weight(1f)) {
                Text(
                    text = "ByLane",
                    fontSize = 22.sp,
                    fontWeight = FontWeight.Bold,
                    color = c.textPrimary,
                    maxLines = 1
                )
                Text(
                    text = subtitle,
                    fontSize = 13.sp,
                    fontWeight = FontWeight.Medium,
                    color = c.textSecondary,
                    maxLines = 1
                )
            }
        } else {
            IconButton(onClick = onBack, modifier = Modifier.testTag("header_back_btn")) {
                Icon(
                    Icons.AutoMirrored.Filled.ArrowBack,
                    contentDescription = "Back",
                    tint = c.textPrimary
                )
            }
            Text(
                text = title,
                style = MaterialTheme.typography.titleLarge,
                color = c.textPrimary,
                maxLines = 1,
                softWrap = false,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f).padding(start = 4.dp)
            )
        }

        if (isTopLevel) {
            ProfileAvatar(name = deviceName, size = 36.dp, onClick = onAvatarClick)
            Spacer(Modifier.width(4.dp))
        }
        IconButton(onClick = onScanQr, modifier = Modifier.testTag("header_scan_qr_btn")) {
            Icon(
                Icons.Rounded.QrCodeScanner,
                contentDescription = "Scan QR code",
                tint = c.textPrimary
            )
        }

        // Filled only while serving, so the one state that costs battery is also the loud one.
        Surface(
            onClick = onToggleServer,
            modifier = Modifier
                .size(44.dp)
                .testTag("toggle_server_btn"),
            shape = CircleShape,
            color = if (isRunning) c.accent else Color.Transparent,
            contentColor = if (isRunning) c.onAccent else c.textSecondary,
            border = if (isRunning) null else BorderStroke(1.dp, c.borderSubtle)
        ) {
            Box(contentAlignment = Alignment.Center) {
                Icon(
                    imageVector = Icons.Rounded.PowerSettingsNew,
                    contentDescription = if (isRunning) "Stop server" else "Start server",
                    modifier = Modifier.size(20.dp)
                )
            }
        }
    }
}
