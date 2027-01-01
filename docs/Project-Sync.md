# ByLane project sync (PC-to-PC host/normal peer)

Two PCs work on the same project folder; every synced file is identical
on both sides. One side **hosts**, the other **joins** (more joiners can
join the same host; sync is a star through the host, not a mesh). Built
for the case where each side also has a coding agent working in the
tree at the same time: presence, soft file claims, an activity feed and
an MCP server keep the two agents out of each other's way.

```sh
# Alice (host):
bylane host ~/project --alias alice-pc --agent alice-agent \
  --dev-url http://localhost:3000 --trust
#   prints PIN + QR URL; confirm each new peer's SAS code once.
#   --trust: previously paired peers skip the SAS prompt next time
#   (the PIN is still required on every join).

# Bob (joiner):
bylane join 192.168.1.24:53321 ~/project --alias bob-pc --agent bob-agent
#   enter the PIN, compare the SAS code, initial sync runs, then live
#   bidirectional sync (watch + periodic rescan) until Ctrl-C.

# Either side, any terminal (talks to the running host/join daemon):
bylane status [--dir ~/project]
bylane claim src/main.ts [--ttl 600] [--force]
bylane release src/main.ts
bylane log [--limit 50]

# Agent integration (MCP over stdio):
bylane mcp --dir ~/project --agent alice-agent
```

`bylane peers` (mDNS discovery) also finds hosts; manual `host:port`
always works when multicast is blocked.

## Security model — nothing weakened

Sync runs on the existing protocol-v3 session: X-Wing handshake first,
PIN proven by HMAC **inside** the E2EE channel (never on the wire),
SAS confirmation gate on the host, every request HMAC-signed under the
session key. Sync routes (`/api/v1/sync/*`) sit behind exactly the same
gates as transfers; an unauthenticated or SAS-unconfirmed peer gets
`401`/`403` and learns nothing (tested).

Manifests, claims, presence and activity travel as sealed AEAD frames
(fileIndex 252, fresh transfer id per RPC); file content travels as
chunked AEAD frames (fileIndex 251, 256 KiB chunks by default), each
chunk bound to its upload/download id, index and total. Whole-file
SHA-256 is verified before anything is applied. Filenames and hashes
never cross the wire in plaintext.

Why sync-specific endpoints instead of reusing transfers/shares?
Transfers commit into an inbox with auto-rename and can never overwrite
or delete; shares are single in-memory files. Sync needs
overwrite-if-base-matches, tombstones, conflict copies and manifest
exchange, which those semantics cannot express. The endpoints reuse the
same session, framing and gates, so no property is weakened.

### Identity and trust list

Each project folder gets a persistent device identity in
`.bylane/identity.json` (mode 0600; ML-DSA-65 + Ed25519 private keys).
Without persistence every run would be a new peer and trust could never
recognise a returning device. The host remembers every peer whose SAS
it confirmed in `.bylane/trusted.json` (identity public keys +
fingerprint). With `--trust`, a known peer auto-confirms SAS on later
joins; unknown peers still need the manual SAS comparison. The PIN is
required on every join either way — trust only skips the SAS prompt.

Warnings: `.bylane/` contains private keys. It is never synced, but do
not commit or share that folder; copying the project copies the
identity (both copies then look like the same device).

## Sync semantics

Each side keeps, per file, the **base** version both sides last agreed
on (host keeps a base per peer; joiner keeps one base vs the host),
plus version metadata: content SHA-256, size, version timestamp
(mtime when that content was created), origin device id/alias, mode.
Each `syncOnce()` diffs base vs local scan vs remote manifest:

| local vs base | remote vs base | action |
| --- | --- | --- |
| unchanged | unchanged | nothing |
| changed | unchanged | push (upload or delete) |
| unchanged | changed | pull (download or delete) |
| changed | changed, same hash | converged; refresh base |
| changed | changed, different | **conflict** (below) |
| deleted | edited (or vice versa) | edit wins; file restored, conflict reported |
| deleted | deleted | converged tombstone |

Change detection is a recursive scan with SHA-256 content hashes
(cached by size+mtime+ctime), driven by `fs.watch` (recursive where
supported, 300 ms debounce) plus a periodic rescan fallback (default
5 s) — correctness never depends on watch delivery. Rapid agent edits
coalesce; atomic tmp+rename writes are seen as single changes. Applied
remote files get their version mtime/mode restored and are recorded in
the base, so they never echo back as local changes (loop prevention;
a converged sync is a verified no-op).

Files are applied atomically (stage in `.bylane/staging`, SHA-256
verify, rename into place): readers never see half-written files, and
a failed verification applies nothing.

### Conflict policy (never silent overwrite)

Simultaneous edits to the same file: the **winner** keeps the canonical
path; the **loser** is preserved next to it as
`<name>.conflict-<device>-<timestamp><ext>` (timestamp = loser's
version time, UTC, millisecond precision) on **both** sides, and the
conflict is reported in CLI output, the activity feed and the sync
result. Winner selection is deterministic from exchanged metadata —
later version timestamp wins; ties break on origin device id, then
content hash — so both sides agree without extra negotiation. The
conflict copy then syncs like any other file.

Limits, honestly: this is last-writer-wins per file, not a merge.
Clock skew between PCs can make the "wrong" edit win the canonical
path (the other version is still preserved as the conflict copy).
There is no line-level merging, no operational transform, and metadata
is vector-*ish* (base hash + origin + timestamp), not a full vector
clock: with 3+ peers, pairwise bases through the host still converge
and preserve losers, but causal history beyond "changed since base"
is not tracked. Delete-vs-edit always keeps the edit.

### Deletions

Deletions propagate as tombstones (path + last hash + origin +
timestamp) kept in sync state, so a peer that was offline still learns
the file was deleted instead of resurrecting it. Tombstones are kept
indefinitely (they are tiny); deleting a file and later recreating it
with different content syncs as a normal edit.

### Ignore rules

Never synced, by default: `.git/`, `.hg/`, `.svn/`, `.bylane/`
(state/staging/identity), `node_modules/`, build outputs (`dist/`,
`build/`, `out/`, `target/`, `.next/`, `.nuxt/`, `coverage/`,
`__pycache__/`, `.venv/`), `.DS_Store`, `*.bylane-tmp`, `*.swp`, `*~`.

On top of that, `.gitignore` and `.bylaneignore` are respected —
root and nested — with gitignore semantics subset: comments, negation
(`!`), directory-only (`foo/`), anchored (`/foo`, `a/b`), `**`/`*`/`?`
globs, last match wins. Like git, negation cannot re-include a file
under an excluded directory. The host also rejects uploads of paths
ignored on the host, and a joiner skips pulls ignored locally
(reported as skipped), so differing ignore files degrade to
"not synced here" rather than overwriting.

**Git:** only the working tree syncs, **never `.git/`** — each side
keeps its own repo, history, branches and commits. Files stay
identical; commits do not have to. There is deliberately no git
status/branch/snapshot integration.

Symlinks and special files are not synced (reported as skipped).
Empty directories are not synced. Executable bit is preserved;
ownership/xattrs are not. Filenames that are unsafe cross-platform
(traversal, control chars, Windows reserved names, trailing dot/space,
backslashes) are rejected/skipped.

## Presence, claims, activity (agent collaboration)

The host is authoritative for the room's collaboration state; joiners
see it in every sync/heartbeat and via the local daemon.

- **Presence**: every peer/agent (host + joiners, including known
  offline peers) with online state, last seen, last sync, and which
  files they are touching (recently changed and/or claimed).
- **Soft claims**: `bylane claim <file>` (or MCP `bylane_claim`)
  reserves a file for an agent with a TTL (default 10 min, renewable
  by re-claiming). A second agent claiming the same file is
  blocked/warned with who holds it and until when; `--force` takes
  over (logged). Claims expire automatically (logged). Claims are
  *soft*: sync never blocks on them — pushing a file claimed by
  another agent still syncs (never lose work) but emits a warning and
  a `claim-warning` activity event. Simultaneous edits without claims
  still produce conflict copies.
- **Activity feed**: joins, pushes, pulls, host edits, deletes,
  conflicts, claims/releases/expiry/force/warnings, persisted by the
  host in `.bylane/activity.jsonl` (last 500 kept in memory).
  `bylane log` shows it; agents poll `bylane_recent_changes`.

`bylane status/claim/release/log` talk to the running host/join daemon
over a Unix socket (`.bylane/control.sock`, 0600). If no daemon is
running, `status`/`log` fall back to the last snapshot
(`.bylane/status.json`) and say so; `claim`/`release` require the
daemon. (Unix sockets: POSIX; on Windows use the daemon terminal's
output/snapshot — control commands are not supported there yet.)

### Agent workflow

1. Human starts `bylane host` / `bylane join` once per PC.
2. Agent configures the MCP server: `bylane mcp --dir <project>
   --agent <name>` (stdio). Tools: `bylane_status`, `bylane_peers`,
   `bylane_claims`, `bylane_recent_changes`, `bylane_claim`,
   `bylane_release`.
3. Before editing: `bylane_status` (who's here, what's claimed),
   `bylane_claim <file>`; if blocked, pick another file or coordinate.
4. Edit normally — files sync automatically, usually within a second.
5. `bylane_release <file>` when done; check `bylane_recent_changes`
   to see the other agent's edits and any conflict copies to merge.

## Dev-server URL sharing

`bylane host --dev-url http://localhost:3000` advertises the URL in the
room info; joiners see it on join and in `bylane status`. This is
information sharing only: a `localhost` URL points at the **host's**
machine and is not reachable from the joiner's PC unless the dev
server binds the LAN interface (e.g. `vite --host 0.0.0.0`, then share
`http://192.168.1.24:3000`) or the port is forwarded/tunnelled. ByLane
does not proxy it — no fake magic.

## State files (`.bylane/`, never synced)

| file | contents |
| --- | --- |
| `identity.json` | device private keys (0600) |
| `trusted.json` | host trust list (paired peer public keys) |
| `sync-state.json` | known versions, bases, peer records |
| `activity.jsonl` | host activity feed |
| `daemon.json` / `status.json` | running daemon info / status snapshot |
| `control.sock` | local control socket for status/claim/log/MCP |
| `staging/` | in-flight uploads/downloads (atomic apply) |
| `inbox/`, `transfer-staging/` | regular ByLane transfer machinery |

## Limits

- Star topology through the host; joiners don't sync peer-to-peer, and
  the host must be running for joiners to exchange changes.
- Whole-file transfer of changed files (chunked, but no delta/rsync
  encoding); a 1-byte edit to a 500 MB file re-sends 500 MB.
- Manifest scan hashes changed files each pass (cached otherwise);
  very large trees are capped at 50k synced files and will be slow.
- Per-file last-writer-wins + conflict copies; no content merging.
- Session TTL is 12 h for sync hosts; rejoining needs the current PIN
  (host rotates and reprints it on expiry). Trust skips SAS only.
- mDNS discovery is unauthenticated (discovery only — pairing still
  requires PIN + SAS/trust).
- Agent names are self-asserted within a device: two agents on the
  same PC are distinguished by name on the honor system (the control
  socket is local-only, 0600). Identity/trust is per device, not per
  agent.
- Case-insensitive filesystems (default macOS/Windows): paths that
  differ only by case (`A.txt` vs `a.txt`) collide; avoid them in
  synced projects.
- Very deep project paths can exceed the Unix socket path limit for
  `.bylane/control.sock`; sync still works, but status/claim/log/MCP
  control commands may fail there.
