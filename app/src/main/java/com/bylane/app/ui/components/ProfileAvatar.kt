package com.bylane.app.ui.components

import android.content.Context
import android.net.Uri
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import coil.compose.AsyncImage
import com.bylane.app.ui.theme.LaneAppearance
import com.bylane.app.ui.theme.LocalLaneColors

/** Persisted profile picture: a content URI with a persistable read grant, or none. */
object ProfileStore {
    private const val KEY = "profile_avatar_uri"

    fun uri(context: Context): String? =
        context.getSharedPreferences(LaneAppearance.PREFS, Context.MODE_PRIVATE)
            .getString(KEY, null)

    fun save(context: Context, uri: Uri) {
        try {
            context.contentResolver.takePersistableUriPermission(
                uri, android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION
            )
        } catch (_: SecurityException) {
            // Some providers don't offer persistable grants; the URI may still
            // resolve for this install, and the initial-letter fallback covers loss.
        }
        context.getSharedPreferences(LaneAppearance.PREFS, Context.MODE_PRIVATE)
            .edit().putString(KEY, uri.toString()).apply()
    }
}

/** Live profile-avatar URI; recomposes when Settings changes it. */
@Composable
fun rememberProfileAvatarUri(): String? {
    val context = LocalContext.current
    val prefs = remember {
        context.getSharedPreferences(LaneAppearance.PREFS, Context.MODE_PRIVATE)
    }
    var uri by remember { mutableStateOf(ProfileStore.uri(context)) }
    DisposableEffect(prefs) {
        val listener = android.content.SharedPreferences.OnSharedPreferenceChangeListener { _, key ->
            if (key == "profile_avatar_uri") uri = ProfileStore.uri(context)
        }
        prefs.registerOnSharedPreferenceChangeListener(listener)
        onDispose { prefs.unregisterOnSharedPreferenceChangeListener(listener) }
    }
    return uri
}

/** Round profile picture with an initial-letter fallback when none is set. */
@Composable
fun ProfileAvatar(
    name: String,
    size: Dp = 36.dp,
    modifier: Modifier = Modifier,
    onClick: (() -> Unit)? = null
) {
    val c = LocalLaneColors.current
    val uri = rememberProfileAvatarUri()
    Box(
        modifier = modifier
            .size(size)
            .clip(CircleShape)
            .background(c.accentTint)
            .then(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier),
        contentAlignment = Alignment.Center
    ) {
        if (uri != null) {
            AsyncImage(
                model = uri,
                contentDescription = "Profile picture",
                contentScale = ContentScale.Crop,
                modifier = Modifier.size(size).clip(CircleShape)
            )
        } else {
            Text(
                text = name.trim().take(1).uppercase().ifBlank { "?" },
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.Bold,
                color = c.onAccentTint
            )
        }
    }
}
