# ByLane security core — Phase 1 notes

Status: Phase 1 proposed as `packages/core-security` (primitives + tests,
not yet wired into the Android app or any server). This page records where
the two source specs disagreed and what still needs a decision, so later
phases don't silently pick one.

## Spec conflicts to resolve before Phase 2 (wire protocol)

| Topic | Master Prompt v1 | Security PRD v2 | Phase 1 choice |
| --- | --- | --- | --- |
| Default port | 53321 (fallback 53321–53330) | 8443 in examples | Undecided — no server yet |
| PIN lockout | 5/IP → 60s→5m→15m; 20 global → rotate | 5/IP → 30s→…→1h; 15 global → rotate | PRD v2 numbers (configurable) |
| SAS | 6-digit code (+ SPAKE2 short code) | 6-digit PIN + 3-word phrase | Both derived; SPAKE2 not implemented |
| File integrity | BLAKE3 Merkle + SHA-256 sidecar | SHA-256 chunk/file, SHA3-256 audit | Audit chain only; chunk hashing is Phase 2 |
| Threat model | Zero-trust LAN | Hostile LAN/hotspot | Both stricter than current `SECURITY.md` (trusted network, 4-digit PIN, HTTP intended) — that document must be rewritten in the same PR that changes behaviour, not before |
| UI | Full desktop/Android/CLI feature set | 4 pages total | Undecided — current app has chat + calls, which 4 pages would delete |

## What Phase 1 verified

- Node 24 / OpenSSL 3.5 `node:crypto` provides ML-KEM-768 and ML-DSA-65,
  including the `raw-seed` / `raw-private` / `raw-public` key formats the
  X-Wing construction needs. Sizes: ML-KEM pk 1184 B / ct 1088 B,
  ML-DSA-65 pk 1952 B / sig 3309 B.
- The PRD draft code had real bugs (see `packages/core-security/README.md`),
  including scrypt parameters that throw on stock Node. Spec text is not
  verification; the acceptance tests are.

## Next phases (proposed)

1. **Phase 2** — wire protocol + server using core-security, reconciled
   port/SAS/lockout decisions, browser Web Worker PQC client with
   Node↔browser cross-tests.
2. **Phase 3** — Android: Conscrypt `X25519MLKEM768`, biometric gate,
   `FLAG_SECURE`; decide minSdk (currently 24, PRD assumes 12+/31).
3. **Phase 4** — UI simplification, after deciding the fate of chat/calls.

## Phase 2 blockers carried from the PR #116 review

- Browser Web Worker PQC client + Node<->browser known-answer cross-tests
  for X-Wing/ML-DSA (self-roundtrip cannot catch combiner divergence).
- `dist/` build + type declarations so the package is consumable outside
  the workspace; declare `typescript`/`@types/node` and add a typecheck.
- CI workflow for the package (blocked on GitHub workflows permission).
- Audit checkpoint anchoring (where the signed head lives) and SLH-DSA
  release-root verification.
