# ADR 0001: ByLane engine choice — evolve the Android core, do not rewrite it

- Status: Accepted (Phase 0, 2027-01-01)
- Supersedes: the "Path A (Rust rewrite) vs Path B (Node bridge)" framing in the
  ByLane Master Prompt v1.0, and the stack assumptions in the ByLane Security
  PRD v2.0 where they conflict with the code that exists.

## Context

Phase 0 audit of `bishnuneup4ne/pulsedrop` at `9c72df9` (v2.2.0) found:

- A mature **Android-only Kotlin/Compose app**: 165 `.kt` files, Kotlin 2.4.21,
  AGP 9.4.1, Room, NanoHTTPD, OkHttp, BouncyCastle, ZXing, minSdk 24,
  targetSdk 36, `applicationId = com.pulsedrop.app`. It already ships LAN file
  sharing, browser guest access, chat, calls/screen share, pairing, and history.
- **No Node.js/TypeScript, React, or Rust code exists** in this repository.
  "Path B" therefore is not a zero-rewrite bridge; both master-prompt paths
  start by building a second product next to the first.
- CI already runs JDK 21 + Android SDK + `./gradlew test`, `lintRelease`, and
  `assembleRelease`. CodeQL already runs SHA-pinned actions with
  `build-mode: autobuild` for java-kotlin. Replacing it with the master
  prompt's unpinned manual-build workflow would be a security regression.
- The licence is **PolyForm Noncommercial 1.0.0**, not Apache-2.0.
  Relicensing existing code is a legal decision for the copyright holder(s),
  not a search-and-replace, and is explicitly out of scope for Phase 0.
- `pulsedrop` appears in ~200 files, including the Android package name and
  `applicationId`. Renaming `applicationId` breaks in-place upgrades for
  installed users and orphans signing/update continuity, so it must not ride
  along with a repository rename.

## Decision

**Path C — incremental evolution, in reviewable slices:**

1. Rename the GitHub repository `pulsedrop` → `bylane` (GitHub redirects the
   old URL). Keep `applicationId`/package identity until a deliberate
   migration release is designed.
2. Keep the Kotlin/Android core as the shipping product. Rebrand user-facing
   copy to ByLane in stages, with tests, not as a blind global replace.
3. Formalise the wire protocol and threat model from the code that exists
   before adding new transports. The master prompt and the security PRD
   disagree on port, PIN lockout thresholds, SAS format, hash function, and
   pairing; those conflicts are resolved in docs first, then code.
4. Add new surfaces (desktop/CLI, a TypeScript security core, post-quantum
   hybrid key exchange) as separate, tested modules that interoperate with
   the Android core — only after verifying each claimed dependency version
   and API against its upstream, not against the prompt text.
5. Evaluate a Rust core (Path A) only once the protocol contract is stable
   and a benchmark harness exists to prove it is faster on real hardware.

## Consequences

- No empty monorepo scaffolding (`crates/`, `packages/`, `apps/`) is created
  in Phase 0: placeholder directories with no working code would violate the
  project's zero-stubs rule. Each directory arrives with the slice that fills it.
- The existing CodeQL and CI workflows stay as they are.
- Licence change, `applicationId` change, and dropping chat/calls (the
  security PRD's 4-page collapse) each need their own explicit decision.
