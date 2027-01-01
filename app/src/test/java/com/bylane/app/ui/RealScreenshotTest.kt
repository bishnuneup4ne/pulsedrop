package com.bylane.app.ui

import android.graphics.Bitmap
import android.graphics.Canvas
import android.view.View
import androidx.activity.ComponentActivity
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.unit.dp
import com.bylane.app.model.ClipMessage
import com.bylane.app.model.PairedDevice
import com.bylane.app.model.PeerDevice
import com.bylane.app.model.PendingUploadInfo
import com.bylane.app.model.TransferDirection
import com.bylane.app.model.TransferItem
import com.bylane.app.model.TransferStatus
import com.bylane.app.ui.components.LaneBottomBar
import com.bylane.app.ui.components.LaneSection
import com.bylane.app.ui.screens.ChatScreen
import com.bylane.app.ui.screens.HomeScreen
import com.bylane.app.ui.screens.SendScreen
import com.bylane.app.ui.screens.SettingsSheet
import com.bylane.app.ui.theme.ByLaneTheme
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.shadows.ShadowLooper
import java.io.File
import java.io.FileOutputStream

/**
 * Real Compose renders (Robolectric native graphics) of the current app UI at
 * main, captured for John. Sample data only; no GitHub writes.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36], qualifiers = "w390dp-h844dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class RealScreenshotTest {

    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private val outDir = File(System.getenv("BYLANE_SCREENSHOT_DIR") ?: "screenshots/real")

    /** Freeze the Compose clock before composition so infinite animations
     *  (radar pulse, scanning, live-transfer shimmer) can never keep the
     *  test busy — that is what made captureToImage() time out after 2s. */
    private fun show(content: @Composable () -> Unit) {
        compose.mainClock.autoAdvance = false
        compose.setContent(content)
    }

    private fun capture(name: String) {
        // Advance a fixed amount of frame time manually, then idle the
        // main looper. No waitForIdle()/captureToImage(): both block on
        // Compose idleness, which infinite animations never reach.
        compose.mainClock.advanceBy(1_000)
        ShadowLooper.idleMainLooper()
        val activity = compose.activity
        val decor = activity.window.decorView
        val density = activity.resources.displayMetrics.density
        val width = (390 * density).toInt()
        val height = (844 * density).toInt()
        decor.measure(
            View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY)
        )
        decor.layout(0, 0, width, height)
        ShadowLooper.idleMainLooper()
        // Robolectric NATIVE graphics: drawing the decor view to a Canvas
        // rasterizes the real Compose UI without any idle wait.
        val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
        decor.draw(Canvas(bitmap))
        outDir.mkdirs()
        FileOutputStream(File(outDir, name)).use { out ->
            bitmap.compress(Bitmap.CompressFormat.PNG, 100, out)
        }
        println("REAL_SCREENSHOT $name ${bitmap.width}x${bitmap.height}")
    }

    @Composable
    private fun Phone(selected: LaneSection, content: @Composable () -> Unit) {
        ByLaneTheme {
            Surface(modifier = Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
                Column(modifier = Modifier.fillMaxSize()) {
                    Box(modifier = Modifier.weight(1f).fillMaxWidth()) { content() }
                    LaneBottomBar(
                        selected = selected,
                        badges = mapOf(LaneSection.HOME to 1, LaneSection.MESSAGES to 2),
                        liveTransfers = true,
                        onSelect = {},
                        onScan = {}
                    )
                }
            }
        }
    }

    private val paired = listOf(
        PairedDevice(pid = "p1", name = "Asha", pubB64 = "a", originIp = "192.168.1.31", originPort = 8080, verified = true),
        PairedDevice(pid = "p2", name = "Ravi", pubB64 = "b", originIp = "192.168.1.32", originPort = 8080, verified = true),
        PairedDevice(pid = "p3", name = "Mina", pubB64 = "c", originIp = "192.168.1.33", originPort = 8080, verified = false)
    )

    private val peers = listOf(
        PeerDevice(id = "peer1", name = "Asha", ip = "192.168.1.31", port = 8080, requiresPin = false, appKind = "LocalDrop", hasServer = true),
        PeerDevice(id = "peer2", name = "Pixel 8", ip = "192.168.1.34", port = 8080, requiresPin = false, appKind = "LocalDrop", hasServer = true)
    )

    @Test
    fun home() {
        show {
            Phone(LaneSection.HOME) {
                HomeScreen(
                    serverState = UiServerState(
                        isRunning = true, ipAddress = "192.168.1.24", port = 8080,
                        serverUrl = "http://192.168.1.24:8080", isPinRequired = true,
                        pin = "4821", deviceName = "John's Phone"
                    ),
                    qrBitmap = null,
                    sharedFiles = emptyList(),
                    activeTransfers = listOf(
                        TransferItem(
                            id = "t1", fileName = "photos.zip", fileSize = 48_000_000,
                            bytesTransferred = 29_760_000, speedBytesPerSec = 14_200_000,
                            direction = TransferDirection.INCOMING, status = TransferStatus.IN_PROGRESS,
                            progress = 0.62f, remoteDevice = "Asha"
                        )
                    ),
                    history = emptyList(),
                    pairedDevices = paired,
                    peersCount = 4,
                    pendingUploads = listOf(PendingUploadInfo("u1", "report.pdf", 2_400_000, "Asha")),
                    incomingPairCount = 0,
                    relayHostName = null,
                    callInProgress = false,
                    isSharingScreen = false,
                    updateInfo = null,
                    onToggleServer = {}, onAddFiles = {}, onRemoveFile = {}, onClearFiles = {},
                    onAcceptUpload = {}, onDeclineUpload = {}, onToggleScreenShare = {},
                    onUpdateCheck = {}, onNavigate = {}
                )
            }
        }
        capture("home.png")
    }

    @Test
    fun files() {
        show {
            Phone(LaneSection.FILES) {
                SendScreen(
                    selectedFiles = emptyList(),
                    onSelectedFilesChange = {},
                    nearbyPeers = peers,
                    connectedPeer = null,
                    pairedDevices = paired,
                    scanning = true,
                    onSendToPeer = { _, _, _ -> },
                    onSendToBrowser = { _, _ -> },
                    onOpenDevices = {},
                    onOpenTransfers = {}
                )
            }
        }
        capture("files.png")
    }

    @Test
    fun messages() {
        val now = System.currentTimeMillis()
        show {
            Phone(LaneSection.MESSAGES) {
                ChatScreen(
                    messages = listOf(
                        ClipMessage(id = "m1", text = "Sending the photos now", sender = "Asha", timestamp = now - 60_000, threadId = "pair:p1"),
                        ClipMessage(id = "m2", text = "Got it, thanks!", sender = "Mina", timestamp = now - 86_400_000, threadId = "pair:p3")
                    ),
                    myName = "John",
                    typingUsers = emptyList(),
                    pairedDevices = paired,
                    groups = emptyList(),
                    lanPeers = peers,
                    lastReadAt = emptyMap(),
                    selectedThreadId = null,
                    onSelectThread = {},
                    onStartCall = { _, _ -> }, onStartGroupCall = { _, _ -> },
                    onStartBrowserCall = { _, _, _ -> }, onCallEveryone = { _, _, _, _ -> },
                    onSend = { _, _, _ -> }, onDelete = { _, _ -> }, onReact = { _, _ -> },
                    onEdit = { _, _ -> }, onSearchHistory = { emptyList() }, onTyping = {},
                    onAttach = {}, resolveAttachment = { null }, onCreateGroup = { _, _ -> },
                    onDeleteGroup = {}, onMarkRead = {}
                )
            }
        }
        capture("messages.png")
    }

    @Test
    fun settings() {
        show {
            Phone(LaneSection.SETTINGS) {
                Column(modifier = Modifier.fillMaxSize()) {
                    Text(
                        "Settings",
                        style = MaterialTheme.typography.headlineMedium,
                        modifier = Modifier.padding(start = 20.dp, top = 20.dp, bottom = 8.dp)
                    )
                    SettingsSheet(
                        serverState = UiServerState(
                            isRunning = true, ipAddress = "192.168.1.24", port = 8080,
                            serverUrl = "http://192.168.1.24:8080", isPinRequired = true,
                            pin = "4821", deviceName = "John's Phone"
                        ),
                        pendingUploads = emptyList(),
                        pairedCount = paired.size,
                        updateInfo = null,
                        updateStatus = null,
                        onAutoAcceptChange = {}, onAcceptUpload = {}, onDeclineUpload = {},
                        onCheckUpdate = {}, onSetPinRequired = {}, onRegeneratePin = {},
                        onOpenDevices = {}, onOpenServer = {},
                        onOpenRooms = {}, onOpenClipboard = {}, onOpenNotifications = {},
                        onOpenHelp = {}, onOpenAbout = {}
                    )
                }
            }
        }
        capture("settings.png")
    }
}
