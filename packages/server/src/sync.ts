import fs from 'node:fs/promises';
import { createReadStream, watch as fsWatch, type FSWatcher } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import crypto from 'node:crypto';
import {
  generateDualIdentity, encryptChunk, decryptChunk, FLAG_FINAL,
  type DualIdentityKeys,
} from '../../core-security/src/index.ts';
import {
  ByLaneServer, peerIdFor, uuidToBytes,
  type PeerIdentity, type SyncSessionContext, type SyncHttpRequest,
  type SyncHttpResult,
} from './server.ts';
import {
  ByLaneClient, SYNC_RPC_FILE_INDEX, SYNC_BLOB_FILE_INDEX,
} from './client.ts';

// ByLane project sync: PC-to-PC host/normal peer folder mirroring.
//
// The host runs the normal ByLaneServer (X-Wing handshake, PIN proven by
// HMAC inside the E2EE channel, SAS gate, HMAC-signed requests) with a
// sync handler mounted under /api/v1/sync/. Joiners drive convergence:
// each syncOnce() diffs (base, local, remote) manifests and pushes/pulls
// only changed files. See docs/Project-Sync.md for the full policy.
//
// Why sync-specific sealed endpoints instead of reusing transfers/shares?
// Transfers commit into an inbox with auto-rename and can never
// overwrite or delete; shares are single in-memory files. Sync needs
// overwrite-if-base-matches, tombstones, conflict copies and manifest
// exchange, none of which those semantics can express. The sync routes
// reuse the same session, AEAD framing (fileIndex 251 blob / 252 RPC)
// and auth gates, so no security property is weakened.

export const SYNC_CHUNK_SIZE = 256 * 1024;
const MIN_CHUNK = 64 * 1024;
const MAX_CHUNK = 4 * 1024 * 1024;
const MAX_ENTRIES = 50_000;
const MAX_PATH_LEN = 1024;
const MAX_DEPTH = 32;
const ACTIVITY_CAP = 500;
export const DEFAULT_CLAIM_TTL_MS = 10 * 60_000;

// ---------------------------------------------------------------- types

export interface SyncEntry {
  path: string;
  hash: string;
  size: number;
  /** Version timestamp: mtime of the file when this content was created. */
  mtimeMs: number;
  /** peerId of the device that created this version. */
  origin: string;
  originAlias: string;
  mode: number;
  deleted?: boolean;
}

export interface PresenceInfo {
  deviceId: string;
  peerId: string;
  alias: string;
  agent: string;
  role: 'host' | 'joiner';
  online: boolean;
  lastSeenAt: number;
  lastSyncAt: number;
  touching: string[];
}

export interface ClaimInfo {
  path: string;
  deviceId: string;
  peerId: string;
  alias: string;
  agent: string;
  claimedAt: number;
  expiresAt: number;
}

export type ActivityKind =
  | 'join' | 'push' | 'pull' | 'delete' | 'conflict' | 'host-edit'
  | 'claim' | 'release' | 'claim-expired' | 'claim-force' | 'claim-warning'
  | 'sync' | 'note';

export interface ActivityEvent {
  id: number;
  ts: number;
  kind: ActivityKind;
  deviceId: string;
  alias: string;
  agent?: string;
  path?: string;
  detail?: string;
}

export interface ConflictRecord {
  path: string;
  conflictPath?: string;
  winner: 'local' | 'remote' | 'edit';
  detail: string;
}

export interface SyncResult {
  pushed: string[];
  pulled: string[];
  deleted: string[];
  conflicts: ConflictRecord[];
  skipped: { path: string; reason: string }[];
  warnings: string[];
  peers: PresenceInfo[];
  claims: ClaimInfo[];
  activity: ActivityEvent[];
  room?: RoomInfo;
}

export interface RoomInfo {
  name: string;
  hostAlias: string;
  hostDeviceId: string;
  devUrl?: string;
}

export function deviceIdFor(peerId: string): string {
  return peerId.slice(0, 12);
}

export function slugify(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '').slice(0, 24);
  return slug || 'device';
}

function cleanLabel<T extends string | undefined>(value: unknown, fallback: T): string | T {
  if (typeof value !== 'string') return fallback;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 64);
  return cleaned || fallback;
}

// ------------------------------------------------------------- ignore rules
//
// Gitignore-style subset, applied to .gitignore and .bylaneignore at the
// project root and in nested directories: comments (#), blank lines,
// negation (!), directory-only patterns (trailing /), anchored patterns
// (leading / or containing a slash), ** / * / ? globs. A pattern without
// a slash matches at any depth below the ignore file's directory.
// Like git, a file cannot be re-included by negation if a parent
// directory is excluded (the scan prunes excluded directories).

export const DEFAULT_IGNORES = [
  '.git/', '.hg/', '.svn/', '.bylane/', 'node_modules/',
  'dist/', 'build/', 'out/', 'target/', '.next/', '.nuxt/',
  'coverage/', '__pycache__/', '.venv/', '.DS_Store',
  '*.bylane-tmp', '*.swp', '*~',
];

export interface IgnorePattern {
  raw: string;
  negated: boolean;
  dirOnly: boolean;
  anchored: boolean;
  /** Directory (relative to root, '' for root) the pattern is relative to. */
  base: string;
  regex: RegExp;
}

function globToRegex(glob: string): RegExp {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i] as string;
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        // '**/' matches zero or more directories; trailing '/**' anything below.
        if (glob[i + 2] === '/') { out += '(?:[^/]+/)*'; i += 2; }
        else { out += '.*'; i += 1; }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if ('.+^${}()|[]\\'.includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return new RegExp(`^${out}$`);
}

export function parseIgnoreFile(content: string, base: string): IgnorePattern[] {
  const patterns: IgnorePattern[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    let line = rawLine.trimEnd();
    if (!line.trim() || line.startsWith('#')) continue;
    let negated = false;
    if (line.startsWith('!')) { negated = true; line = line.slice(1); }
    else if (line.startsWith('\\!') || line.startsWith('\\#')) line = line.slice(1);
    let dirOnly = false;
    if (line.endsWith('/')) { dirOnly = true; line = line.slice(0, -1); }
    let anchored = false;
    if (line.startsWith('/')) { anchored = true; line = line.slice(1); }
    else if (line.includes('/')) anchored = true;
    if (!line) continue;
    patterns.push({
      raw: rawLine, negated, dirOnly, anchored, base,
      regex: globToRegex(line),
    });
  }
  return patterns;
}

export function defaultIgnorePatterns(): IgnorePattern[] {
  return parseIgnoreFile(DEFAULT_IGNORES.join('\n'), '');
}

/**
 * Last matching pattern wins (git semantics). `relPath` is relative to
 * the project root with '/' separators.
 */
export function isIgnored(
  patterns: IgnorePattern[], relPath: string, isDir: boolean,
): boolean {
  let ignored = false;
  for (const p of patterns) {
    if (p.dirOnly && !isDir) {
      // A dir-only pattern also ignores everything under that directory.
      // The scan prunes the directory itself, but path checks (uploads)
      // need the prefix behaviour too.
      if (!matchesPattern(p, relPath, true, true)) continue;
    } else if (!matchesPattern(p, relPath, isDir, false)) {
      continue;
    }
    ignored = !p.negated;
  }
  return ignored;
}

function matchesPattern(
  p: IgnorePattern, relPath: string, isDir: boolean, asParentDir: boolean,
): boolean {
  let rel = relPath;
  if (p.base) {
    if (rel === p.base) return false;
    if (!rel.startsWith(`${p.base}/`)) return false;
    rel = rel.slice(p.base.length + 1);
  }
  const candidates = asParentDir
    ? rel.split('/').slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join('/'))
    : [rel];
  for (const candidate of candidates) {
    if (p.anchored) {
      if (p.regex.test(candidate)) return true;
    } else {
      // Unanchored: match the basename, or any trailing sub-path for
      // patterns that still contain globbed segments.
      const parts = candidate.split('/');
      for (let i = 0; i < parts.length; i++) {
        if (p.regex.test(parts.slice(i).join('/'))) return true;
      }
    }
  }
  return false;
}

// ------------------------------------------------------------ path safety

const WIN_RESERVED = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i;

/**
 * Validate a wire relative path for sync. Dotfiles are allowed (projects
 * have .gitignore, .github/, .env.example) except the never-synced
 * .git/.bylane components; traversal, absolute paths, control chars and
 * Windows-hostile names are rejected.
 */
export function validateSyncPath(relPath: unknown): string {
  if (typeof relPath !== 'string' || !relPath || relPath.length > MAX_PATH_LEN) {
    throw new Error('invalid sync path');
  }
  if (relPath.includes('\0') || relPath.includes('\\')
    || /[\u0000-\u001f\u007f]/.test(relPath)
    || relPath.startsWith('/') || /^[a-zA-Z]:/.test(relPath)) {
    throw new Error(`unsafe sync path: ${relPath}`);
  }
  const parts = relPath.split('/');
  if (parts.length > MAX_DEPTH) throw new Error(`sync path too deep: ${relPath}`);
  for (const part of parts) {
    if (!part || part === '.' || part === '..'
      || part === '.git' || part === '.bylane'
      || part.endsWith('.') || part.endsWith(' ')
      || WIN_RESERVED.test(part)) {
      throw new Error(`unsafe sync path: ${relPath}`);
    }
  }
  return relPath;
}

export function conflictPathFor(entry: SyncEntry): string {
  const dir = path.posix.dirname(entry.path);
  const base = path.posix.basename(entry.path);
  const ext = path.posix.extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  const d = new Date(entry.mtimeMs);
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  const ts = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`
    + `-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
    + `${pad(d.getUTCMilliseconds(), 3)}`;
  const device = slugify(entry.originAlias || deviceIdFor(entry.origin));
  const name = `${stem}.conflict-${device}-${ts}${ext}`;
  return dir === '.' ? name : `${dir}/${name}`;
}

/**
 * Deterministic conflict winner: later version timestamp wins; ties
 * break on origin device id, then content hash. Both sides compute the
 * same winner from exchanged metadata. (Clock skew can make the
 * "wrong" edit win — the loser is always preserved as a conflict copy,
 * so this only decides which content sits at the canonical path.)
 */
export function conflictWinner(a: SyncEntry, b: SyncEntry): SyncEntry {
  if (a.mtimeMs !== b.mtimeMs) return a.mtimeMs > b.mtimeMs ? a : b;
  if (a.origin !== b.origin) return a.origin > b.origin ? a : b;
  return a.hash >= b.hash ? a : b;
}

// ------------------------------------------------------- identity and trust

export function stateDirFor(dir: string): string {
  return path.join(dir, '.bylane');
}

async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${crypto.randomUUID()}`;
  await fs.writeFile(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  await fs.rename(tmp, file);
}

async function readJson<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as T;
  } catch { return undefined; }
}

/**
 * Persistent device identity in <dir>/.bylane/identity.json (0600).
 * Without persistence every run would be a brand-new peer and the host
 * trust list could never recognise a returning device. The private keys
 * live inside the project folder (never synced — .bylane/ is ignored),
 * so do not share/commit that folder; copying the project copies the
 * identity.
 */
export async function loadOrCreateIdentity(stateDir: string): Promise<DualIdentityKeys> {
  const file = path.join(stateDir, 'identity.json');
  const existing = await readJson<{ edPriv: string; mlPriv: string }>(file);
  if (existing?.edPriv && existing?.mlPriv) {
    try {
      const edPriv = crypto.createPrivateKey({
        key: Buffer.from(existing.edPriv, 'base64'), format: 'der', type: 'pkcs8',
      });
      const mlPriv = crypto.createPrivateKey({
        key: Buffer.from(existing.mlPriv, 'base64'), format: 'der', type: 'pkcs8',
      });
      return {
        edPriv,
        edPubRaw: crypto.createPublicKey(edPriv).export({ format: 'raw-public' }),
        mlPriv,
        mlPubRaw: crypto.createPublicKey(mlPriv).export({ format: 'raw-public' }),
      };
    } catch { /* corrupt identity file: fall through and regenerate */ }
  }
  const identity = generateDualIdentity();
  await writeJsonAtomic(file, {
    version: 1,
    createdAt: new Date().toISOString(),
    edPriv: identity.edPriv.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
    mlPriv: identity.mlPriv.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
  });
  return identity;
}

export interface TrustedPeer {
  peerId: string;
  ed: string;
  ml: string;
  alias?: string;
  firstSeenAt: number;
  lastSeenAt: number;
}

/**
 * Host trust list: identity keys of peers whose SAS the host confirmed
 * once, persisted in <dir>/.bylane/trusted.json. With --trust, a known
 * peer skips the manual SAS comparison on later joins (PIN proof is
 * still required every time). Unknown peers always need SAS confirm.
 */
export class TrustStore {
  #file: string;
  #peers = new Map<string, TrustedPeer>();

  constructor(stateDir: string) {
    this.#file = path.join(stateDir, 'trusted.json');
  }

  async load(): Promise<void> {
    const data = await readJson<{ peers: TrustedPeer[] }>(this.#file);
    this.#peers.clear();
    for (const peer of data?.peers ?? []) {
      // Only trust records whose stored keys actually hash to the
      // recorded fingerprint; a tampered file must not mint trust.
      try {
        const id = peerIdFor(
          Buffer.from(peer.ed, 'base64'), Buffer.from(peer.ml, 'base64'));
        if (id === peer.peerId) this.#peers.set(peer.peerId, peer);
      } catch { /* skip malformed record */ }
    }
  }

  isTrusted(peer: PeerIdentity): boolean {
    const record = this.#peers.get(peer.peerId);
    if (!record) return false;
    return record.ed === peer.edPubRaw.toString('base64')
      && record.ml === peer.mlPubRaw.toString('base64');
  }

  async remember(peer: PeerIdentity, alias?: string): Promise<void> {
    const now = Date.now();
    const existing = this.#peers.get(peer.peerId);
    this.#peers.set(peer.peerId, {
      peerId: peer.peerId,
      ed: peer.edPubRaw.toString('base64'),
      ml: peer.mlPubRaw.toString('base64'),
      alias: alias ?? existing?.alias,
      firstSeenAt: existing?.firstSeenAt ?? now,
      lastSeenAt: now,
    });
    await writeJsonAtomic(this.#file, { version: 1, peers: [...this.#peers.values()] });
  }

  list(): TrustedPeer[] { return [...this.#peers.values()]; }
}

// ------------------------------------------------------------- local tree

interface HashCacheEntry { size: number; mtimeMs: number; ctimeMs: number; hash: string }

export interface ScanResult {
  /** Present files by path. */
  files: Map<string, SyncEntry>;
  /** Present files + tombstones for known deletions. */
  manifest: Map<string, SyncEntry>;
  skipped: { path: string; reason: string }[];
}

/**
 * One side's working tree: scanning (ignore rules + SHA-256 manifest),
 * atomic apply of remote versions, deletions/tombstones, conflict
 * copies. `known` records the last observed version metadata per path
 * so origin/mtime stick to a content hash — that is what stops an
 * applied remote change echoing back as a "new" local change.
 */
export class LocalTree {
  readonly dir: string;
  readonly stateDir: string;
  readonly deviceId: string;
  readonly peerId: string;
  alias: string;
  known = new Map<string, SyncEntry>();
  #hashCache = new Map<string, HashCacheEntry>();
  #knownDirty = false;

  constructor(opts: { dir: string; peerId: string; alias: string }) {
    this.dir = path.resolve(opts.dir);
    this.stateDir = stateDirFor(this.dir);
    this.peerId = opts.peerId;
    this.deviceId = deviceIdFor(opts.peerId);
    this.alias = opts.alias;
  }

  abs(relPath: string): string {
    return path.join(this.dir, ...relPath.split('/'));
  }

  async init(): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true });
    await fs.mkdir(path.join(this.stateDir, 'staging'), { recursive: true, mode: 0o700 });
  }

  loadKnown(entries: SyncEntry[] | undefined): void {
    this.known.clear();
    for (const e of entries ?? []) {
      try { this.known.set(validateSyncPath(e.path), e); } catch { /* skip */ }
    }
  }

  knownList(): SyncEntry[] { return [...this.known.values()]; }
  get knownDirty(): boolean { return this.#knownDirty; }
  markKnownSaved(): void { this.#knownDirty = false; }

  #setKnown(entry: SyncEntry): void {
    const prev = this.known.get(entry.path);
    if (!prev || prev.hash !== entry.hash || prev.deleted !== entry.deleted
      || prev.origin !== entry.origin || prev.mtimeMs !== entry.mtimeMs) {
      this.known.set(entry.path, entry);
      this.#knownDirty = true;
    }
  }

  async #hashFile(absPath: string, stat: { size: number; mtimeMs: number; ctimeMs: number }, relPath: string): Promise<string> {
    const cached = this.#hashCache.get(relPath);
    if (cached && cached.size === stat.size
      && cached.mtimeMs === stat.mtimeMs && cached.ctimeMs === stat.ctimeMs) {
      return cached.hash;
    }
    const hash = crypto.createHash('sha256');
    for await (const data of createReadStream(absPath)) hash.update(data as Buffer);
    const digest = hash.digest('hex');
    this.#hashCache.set(relPath, { ...stat, hash: digest });
    return digest;
  }

  async scan(): Promise<ScanResult> {
    const files = new Map<string, SyncEntry>();
    const skipped: { path: string; reason: string }[] = [];
    const walk = async (
      relDir: string, patterns: IgnorePattern[],
    ): Promise<void> => {
      const absDir = relDir ? this.abs(relDir) : this.dir;
      // Nested ignore files apply to this directory's children.
      let localPatterns = patterns;
      for (const name of ['.gitignore', '.bylaneignore']) {
        try {
          const content = await fs.readFile(path.join(absDir, name), 'utf8');
          localPatterns = [...localPatterns, ...parseIgnoreFile(content, relDir)];
        } catch { /* absent is fine */ }
      }
      let dirents;
      try {
        dirents = await fs.readdir(absDir, { withFileTypes: true });
      } catch { return; }
      dirents.sort((a, b) => a.name.localeCompare(b.name));
      for (const dirent of dirents) {
        const rel = relDir ? `${relDir}/${dirent.name}` : dirent.name;
        if (dirent.isSymbolicLink()) {
          skipped.push({ path: rel, reason: 'symlink not synced' });
          continue;
        }
        if (dirent.isDirectory()) {
          if (isIgnored(localPatterns, rel, true)) continue;
          await walk(rel, localPatterns);
          continue;
        }
        if (!dirent.isFile()) {
          skipped.push({ path: rel, reason: 'special file not synced' });
          continue;
        }
        if (isIgnored(localPatterns, rel, false)) continue;
        try { validateSyncPath(rel); }
        catch {
          skipped.push({ path: rel, reason: 'unsafe filename not synced' });
          continue;
        }
        if (files.size >= MAX_ENTRIES) {
          skipped.push({ path: rel, reason: `over ${MAX_ENTRIES} file limit` });
          continue;
        }
        const absPath = this.abs(rel);
        const stat = await fs.stat(absPath).catch(() => undefined);
        if (!stat?.isFile()) continue;
        const hash = await this.#hashFile(absPath, stat, rel);
        const prev = this.known.get(rel);
        const entry: SyncEntry = prev && !prev.deleted && prev.hash === hash
          ? { ...prev, size: stat.size, mode: stat.mode & 0o777 }
          : {
            path: rel, hash, size: stat.size,
            mtimeMs: Math.round(stat.mtimeMs),
            origin: this.peerId, originAlias: this.alias,
            mode: stat.mode & 0o777,
          };
        files.set(rel, entry);
        this.#setKnown(entry);
      }
    };
    await walk('', defaultIgnorePatterns());
    // Known files that vanished become tombstones (unless they were
    // never present here — a tombstone we received stays a tombstone).
    const manifest = new Map(files);
    for (const [rel, prev] of [...this.known]) {
      if (files.has(rel)) continue;
      if (prev.deleted) { manifest.set(rel, prev); continue; }
      const tombstone: SyncEntry = {
        ...prev, deleted: true, mtimeMs: Date.now(),
        origin: this.peerId, originAlias: this.alias,
      };
      this.#setKnown(tombstone);
      manifest.set(rel, tombstone);
    }
    return { files, manifest, skipped };
  }

  /** Would this path be ignored by this tree's rules? (upload/pull guard) */
  async isPathIgnored(relPath: string): Promise<boolean> {
    let patterns = defaultIgnorePatterns();
    const parts = relPath.split('/');
    for (let depth = 0; depth < parts.length; depth++) {
      const relDir = parts.slice(0, depth).join('/');
      const absDir = relDir ? this.abs(relDir) : this.dir;
      for (const name of ['.gitignore', '.bylaneignore']) {
        try {
          const content = await fs.readFile(path.join(absDir, name), 'utf8');
          patterns = [...patterns, ...parseIgnoreFile(content, relDir)];
        } catch { /* absent */ }
      }
      if (depth < parts.length - 1
        && isIgnored(patterns, parts.slice(0, depth + 1).join('/'), true)) {
        return true;
      }
    }
    return isIgnored(patterns, relPath, false);
  }

  async #assertSafeParents(relPath: string): Promise<void> {
    const parts = relPath.split('/').slice(0, -1);
    let cursor = this.dir;
    for (const part of parts) {
      cursor = path.join(cursor, part);
      const stat = await fs.lstat(cursor).catch(() => undefined);
      if (!stat) return;
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error(`refusing to write through non-directory: ${relPath}`);
      }
    }
  }

  /**
   * Atomically install a staged file as `entry.path`: rename within the
   * same filesystem, then restore mode + version mtime. Readers never
   * see a half-written file, and the restored mtime keeps the version
   * metadata identical on every peer.
   */
  async applyStagedFile(stagePath: string, entry: SyncEntry): Promise<void> {
    validateSyncPath(entry.path);
    await this.#assertSafeParents(entry.path);
    const dest = this.abs(entry.path);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    const existing = await fs.lstat(dest).catch(() => undefined);
    if (existing?.isDirectory()) {
      throw new Error(`cannot replace directory with file: ${entry.path}`);
    }
    if (existing?.isSymbolicLink()) await fs.unlink(dest);
    await fs.rename(stagePath, dest);
    await fs.chmod(dest, entry.mode & 0o777 || 0o644).catch(() => undefined);
    const when = new Date(entry.mtimeMs);
    await fs.utimes(dest, when, when).catch(() => undefined);
    this.#hashCache.delete(entry.path);
    this.#setKnown({ ...entry, deleted: false });
  }

  /** Delete a file (tombstone kept in known). Prunes empty parents. */
  async deleteFile(entry: SyncEntry): Promise<void> {
    validateSyncPath(entry.path);
    await fs.unlink(this.abs(entry.path)).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err;
    });
    this.#hashCache.delete(entry.path);
    this.#setKnown({ ...entry, deleted: true });
    let dir = path.dirname(this.abs(entry.path));
    while (dir !== this.dir && dir.startsWith(this.dir)) {
      try { await fs.rmdir(dir); } catch { break; }
      dir = path.dirname(dir);
    }
  }

  /**
   * Materialise a conflict copy of `loser` content. Source is either a
   * staged file (uploaded loser) or the current local file. Returns the
   * conflict path actually used (suffix -2, -3… if the deterministic
   * name is taken by different content).
   */
  async writeConflictCopy(
    loser: SyncEntry, source: { stagePath?: string; fromLocal?: boolean },
    preferredPath?: string,
  ): Promise<string> {
    const preferred = preferredPath ?? conflictPathFor(loser);
    validateSyncPath(preferred);
    let candidate = preferred;
    for (let n = 1; ; n++) {
      const dest = this.abs(candidate);
      const existing = await fs.stat(dest).catch(() => undefined);
      if (!existing) break;
      const hash = await this.#hashFile(dest, existing, candidate).catch(() => '');
      if (hash === loser.hash) {
        this.#setKnown({ ...loser, path: candidate, deleted: false });
        if (source.stagePath) await fs.rm(source.stagePath, { force: true });
        return candidate;
      }
      const ext = path.posix.extname(preferred);
      const stem = ext ? preferred.slice(0, -ext.length) : preferred;
      candidate = `${stem}-${n + 1}${ext}`;
    }
    await this.#assertSafeParents(candidate);
    await fs.mkdir(path.dirname(this.abs(candidate)), { recursive: true });
    const tmp = path.join(
      this.stateDir, 'staging', `conflict-${crypto.randomUUID()}.part`);
    if (source.stagePath) {
      await fs.rename(source.stagePath, tmp).catch(async () => {
        await fs.copyFile(source.stagePath as string, tmp);
        await fs.rm(source.stagePath as string, { force: true });
      });
    } else {
      await fs.copyFile(this.abs(loser.path), tmp);
    }
    await fs.rename(tmp, this.abs(candidate));
    await fs.chmod(this.abs(candidate), loser.mode & 0o777 || 0o644).catch(() => undefined);
    const when = new Date(loser.mtimeMs);
    await fs.utimes(this.abs(candidate), when, when).catch(() => undefined);
    this.#hashCache.delete(candidate);
    this.#setKnown({ ...loser, path: candidate, deleted: false });
    return candidate;
  }

  stagingPath(name: string): string {
    return path.join(this.stateDir, 'staging', name);
  }
}

// ------------------------------------------------------------ file watch

export interface WatchHandle { close(): void }

/**
 * Recursive fs.watch with debounce. Where recursive watch is
 * unsupported the caller still gets periodic rescans via its interval
 * tick, so correctness never depends on watch delivery.
 */
export function watchTree(
  dir: string, debounceMs: number, onChange: () => void,
): WatchHandle {
  let timer: NodeJS.Timeout | undefined;
  let watcher: FSWatcher | undefined;
  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = undefined; onChange(); }, debounceMs);
    timer.unref?.();
  };
  try {
    watcher = fsWatch(dir, { recursive: true }, (_event, filename) => {
      const name = filename?.toString() ?? '';
      const first = name.split(path.sep)[0];
      if (first === '.bylane' || first === '.git' || first === 'node_modules') return;
      schedule();
    });
    watcher.on('error', () => undefined);
  } catch {
    watcher = undefined; // periodic rescan fallback covers us
  }
  return {
    close: () => {
      if (timer) clearTimeout(timer);
      watcher?.close();
    },
  };
}

// ------------------------------------------------------------------ host

export interface SyncHostOptions {
  dir: string;
  alias?: string;
  agent?: string;
  host?: string;
  port?: number;
  announce?: boolean;
  devUrl?: string;
  roomName?: string;
  /** Auto-confirm SAS for peers in the trust list (CLI --trust). */
  trustKnownPeers?: boolean;
  /** Auto-confirm SAS for everyone (CLI --auto-confirm-sas; automation). */
  autoConfirmSas?: boolean;
  maxFileBytes?: number;
  onEvent?: (event: ActivityEvent) => void;
}

interface PeerRecord {
  peerId: string;
  alias: string;
  agent: string;
  base: Map<string, SyncEntry>;
  lastSeenAt: number;
  lastSyncAt: number;
  touching: string[];
}

interface UploadRecord {
  id: string;
  sessionId: string;
  peerId: string;
  entry: SyncEntry;
  baseHash: string | null;
  chunkSize: number;
  totalChunks: number;
  received: Set<number>;
  frameHashes: Map<number, string>;
  stagePath: string;
  createdAt: number;
}

interface DownloadRecord {
  id: string;
  sessionId: string;
  entry: SyncEntry;
  chunkSize: number;
  totalChunks: number;
  createdAt: number;
}

const rpcError = (code: string, message: string) => ({ ok: false, error: { code, message } });

function reqString(obj: Record<string, unknown>, key: string): string {
  const value = obj[key];
  if (typeof value !== 'string' || !value) throw new Error(`missing ${key}`);
  return value;
}
function reqNumber(obj: Record<string, unknown>, key: string): number {
  const value = Number(obj[key]);
  if (!Number.isFinite(value)) throw new Error(`missing ${key}`);
  return value;
}
function parseWireEntry(obj: Record<string, unknown>): SyncEntry {
  const hash = reqString(obj, 'hash');
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error('invalid hash');
  return {
    path: validateSyncPath(obj.path),
    hash,
    size: reqNumber(obj, 'size'),
    mtimeMs: reqNumber(obj, 'mtimeMs'),
    origin: cleanLabel(obj.origin, ''),
    originAlias: cleanLabel(obj.originAlias, 'peer'),
    mode: Number(obj.mode ?? 0o644) & 0o777,
    deleted: obj.deleted === true,
  };
}

export class SyncHost {
  readonly tree: LocalTree;
  readonly server: ByLaneServer;
  readonly trust: TrustStore;
  readonly room: RoomInfo;
  #opts: SyncHostOptions;
  #identity: DualIdentityKeys;
  #peers = new Map<string, PeerRecord>();
  #claims = new Map<string, ClaimInfo>();
  #activity: ActivityEvent[] = [];
  #activitySeq = 0;
  #uploads = new Map<string, UploadRecord>();
  #downloads = new Map<string, DownloadRecord>();
  #watch: WatchHandle | undefined;
  #control: ControlServer | undefined;
  #lastManifest = new Map<string, SyncEntry>();
  #startedAt = 0;
  #saveChain: Promise<void> = Promise.resolve();
  #hostTouching: { paths: string[]; at: number } = { paths: [], at: 0 };

  constructor(opts: SyncHostOptions, identity: DualIdentityKeys) {
    this.#opts = opts;
    this.#identity = identity;
    const alias = cleanLabel(opts.alias, os.hostname() || 'ByLane host');
    const peerId = peerIdFor(identity.edPubRaw, identity.mlPubRaw);
    this.tree = new LocalTree({ dir: opts.dir, peerId, alias });
    this.trust = new TrustStore(this.tree.stateDir);
    if (opts.devUrl) {
      const url = new URL(opts.devUrl);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new Error('--dev-url must be an http(s) URL');
      }
    }
    this.room = {
      name: cleanLabel(opts.roomName, path.basename(this.tree.dir) || 'project'),
      hostAlias: alias,
      hostDeviceId: this.tree.deviceId,
      ...(opts.devUrl ? { devUrl: opts.devUrl } : {}),
    };
    this.server = new ByLaneServer({
      host: opts.host ?? '0.0.0.0',
      port: opts.port ?? 53321,
      inboxDir: path.join(this.tree.stateDir, 'inbox'),
      stagingDir: path.join(this.tree.stateDir, 'transfer-staging'),
      alias,
      identity,
      announce: opts.announce ?? true,
      // Long-lived collaboration sessions; PIN still gates joining and
      // SAS/trust still gates sync. Rejoining needs a fresh PIN.
      sessionTtlMs: 12 * 60 * 60_000,
      syncHandler: (ctx, req) => this.#handleSync(ctx, req),
      autoConfirmSasForPeer: (peer) => Boolean(
        opts.autoConfirmSas
        || (opts.trustKnownPeers && this.trust.isTrusted(peer))),
      onSasConfirmed: (peer) => {
        const record = this.#peers.get(peer.peerId);
        void this.trust.remember(peer, record?.alias).catch((err) => {
          console.error('bylane trust remember failed:', err);
        });
      },
    });
  }

  get alias(): string { return this.tree.alias; }
  get agent(): string { return cleanLabel(this.#opts.agent, this.tree.alias); }
  get port(): number { return this.server.port; }
  get pairing() { return this.server.pairing; }

  async start(): Promise<{ host: string; port: number }> {
    await this.tree.init();
    await this.trust.load();
    await this.#loadState();
    const scan = await this.tree.scan();
    this.#lastManifest = scan.manifest;
    await this.#saveState();
    const started = await this.server.start();
    this.#startedAt = Date.now();
    this.#watch = watchTree(this.tree.dir, 300, () => {
      void this.tick().catch((err) => console.error('bylane host tick failed:', err));
    });
    this.#control = await startControlServer(this.tree, (method, params) =>
      this.#controlCall(method, params));
    await this.#writeDaemonFiles();
    return started;
  }

  async stop(): Promise<void> {
    this.#watch?.close();
    await this.#control?.close();
    await this.#saveState().catch(() => undefined);
    await fs.rm(path.join(this.tree.stateDir, 'daemon.json'), { force: true });
    await this.server.stop();
  }

  /** Periodic host tick: detect local edits, expire claims, snapshot. */
  async tick(): Promise<void> {
    const scan = await this.tree.scan();
    const changed: string[] = [];
    for (const [rel, entry] of scan.manifest) {
      const prev = this.#lastManifest.get(rel);
      if (!prev || prev.hash !== entry.hash || prev.deleted !== entry.deleted) {
        if (entry.origin === this.tree.peerId) changed.push(rel);
      }
    }
    this.#lastManifest = scan.manifest;
    if (changed.length) {
      this.#hostTouching = { paths: changed.slice(0, 50), at: Date.now() };
      for (const rel of changed.slice(0, 20)) {
        const entry = scan.manifest.get(rel);
        this.#record(entry?.deleted ? 'delete' : 'host-edit', {
          deviceId: this.tree.deviceId, alias: this.alias, agent: this.agent,
          path: rel,
        });
      }
    }
    this.#pruneClaims();
    this.#pruneTransfers();
    await this.#saveState();
    await this.#writeDaemonFiles();
  }

  // ------------------------------------------------------------ presence

  presence(): PresenceInfo[] {
    const now = Date.now();
    const list: PresenceInfo[] = [{
      deviceId: this.tree.deviceId,
      peerId: this.tree.peerId,
      alias: this.alias,
      agent: this.agent,
      role: 'host',
      online: true,
      lastSeenAt: now,
      lastSyncAt: this.#startedAt,
      touching: [...new Set([
        ...(Date.now() - this.#hostTouching.at < 60_000 ? this.#hostTouching.paths : []),
        ...[...this.#claims.values()]
          .filter((c) => c.peerId === this.tree.peerId).map((c) => c.path),
      ])],
    }];
    for (const peer of this.#peers.values()) {
      list.push({
        deviceId: deviceIdFor(peer.peerId),
        peerId: peer.peerId,
        alias: peer.alias,
        agent: peer.agent,
        role: 'joiner',
        online: now - peer.lastSeenAt < 90_000,
        lastSeenAt: peer.lastSeenAt,
        lastSyncAt: peer.lastSyncAt,
        touching: [...new Set([
          ...peer.touching,
          ...[...this.#claims.values()]
            .filter((c) => c.peerId === peer.peerId).map((c) => c.path),
        ])],
      });
    }
    return list;
  }

  claims(): ClaimInfo[] {
    this.#pruneClaims();
    return [...this.#claims.values()];
  }

  activity(limit = 50): ActivityEvent[] {
    return this.#activity.slice(-Math.min(Math.max(limit, 1), ACTIVITY_CAP));
  }

  #record(
    kind: ActivityKind,
    who: { deviceId: string; alias: string; agent?: string; path?: string; detail?: string },
  ): ActivityEvent {
    const event: ActivityEvent = {
      id: ++this.#activitySeq,
      ts: Date.now(),
      kind,
      deviceId: who.deviceId,
      alias: who.alias,
      ...(who.agent ? { agent: who.agent } : {}),
      ...(who.path ? { path: who.path } : {}),
      ...(who.detail ? { detail: who.detail } : {}),
    };
    this.#activity.push(event);
    if (this.#activity.length > ACTIVITY_CAP) {
      this.#activity.splice(0, this.#activity.length - ACTIVITY_CAP);
    }
    void fs.appendFile(
      path.join(this.tree.stateDir, 'activity.jsonl'),
      `${JSON.stringify(event)}\n`, { mode: 0o600 },
    ).catch(() => undefined);
    try { this.#opts.onEvent?.(event); } catch { /* listener must not break sync */ }
    return event;
  }

  // -------------------------------------------------------------- claims

  claim(
    relPath: string,
    who: { peerId: string; alias: string; agent: string },
    ttlMs = DEFAULT_CLAIM_TTL_MS,
    force = false,
  ): { ok: true; claim: ClaimInfo } | { ok: false; heldBy: ClaimInfo } {
    validateSyncPath(relPath);
    this.#pruneClaims();
    const ttl = Math.min(Math.max(ttlMs, 250), 24 * 60 * 60_000);
    const existing = this.#claims.get(relPath);
    const mine = existing
      && existing.peerId === who.peerId && existing.agent === who.agent;
    if (existing && !mine && !force) return { ok: false, heldBy: existing };
    const claim: ClaimInfo = {
      path: relPath,
      deviceId: deviceIdFor(who.peerId),
      peerId: who.peerId,
      alias: who.alias,
      agent: who.agent,
      claimedAt: mine ? existing.claimedAt : Date.now(),
      expiresAt: Date.now() + ttl,
    };
    this.#claims.set(relPath, claim);
    this.#record(existing && !mine ? 'claim-force' : 'claim', {
      deviceId: claim.deviceId, alias: who.alias, agent: who.agent, path: relPath,
      ...(existing && !mine
        ? { detail: `took over from ${existing.alias}/${existing.agent}` } : {}),
    });
    return { ok: true, claim };
  }

  release(
    relPath: string,
    who: { peerId: string; agent: string },
    force = false,
  ): { ok: boolean; heldBy?: ClaimInfo } {
    validateSyncPath(relPath);
    this.#pruneClaims();
    const existing = this.#claims.get(relPath);
    if (!existing) return { ok: true };
    if (!force && (existing.peerId !== who.peerId || existing.agent !== who.agent)) {
      return { ok: false, heldBy: existing };
    }
    this.#claims.delete(relPath);
    this.#record('release', {
      deviceId: deviceIdFor(who.peerId), alias: existing.alias,
      agent: who.agent, path: relPath,
    });
    return { ok: true };
  }

  #pruneClaims(): void {
    const now = Date.now();
    for (const [rel, claim] of this.#claims) {
      if (claim.expiresAt <= now) {
        this.#claims.delete(rel);
        this.#record('claim-expired', {
          deviceId: claim.deviceId, alias: claim.alias,
          agent: claim.agent, path: rel,
        });
      }
    }
  }

  #pruneTransfers(): void {
    const cutoff = Date.now() - 10 * 60_000;
    for (const [id, up] of this.#uploads) {
      if (up.createdAt < cutoff) {
        this.#uploads.delete(id);
        void fs.rm(up.stagePath, { force: true });
      }
    }
    for (const [id, down] of this.#downloads) {
      if (down.createdAt < cutoff) this.#downloads.delete(id);
    }
  }

  // --------------------------------------------------------- persistence

  async #loadState(): Promise<void> {
    const state = await readJson<{
      known: SyncEntry[];
      peers: {
        peerId: string; alias: string; agent: string;
        base: SyncEntry[]; lastSeenAt: number; lastSyncAt: number;
      }[];
      activitySeq: number;
    }>(path.join(this.tree.stateDir, 'sync-state.json'));
    this.tree.loadKnown(state?.known);
    this.#activitySeq = state?.activitySeq ?? 0;
    for (const peer of state?.peers ?? []) {
      this.#peers.set(peer.peerId, {
        peerId: peer.peerId, alias: peer.alias, agent: peer.agent,
        base: new Map((peer.base ?? []).map((e) => [e.path, e])),
        lastSeenAt: peer.lastSeenAt ?? 0,
        lastSyncAt: peer.lastSyncAt ?? 0,
        touching: [],
      });
    }
    // Replay the tail of the activity log so `bylane log` survives restarts.
    try {
      const raw = await fs.readFile(
        path.join(this.tree.stateDir, 'activity.jsonl'), 'utf8');
      const lines = raw.trim().split('\n').filter(Boolean).slice(-ACTIVITY_CAP);
      this.#activity = lines
        .map((line) => JSON.parse(line) as ActivityEvent)
        .filter((e) => typeof e.id === 'number')
        .sort((a, b) => a.id - b.id);
      const maxId = this.#activity.at(-1)?.id ?? 0;
      if (maxId > this.#activitySeq) this.#activitySeq = maxId;
    } catch { /* no log yet */ }
  }

  #saveState(): Promise<void> {
    // Serialise: watch ticks and RPC commits save concurrently, and a
    // stale snapshot must never overwrite a newer one.
    const run = this.#saveChain.then(() => this.#saveStateNow(), () => this.#saveStateNow());
    this.#saveChain = run.catch(() => undefined);
    return run;
  }

  async #saveStateNow(): Promise<void> {
    await writeJsonAtomic(path.join(this.tree.stateDir, 'sync-state.json'), {
      version: 1,
      known: this.tree.knownList(),
      peers: [...this.#peers.values()].map((peer) => ({
        peerId: peer.peerId, alias: peer.alias, agent: peer.agent,
        base: [...peer.base.values()],
        lastSeenAt: peer.lastSeenAt, lastSyncAt: peer.lastSyncAt,
      })),
      activitySeq: this.#activitySeq,
    });
    this.tree.markKnownSaved();
  }

  async #writeDaemonFiles(): Promise<void> {
    await writeJsonAtomic(path.join(this.tree.stateDir, 'daemon.json'), {
      role: 'host', pid: process.pid, dir: this.tree.dir,
      deviceId: this.tree.deviceId, alias: this.alias, agent: this.agent,
      port: this.port, room: this.room, startedAt: this.#startedAt,
    }).catch(() => undefined);
    await writeJsonAtomic(path.join(this.tree.stateDir, 'status.json'), {
      role: 'host', dir: this.tree.dir, room: this.room,
      peers: this.presence(), claims: this.claims(),
      activity: this.activity(50), updatedAt: Date.now(),
    }).catch(() => undefined);
  }

  async #controlCall(
    method: string, params: Record<string, unknown>,
  ): Promise<unknown> {
    switch (method) {
      case 'status':
        return {
          role: 'host', dir: this.tree.dir, room: this.room,
          peers: this.presence(), claims: this.claims(),
          activity: this.activity(20), updatedAt: Date.now(),
        };
      case 'peers': return this.presence();
      case 'claims': return this.claims();
      case 'log': return this.activity(Number(params.limit ?? 50));
      case 'claim': {
        const result = this.claim(
          validateSyncPath(params.path),
          {
            peerId: this.tree.peerId, alias: this.alias,
            agent: cleanLabel(params.agent, this.agent),
          },
          Number(params.ttlMs ?? DEFAULT_CLAIM_TTL_MS),
          params.force === true,
        );
        await this.#writeDaemonFiles();
        return result;
      }
      case 'release': {
        const result = this.release(
          validateSyncPath(params.path),
          {
            peerId: this.tree.peerId,
            agent: cleanLabel(params.agent, this.agent),
          },
          params.force === true,
        );
        await this.#writeDaemonFiles();
        return result;
      }
      default: throw new Error(`unknown control method: ${method}`);
    }
  }

  // ------------------------------------------------------------ RPC core

  #peerRecord(ctx: SyncSessionContext, alias?: string, agent?: string): PeerRecord {
    let record = this.#peers.get(ctx.peer.peerId);
    if (!record) {
      record = {
        peerId: ctx.peer.peerId,
        alias: alias ?? `peer-${deviceIdFor(ctx.peer.peerId)}`,
        agent: agent ?? alias ?? 'agent',
        base: new Map(), lastSeenAt: Date.now(), lastSyncAt: 0, touching: [],
      };
      this.#peers.set(ctx.peer.peerId, record);
    }
    if (alias) record.alias = alias;
    if (agent) record.agent = agent;
    record.lastSeenAt = Date.now();
    return record;
  }

  async #handleSync(
    ctx: SyncSessionContext, req: SyncHttpRequest,
  ): Promise<SyncHttpResult> {
    if (req.method === 'POST' && req.pathname === '/api/v1/sync/rpc') {
      return this.#handleRpc(ctx, req.body);
    }
    const blob = /^\/api\/v1\/sync\/blob\/([0-9a-f-]{36})\/chunks\/(\d+)$/
      .exec(req.pathname);
    if (blob && req.method === 'PUT') {
      return this.#putBlobChunk(ctx, blob[1] as string, Number(blob[2]), req.body);
    }
    if (blob && req.method === 'GET') {
      return this.#getBlobChunk(ctx, blob[1] as string, Number(blob[2]));
    }
    return {
      status: 404,
      body: Buffer.from(JSON.stringify({
        error: { code: 'NOT_FOUND', message: 'No such sync route', retryable: false },
      })),
    };
  }

  async #handleRpc(ctx: SyncSessionContext, body: Buffer): Promise<SyncHttpResult> {
    let envelope: Record<string, unknown>;
    try {
      envelope = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
    } catch {
      return {
        status: 400,
        body: Buffer.from(JSON.stringify({
          error: { code: 'BAD_JSON', message: 'Request body is not valid JSON', retryable: false },
        })),
      };
    }
    const transferId = String(envelope.transferId ?? '');
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(transferId)) {
      return {
        status: 400,
        body: Buffer.from(JSON.stringify({
          error: { code: 'BAD_REQUEST', message: 'transferId must be a UUID', retryable: false },
        })),
      };
    }
    let payload: Record<string, unknown>;
    try {
      const plain = decryptChunk(ctx.keys.c2sKey, {
        suite: ctx.suite, direction: 'C2S', transferId: uuidToBytes(transferId),
        epoch: 0, chunkIndex: 0n, totalChunks: 1n, flags: FLAG_FINAL,
        fileIndex: SYNC_RPC_FILE_INDEX,
      }, Buffer.from(String(envelope.frame ?? ''), 'base64'));
      payload = JSON.parse(plain.toString('utf8')) as Record<string, unknown>;
    } catch {
      return {
        status: 400,
        body: Buffer.from(JSON.stringify({
          error: { code: 'BAD_FRAME', message: 'Sealed sync RPC did not open', retryable: false },
        })),
      };
    }
    let result: Record<string, unknown>;
    try {
      result = await this.#dispatchRpc(ctx, payload);
    } catch (err) {
      result = rpcError('SYNC_FAILED', err instanceof Error ? err.message : String(err));
    }
    const frame = encryptChunk(ctx.keys.s2cKey, {
      suite: ctx.suite, direction: 'S2C', transferId: uuidToBytes(transferId),
      epoch: 0, chunkIndex: 0n, totalChunks: 1n, flags: FLAG_FINAL,
      fileIndex: SYNC_RPC_FILE_INDEX,
    }, Buffer.from(JSON.stringify(result), 'utf8'));
    return {
      status: 200,
      body: Buffer.from(JSON.stringify({ frame: frame.toString('base64') })),
    };
  }

  async #dispatchRpc(
    ctx: SyncSessionContext, payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const op = String(payload.op ?? '');
    const alias = cleanLabel(payload.alias, undefined) || undefined;
    const agent = cleanLabel(payload.agent, undefined) || undefined;
    const peer = this.#peerRecord(ctx, alias, agent);
    const who = {
      deviceId: deviceIdFor(ctx.peer.peerId), alias: peer.alias, agent: peer.agent,
    };
    switch (op) {
      case 'hello': {
        this.#record('join', { ...who, detail: `joined room ${this.room.name}` });
        return {
          ok: true, room: this.room, peers: this.presence(),
          claims: this.claims(), activity: this.activity(50),
          serverTime: Date.now(),
        };
      }
      case 'manifest': {
        const scan = await this.tree.scan();
        this.#lastManifest = scan.manifest;
        return {
          ok: true, room: this.room,
          entries: [...scan.manifest.values()],
          peers: this.presence(), claims: this.claims(),
          activity: this.activity(50),
        };
      }
      case 'heartbeat': {
        const touching = Array.isArray(payload.touching)
          ? payload.touching.filter((p): p is string => typeof p === 'string')
            .slice(0, 50)
          : [];
        peer.touching = touching;
        return {
          ok: true, peers: this.presence(), claims: this.claims(),
          activity: this.activity(50),
        };
      }
      case 'beginUpload': return this.#beginUpload(ctx, peer, payload);
      case 'commitUpload': return this.#commitUpload(ctx, peer, payload);
      case 'beginDownload': return this.#beginDownload(ctx, payload);
      case 'delete': return this.#applyDelete(peer, who, payload);
      case 'ack': {
        const entries = Array.isArray(payload.entries) ? payload.entries : [];
        const scan = await this.tree.scan();
        for (const item of entries.slice(0, MAX_ENTRIES)) {
          const ack = item as Record<string, unknown>;
          const rel = validateSyncPath(ack.path);
          const current = scan.manifest.get(rel);
          if (current && current.hash === ack.hash) peer.base.set(rel, current);
        }
        peer.lastSyncAt = Date.now();
        await this.#saveState();
        return { ok: true, peers: this.presence() };
      }
      case 'claim': {
        const result = this.claim(
          validateSyncPath(payload.path),
          { peerId: ctx.peer.peerId, alias: peer.alias, agent: peer.agent },
          Number(payload.ttlMs ?? DEFAULT_CLAIM_TTL_MS),
          payload.force === true,
        );
        // 'claimed' not 'ok': ok:false is the RPC error envelope, and a
        // blocked claim is a normal answer, not a transport failure.
        return {
          ok: true, claimed: result.ok,
          claim: result.ok ? result.claim : undefined,
          heldBy: result.ok ? undefined : result.heldBy,
        };
      }
      case 'release': {
        const result = this.release(
          validateSyncPath(payload.path),
          { peerId: ctx.peer.peerId, agent: peer.agent },
          payload.force === true,
        );
        return { ok: true, released: result.ok, heldBy: result.heldBy };
      }
      case 'note': {
        const kind = String(payload.kind ?? 'note') as ActivityKind;
        const allowed: ActivityKind[] = ['pull', 'conflict', 'note', 'sync'];
        this.#record(allowed.includes(kind) ? kind : 'note', {
          ...who,
          path: typeof payload.path === 'string'
            ? validateSyncPath(payload.path) : undefined,
          detail: cleanLabel(payload.detail, '').slice(0, 200) || undefined,
        });
        return { ok: true };
      }
      default:
        return rpcError('BAD_OP', `unknown sync op: ${op}`);
    }
  }

  async #beginUpload(
    ctx: SyncSessionContext, peer: PeerRecord, payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const entry = parseWireEntry(payload.entry as Record<string, unknown>);
    // The uploader's origin must be itself; a peer cannot forge another
    // device's authorship (conflict naming/winner rely on it).
    entry.origin = ctx.peer.peerId;
    entry.originAlias = peer.alias;
    const baseHash = typeof payload.baseHash === 'string' ? payload.baseHash : null;
    const chunkSize = Number(payload.chunkSize ?? SYNC_CHUNK_SIZE);
    if (!Number.isSafeInteger(chunkSize) || chunkSize < MIN_CHUNK || chunkSize > MAX_CHUNK) {
      return rpcError('BAD_CHUNK_SIZE', `chunkSize must be ${MIN_CHUNK}..${MAX_CHUNK}`);
    }
    const maxFile = this.#opts.maxFileBytes ?? 2 * 1024 * 1024 * 1024;
    if (!Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > maxFile) {
      return rpcError('TOO_LARGE', `file exceeds ${maxFile} byte sync limit`);
    }
    if (await this.tree.isPathIgnored(entry.path)) {
      return rpcError('IGNORED', `${entry.path} is ignored on the host`);
    }
    const totalChunks = entry.size === 0 ? 0 : Math.ceil(entry.size / chunkSize);
    const scan = await this.tree.scan();
    const current = scan.manifest.get(entry.path);
    const claim = this.claims().find((c) => c.path === entry.path);
    const claimWarning = claim && claim.peerId !== ctx.peer.peerId
      ? `${entry.path} is claimed by ${claim.alias}/${claim.agent} until ${new Date(claim.expiresAt).toISOString()}`
      : undefined;
    if (claimWarning) {
      // Soft lock: the push still proceeds (never lose work), but the
      // collision is visible to every agent in the activity feed.
      this.#record('claim-warning', {
        deviceId: deviceIdFor(ctx.peer.peerId), alias: peer.alias,
        agent: peer.agent, path: entry.path, detail: claimWarning,
      });
    }
    if (current && !current.deleted && current.hash === entry.hash) {
      peer.base.set(entry.path, current);
      peer.lastSyncAt = Date.now();
      await this.#saveState();
      return { ok: true, decision: 'already', entry: current, claimWarning };
    }
    const mine = [...this.#uploads.values()]
      .filter((u) => u.sessionId === ctx.sessionId).length;
    if (mine >= 4) return rpcError('TOO_MANY_UPLOADS', 'finish an upload first');
    const id = crypto.randomUUID();
    const stagePath = this.tree.stagingPath(`upload-${id}.part`);
    const handle = await fs.open(stagePath, 'w', 0o600);
    try { if (entry.size > 0) await handle.truncate(entry.size); }
    finally { await handle.close(); }
    this.#uploads.set(id, {
      id, sessionId: ctx.sessionId, peerId: ctx.peer.peerId, entry, baseHash,
      chunkSize, totalChunks, received: new Set(), frameHashes: new Map(),
      stagePath, createdAt: Date.now(),
    });
    const decision = !current || current.deleted || current.hash === baseHash
      ? 'accept' : 'conflict';
    return { ok: true, decision, uploadId: id, totalChunks, claimWarning };
  }

  async #putBlobChunk(
    ctx: SyncSessionContext, uploadId: string, chunkIndex: number, frame: Buffer,
  ): Promise<SyncHttpResult> {
    const json = (status: number, body: unknown): SyncHttpResult => ({
      status, body: Buffer.from(JSON.stringify(body)),
    });
    const upload = this.#uploads.get(uploadId);
    if (!upload || upload.sessionId !== ctx.sessionId) {
      return json(404, { error: { code: 'NOT_FOUND', message: 'No such upload', retryable: false } });
    }
    if (!Number.isSafeInteger(chunkIndex) || chunkIndex < 0
      || chunkIndex >= upload.totalChunks) {
      return json(400, { error: { code: 'BAD_CHUNK', message: 'chunk index out of range', retryable: false } });
    }
    const frameHash = crypto.createHash('sha256').update(frame).digest('hex');
    if (upload.received.has(chunkIndex)) {
      if (upload.frameHashes.get(chunkIndex) === frameHash) {
        return json(200, { ok: true, duplicate: true });
      }
      return json(409, { error: { code: 'CHUNK_CONFLICT', message: 'chunk already received with different content', retryable: false } });
    }
    let plain: Buffer;
    try {
      plain = decryptChunk(ctx.keys.c2sKey, {
        suite: ctx.suite, direction: 'C2S', transferId: uuidToBytes(uploadId),
        epoch: 0, chunkIndex: BigInt(chunkIndex),
        totalChunks: BigInt(upload.totalChunks),
        flags: chunkIndex === upload.totalChunks - 1 ? FLAG_FINAL : 0,
        fileIndex: SYNC_BLOB_FILE_INDEX,
      }, frame);
    } catch {
      return json(409, { error: { code: 'CHUNK_HASH_MISMATCH', message: 'chunk failed AEAD verification', retryable: true } });
    }
    const expected = Math.min(
      upload.chunkSize, upload.entry.size - chunkIndex * upload.chunkSize);
    if (plain.length !== expected) {
      return json(400, { error: { code: 'BAD_CHUNK', message: 'chunk length mismatch', retryable: false } });
    }
    const handle = await fs.open(upload.stagePath, 'r+');
    try { await handle.write(plain, 0, plain.length, chunkIndex * upload.chunkSize); }
    finally { await handle.close(); }
    upload.received.add(chunkIndex);
    upload.frameHashes.set(chunkIndex, frameHash);
    return json(200, { ok: true, chunksDone: upload.received.size });
  }

  async #commitUpload(
    ctx: SyncSessionContext, peer: PeerRecord, payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const uploadId = reqString(payload, 'uploadId');
    const upload = this.#uploads.get(uploadId);
    if (!upload || upload.sessionId !== ctx.sessionId) {
      return rpcError('NOT_FOUND', 'no such upload');
    }
    this.#uploads.delete(uploadId);
    const who = {
      deviceId: deviceIdFor(ctx.peer.peerId), alias: peer.alias, agent: peer.agent,
    };
    try {
      if (upload.received.size !== upload.totalChunks) {
        return rpcError('INCOMPLETE', 'upload is missing chunks');
      }
      const hash = crypto.createHash('sha256');
      for await (const data of createReadStream(upload.stagePath)) {
        hash.update(data as Buffer);
      }
      if (hash.digest('hex') !== upload.entry.hash) {
        return rpcError('INTEGRITY_FAILED', 'uploaded file failed SHA-256 verification; nothing applied');
      }
      const scan = await this.tree.scan();
      const current = scan.manifest.get(upload.entry.path);
      const incoming = upload.entry;
      let outcome: Record<string, unknown>;
      if (current && !current.deleted && current.hash === incoming.hash) {
        await fs.rm(upload.stagePath, { force: true });
        outcome = { ok: true, applied: 'already', entry: current };
      } else if (!current || current.deleted || current.hash === upload.baseHash) {
        const resurrect = Boolean(current?.deleted
          && upload.baseHash && current.hash === upload.baseHash
          && incoming.hash !== upload.baseHash);
        await this.tree.applyStagedFile(upload.stagePath, incoming);
        outcome = {
          ok: true, applied: resurrect ? 'resurrect' : 'overwrite', entry: incoming,
        };
        this.#record(resurrect ? 'conflict' : 'push', {
          ...who, path: incoming.path,
          detail: resurrect ? 'edit won over delete; file restored' : undefined,
        });
      } else {
        // Both sides changed since base: deterministic winner keeps the
        // canonical path, loser is preserved as a conflict copy. Never
        // a silent overwrite.
        const winner = conflictWinner(current, incoming);
        if (winner === incoming) {
          const conflictPath = await this.tree.writeConflictCopy(
            current, { fromLocal: true });
          await this.tree.applyStagedFile(upload.stagePath, incoming);
          outcome = {
            ok: true, applied: 'conflict', winner: 'incoming',
            entry: incoming, conflictPath, loserHash: current.hash,
          };
        } else {
          const conflictPath = await this.tree.writeConflictCopy(
            incoming, { stagePath: upload.stagePath });
          outcome = {
            ok: true, applied: 'conflict', winner: 'current',
            entry: current, conflictPath, loserHash: incoming.hash,
          };
        }
        this.#record('conflict', {
          ...who, path: incoming.path,
          detail: `simultaneous edits; loser saved as ${String(outcome.conflictPath)}`,
        });
      }
      const finalEntry = outcome.entry as SyncEntry;
      peer.base.set(incoming.path, finalEntry);
      peer.lastSyncAt = Date.now();
      const after = await this.tree.scan();
      this.#lastManifest = after.manifest;
      await this.#saveState();
      await this.#writeDaemonFiles();
      return outcome;
    } finally {
      await fs.rm(upload.stagePath, { force: true }).catch(() => undefined);
    }
  }

  async #beginDownload(
    ctx: SyncSessionContext, payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const rel = validateSyncPath(payload.path);
    const scan = await this.tree.scan();
    const current = scan.files.get(rel);
    if (!current) return rpcError('NOT_FOUND', `no such file: ${rel}`);
    if (typeof payload.hash === 'string' && payload.hash !== current.hash) {
      return rpcError('STALE', `${rel} changed on the host; re-sync`);
    }
    const mine = [...this.#downloads.values()]
      .filter((d) => d.sessionId === ctx.sessionId).length;
    if (mine >= 8) return rpcError('TOO_MANY_DOWNLOADS', 'finish a download first');
    const chunkSize = SYNC_CHUNK_SIZE;
    const totalChunks = current.size === 0 ? 0 : Math.ceil(current.size / chunkSize);
    const id = crypto.randomUUID();
    this.#downloads.set(id, {
      id, sessionId: ctx.sessionId, entry: current, chunkSize, totalChunks,
      createdAt: Date.now(),
    });
    return {
      ok: true, downloadId: id, entry: current, chunkSize, totalChunks,
    };
  }

  async #getBlobChunk(
    ctx: SyncSessionContext, downloadId: string, chunkIndex: number,
  ): Promise<SyncHttpResult> {
    const download = this.#downloads.get(downloadId);
    if (!download || download.sessionId !== ctx.sessionId) {
      return {
        status: 404,
        body: Buffer.from(JSON.stringify({
          error: { code: 'NOT_FOUND', message: 'No such download', retryable: false },
        })),
      };
    }
    if (!Number.isSafeInteger(chunkIndex) || chunkIndex < 0
      || chunkIndex >= download.totalChunks) {
      return {
        status: 400,
        body: Buffer.from(JSON.stringify({
          error: { code: 'BAD_CHUNK', message: 'chunk index out of range', retryable: false },
        })),
      };
    }
    const len = Math.min(
      download.chunkSize,
      download.entry.size - chunkIndex * download.chunkSize);
    const buf = Buffer.alloc(len);
    const handle = await fs.open(this.tree.abs(download.entry.path), 'r');
    try {
      const { bytesRead } = await handle.read(
        buf, 0, len, chunkIndex * download.chunkSize);
      if (bytesRead !== len) {
        return {
          status: 409,
          body: Buffer.from(JSON.stringify({
            error: { code: 'STALE', message: 'file changed during download', retryable: true },
          })),
        };
      }
    } finally { await handle.close(); }
    const frame = encryptChunk(ctx.keys.s2cKey, {
      suite: ctx.suite, direction: 'S2C', transferId: uuidToBytes(downloadId),
      epoch: 0, chunkIndex: BigInt(chunkIndex),
      totalChunks: BigInt(download.totalChunks),
      flags: chunkIndex === download.totalChunks - 1 ? FLAG_FINAL : 0,
      fileIndex: SYNC_BLOB_FILE_INDEX,
    }, buf);
    return { status: 200, body: frame, contentType: 'application/octet-stream' };
  }

  async #applyDelete(
    peer: PeerRecord,
    who: { deviceId: string; alias: string; agent: string },
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const rel = validateSyncPath(payload.path);
    const baseHash = typeof payload.baseHash === 'string' ? payload.baseHash : null;
    const scan = await this.tree.scan();
    const current = scan.manifest.get(rel);
    if (!current || current.deleted) {
      const tombstone: SyncEntry = current ?? {
        path: rel, hash: baseHash ?? '0'.repeat(64), size: 0,
        mtimeMs: Date.now(), origin: peer.peerId, originAlias: peer.alias,
        mode: 0o644, deleted: true,
      };
      peer.base.set(rel, tombstone);
      peer.lastSyncAt = Date.now();
      await this.#saveState();
      return { ok: true, deleted: true, already: true, entry: tombstone };
    }
    if (current.hash !== baseHash) {
      // Delete vs edit: the edit wins, nothing is lost. The deleter
      // pulls the surviving version back.
      this.#record('conflict', {
        ...who, path: rel, detail: 'delete lost to simultaneous edit; file kept',
      });
      return { ok: true, deleted: false, conflict: true, entry: current };
    }
    const tombstone: SyncEntry = {
      ...current, deleted: true, mtimeMs: Date.now(),
      origin: peer.peerId, originAlias: peer.alias,
    };
    await this.tree.deleteFile(tombstone);
    peer.base.set(rel, tombstone);
    peer.lastSyncAt = Date.now();
    this.#record('delete', { ...who, path: rel });
    const after = await this.tree.scan();
    this.#lastManifest = after.manifest;
    await this.#saveState();
    await this.#writeDaemonFiles();
    return { ok: true, deleted: true, entry: tombstone };
  }
}

// ---------------------------------------------------------------- joiner

export interface SyncJoinerOptions {
  dir: string;
  client: ByLaneClient;
  alias?: string;
  agent?: string;
  chunkSize?: number;
  onEvent?: (event: ActivityEvent) => void;
}

export class SyncJoiner {
  readonly tree: LocalTree;
  readonly client: ByLaneClient;
  #opts: SyncJoinerOptions;
  #base = new Map<string, SyncEntry>();
  #room: RoomInfo | undefined;
  #peers: PresenceInfo[] = [];
  #claims: ClaimInfo[] = [];
  #activity: ActivityEvent[] = [];
  #lastActivityId = 0;
  #lastSyncAt = 0;
  #syncing: Promise<SyncResult> | undefined;
  #rerun = false;
  #watch: WatchHandle | undefined;
  #interval: NodeJS.Timeout | undefined;
  #control: ControlServer | undefined;
  #startedAt = 0;
  #saveChain: Promise<void> = Promise.resolve();

  constructor(opts: SyncJoinerOptions) {
    this.#opts = opts;
    this.client = opts.client;
    const alias = cleanLabel(opts.alias, os.hostname() || 'ByLane peer');
    this.tree = new LocalTree({ dir: opts.dir, peerId: opts.client.peerId, alias });
  }

  get alias(): string { return this.tree.alias; }
  get agent(): string { return cleanLabel(this.#opts.agent, this.tree.alias); }
  get room(): RoomInfo | undefined { return this.#room; }
  get peers(): PresenceInfo[] { return this.#peers; }
  get claims(): ClaimInfo[] { return this.#claims; }
  get activity(): ActivityEvent[] { return this.#activity; }

  async init(): Promise<void> {
    await this.tree.init();
    const state = await readJson<{ known: SyncEntry[]; base: SyncEntry[] }>(
      path.join(this.tree.stateDir, 'sync-state.json'));
    this.tree.loadKnown(state?.known);
    this.#base = new Map((state?.base ?? []).map((e) => [e.path, e]));
  }

  #saveState(): Promise<void> {
    // Serialise: watch ticks and RPC commits save concurrently, and a
    // stale snapshot must never overwrite a newer one.
    const run = this.#saveChain.then(() => this.#saveStateNow(), () => this.#saveStateNow());
    this.#saveChain = run.catch(() => undefined);
    return run;
  }

  async #saveStateNow(): Promise<void> {
    await writeJsonAtomic(path.join(this.tree.stateDir, 'sync-state.json'), {
      version: 1,
      known: this.tree.knownList(),
      base: [...this.#base.values()],
    });
    this.tree.markKnownSaved();
  }

  #identityPayload(): Record<string, unknown> {
    return { alias: this.alias, agent: this.agent };
  }

  #absorbShared(res: Record<string, unknown>): ActivityEvent[] {
    if (res.room) this.#room = res.room as RoomInfo;
    if (Array.isArray(res.peers)) this.#peers = res.peers as PresenceInfo[];
    if (Array.isArray(res.claims)) this.#claims = res.claims as ClaimInfo[];
    const fresh: ActivityEvent[] = [];
    if (Array.isArray(res.activity)) {
      for (const event of res.activity as ActivityEvent[]) {
        if (event.id > this.#lastActivityId) {
          this.#lastActivityId = event.id;
          fresh.push(event);
          try { this.#opts.onEvent?.(event); } catch { /* listener */ }
        }
      }
      this.#activity = res.activity as ActivityEvent[];
    }
    return fresh;
  }

  async hello(): Promise<RoomInfo> {
    const res = await this.client.syncRpc({ op: 'hello', ...this.#identityPayload() });
    this.#absorbShared(res);
    return this.#room as RoomInfo;
  }

  async claim(
    relPath: string, ttlMs = DEFAULT_CLAIM_TTL_MS, force = false,
    agent = this.agent,
  ): Promise<{ ok: boolean; claim?: ClaimInfo; heldBy?: ClaimInfo }> {
    const res = await this.client.syncRpc({
      op: 'claim', path: validateSyncPath(relPath), ttlMs, force,
      alias: this.alias, agent,
    });
    return {
      ok: res.claimed === true,
      claim: res.claim as ClaimInfo | undefined,
      heldBy: res.heldBy as ClaimInfo | undefined,
    };
  }

  async release(
    relPath: string, force = false, agent = this.agent,
  ): Promise<{ ok: boolean; heldBy?: ClaimInfo }> {
    const res = await this.client.syncRpc({
      op: 'release', path: validateSyncPath(relPath), force,
      alias: this.alias, agent,
    });
    return {
      ok: res.released === true,
      heldBy: res.heldBy as ClaimInfo | undefined,
    };
  }

  async heartbeat(touching: string[] = []): Promise<void> {
    const res = await this.client.syncRpc({
      op: 'heartbeat', touching, ...this.#identityPayload(),
    });
    this.#absorbShared(res);
  }

  /**
   * One deterministic convergence pass. Iterates the (base, local,
   * remote) diff until quiescent (max 3 rounds) so conflict copies
   * created on the host pull down in the same call. Concurrent calls
   * coalesce: a call during a running sync queues exactly one rerun.
   */
  syncOnce(): Promise<SyncResult> {
    if (this.#syncing) {
      this.#rerun = true;
      return this.#syncing;
    }
    const run = (async (): Promise<SyncResult> => {
      let result = await this.#syncRound();
      while (this.#rerun) {
        this.#rerun = false;
        result = await this.#syncRound();
      }
      return result;
    })();
    this.#syncing = run.finally(() => { this.#syncing = undefined; });
    return this.#syncing;
  }

  async #syncRound(): Promise<SyncResult> {
    const result: SyncResult = {
      pushed: [], pulled: [], deleted: [], conflicts: [],
      skipped: [], warnings: [], peers: [], claims: [], activity: [],
    };
    for (let round = 0; round < 3; round++) {
      const local = await this.tree.scan();
      result.skipped.push(...local.skipped);
      const remoteRes = await this.client.syncRpc({
        op: 'manifest', ...this.#identityPayload(),
      });
      result.activity.push(...this.#absorbShared(remoteRes));
      const remote = new Map<string, SyncEntry>();
      for (const raw of (remoteRes.entries as SyncEntry[] | undefined) ?? []) {
        try {
          const entry = parseWireEntry(raw as unknown as Record<string, unknown>);
          entry.origin = cleanLabel(raw.origin, '');
          entry.originAlias = cleanLabel(raw.originAlias, 'peer');
          remote.set(entry.path, entry);
        } catch {
          result.skipped.push({ path: String(raw?.path ?? '?'), reason: 'invalid remote entry' });
        }
      }
      const touching: string[] = [];
      let actions = 0;
      const paths = new Set([
        ...local.manifest.keys(), ...remote.keys(), ...this.#base.keys(),
      ]);
      const acks: { path: string; hash: string }[] = [];
      for (const rel of [...paths].sort()) {
        const l = local.manifest.get(rel);
        const r = remote.get(rel);
        const b = this.#base.get(rel);
        const lHash = l && !l.deleted ? l.hash : null;
        const rHash = r && !r.deleted ? r.hash : null;
        const bHash = b && !b.deleted ? b.hash : null;
        if (lHash === rHash) {
          // Converged (including both-deleted). Refresh base; this is
          // also the loop-prevention path for applied remote changes.
          const agreed = r ?? l;
          if (agreed) this.#base.set(rel, agreed);
          else this.#base.delete(rel);
          continue;
        }
        const localChanged = lHash !== bHash;
        const remoteChanged = rHash !== bHash;
        if (localChanged && !remoteChanged) {
          touching.push(rel);
          actions++;
          await this.#push(rel, l, b, result);
        } else if (remoteChanged && !localChanged) {
          actions++;
          await this.#pull(rel, r, result, acks);
        } else if (localChanged && remoteChanged) {
          touching.push(rel);
          actions++;
          await this.#resolveBothChanged(rel, l, r, b, result, acks);
        }
      }
      if (acks.length) {
        const ackRes = await this.client.syncRpc({
          op: 'ack', entries: acks, ...this.#identityPayload(),
        });
        result.activity.push(...this.#absorbShared(ackRes));
      }
      await this.heartbeat(touching).catch(() => undefined);
      await this.#saveState();
      if (actions === 0) break;
    }
    this.#lastSyncAt = Date.now();
    result.peers = this.#peers;
    result.claims = this.#claims;
    result.room = this.#room;
    await this.#writeDaemonFiles().catch(() => undefined);
    return result;
  }

  async #push(
    rel: string, local: SyncEntry | undefined,
    base: SyncEntry | undefined, result: SyncResult,
  ): Promise<void> {
    if (!local || local.deleted) {
      const res = await this.client.syncRpc({
        op: 'delete', path: rel,
        baseHash: base && !base.deleted ? base.hash : null,
        ...this.#identityPayload(),
      });
      if (res.deleted) {
        this.#base.set(rel, res.entry as SyncEntry);
        result.deleted.push(rel);
      } else if (res.conflict) {
        // Edit beat our delete; pull the survivor back.
        result.conflicts.push({
          path: rel, winner: 'edit',
          detail: 'local delete lost to remote edit; file restored',
        });
        await this.#pull(rel, res.entry as SyncEntry, result, []);
      }
      return;
    }
    await this.#upload(local, base, result);
  }

  async #upload(
    local: SyncEntry, base: SyncEntry | undefined, result: SyncResult,
  ): Promise<void> {
    const chunkSize = this.#opts.chunkSize ?? SYNC_CHUNK_SIZE;
    let begin: Record<string, unknown>;
    try {
      begin = await this.client.syncRpc({
        op: 'beginUpload', entry: local, chunkSize,
        baseHash: base && !base.deleted ? base.hash : null,
        ...this.#identityPayload(),
      });
    } catch (err) {
      result.skipped.push({
        path: local.path,
        reason: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    if (typeof begin.claimWarning === 'string') {
      result.warnings.push(begin.claimWarning);
    }
    if (begin.decision === 'already') {
      this.#base.set(local.path, begin.entry as SyncEntry);
      return;
    }
    const uploadId = String(begin.uploadId);
    const totalChunks = Number(begin.totalChunks);
    const handle = await fs.open(this.tree.abs(local.path), 'r');
    try {
      for (let i = 0; i < totalChunks; i++) {
        const len = Math.min(chunkSize, local.size - i * chunkSize);
        const buf = Buffer.alloc(len);
        const { bytesRead } = await handle.read(buf, 0, len, i * chunkSize);
        if (bytesRead !== len) {
          throw new Error(`${local.path} changed during upload; will retry next sync`);
        }
        await this.client.syncPutBlobChunk(uploadId, i, totalChunks, buf);
      }
    } finally { await handle.close(); }
    const commit = await this.client.syncRpc({
      op: 'commitUpload', uploadId, ...this.#identityPayload(),
    });
    const finalEntry = commit.entry as SyncEntry;
    if (commit.applied === 'conflict') {
      const conflictPath = String(commit.conflictPath);
      if (commit.winner === 'current') {
        // Our version lost: preserve it locally under the same conflict
        // name the host used, then take the winning version.
        await this.tree.writeConflictCopy(local, { fromLocal: true }, conflictPath);
        result.conflicts.push({
          path: local.path, conflictPath, winner: 'remote',
          detail: `simultaneous edits; local version saved as ${conflictPath}`,
        });
        await this.#pull(local.path, finalEntry, result, []);
      } else {
        result.conflicts.push({
          path: local.path, conflictPath, winner: 'local',
          detail: `simultaneous edits; remote version saved as ${conflictPath}`,
        });
        this.#base.set(local.path, finalEntry);
        result.pushed.push(local.path);
      }
      return;
    }
    if (commit.applied === 'resurrect') {
      result.conflicts.push({
        path: local.path, winner: 'edit',
        detail: 'local edit won over remote delete; file restored',
      });
    }
    this.#base.set(local.path, finalEntry);
    result.pushed.push(local.path);
  }

  async #pull(
    rel: string, remote: SyncEntry | undefined, result: SyncResult,
    acks: { path: string; hash: string }[],
  ): Promise<void> {
    if (!remote || remote.deleted) {
      const tombstone: SyncEntry = remote ?? {
        path: rel, hash: this.#base.get(rel)?.hash ?? '0'.repeat(64),
        size: 0, mtimeMs: Date.now(), origin: '', originAlias: 'host',
        mode: 0o644, deleted: true,
      };
      await this.tree.deleteFile(tombstone);
      this.#base.set(rel, tombstone);
      result.deleted.push(rel);
      acks.push({ path: rel, hash: tombstone.hash });
      return;
    }
    if (await this.tree.isPathIgnored(rel)) {
      result.skipped.push({ path: rel, reason: 'ignored by local ignore rules' });
      return;
    }
    const begin = await this.client.syncRpc({
      op: 'beginDownload', path: rel, hash: remote.hash,
      ...this.#identityPayload(),
    });
    const entry = begin.entry as SyncEntry;
    const downloadId = String(begin.downloadId);
    const chunkSize = Number(begin.chunkSize);
    const totalChunks = Number(begin.totalChunks);
    const stagePath = this.tree.stagingPath(`download-${downloadId}.part`);
    const handle = await fs.open(stagePath, 'w', 0o600);
    try {
      if (entry.size > 0) await handle.truncate(entry.size);
      for (let i = 0; i < totalChunks; i++) {
        const plain = await this.client.syncGetBlobChunk(
          downloadId, i, totalChunks, chunkSize);
        const expected = Math.min(chunkSize, entry.size - i * chunkSize);
        if (plain.length !== expected) {
          throw new Error(`download chunk ${i} length mismatch for ${rel}`);
        }
        await handle.write(plain, 0, plain.length, i * chunkSize);
      }
    } catch (err) {
      await handle.close().catch(() => undefined);
      await fs.rm(stagePath, { force: true });
      throw err;
    }
    await handle.close();
    const hash = crypto.createHash('sha256');
    for await (const data of createReadStream(stagePath)) hash.update(data as Buffer);
    if (hash.digest('hex') !== entry.hash) {
      await fs.rm(stagePath, { force: true });
      throw new Error(`download of ${rel} failed SHA-256 verification; nothing applied`);
    }
    await this.tree.applyStagedFile(stagePath, entry);
    this.#base.set(rel, entry);
    result.pulled.push(rel);
    acks.push({ path: rel, hash: entry.hash });
    await this.client.syncRpc({
      op: 'note', kind: 'pull', path: rel, ...this.#identityPayload(),
    }).catch(() => undefined);
  }

  async #resolveBothChanged(
    rel: string,
    local: SyncEntry | undefined,
    remote: SyncEntry | undefined,
    base: SyncEntry | undefined,
    result: SyncResult,
    acks: { path: string; hash: string }[],
  ): Promise<void> {
    const localPresent = local && !local.deleted ? local : undefined;
    const remotePresent = remote && !remote.deleted ? remote : undefined;
    if (localPresent && !remotePresent) {
      // Local edit vs remote delete: edit wins, re-upload (resurrect).
      await this.#upload(localPresent, base, result);
      return;
    }
    if (!localPresent && remotePresent) {
      // Local delete vs remote edit: edit wins, pull it back.
      result.conflicts.push({
        path: rel, winner: 'edit',
        detail: 'local delete lost to remote edit; file restored',
      });
      await this.#pull(rel, remotePresent, result, acks);
      return;
    }
    if (localPresent && remotePresent) {
      // Upload drives host-side conflict resolution so both sides
      // materialise the same conflict copy name.
      await this.#upload(localPresent, base, result);
    }
    // Both deleted is handled by the converged branch.
  }

  /** Watch + interval loop for the CLI. Initial sync runs immediately. */
  async start(opts: { intervalMs?: number; debounceMs?: number } = {}): Promise<SyncResult> {
    this.#startedAt = Date.now();
    await this.hello();
    const first = await this.syncOnce();
    this.#control = await startControlServer(this.tree, (method, params) =>
      this.#controlCall(method, params));
    await this.#writeDaemonFiles();
    this.#watch = watchTree(this.tree.dir, opts.debounceMs ?? 300, () => {
      void this.syncOnce().catch((err) => {
        console.error('bylane join sync failed:', err instanceof Error ? err.message : err);
      });
    });
    const intervalMs = opts.intervalMs ?? 5_000;
    this.#interval = setInterval(() => {
      void this.syncOnce().catch((err) => {
        console.error('bylane join sync failed:', err instanceof Error ? err.message : err);
      });
    }, intervalMs);
    this.#interval.unref?.();
    return first;
  }

  async stop(): Promise<void> {
    this.#watch?.close();
    if (this.#interval) clearInterval(this.#interval);
    await this.#control?.close();
    await this.#saveState().catch(() => undefined);
    await fs.rm(path.join(this.tree.stateDir, 'daemon.json'), { force: true });
    await this.client.close();
  }

  async #writeDaemonFiles(): Promise<void> {
    await writeJsonAtomic(path.join(this.tree.stateDir, 'daemon.json'), {
      role: 'joiner', pid: process.pid, dir: this.tree.dir,
      deviceId: this.tree.deviceId, alias: this.alias, agent: this.agent,
      room: this.#room, startedAt: this.#startedAt,
    }).catch(() => undefined);
    await writeJsonAtomic(path.join(this.tree.stateDir, 'status.json'), {
      role: 'joiner', dir: this.tree.dir, room: this.#room,
      peers: this.#peers, claims: this.#claims,
      activity: this.#activity.slice(-50),
      lastSyncAt: this.#lastSyncAt, updatedAt: Date.now(),
    }).catch(() => undefined);
  }

  async #controlCall(
    method: string, params: Record<string, unknown>,
  ): Promise<unknown> {
    switch (method) {
      case 'status':
        await this.heartbeat().catch(() => undefined);
        return {
          role: 'joiner', dir: this.tree.dir, room: this.#room,
          peers: this.#peers, claims: this.#claims,
          activity: this.#activity.slice(-20),
          lastSyncAt: this.#lastSyncAt, updatedAt: Date.now(),
        };
      case 'peers':
        await this.heartbeat().catch(() => undefined);
        return this.#peers;
      case 'claims':
        await this.heartbeat().catch(() => undefined);
        return this.#claims;
      case 'log': {
        await this.heartbeat().catch(() => undefined);
        const limit = Number(params.limit ?? 50);
        return this.#activity.slice(-Math.min(Math.max(limit, 1), ACTIVITY_CAP));
      }
      case 'claim':
        return this.claim(
          validateSyncPath(params.path),
          Number(params.ttlMs ?? DEFAULT_CLAIM_TTL_MS),
          params.force === true,
          cleanLabel(params.agent, this.agent),
        );
      case 'release':
        return this.release(
          validateSyncPath(params.path),
          params.force === true,
          cleanLabel(params.agent, this.agent),
        );
      default: throw new Error(`unknown control method: ${method}`);
    }
  }
}

// ---------------------------------------------------------- control socket
//
// `bylane status/claim/release/log` and `bylane mcp` talk to the running
// host/join daemon over a Unix socket in .bylane/control.sock (0600).
// Newline-delimited JSON: {id, method, params} -> {id, ok, result|error}.

export interface ControlServer { close(): Promise<void>; socketPath: string }

export function controlSocketPath(dir: string): string {
  return path.join(stateDirFor(path.resolve(dir)), 'control.sock');
}

export async function startControlServer(
  tree: LocalTree,
  handler: (method: string, params: Record<string, unknown>) => Promise<unknown>,
): Promise<ControlServer> {
  const socketPath = controlSocketPath(tree.dir);
  await fs.mkdir(tree.stateDir, { recursive: true, mode: 0o700 });
  await fs.rm(socketPath, { force: true });
  const server = net.createServer((socket) => {
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf('\n');
      while (newline !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf('\n');
        if (!line.trim()) continue;
        void (async () => {
          let id: unknown = null;
          try {
            const req = JSON.parse(line) as Record<string, unknown>;
            id = req.id ?? null;
            const result = await handler(
              String(req.method ?? ''),
              (req.params ?? {}) as Record<string, unknown>);
            socket.write(`${JSON.stringify({ id, ok: true, result })}\n`);
          } catch (err) {
            socket.write(`${JSON.stringify({
              id, ok: false,
              error: err instanceof Error ? err.message : String(err),
            })}\n`);
          }
        })();
      }
    });
    socket.on('error', () => undefined);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  await fs.chmod(socketPath, 0o600).catch(() => undefined);
  return {
    socketPath,
    close: () => new Promise<void>((resolve) => {
      server.close(() => {
        void fs.rm(socketPath, { force: true }).finally(() => resolve());
      });
    }),
  };
}

export async function controlRequest(
  dir: string, method: string, params: Record<string, unknown> = {},
  timeoutMs = 10_000,
): Promise<unknown> {
  const socketPath = controlSocketPath(dir);
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let buffer = '';
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`control socket timed out (${socketPath})`));
    }, timeoutMs);
    socket.setEncoding('utf8');
    socket.once('connect', () => {
      socket.write(`${JSON.stringify({ id: 1, method, params })}\n`);
    });
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline === -1) return;
      clearTimeout(timer);
      socket.end();
      try {
        const res = JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>;
        if (res.ok) resolve(res.result);
        else reject(new Error(String(res.error ?? 'control request failed')));
      } catch (err) { reject(err as Error); }
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(new Error(
        `no running bylane host/join daemon for ${path.resolve(dir)} `
        + `(${err.message}). Start 'bylane host <dir>' or 'bylane join <host> <dir>' first.`));
    });
  });
}

/** Last status snapshot written by a daemon, for offline status/log. */
export async function readStatusSnapshot(
  dir: string,
): Promise<Record<string, unknown> | undefined> {
  return readJson<Record<string, unknown>>(
    path.join(stateDirFor(path.resolve(dir)), 'status.json'));
}
