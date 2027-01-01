package com.bylane.app.ui.theme

import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Shapes
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp

/**
 * Semantic colour tokens.
 *
 * Nothing outside this package should name a colour again: every screen, card and control reads a
 * role (`surface`, `textSecondary`, `danger`) so that switching theme is switching this table, not
 * hunting hundreds of literals. The light table is John's Design PRD (docs/DESIGN-PRD.md): navy #162E63, teal
 * #1AB394, canvas #F5F7F9. Light only; the dark table is retained for tests/stage parity.
 */
@Immutable
class LaneColors(
    // Surfaces
    val background: Color,
    val surface: Color,
    val surfaceElevated: Color,
    val surfaceSunken: Color,
    val surfaceOverlay: Color,
    val onOverlay: Color,
    /** Wash behind a selected or hovered row — a tint, never a border of colour. */
    val highlight: Color,

    // Text
    val textPrimary: Color,
    val textSecondary: Color,
    val textTertiary: Color,
    val textInverse: Color,

    // Lines
    val borderSubtle: Color,
    val borderStrong: Color,

    // Accent
    val accent: Color,
    val accentHover: Color,
    val onAccent: Color,
    val accentTint: Color,
    val onAccentTint: Color,

    // Status. Each has an indicator colour (a dot, an icon, a border) and a separate text colour
    // for sitting on its own tint: the vivid one is too light against a pale background to be
    // readable text, and the theme test in ThemeTokensTest fails the pair if they are merged.
    val success: Color,
    val onSuccess: Color,
    val successTint: Color,
    val onSuccessTint: Color,
    val warning: Color,
    val onWarning: Color,
    val warningTint: Color,
    val onWarningTint: Color,
    val danger: Color,
    val onDanger: Color,
    val dangerTint: Color,
    val onDangerTint: Color,

    // Media surfaces are a deliberate black: a video frame must not pick up the theme's grey.
    val stage: Color,

    /** 0xF5F5F5 / 0x171717 — the scrim that makes controls readable over video. */
    val scrim: Color,
    val disabled: Color,
    val focusRing: Color,
    val isDark: Boolean
)

internal val DarkColors = LaneColors(
    // v7 dark: deep green-black page, #132219 cards.
    background = Color(0xFF08130D),
    surface = Color(0xFF132219),
    surfaceElevated = Color(0xFF1A2E22),
    surfaceSunken = Color(0xFF0E1D15),
    surfaceOverlay = Color(0xFF1A2E22),
    onOverlay = Color(0xFFFFFFFF),
    highlight = Color(0xFF1E3A2A),

    textPrimary = Color(0xFFF4FBF7),
    textSecondary = Color(0xFF9DB8A9),
    textTertiary = Color(0xFF636366),
    textInverse = Color(0xFF000000),

    borderSubtle = Color(0xFF24402F),
    borderStrong = Color(0xFF33523F),

    // Navy primary brightened for dark so it reads on near-black green.
    accent = Color(0xFF2E5BFF),
    accentHover = Color(0xFF5B82FF),
    onAccent = Color(0xFFFFFFFF),
    accentTint = Color(0xFF16264D),
    onAccentTint = Color(0xFF8FA9FF),

    success = Color(0xFF30D158),
    onSuccess = Color(0xFF052010),
    successTint = Color(0xFF0E2E1A),
    onSuccessTint = Color(0xFF30D158),
    warning = Color(0xFFF59E0B),
    onWarning = Color(0xFF241701),
    warningTint = Color(0xFF2A2011),
    onWarningTint = Color(0xFFF59E0B),
    danger = Color(0xFFF87171),
    onDanger = Color(0xFF2A0B0B),
    dangerTint = Color(0xFF2D1617),
    onDangerTint = Color(0xFFF87171),

    stage = Color(0xFF000000),
    scrim = Color(0x99000000),
    disabled = Color(0xFF48484A),
    focusRing = Color(0xFF2E5BFF),
    isDark = true
)

internal val LightColors = LaneColors(
    // v7 light: near-white mint page, white cards, hairline separators.
    // textSecondary is darker than the mock's #7A8699 (3.6:1 on the page);
    // body text here is held to AA by ThemeTokensTest, so the grey that passes wins.
    background = Color(0xFFF5F7F9),
    surface = Color(0xFFFFFFFF),
    surfaceElevated = Color(0xFFFFFFFF),
    surfaceSunken = Color(0xFFF0F2F5),
    surfaceOverlay = Color(0xFFFFFFFF),
    onOverlay = Color(0xFF000000),
    highlight = Color(0xFFE3F5F1),

    textPrimary = Color(0xFF111827),
    textSecondary = Color(0xFF6B7280),
    textTertiary = Color(0xFF9CA3AF),
    textInverse = Color(0xFFFFFFFF),

    borderSubtle = Color(0xFFE5E7EB),
    borderStrong = Color(0xFFD1D5DB),

    // Navy primary from John's reference.
    accent = Color(0xFF162E63),
    accentHover = Color(0xFF10234D),
    onAccent = Color(0xFFFFFFFF),
    accentTint = Color(0xFFE3F5F1),
    onAccentTint = Color(0xFF0B6B57),

    // iOS green #34C759 is a dot colour, not a text/indicator colour (2.2:1 on white);
    // success keeps the darker lane green that clears the indicator floor. The v6 radar
    // hero paints its own #34C759 availability dots from RadarTokens.
    success = Color(0xFF0A7C42),
    onSuccess = Color(0xFFFFFFFF),
    successTint = Color(0xFFDCFCE8),
    onSuccessTint = Color(0xFF166534),
    warning = Color(0xFFB45309),
    onWarning = Color(0xFFFFFFFF),
    warningTint = Color(0xFFFDEBD3),
    onWarningTint = Color(0xFF854D0E),
    danger = Color(0xFFDC2626),
    onDanger = Color(0xFFFFFFFF),
    dangerTint = Color(0xFFFEE2E2),
    onDangerTint = Color(0xFF991B1B),

    /** Letterbox black, deliberately: see [LaneColors.stage]. */
    stage = Color(0xFF000000),
    scrim = Color(0x99000000),
    disabled = Color(0xFFAEAEB2),
    focusRing = Color(0xFF162E63),
    isDark = false
)

internal val LocalLaneColors = staticCompositionLocalOf { LightColors }

/**
 * Identity colours for avatars — the one place a contact may be a colour rather than a token.
 * Each entry is dark enough that [LaneAvatarInk] initials clear AA, which is why none of them are
 * the vivid accent hues: a sky-blue circle looks friendly and fails contrast.
 */
val LaneAvatarPalette: List<Color> = listOf(
    Color(0xFF2563EB), // blue
    Color(0xFF7C3AED), // violet
    Color(0xFF0F766E), // teal
    Color(0xFF15803D), // green
    Color(0xFFB45309), // amber
    Color(0xFFBE123C)  // rose
)

val LaneAvatarInk = Color(0xFFFFFFFF)

/**
 * Non-colour tokens. Fixed across themes: a card is the same radius and a tap target is the same
 * size whether the room is bright or dark, so these hang off the object rather than the palette.
 */
object LaneSpacing {
    const val xxs = 2
    const val xs = 4
    const val sm = 8
    const val md = 12
    const val lg = 16
    const val xl = 20
    const val xxl = 24
    const val xxxl = 32
    const val gutter = 16
}

object LaneRadius {
    const val sm = 8
    const val md = 12
    const val lg = 16
    const val xl = 20
    const val pill = 999
}

object LaneSizes {
    /** The accessibility floor for anything a thumb can hit. */
    const val touchTarget = 44
    const val iconSm = 16
    const val icon = 20
    const val iconLg = 24
    const val topBar = 60
    const val bottomNav = 68
    const val sidebar = 240
    const val sidebarCollapsed = 72
    const val avatar = 40
    const val focusRing = 2
    const val hairline = 1
}

/** Durations in ms. Short enough to feel instant, long enough to be followed with the eye. */
object LaneMotion {
    const val instant = 80
    const val fast = 120
    const val base = 180
    const val slow = 260
    const val sheet = 320
    /** Scales a page in on navigation; there is no bounce anywhere in this design. */
    const val enterScale = 0.985f
}

/** One radius scale, so a chip and a dialog corner are never two different numbers by accident. */
val LaneShapes = Shapes(
    extraSmall = RoundedCornerShape(LaneRadius.sm.dp),
    small = RoundedCornerShape(LaneRadius.sm.dp),
    medium = RoundedCornerShape(LaneRadius.md.dp),
    large = RoundedCornerShape(LaneRadius.lg.dp),
    extraLarge = RoundedCornerShape(LaneRadius.xl.dp)
)
