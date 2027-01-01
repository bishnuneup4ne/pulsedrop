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
- **On-disk received/chat folders** (`WebDrop_Received`, `WebDrop_Chat`,
  `WebDrop_Pending`) keep their names so existing files stay where the
  app (and the user) expects them.
- Notification channel IDs and multipart boundary strings did take the
  new name (`bylane_call`, `bylanestreamboundary`): channels recreate
  cleanly, and the boundary is per-request. Old app versions will not
  interoperate with new ones on those paths — expected for a rebrand
  release; pair new-with-new.

## Information architecture (Instagram-style, no drawer)

No left slider/drawer or hamburger anywhere. A clean top bar (ByLane
wordmark + QR-scan and server-power actions; back arrow + title on
secondary pages) and bottom tabs **Home · Files · Scan (centre action) ·
Messages · Settings** (John's option B).

| Tab | Contains |
| --- | --- |
| **Home** | Unified search (devices/files/activity), nearby + paired story-circle row, server card with my pairing/address QR, quick actions (Scan QR, Send, Receive, Devices), decisions waiting (pending uploads, pair requests, failures, updates), nearby + paired devices, in-flight/recent transfers, hosted files |
| **Files** | Send and Receive as segmented halves of one tab |
| **Scan** | Centre action: opens the QR scanner, connects to the scanned address |
| **Messages** | Chat threads, rooms (group chats/calls), clipboard text shared with paired phones, calls and screen share |
| **Settings** | Flat (no nested settings): files, security (PIN inline, app lock, trust list), server, updates, appearance (system/light/dark + accent picker), features, and Notifications/Help/About as secondary pages |

Secondary pages (Devices, Activity, Notifications, Help, About) keep the
parent tab highlighted and return via the top-bar back arrow or system
back. Activity is the transfer feed (in-flight + history + details);
pause/resume/cancel have no transfer-engine API yet, so the feed offers
only real actions (open/share/save/dismiss/clear) — no fake controls.

Removed: the modal drawer, the wide-screen sidebar, the hamburger,
Send/Receive/Notifications/Help/About/Activity as top-level
destinations, nested settings, and PIN/QR/SAS wizard flows (PIN and QR
are inline on Home, SAS in the pairing dialog, security in Settings).

Feature status: story circles, quick send/recent, activity feed, rooms,
trust list, dark/light + accent, and unified search are wired to real
data. Clipboard sync entry opens Messages, where clip text already
syncs with paired phones; there is no OS-clipboard watcher. Watch-folder
auto-sync and expiring drop links need protocol support that does not
exist yet — Settings entries say so plainly instead of faking it.

Calls are kept and were checked, not rewritten: permission gating
(mic/camera) before dial/answer, screen-share consent dialog,
FLAG_SECURE/SecureFlagPolicy on PIN and pairing safety-code surfaces,
and the opt-in biometric app lock guarding PIN changes and paired
devices all remain in place.

## Verification

- Every Kotlin file's `package` matches its path (scripted check, 0
  mismatches); no `com.pulsedrop` references remain outside the
  `applicationId` line.
- Node packages: core-security 22/22, server 20/20, web-client 5/5,
  cli 5/5.
- Android unit tests + debug APK: built locally (see PR for result).
