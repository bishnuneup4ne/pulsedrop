# @bylane/core-security

Phase 1 of the ByLane security PRD (v2.0): the post-quantum hybrid security
core as a dependency-free Node.js (>= 24.7, OpenSSL 3.5+) TypeScript
package. It is workspace-only for now: `exports` points at TypeScript
source, which Node type-strips inside a workspace but refuses inside
`node_modules`. A `dist/` build is a Phase 2 packaging task. It is **not wired into the Android app yet** — this PR
lands the primitives and their acceptance tests first, so the wire protocol
can be built on verified code instead of spec text.

## What's here

| Module | Contents |
| --- | --- |
| `src/suite.ts` | Crypto-agile suite registry; reserved HQC/FN-DSA/AEGIS slots fail closed |
| `src/hybrid-kem.ts` | X-Wing KEM (ML-KEM-768 + X25519, SHA3-256 combiner), HKDF session keys, SAS, forward-secret ratchet |
| `src/dual-sig.ts` | ML-DSA-65 + Ed25519 identity signatures — both must verify |
| `src/aead-chunk.ts` | Deterministic-nonce AES-256-GCM / ChaCha20-Poly1305 chunk framing with AAD binding |
| `src/auth-pin.ts` | 6-digit PIN (async scrypt) + QR fragment-token guard, per-IP backoff, global-failure auto-rotation |
| `src/http-guard.ts` | DNS-rebinding Host allowlist, LAN-scope check, Origin/CSRF checks, security headers |
| `src/fs-guard.ts` | Filename sanitisation (BiDi/RLO, Windows reserved, double extensions), path canonicalisation, disguised-executable detection |
| `src/audit-log.ts` | HMAC hash-chained audit log with restart recovery (truncation is only detected against an externally anchored checkpoint — see module docs) |
| `src/fsm.ts` | Transfer state machine + resumable chunk bitmap |
| `src/self-test.ts` | `runSecuritySelfTest()` — the in-app "Verify My Security" checks |

## Run

```sh
npm test          # node:test acceptance suite, no dependencies to install
npm run self-test
```

## Deliberate deviations from the PRD draft

The draft modules were reviewed before landing; these bugs were fixed
rather than copied:

- **PIN guard**: `scryptSync` blocked the event loop under attack → async
  scrypt. Global-failure rotation discarded the new PIN, locking the host
  out silently → new credentials are returned and delivered via `onRotate`.
- **Audit log**: sequence restarted at 0 on reboot, breaking `verify()` →
  state is recovered from disk; appends are serialised and fsynced.
- **AEAD framing**: epoch was 24-bit in the nonce but 32-bit in AAD →
  capped at 2^24-1 in both, enforced.
- **Suite picker**: draft benchmark reused one AES-GCM key+IV pair and was
  noise-dominated → arch-based selection, no startup bench.
- **HTTP guard**: IPv6 ULA check was a string prefix over-match → numeric
  hextet mask; Origin header is now actually checked.
- **FS guard**: single-pass `%2e` check → repeated decoding; cross-device
  commit no longer exposes a partial file under its final name.

## Not yet done (later phases)

- Browser Web Worker PQC client (`@noble/*`) and Node↔browser cross-tests
- Android Conscrypt / Keystore ML-DSA / biometric integration
- Wiring into a server, the 4-page UI, and the reconciled wire protocol
  (port, SAS format, and lockout numbers differ between Master Prompt v1
  and Security PRD v2 — see `../../docs/ByLane-Security-Core.md`)
- SLH-DSA release-root verification

## Review round

An adversarial review of the first version reproduced: PIN lockout bypass
by parallel guessing, AEAD nonce reuse across transfers under one session
key, rotate() credential corruption, audit-log truncation verifying as
valid, and several smaller holes. All are fixed with regression tests;
the fixes are why `encryptChunk` derives per-transfer keys, why senders
should use `ChunkEncryptor`, and why every PIN operation is serialised.
