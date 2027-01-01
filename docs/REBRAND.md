# ByLane rebrand (formerly PulseDrop)

The app is now **ByLane** everywhere a user or developer looks: launcher
name, in-app strings, docs, site, Kotlin package, and brand identity.
This branch also merges Phase 3 Android security (Conscrypt, FLAG_SECURE,
opt-in biometric lock) into the integration line.

## Identity

- **Mark:** two lane edges converging to a vanishing point with a dashed
  centre line — files travelling down their own lane, device to device.
- **Colours:** deep ink (`#0B0B0C`) surfaces with lane-green accent
  (`#22C55E` dark / `#16A34A` light), replacing the old indigo. Tokens
  live in `ui/theme/Tokens.kt` (`LaneColors`); the launcher icon is the
  lane mark on ink.
- **Name in launcher:** `ByLane <version>` (generated from versionName).

## Code structure

Kotlin package `com.pulsedrop.app` → **`com.bylane.app`**, including the
Room schema directory. Feature packages under it are unchanged in shape
and behaviour:

| Package | Owns |
| --- | --- |
| `call`, `media` | calls, screen share, codecs |
| `data`, `model` | Room database, domain models |
| `discovery`, `relay`, `server`, `transfer`, `update` | networking + file movement |
| `security` | identity, pairing, Conscrypt, biometric gate |
| `ui` (`components`, `screens`, `theme`) | Compose UI |
| `diag`, `graph`, `stats`, `util` | diagnostics and helpers |

`PulseDropApp` → `ByLaneApp`, `PulseDropServer` → `ByLaneServer`,
`PulseDropTheme` → `ByLaneTheme`, `PulseColors` → `LaneColors`.

## Deliberately NOT renamed

- **`applicationId` stays `com.pulsedrop.app`.** It is the APK's install
  identity; changing it would break auto-updates for every existing
  install (new app, no upgrade path, data stranded). The Gradle
  `namespace` did move to `com.bylane.app`. Revisit only with a planned
  migration release.
- **Licence** unchanged (PolyForm Noncommercial), including its notice.
- **On-device storage names** (`localdrop_*` SharedPreferences files,
  Keystore alias `localdrop_e2e_identity`, backup rules) stay as-is so
  existing installs keep their identity keys, pairings and settings.
  These are internal names no user sees.
- Notification channel IDs and multipart boundary strings did take the
  new name (`bylane_call`, `bylanestreamboundary`): channels recreate
  cleanly, and the boundary is per-request. Old app versions will not
  interoperate with new ones on those paths — expected for a rebrand
  release; pair new-with-new.

## Verification

- Every Kotlin file's `package` matches its path (scripted check, 0
  mismatches); no `com.pulsedrop` references remain outside the
  `applicationId` line.
- Node packages: core-security 22/22, server 20/20, web-client 5/5,
  cli 5/5.
- Android unit tests + debug APK: built locally (see PR for result).
