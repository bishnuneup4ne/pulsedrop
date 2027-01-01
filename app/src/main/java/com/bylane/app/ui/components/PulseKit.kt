package com.bylane.app.ui.components

import androidx.compose.animation.animateColorAsState
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.bylane.app.ui.theme.LocalLaneColors
import com.bylane.app.ui.theme.LaneMotion
import com.bylane.app.ui.theme.LaneRadius
import com.bylane.app.ui.theme.LaneSizes
import com.bylane.app.ui.theme.LaneSpacing
import com.bylane.app.ui.theme.laneSpec

/**
 * The shared component kit.
 *
 * Everything here reads the semantic palette and never a literal, which is what makes the two
 * theme tables the only places colour is decided: a screen that hardcodes a grey is a screen that
 * stays wrong the moment the theme changes.
 */

/** One hairline everywhere, so dividers and card edges are the same weight on every page. */
internal val LaneHairline = 1.dp

// ── Buttons ────────────────────────────────────────────────────────────────

enum class LaneButtonTone { Primary, Neutral, Quiet, Danger }

/**
 * The one button in the app.
 *
 * [loading] swaps the label for a spinner and blocks re-entry, which is how "prevent accidental
 * double submission" is satisfied without every call site inventing its own guard. A disabled
 * button given a [disabledReason] announces why: a greyed control with no explanation reads as a
 * broken app.
 */
@Composable
fun LaneButton(
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    tone: LaneButtonTone = LaneButtonTone.Primary,
    icon: ImageVector? = null,
    enabled: Boolean = true,
    loading: Boolean = false,
    fullWidth: Boolean = false,
    disabledReason: String? = null
) {
    val c = LocalLaneColors.current
    val interactions = remember { MutableInteractionSource() }
    val pressed by interactions.collectIsPressedAsState()
    val container = when {
        !enabled || loading -> c.borderSubtle
        tone == LaneButtonTone.Primary -> c.accent
        tone == LaneButtonTone.Danger -> c.dangerTint
        tone == LaneButtonTone.Neutral -> c.surfaceElevated
        else -> Color.Transparent
    }
    val content = when {
        !enabled || loading -> c.disabled
        tone == LaneButtonTone.Primary -> c.onAccent
        tone == LaneButtonTone.Danger -> c.danger
        tone == LaneButtonTone.Neutral -> c.textPrimary
        else -> c.textSecondary
    }
    val shown by animateColorAsState(
        targetValue = if (pressed && enabled && !loading) container.copy(alpha = 0.88f) else container,
        animationSpec = laneSpec<Color>(LaneMotion.fast),
        label = "laneButtonTone"
    )

    Surface(
        onClick = { if (enabled && !loading) onClick() },
        modifier = modifier
            .then(if (fullWidth) Modifier.fillMaxWidth() else Modifier)
            .defaultMinSize(minHeight = LaneSizes.touchTarget.dp)
            .semantics {
                contentDescription = when {
                    loading -> "$label, loading"
                    !enabled && disabledReason != null -> "$label. $disabledReason"
                    else -> label
                }
            },
        shape = RoundedCornerShape(LaneRadius.md.dp),
        color = shown,
        contentColor = content,
        border = if (tone == LaneButtonTone.Quiet) BorderStroke(LaneHairline, c.borderSubtle) else null,
        enabled = enabled && !loading,
        interactionSource = interactions
    ) {
        Row(
            modifier = Modifier.padding(
                horizontal = LaneSpacing.xl.dp,
                vertical = LaneSpacing.md.dp
            ),
            horizontalArrangement = Arrangement.Center,
            verticalAlignment = Alignment.CenterVertically
        ) {
            if (loading) {
                CircularProgressIndicator(
                    modifier = Modifier.size(LaneSizes.iconSm.dp),
                    strokeWidth = 2.dp,
                    color = content
                )
                Spacer(Modifier.width(LaneSpacing.sm.dp))
            } else if (icon != null) {
                Icon(icon, contentDescription = null, modifier = Modifier.size(LaneSizes.icon.dp))
                Spacer(Modifier.width(LaneSpacing.sm.dp))
            }
            Text(
                text = label,
                style = MaterialTheme.typography.labelLarge,
                fontWeight = FontWeight.SemiBold
            )
        }
    }
}

/**
 * An icon-only control. The accessible name is mandatory: without it the button is announced as
 * "Button" and nobody using a screen reader can tell a refresh from a delete.
 */
@Composable
fun LaneIconButton(
    icon: ImageVector,
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    selected: Boolean = false,
    enabled: Boolean = true
) {
    val c = LocalLaneColors.current
    Surface(
        onClick = { if (enabled) onClick() },
        modifier = modifier
            .size(LaneSizes.touchTarget.dp)
            .semantics { contentDescription = label },
        shape = RoundedCornerShape(LaneRadius.md.dp),
        color = if (selected && enabled) c.accentTint else Color.Transparent,
        contentColor = when {
            !enabled -> c.disabled
            selected -> c.onAccentTint
            else -> c.textSecondary
        },
        enabled = enabled
    ) {
        Box(contentAlignment = Alignment.Center) {
            Icon(icon, contentDescription = null, modifier = Modifier.size(LaneSizes.icon.dp))
        }
    }
}

// ── Containers ─────────────────────────────────────────────────────────────

/** A card: one elevation step above its parent plus a hairline. No shadow race, no gradients. */
@Composable
fun LaneCard(
    modifier: Modifier = Modifier,
    onClick: (() -> Unit)? = null,
    selected: Boolean = false,
    contentPadding: Dp = LaneSpacing.lg.dp,
    content: @Composable () -> Unit
) {
    val c = LocalLaneColors.current
    val shape = RoundedCornerShape(LaneRadius.lg.dp)
    // The click lives on the card's own modifier chain, not around it: a testTag or size set by
    // the caller must land on the same node that carries the click, or the card cannot be found
    // by what it is tagged with.
    val click = if (onClick != null) Modifier.clip(shape).clickable(onClick = onClick) else Modifier
    Surface(
        modifier = modifier.then(click),
        shape = shape,
        color = c.surfaceElevated,
        contentColor = c.textPrimary,
        border = BorderStroke(LaneHairline, if (selected) c.accent else c.borderSubtle)
    ) {
        Box(Modifier.padding(contentPadding)) { content() }
    }
}

@Composable
fun LaneDivider(modifier: Modifier = Modifier) {
    Box(modifier.height(LaneHairline).background(LocalLaneColors.current.borderSubtle))
}

@Composable
fun LaneSectionHeader(
    title: String,
    detail: String? = null,
    modifier: Modifier = Modifier,
    action: @Composable RowScope.() -> Unit = {}
) {
    val c = LocalLaneColors.current
    Row(
        modifier = modifier.fillMaxWidth().padding(vertical = LaneSpacing.sm.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Column(Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.titleMedium, color = c.textPrimary)
            if (detail != null) {
                Text(
                    detail,
                    style = MaterialTheme.typography.bodySmall,
                    color = c.textSecondary,
                    maxLines = 1,
                    softWrap = false,
                    overflow = TextOverflow.Ellipsis
                )
            }
        }
        action()
    }
}

/** Filter or selection pill. Selected reads a tint *and* a heavier weight, never colour alone. */
@Composable
fun LaneChip(
    label: String,
    modifier: Modifier = Modifier,
    onClick: (() -> Unit)? = null,
    selected: Boolean = false,
    leadingIcon: ImageVector? = null,
    badge: Int = 0,
    enabled: Boolean = true
) {
    val c = LocalLaneColors.current
    Surface(
        onClick = { onClick?.invoke() },
        modifier = modifier.defaultMinSize(minHeight = 36.dp),
        shape = CircleShape,
        color = when {
            !enabled -> c.borderSubtle
            selected -> c.accentTint
            else -> c.surfaceElevated
        },
        contentColor = when {
            !enabled -> c.disabled
            selected -> c.onAccentTint
            else -> c.textSecondary
        },
        border = BorderStroke(LaneHairline, if (selected) c.accent else c.borderSubtle),
        enabled = enabled && onClick != null
    ) {
        Row(
            Modifier.padding(
                horizontal = LaneSpacing.md.dp,
                vertical = LaneSpacing.sm.dp
            ),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(LaneSpacing.xs.dp)
        ) {
            if (leadingIcon != null) {
                Icon(leadingIcon, null, modifier = Modifier.size(LaneSizes.iconSm.dp))
            }
            Text(
                label,
                style = MaterialTheme.typography.labelLarge,
                fontWeight = if (selected) FontWeight.Bold else FontWeight.Medium
            )
            if (badge > 0) {
                Box(
                    Modifier
                        .size(18.dp)
                        .clip(CircleShape)
                        .background(if (selected) c.onAccentTint else c.accent),
                    contentAlignment = Alignment.Center
                ) {
                    Text(
                        text = badge.toString(),
                        style = MaterialTheme.typography.labelSmall,
                        fontWeight = FontWeight.Bold,
                        color = if (selected) c.accentTint else c.onAccent
                    )
                }
            }
        }
    }
}

// ── Page scaffolding ───────────────────────────────────────────────────────

/**
 * What a page is, in the page's own words.
 *
 * The top bar already names the section; this answers the two questions a dashboard has to
 * answer before anything else: who am I, and am I live right now.
 */
@Composable
fun LanePageHeader(
    title: String,
    subtitle: String? = null,
    modifier: Modifier = Modifier,
    status: @Composable (() -> Unit)? = null
) {
    val c = LocalLaneColors.current
    Row(
        modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Column(Modifier.weight(1f)) {
            Text(
                title,
                style = MaterialTheme.typography.titleLarge,
                color = c.textPrimary,
                maxLines = 1,
                softWrap = false,
                overflow = TextOverflow.Ellipsis
            )
            if (subtitle != null) {
                Text(
                    subtitle,
                    style = MaterialTheme.typography.bodyMedium,
                    color = c.textSecondary,
                    maxLines = 1,
                    softWrap = false,
                    overflow = TextOverflow.Ellipsis
                )
            }
        }
        status?.invoke()
    }
}

/**
 * A number you can tap.
 *
 * Digits carry tabular figures so a live count does not shuffle the layout under it, and the tile
 * only looks pressed-able when it actually goes somewhere.
 */
@Composable
fun LaneStatTile(
    label: String,
    value: String,
    modifier: Modifier = Modifier,
    onClick: (() -> Unit)? = null
) {
    val c = LocalLaneColors.current
    Surface(
        onClick = { onClick?.invoke() },
        modifier = modifier.defaultMinSize(minHeight = LaneSizes.touchTarget.dp),
        enabled = onClick != null,
        shape = RoundedCornerShape(LaneRadius.lg.dp),
        color = c.surfaceElevated,
        contentColor = c.textPrimary,
        border = BorderStroke(LaneHairline, c.borderSubtle)
    ) {
        Column(
            Modifier
                .fillMaxWidth()
                .padding(horizontal = LaneSpacing.md.dp, vertical = LaneSpacing.sm.dp)
        ) {
            Text(
                value,
                style = MaterialTheme.typography.titleLarge.copy(fontFeatureSettings = "tnum"),
                color = c.textPrimary,
                maxLines = 1,
                softWrap = false,
                overflow = TextOverflow.Ellipsis
            )
            Text(
                label,
                style = MaterialTheme.typography.labelMedium,
                color = c.textSecondary,
                maxLines = 1,
                softWrap = false,
                overflow = TextOverflow.Ellipsis
            )
        }
    }
}

// ── Status ─────────────────────────────────────────────────────────────────

/** Count-beside-label tile, the one way a screen shows a number of things. */
@Composable
fun LaneStat(
    label: String,
    value: String,
    container: Color,
    onContainer: Color,
    modifier: Modifier = Modifier
) {
    Column(
        modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(LaneRadius.lg.dp))
            .background(container)
            .padding(horizontal = LaneSpacing.lg.dp, vertical = LaneSpacing.md.dp)
    ) {
        Text(
            text = value,
            style = MaterialTheme.typography.headlineSmall,
            color = onContainer
        )
        Text(
            text = label,
            style = MaterialTheme.typography.labelMedium,
            color = onContainer.copy(alpha = 0.8f)
        )
    }
}

enum class LaneStatusTone { Positive, Warning, Negative, Neutral, Active }

/**
 * Status, said in words.
 *
 * Colour is the quickest way to read a state and the least reliable way to guarantee it is seen,
 * so the label is always rendered and the dot sits beside it.
 */
@Composable
fun LaneStatus(
    text: String,
    tone: LaneStatusTone,
    modifier: Modifier = Modifier,
    detail: String? = null
) {
    val c = LocalLaneColors.current
    val tint = when (tone) {
        LaneStatusTone.Positive -> c.success
        LaneStatusTone.Warning -> c.warning
        LaneStatusTone.Negative -> c.danger
        LaneStatusTone.Neutral -> c.textTertiary
        LaneStatusTone.Active -> c.accent
    }
    Row(
        modifier,
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(LaneSpacing.sm.dp)
    ) {
        Box(
            Modifier
                .size(7.dp)
                .clip(CircleShape)
                .background(tint)
                .alpha(if (tone == LaneStatusTone.Neutral) 0.6f else 1f)
        )
        Column(Modifier.weight(1f, fill = false)) {
            Text(
                text,
                style = MaterialTheme.typography.labelLarge,
                fontWeight = FontWeight.Medium,
                color = c.textPrimary
            )
            if (detail != null) {
                Text(
                    detail,
                    style = MaterialTheme.typography.bodySmall,
                    color = c.textSecondary,
                    maxLines = 1,
                    softWrap = false,
                    overflow = TextOverflow.Ellipsis
                )
            }
        }
    }
}
