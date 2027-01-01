package com.pulsedrop.app.ui.components

import android.app.Activity
import android.content.ContextWrapper
import android.view.WindowManager
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.ui.platform.LocalView

/**
 * FLAG_SECURE while a secret is on screen (Phase 3): blocks screenshots and
 * screen recording, and blanks the window in the recents thumbnail.
 *
 * Dialogs use DialogProperties(securePolicy = SecureOn) instead, because a
 * dialog has its own window. This effect is for full screens that show a
 * secret inline (e.g. Settings showing the current browser PIN).
 *
 * Reference-counted so two overlapping secure surfaces cannot clear the flag
 * out from under each other when the first one leaves composition.
 */
internal class SecureWindowRefCount {
    private var count = 0

    /** Returns true when the caller should set FLAG_SECURE. */
    @Synchronized
    fun acquire(): Boolean = ++count == 1

    /** Returns true when the caller should clear FLAG_SECURE. */
    @Synchronized
    fun release(): Boolean {
        if (count > 0) count--
        return count == 0
    }
}

private val refCount = SecureWindowRefCount()

@Composable
fun SecureWindowEffect() {
    val view = LocalView.current
    DisposableEffect(view) {
        var activity: Activity? = null
        var ctx = view.context
        while (ctx is ContextWrapper) {
            if (ctx is Activity) { activity = ctx; break }
            ctx = ctx.baseContext
        }
        val window = activity?.window
        if (window != null && refCount.acquire()) {
            window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        }
        onDispose {
            if (window != null && refCount.release()) {
                window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
            }
        }
    }
}
