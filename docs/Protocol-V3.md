# ByLane wire protocol v3 (Phases 2, 5–8)

Implemented by `packages/server` on top of `packages/core-security`.
This is the first protocol version with post-quantum hybrid E2EE; it does
not interoperate with the Android app's current protocol yet (Phase 3).

## Decisions resolving Master v1 vs Security PRD v2

| Topic | Decision |
| --- | --- |
| Default port | **53321** (Master v1) |
| PIN lockout | 5/IP exponential backoff, 15 global → auto-rotate (PRD v2) |
| SAS | Both: 6-digit PIN form and 3-word phrase, derived from the same transcript-bound secret |
| File integrity | SHA-256 whole-file + AEAD per chunk; BLAKE3 Merkle deferred |
| Pairing | X-Wing handshake with dual-signature identity binding; SPAKE2 dropped |
| Suites | `0x01` X-Wing+AES-256-GCM, `0x02` X-Wing+ChaCha20-Poly1305. No classical-only suite exists, so downgrade is impossible rather than policy-blocked |

## Flow

1. `GET /api/v1/health`, `GET /api/v1/capabilities` — unauthenticated,
   LAN-scope + Host-allowlist guarded (DNS-rebinding defence).
2. `POST /api/v1/handshake` **first** — client sends suite id, X-Wing
   public key, ML-DSA-65+Ed25519 identity keys, and a dual signature over
   them. Server encapsulates, derives directional session keys bound to a
   transcript hash that includes both identity key pairs, dual-signs the
   transcript, and returns ciphertext + SAS + session cookie/CSRF token.
   Client verifies the server signature and that both sides derived the
   same SAS. The session is unauthenticated at this point (5 min TTL).
3. `POST /api/v1/auth/prove` `{kind: "pin"|"ticket", proof}` — the PIN or
   256-bit QR ticket (carried in the URL fragment `#k=...` by the host UI)
   is proven by HMAC under the session key, so the secret never crosses
   the wire and a passive sniffer cannot brute-force it offline. Same
   lockout accounting as direct verification. Every later request is
   HMAC-signed (`x-bylane-auth`) under the session key, so a sniffed
   cookie/CSRF token alone is useless.
4. **SAS confirmation gate** — transfers are refused (`403
   SAS_UNCONFIRMED`) until the host confirms the code and the client calls
   `confirmSas()`. This is the MITM defence; skipping it voids the
   identity binding.
5. `POST /api/v1/transfers` — manifest sealed as an AEAD frame
   (`fileIndex=254`), so filenames/sizes/hashes never cross the wire in
   plaintext. Paths are validated against the inbox at manifest time;
   overlapping paths are rejected.
6. `PUT /api/v1/transfers/:id/files/:idx/chunks/:n` — raw AEAD frame
   (see core-security `aead-chunk.ts`; per-transfer keys, deterministic
   nonces). Duplicate identical chunk = idempotent `200`; duplicate with
   different content = `409`; tag failure = `409 CHUNK_HASH_MISMATCH`,
   nothing written.
7. `POST /api/v1/transfers/:id/complete` — verifies SHA-256 of every
   staged file, then commits atomically with auto-rename conflicts
   (`file (1).ext`). Integrity failure saves nothing to the inbox.
8. `GET /api/v1/transfers/:id` (status incl. per-file chunk bitmap),
   `DELETE /api/v1/transfers/:id` (purges staging),
   `POST /api/v1/text` (E2EE text snippet, ≤1 MiB, replay-rejected),
   `POST /api/v1/auth/logout`.
9. **Resume (Phase 7)** — manifest, bitmap and frame hashes persist to
   `staging/<id>/transfer.json` on create and every chunk. After a server
   restart, active transfers reload unclaimed; a new authed+SAS session
   claims one via `POST /api/v1/transfers/:id/resume` (refused while the
   owning session is alive) and uploads only the missing chunks. Chunks
   are re-encrypted under the new session keys — the old keys are gone.
10. **Downloads (Phase 8)** — host `shareFile()` registers a file;
    `GET /api/v1/shares/:id` returns the manifest sealed S2C
    (`fileIndex=253`), `GET /api/v1/shares/:id/chunks/:n` returns AEAD
    frames (S2C, `fileIndex=0`). Both signed + authed + SAS-gated.
    Client verifies SHA-256 before the file lands; never overwrites.
11. **Discovery (Phase 6)** — mDNS/DNS-SD `_bylane._tcp.local`
    PTR/SRV/TXT/A announcements; best-effort, manual host:port always works.
12. **CLI (Phase 5)** — `packages/cli`: `serve` / `send` / `text` /
    `download` / `peers`.
13. **Project sync** — PC-to-PC host/normal-peer folder mirroring with
    presence/claims/activity for simultaneous human+agent work. Full
    design/policy in `docs/Project-Sync.md`. Wire additions:
    - Sessions remember the peer identity keys verified at handshake
      (fingerprint `peerId = sha256(edPub || mlPub)`); `pendingSessions`
      exposes it, and a host trust list can auto-confirm SAS for known
      identities (`--trust`) after PIN proof. Unknown identities still
      require manual SAS confirmation.
    - `POST /api/v1/sync/rpc` — one sealed JSON RPC per request
      (AEAD frame, `fileIndex=252`, fresh transferId; reply sealed S2C
      under the same id). Ops: `hello`, `manifest`, `heartbeat`,
      `beginUpload`, `commitUpload`, `beginDownload`, `delete`, `ack`,
      `claim`, `release`, `note`. Application errors return sealed
      `{ok:false,error:{code,message}}`; auth/SAS/signature failures
      use the normal plaintext error envelope before any handler runs.
    - `PUT /api/v1/sync/blob/:uploadId/chunks/:n` and
      `GET /api/v1/sync/blob/:downloadId/chunks/:n` — raw AEAD chunk
      frames (`fileIndex=251`), bound to the blob id, chunk index and
      total; duplicate identical chunk is idempotent, different
      content is `409`. Uploads stage under `.bylane/staging`, verify
      whole-file SHA-256, then apply atomically with
      overwrite-if-base-matches / conflict-copy semantics.
    - All sync routes require the same gates as transfers: session +
      PIN proof + HMAC request signature + SAS confirmation. Body caps:
      32 MiB RPC, 16 MiB blob chunk. `capabilities.projectSync` is 1
      when the host has sync enabled.
    - AEAD `fileIndex` allocations: 251 sync blob, 252 sync RPC,
      253 share manifest, 254 transfer manifest, 255 text.

Errors use `{error:{code,message,retryable,retryAfterMs?}}`.

## Security properties

- Plain HTTP on the LAN is assumed hostile: confidentiality/integrity come
  from the X-Wing E2EE layer, not the transport. (TLS 1.3 with
  `X25519MLKEM768` is defence-in-depth for Phase 3, not a requirement.)
- JSON ≤128 KiB, chunk bodies bounded by negotiated chunk size with a
  global concurrency semaphore; max 3 active transfers per session
  (slot reserved synchronously), session cap, declared-bytes quota,
  request/header timeouts.
- Disguised executables (magic bytes vs extension) are flagged in chunk
  and status responses and audited; `blockDisguisedExecutables` makes
  completion refuse them.
- Handshake, pairing, SAS confirmation, transfer, text, logout and spoof
  events go to the HMAC hash-chained audit log; append failures are logged
  to stderr, never swallowed. Persist `auditSalt` and the server identity
  across restarts or the chain/identity cannot verify.

## Not yet

Relay, Android protocol-v3 client, guest web UI. (Rooms exist as
project-sync rooms; see `docs/Project-Sync.md`.)
Known limits: resume claim trusts any authed+SAS peer who knows the
transferId after a restart (UUID is the capability); shares are
in-memory and die with the server process; mDNS is unauthenticated
(discovery only — pairing still requires PIN proof + SAS).
