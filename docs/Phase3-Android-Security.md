# Phase 3 — Android security integration

Stacked on Phase 2 (`feat/bylane-phase2-server`). Android-only changes;
`applicationId` and licence untouched, **minSdk stays 24**.

## What changed

1. **Bundled Conscrypt 2.10.0** (`org.conscrypt:conscrypt-android`),
   inserted at provider position 1 in `PulseDropApp.onCreate()` inside a
   try/catch (`security/ConscryptProvider.kt`). 2.10.0 is the current
   release (Nov 2026); TLS has offered the post-quantum hybrid group
   `X25519MLKEM768` by default since 2.7.0. Bundling it means HTTPS from
   the app negotiates the hybrid group regardless of the phone's built-in
   Conscrypt module version. Its minSdk is 21 (the known API 21–23 issue
   in 2.10.0 does not affect us at minSdk 24). If the native library fails
   to load, startup continues on the platform provider — no crash, just
   no PQC guarantee on that device. Cost: APK size grows by the native
   libraries (16 KB-page-aligned); check the release APK delta in CI.
2. **`FLAG_SECURE` on secret surfaces.** PIN dialogs and the pairing
   safety-code dialog use `DialogProperties(securePolicy = SecureOn)`
   (dialogs have their own window, so an activity flag would not cover
   them). The Settings sheet, which prints the current browser PIN, uses
   a reference-counted `SecureWindowEffect` while a PIN is required.
   Note: `PinSecurityDialog` is currently never opened from the UI
   (`showSecurityDialog` is never set true) — the live PIN surface is
   Settings, which is covered.
3. **Opt-in app lock** (`androidx.biometric:biometric:1.1.0`, the
   long-lived stable; the 1.4.0 line shipped Dec 2026 with API churn, so
   it was deliberately not adopted yet). `MainActivity` is now a
   `FragmentActivity` (required by `BiometricPrompt` in 1.1.0).
   `security/BiometricGate.kt` holds pure, unit-tested policy logic:
   lock off = allow (no change for existing users); lock on + authenticator
   ready = prompt (strong biometrics, plus device credential on API 30+);
   lock on + nothing enrolled = deny with an explanation, never silently
   allow. Wired into Settings: the "App lock" toggle (enabling and
   disabling both require authentication), changing/regenerating the
   browser PIN, and opening Paired devices.

## minSdk implications

None — minSdk remains 24. Conscrypt 2.10.0 needs 21+, biometric 1.1.0
works from API 23 (compat prompt below 28, weak biometrics there; strong
from 28; strong+credential from 30). The PRD's Android 12+ assumption was
not adopted: it would drop existing users for no Phase 3 benefit.

## What remains

- **Keystore ML-DSA**: hardware-backed ML-DSA device keys need Android 17
  (API 37) Keystore support on capable devices, with software fallback
  below that. Not attempted here; identity keys remain as they are.
- **Protocol v3 client in Kotlin**: the phone does not yet speak the
  Phase 2 X-Wing wire protocol; that is the big Phase 4 item, ideally
  sharing test vectors with `packages/core-security`.
- App lock currently guards Settings actions, not app entry or chat/
  history export (there is no export yet). Revisit when the 4-page UI
  decision is made.
- Verify on a real device: negotiated TLS group, biometric prompt on
  API 24–27 (compat dialog), and screenshot blocking. CI (no local JDK)
  is the build/test gate for this PR.
