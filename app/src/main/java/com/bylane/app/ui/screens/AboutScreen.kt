package com.bylane.app.ui.screens

import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Description
import androidx.compose.material.icons.filled.Info
import androidx.compose.material.icons.filled.Key
import androidx.compose.material.icons.filled.Link
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.PhoneAndroid
import androidx.compose.material.icons.filled.SystemUpdate
import androidx.compose.material.icons.filled.Wifi
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.bylane.app.BuildConfig
import com.bylane.app.R
import com.bylane.app.security.IdentityKeyPair
import com.bylane.app.security.IdentityState
import com.bylane.app.ui.components.LaneButton
import com.bylane.app.ui.components.LaneButtonTone
import com.bylane.app.ui.components.LaneRow
import com.bylane.app.ui.components.LaneRowDivider
import com.bylane.app.ui.components.LaneRowGroup
import com.bylane.app.ui.components.LaneRowLabel
import com.bylane.app.ui.theme.LocalLaneColors
import com.bylane.app.ui.theme.LaneRadius
import com.bylane.app.ui.theme.LaneSpacing
import com.bylane.app.update.UpdateInfo
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * Truthful facts about this build. Every version number was pinned by this build's dependency
 * catalog, every license string was read from the license the library itself ships, and every
 * link goes to a page that exists. Laid out like Instagram's settings: small gray labels over
 * rounded groups of icon + title + subtitle rows.
 */

internal data class OpenSourceDep(
    val name: String,
    val artifact: String,
    val version: String,
    val license: String
)

/** The runtime libraries this APK declares, with the license each project states for itself. */
internal val OPEN_SOURCE_DEPS: List<OpenSourceDep> = listOf(
    OpenSourceDep("AndroidX Core", "androidx.core:core-ktx", "1.18.0", "Apache-2.0"),
    OpenSourceDep("Activity Compose", "androidx.activity:activity-compose", "1.10.1", "Apache-2.0"),
    OpenSourceDep("Jetpack Compose & Material 3", "androidx.compose (BOM)", "2026.12.00", "Apache-2.0"),
    OpenSourceDep("Lifecycle", "androidx.lifecycle", "2.8.7", "Apache-2.0"),
    OpenSourceDep("Room", "androidx.room", "2.8.5", "Apache-2.0"),
    OpenSourceDep("Kotlin coroutines", "org.jetbrains.kotlinx:kotlinx-coroutines", "1.11.0", "Apache-2.0"),
    OpenSourceDep("Coil", "io.coil-kt:coil-compose", "2.7.0", "Apache-2.0"),
    OpenSourceDep("OkHttp", "com.squareup.okhttp3:okhttp", "5.5.1", "Apache-2.0"),
    OpenSourceDep("NanoHTTPD", "org.nanohttpd:nanohttpd", "2.3.1", "BSD-3-Clause"),
    OpenSourceDep("Bouncy Castle PKIX", "org.bouncycastle:bcpkix-jdk18on", "1.84", "Bouncy Castle Licence"),
    OpenSourceDep("ZXing core", "com.google.zxing:core", "3.5.4", "Apache-2.0"),
    OpenSourceDep("ZXing Android Embedded", "com.journeyapps:zxing-android-embedded", "4.3.0", "Apache-2.0"),
    OpenSourceDep("Conscrypt", "org.conscrypt:conscrypt-android", "2.10.0", "Apache-2.0"),
    OpenSourceDep("AndroidX Biometric", "androidx.biometric:biometric", "1.1.0", "Apache-2.0")
)

internal data class AboutLink(val id: String, val label: String, val url: String)

/** Only destinations this project demonstrably owns or that the license files themselves name. */
internal val ABOUT_LINKS: List<AboutLink> = listOf(
    AboutLink("source", "Source code", "https://github.com/bishnuneup4ne/bylane"),
    AboutLink("releases", "Latest release", "https://github.com/bishnuneup4ne/bylane/releases/latest"),
    AboutLink("issues", "Report a problem", "https://github.com/bishnuneup4ne/bylane/issues/new"),
    AboutLink("docs", "Documentation", "https://github.com/bishnuneup4ne/bylane/blob/main/docs/Home.md"),
    AboutLink("security", "Security policy", "https://github.com/bishnuneup4ne/bylane/blob/main/SECURITY.md"),
    AboutLink("polyform", "PolyForm Noncommercial 1.0.0 — full text",
        "https://polyformproject.org/licenses/noncommercial/1.0.0"),
    AboutLink("apache", "Apache-2.0 — full text", "https://www.apache.org/licenses/LICENSE-2.0")
)

internal fun installSpanLine(firstInstall: Long, lastUpdate: Long, fmt: SimpleDateFormat): String = when {
    firstInstall <= 0L -> "This device does not report when this app was installed."
    lastUpdate - firstInstall < 60_000L ->
        "Installed ${fmt.format(Date(firstInstall))}. Nothing has replaced this install since."
    else -> "Installed ${fmt.format(Date(firstInstall))}. Last updated ${fmt.format(Date(lastUpdate))}."
}

internal fun latestReleaseLine(updateInfo: UpdateInfo?): String =
    if (updateInfo == null)
        "No newer release has been found. The updater checks GitHub on launch."
    else "The newest release GitHub reports is v${updateInfo.versionName} — ${updateInfo.releaseName}"

@Composable
fun AboutScreen(
    updateInfo: UpdateInfo?,
    updateStatus: String?,
    onCheckUpdate: () -> Unit,
    onOpenLink: (String) -> Unit,
    modifier: Modifier = Modifier
) {
    val c = LocalLaneColors.current
    val context = androidx.compose.ui.platform.LocalContext.current
    val fmt = remember { SimpleDateFormat("MMM d, yyyy • HH:mm", Locale.getDefault()) }
    val installTimes = remember {
        try {
            val info = context.packageManager.getPackageInfo(context.packageName, 0)
            Pair(info.firstInstallTime, info.lastUpdateTime)
        } catch (_: Exception) {
            Pair(0L, 0L)
        }
    }

    LazyColumn(
        modifier = modifier.fillMaxSize().testTag("about_list"),
        contentPadding = PaddingValues(
            start = LaneSpacing.gutter.dp, end = LaneSpacing.gutter.dp,
            top = LaneSpacing.md.dp, bottom = LaneSpacing.xl.dp
        ),
        verticalArrangement = Arrangement.spacedBy(LaneSpacing.md.dp),
        horizontalAlignment = Alignment.CenterHorizontally
    ) {
        item {
            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                modifier = Modifier.fillMaxWidth().testTag("about_header")
            ) {
                Spacer(Modifier.height(LaneSpacing.md.dp))
                Box(
                    modifier = Modifier
                        .size(84.dp)
                        .clip(RoundedCornerShape(LaneRadius.xl.dp)),
                    contentAlignment = Alignment.Center
                ) {
                    Image(
                        painter = painterResource(id = R.drawable.app_logo),
                        contentDescription = "ByLane logo",
                        modifier = Modifier.size(80.dp)
                    )
                }
                Text(
                    text = "ByLane",
                    style = MaterialTheme.typography.headlineSmall,
                    color = c.textPrimary,
                    modifier = Modifier.padding(top = LaneSpacing.md.dp)
                )
                Text(
                    text = "Version ${BuildConfig.VERSION_NAME} (build ${BuildConfig.VERSION_CODE})" +
                            if (BuildConfig.DEBUG) " — debug build" else "",
                    style = MaterialTheme.typography.bodyMedium,
                    color = c.textSecondary
                )
                Text(
                    text = BuildConfig.APPLICATION_ID,
                    style = MaterialTheme.typography.bodySmall,
                    color = c.textTertiary
                )
                Text(
                    text = "Your devices, your network. No account, no cloud.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = c.textSecondary,
                    textAlign = TextAlign.Center,
                    modifier = Modifier
                        .padding(top = LaneSpacing.md.dp)
                        .fillMaxWidth(0.86f)
                )
            }
        }

        // ── This install ────────────────────────────────────────────────────
        item {
            LaneRowGroup(modifier = Modifier.fillMaxWidth().testTag("about_device_card")) {
                LaneRow(
                    title = installSpanLine(installTimes.first, installTimes.second, fmt),
                    icon = Icons.Default.Info,
                    subtitle = "From Android's package record.",
                    showChevron = false
                )
                LaneRowDivider(insetStart = 52)
                LaneRow(
                    modifier = Modifier.testTag("about_identity_row"),
                    title = "Identity key",
                    icon = Icons.Default.Key,
                    subtitle = identityKeyLine(),
                    showChevron = false
                )
            }
        }

        // ── How it works ────────────────────────────────────────────────────
        item { LaneRowLabel("How it works") }
        item {
            LaneRowGroup(modifier = Modifier.fillMaxWidth().testTag("about_how_card")) {
                AboutFactRow(
                    icon = Icons.Default.Wifi,
                    title = "One server, every device",
                    body = "Turn the server on; every device on your network uses this one address."
                )
                LaneRowDivider(insetStart = 52)
                AboutFactRow(
                    icon = Icons.Default.Lock,
                    title = "Encrypted pairing",
                    body = "End-to-end encrypted, with a code you confirm on both devices."
                )
                LaneRowDivider(insetStart = 52)
                AboutFactRow(
                    icon = Icons.Default.PhoneAndroid,
                    title = "No accounts, no cloud",
                    body = "Device-to-device only; the browser server stays on your own network."
                )
            }
        }

        // ── Updates ─────────────────────────────────────────────────────────
        item { LaneRowLabel("Updates") }
        item {
            LaneRowGroup(modifier = Modifier.fillMaxWidth().testTag("about_update_card")) {
                LaneRow(
                    title = "Updates",
                    icon = Icons.Default.SystemUpdate,
                    subtitle = updateStatus ?: latestReleaseLine(updateInfo),
                    showChevron = false
                )
                LaneRowDivider(insetStart = 52)
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 6.dp)
                ) {
                    LaneButton(
                        "Check for updates",
                        onClick = onCheckUpdate,
                        tone = LaneButtonTone.Quiet,
                        modifier = Modifier.testTag("about_check_update")
                    )
                }
            }
        }

        // ── License ─────────────────────────────────────────────────────────
        item { LaneRowLabel("License") }
        item {
            LaneRowGroup(modifier = Modifier.fillMaxWidth().testTag("about_license_card")) {
                LaneRow(
                    title = "PolyForm Noncommercial 1.0.0",
                    icon = Icons.Default.Lock,
                    showChevron = false
                )
                Text(
                    text = "Free for noncommercial use — LICENSE file in the source repo.",
                    style = MaterialTheme.typography.bodySmall,
                    color = c.textSecondary,
                    modifier = Modifier.padding(start = 52.dp, end = 16.dp, top = 2.dp, bottom = 10.dp)
                )
            }
        }

        // ── Built with open source ──────────────────────────────────────────
        item { LaneRowLabel("Built with open source") }
        items(OPEN_SOURCE_DEPS, key = { "dep_${it.artifact}" }) { dep ->
            LaneRow(
                title = dep.name,
                icon = Icons.Default.Description,
                subtitle = "${dep.artifact} • ${dep.version}",
                detail = dep.license,
                showChevron = false,
                modifier = Modifier.fillMaxWidth().testTag("about_dep_${dep.artifact}")
            )
        }
        item {
            Text(
                "These are the versions this build pinned; license names are the libraries' own.",
                style = MaterialTheme.typography.bodySmall,
                color = c.textTertiary,
                modifier = Modifier.fillMaxWidth().testTag("about_deps_note")
            )
        }

        // ── Links ───────────────────────────────────────────────────────────
        item { LaneRowLabel("Links") }
        item {
            LaneRowGroup(modifier = Modifier.fillMaxWidth().testTag("about_links_card")) {
                ABOUT_LINKS.forEachIndexed { index, link ->
                    if (index > 0) LaneRowDivider(insetStart = 52)
                    LaneRow(
                        title = link.label,
                        icon = Icons.Default.Link,
                        subtitle = link.url,
                        onClick = { onOpenLink(link.url) },
                        titleColor = c.accent,
                        modifier = Modifier.testTag("about_link_${link.id}")
                    )
                }
            }
        }
    }
}

@Composable
private fun AboutFactRow(icon: androidx.compose.ui.graphics.vector.ImageVector, title: String, body: String) {
    LaneRow(
        title = title,
        icon = icon,
        subtitle = body,
        showChevron = false
    )
}

/**
 * Where this phone's identity key actually lives, in the words a person holding the phone can act
 * on. Not a status light: the three bad states each have a different remedy, and the difference
 * between "unlock the phone and try again" and "pair your other devices again" is the whole point.
 */
private fun identityKeyLine(): String = when (IdentityKeyPair.state) {
    IdentityState.NOT_LOADED ->
        "Not needed yet — it is created the first time you pair a device."
    IdentityState.HEALTHY ->
        "In the Android keystore: this phone made it, and it cannot hand the key itself out."
    IdentityState.LEGACY_FILE ->
        "In this app's private storage instead of the keystore, because the keystore would not hold " +
            "it. Pairings still work; a backup or a dump of the app's data would copy this key."
    IdentityState.CORRUPT ->
        "Unreadable — what is stored will not parse as a key, and the keystore holds none. Nothing " +
            "was regenerated behind your back, so existing pairings on other devices fail until you " +
            "pair them again."
    IdentityState.UNAVAILABLE ->
        "The keystore refused it this launch and nothing was written in its place. Unlock the device " +
            "and try what you were doing again."
}
