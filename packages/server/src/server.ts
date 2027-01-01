import http from 'node:http';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  PairingAuthGuard, AuditChain, checkRequestGuard, applySecurityHeaders,
  generateXWingKeyPair, xwingEncapsulate, deriveSessionKeys, transcriptHash,
  generateDualIdentity, signDual, verifyDual, suiteById,
  decryptChunk, encryptChunk, resolveSafeDestination, detectDisguisedExecutable,
  commitStagedFile, createChunkBitmap, markChunkDone, isChunkDone,
  countChunksDone, FLAG_FINAL,
  type SuiteSpec, type DualIdentityKeys, type SessionKeys,
  type PairingCredentials, type ChunkBitmap,
} from '../../core-security/src/index.ts';
import { announcePeer, type Announcer } from './discovery.ts';

// ByLane Phase 2 server, protocol v3 (docs/Protocol-V3.md).
// Review-hardened flow: handshake FIRST (X-Wing E2EE), then PIN/ticket is
// proven by HMAC inside the channel — the secret, manifest and filenames
// never cross the wire in plaintext, and every authenticated request is
// HMAC-signed under the session key so a sniffed cookie/CSRF is useless.

export interface ByLaneServerOptions {
  host?: string;
  port?: number;
  inboxDir: string;
  stagingDir?: string;
  alias?: string;
  identity?: DualIdentityKeys;
  /** Persist this across restarts or the audit chain cannot verify. */
  auditSalt?: Buffer;
  allowNonLan?: boolean;
  /** Extra Host header values (host or host:port) to accept. */
  publicHosts?: string[];
  requireSasConfirmation?: boolean;
  blockDisguisedExecutables?: boolean;
  maxFileBytes?: number;
  maxTransferBytes?: number;
  maxSessions?: number;
  sessionTtlMs?: number;
  /** Announce via mDNS (_bylane._tcp) while running. Best-effort. */
  announce?: boolean;
  /**
   * Project-sync endpoint handler (see sync.ts). When set, requests under
   * /api/v1/sync/ are dispatched to it ONLY after the usual gates:
   * session + PIN proof + request signature + SAS confirmation. The
   * handler receives the session keys so it can open/seal AEAD frames;
   * it must never weaken those gates.
   */
  syncHandler?: SyncRequestHandler;
  /**
   * Trust-list hook: return true to auto-confirm SAS for this peer
   * identity (checked after PIN proof succeeds). PIN proof is still
   * required; this only skips the host's manual SAS comparison for a
   * previously paired identity key.
   */
  autoConfirmSasForPeer?: (peer: PeerIdentity) => boolean | Promise<boolean>;
  /** Called whenever a session's SAS becomes confirmed (manual or trust). */
  onSasConfirmed?: (peer: PeerIdentity, sessionId: string) => void;
}

/** A peer's long-term identity keys, as bound into the handshake. */
export interface PeerIdentity {
  /** sha256(edPubRaw || mlPubRaw) hex — stable fingerprint of the keys. */
  peerId: string;
  edPubRaw: Buffer;
  mlPubRaw: Buffer;
}

export function peerIdFor(edPubRaw: Buffer, mlPubRaw: Buffer): string {
  return crypto.createHash('sha256').update(edPubRaw).update(mlPubRaw).digest('hex');
}

/** Authenticated session context handed to the sync handler. */
export interface SyncSessionContext {
  sessionId: string;
  peer: PeerIdentity;
  suite: SuiteSpec;
  keys: SessionKeys;
  remoteAddress: string;
}

export interface SyncHttpRequest {
  method: string;
  pathname: string;
  body: Buffer;
}

export interface SyncHttpResult {
  status: number;
  body: Buffer;
  contentType?: string;
}

export type SyncRequestHandler = (
  ctx: SyncSessionContext, req: SyncHttpRequest,
) => Promise<SyncHttpResult>;

interface Session {
  id: string;
  cookieHash: string;
  csrf: string;
  expiresAt: number;
  suite: SuiteSpec;
  keys: SessionKeys;
  sasPhrase: string;
  sasPin: string;
  authed: boolean;
  sasConfirmed: boolean;
  peer: PeerIdentity;
}

interface TransferFile {
  relPath: string;
  size: number;
  sha256: string;
  chunkSize: number;
  totalChunks: number;
  bitmap: ChunkBitmap;
  frameHashes: Map<number, string>;
  stagePath: string;
  warning?: string;
  finalName?: string;
  done: boolean;
}

interface Transfer {
  id: string;
  sessionId: string;
  files: TransferFile[];
  status: 'active' | 'done' | 'failed' | 'cancelled';
  createdAt: number;
  finishedAt?: number;
  lock: Promise<unknown>;
}

const JSON_LIMIT = 128 * 1024;
// Strict UUID shape. The old loose pattern accepted dash variants of the
// same UUID ('abcd-...' vs 'a-bcd...---') that strip to identical AEAD
// transferId bytes — nonce/key-context aliasing across "different"
// transfers and a text-replay bypass (reproduced).
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UUID_ROUTE = '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})';
const MANIFEST_FILE_INDEX = 254;
const TEXT_FILE_INDEX = 255;
const SHARE_MANIFEST_FILE_INDEX = 253;

export interface ShareInfo {
  shareId: string; name: string; size: number; sha256: string;
  chunkSize: number; totalChunks: number;
}
interface Share extends ShareInfo { filePath: string }
const b64 = (b: Buffer) => b.toString('base64');
const unb64 = (s: unknown): Buffer => {
  if (typeof s !== 'string') throw new HttpError(400, 'BAD_REQUEST', 'expected base64 string');
  return Buffer.from(s, 'base64');
};
export const uuidToBytes = (id: string) => Buffer.from(id.replaceAll('-', ''), 'hex');
export function requestSignature(c2sKey: Buffer, method: string, pathname: string, body: Buffer): string {
  return crypto.createHmac('sha256', c2sKey)
    .update(`${method}\n${pathname}\n`)
    .update(crypto.createHash('sha256').update(body).digest())
    .digest('hex');
}

export class HttpError extends Error {
  status: number; code: string;
  constructor(status: number, code: string, message: string) {
    super(message); this.status = status; this.code = code;
  }
}

export class ByLaneServer {
  #opts: Required<Omit<ByLaneServerOptions,
    'identity' | 'auditSalt' | 'publicHosts' | 'syncHandler'
    | 'autoConfirmSasForPeer' | 'onSasConfirmed'>> & ByLaneServerOptions;
  #http: http.Server | undefined;
  #guard: PairingAuthGuard;
  #audit: AuditChain;
  #identity: DualIdentityKeys;
  #sessions = new Map<string, Session>();
  #transfers = new Map<string, Transfer>();
  #pairing: PairingCredentials | undefined;
  #allowedHosts = new Set<string>();
  #pendingTransfers = new Map<string, number>(); // per session id
  #reservedTransferIds = new Set<string>();
  #pendingHandshakes = 0;
  #handshakeLog = new Map<string, number[]>(); // per-IP timestamps
  #auditSalt: Buffer;
  #stopped = false;
  #chunkSlots = 8;
  #chunkWaiters: (() => void)[] = [];
  #seenTextFrames = new Set<string>();
  #shares = new Map<string, Share>();
  #announcer: Announcer | undefined;
  receivedTexts: string[] = [];
  port = 0;

  constructor(options: ByLaneServerOptions) {
    this.#opts = {
      host: '0.0.0.0', port: 53321, alias: 'ByLane',
      stagingDir: path.join(options.inboxDir, '.bylane-staging'),
      allowNonLan: false, requireSasConfirmation: true,
      blockDisguisedExecutables: false,
      maxFileBytes: 100 * 1024 * 1024 * 1024,
      maxTransferBytes: 100 * 1024 * 1024 * 1024,
      maxSessions: 32,
      sessionTtlMs: 30 * 60_000, announce: false,
      ...options,
    };
    this.#identity = options.identity ?? generateDualIdentity();
    this.#guard = new PairingAuthGuard({ onRotate: (creds) => { this.#pairing = creds; } });
    this.#auditSalt = options.auditSalt ?? crypto.randomBytes(32);
    this.#audit = new AuditChain(
      path.join(this.#opts.stagingDir, 'audit.jsonl'),
      this.#auditSalt,
    );
  }

  get pairing(): PairingCredentials {
    if (!this.#pairing) throw new Error('server not started');
    return this.#pairing;
  }
  get identityPublic(): { edPubRaw: Buffer; mlPubRaw: Buffer } {
    return { edPubRaw: this.#identity.edPubRaw, mlPubRaw: this.#identity.mlPubRaw };
  }
  auditCheckpoint() { return this.#audit.checkpoint(); }

  /**
   * Rotate the pairing PIN/QR ticket (e.g. after expiry during a
   * long-running host session). Existing authenticated sessions are
   * unaffected; new pairings must use the fresh PIN.
   */
  async rotatePairing(): Promise<PairingCredentials> {
    return this.#guard.rotate('manual');
  }

  async #log(event: Parameters<AuditChain['append']>[0], detail: string): Promise<void> {
    try { await this.#audit.append(event, detail); }
    catch (err) { console.error('bylane audit append failed:', err); }
  }

  async start(): Promise<{ host: string; port: number }> {
    await fs.mkdir(this.#opts.inboxDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(this.#opts.stagingDir, { recursive: true, mode: 0o700 });
    if (this.#stopped) {
      // stop() wipes the guard and closes the audit chain; a same-process
      // restart needs fresh ones (new PIN, chain resumed from disk).
      this.#guard = new PairingAuthGuard({ onRotate: (creds) => { this.#pairing = creds; } });
      this.#audit = new AuditChain(
        path.join(this.#opts.stagingDir, 'audit.jsonl'), this.#auditSalt);
      this.#stopped = false;
    }
    await this.#guard.ready();
    await this.#audit.ready();
    await this.#restoreTransfers();
    this.#http = http.createServer((req, res) => {
      this.#handle(req, res).catch((err) => this.#sendError(res, err));
    });
    this.#http.requestTimeout = 120_000;
    this.#http.headersTimeout = 10_000;
    try {
      await new Promise<void>((resolve, reject) => {
        this.#http?.once('error', reject);
        this.#http?.listen(this.#opts.port, this.#opts.host, resolve);
      });
    } catch (err) {
      // Release the audit file registration and pairing secrets so the
      // caller can fix the bind error and retry in the same process.
      this.#audit.close();
      this.#guard.wipe();
      this.#stopped = true;
      this.#http = undefined;
      throw err;
    }
    const addr = this.#http.address();
    this.port = typeof addr === 'object' && addr ? addr.port : this.#opts.port;
    // Accept Host headers for every address a LAN client can legitimately
    // use to reach us — bind address, loopback, and each interface IP —
    // while still refusing foreign names (DNS rebinding).
    const hosts = new Set([this.#opts.host, '127.0.0.1', 'localhost', '[::1]']);
    for (const addrs of Object.values(os.networkInterfaces())) {
      for (const a of addrs ?? []) {
        hosts.add(a.family === 'IPv6' ? `[${a.address}]` : a.address);
      }
    }
    for (const h of hosts) this.#allowedHosts.add(`${h}:${this.port}`.toLowerCase());
    for (const h of this.#opts.publicHosts ?? []) {
      this.#allowedHosts.add(h.toLowerCase());
      if (!h.includes(':')) this.#allowedHosts.add(`${h}:${this.port}`.toLowerCase());
    }
    if (this.#opts.announce) {
      try {
        this.#announcer = await announcePeer({ alias: this.#opts.alias, port: this.port });
      } catch (err) {
        console.error('bylane mDNS announce failed (continuing without discovery):', err);
      }
    }
    return { host: this.#opts.host, port: this.port };
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    await this.#announcer?.close().catch(() => undefined);
    this.#announcer = undefined;
    for (const s of this.#sessions.values()) s.keys.zeroize();
    this.#sessions.clear();
    this.#guard.wipe();
    this.#audit.close();
    await new Promise<void>((resolve) => {
      if (!this.#http) return resolve();
      this.#http.close(() => resolve());
      this.#http.closeAllConnections?.();
    });
  }

  confirmSas(sessionId: string): boolean {
    for (const s of this.#sessions.values()) {
      if (s.id === sessionId && s.authed) {
        const wasConfirmed = s.sasConfirmed;
        s.sasConfirmed = true;
        void this.#log('SAS_CONFIRM', sessionId);
        if (!wasConfirmed) {
          try { this.#opts.onSasConfirmed?.(s.peer, s.id); }
          catch (err) { console.error('bylane onSasConfirmed failed:', err); }
        }
        return true;
      }
    }
    return false;
  }

  pendingSessions(): {
    id: string; sasPhrase: string; sasPin: string; confirmed: boolean; peerId: string;
  }[] {
    return [...this.#sessions.values()].filter((s) => s.authed).map((s) => ({
      id: s.id, sasPhrase: s.sasPhrase, sasPin: s.sasPin,
      confirmed: s.sasConfirmed, peerId: s.peer.peerId,
    }));
  }

  /** Host shares a local file for download by authed+SAS-confirmed peers. */
  async shareFile(filePath: string, chunkSize = 4 * 1024 * 1024): Promise<ShareInfo> {
    if (!Number.isSafeInteger(chunkSize) || chunkSize < 64 * 1024 || chunkSize > 16 * 1024 * 1024) {
      throw new RangeError('chunkSize must be 64 KiB..16 MiB');
    }
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) throw new Error(`not a file: ${filePath}`);
    const hash = crypto.createHash('sha256');
    for await (const data of createReadStream(filePath)) hash.update(data as Buffer);
    const share: Share = {
      shareId: crypto.randomUUID(),
      filePath: path.resolve(filePath),
      name: path.basename(filePath),
      size: stat.size,
      sha256: hash.digest('hex'),
      chunkSize,
      totalChunks: stat.size === 0 ? 0 : Math.ceil(stat.size / chunkSize),
    };
    this.#shares.set(share.shareId, share);
    const { filePath: _fp, ...info } = share;
    return info;
  }

  /** Remove and return received texts (host UI polling without index drift). */
  drainTexts(): string[] { return this.receivedTexts.splice(0); }

  unshare(shareId: string): boolean { return this.#shares.delete(shareId); }
  listShares(): ShareInfo[] {
    return [...this.#shares.values()].map(({ filePath: _fp, ...info }) => info);
  }

  // ---- plumbing -----------------------------------------------------------

  #sendJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
    const data = Buffer.from(JSON.stringify(body));
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': data.length, ...headers });
    res.end(data);
  }

  #sendError(res: http.ServerResponse, err: unknown): void {
    if (res.destroyed) return; // client went away (e.g. aborted handshake)
    if (res.headersSent) { res.end(); return; }
    if (err instanceof HttpError) {
      this.#sendJson(res, err.status, { error: { code: err.code, message: err.message, retryable: err.status >= 500 } });
    } else if (err instanceof Error && err.message.startsWith('RATE_LIMITED:')) {
      const secs = Number(err.message.split(':')[1]);
      this.#sendJson(res, 423, { error: { code: 'LOCKED', message: `Too many failed attempts. Locked for ${secs}s.`, retryable: true, retryAfterMs: secs * 1000 } });
    } else if (err instanceof Error && err.message === 'PAIRING_EXPIRED') {
      this.#sendJson(res, 410, { error: { code: 'PAIRING_EXPIRED', message: 'Pairing code expired. Ask the host for a new code.', retryable: false } });
    } else {
      console.error('bylane internal error:', err);
      this.#sendJson(res, 500, { error: { code: 'INTERNAL', message: 'Internal error', retryable: true } });
    }
  }

  async #readBody(req: http.IncomingMessage, limit: number): Promise<Buffer> {
    const declared = Number(req.headers['content-length'] ?? 0);
    if (Number.isFinite(declared) && declared > limit) {
      throw new HttpError(413, 'TOO_LARGE', 'Request body too large');
    }
    const chunks: Buffer[] = [];
    let total = 0;
    // Event-based read so a client abort rejects promptly instead of leaving
    // the async iterator (and any handshake slot reservation) hanging.
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        req.off('data', onData); req.off('end', onEnd);
        req.off('error', onError); req.off('aborted', onAbort); req.off('close', onClose);
      };
      const onData = (chunk: Buffer) => {
        total += chunk.length;
        if (total > limit) {
          cleanup(); req.resume();
          reject(new HttpError(413, 'TOO_LARGE', 'Request body too large'));
          return;
        }
        chunks.push(chunk);
      };
      const onEnd = () => { cleanup(); resolve(); };
      const onError = (err: Error) => { cleanup(); reject(err); };
      const onAbort = () => { cleanup(); reject(new HttpError(400, 'ABORTED', 'Request aborted')); };
      const onClose = () => {
        if (!req.complete) onAbort();
      };
      req.on('data', onData);
      req.on('end', onEnd);
      req.on('error', onError);
      req.on('aborted', onAbort);
      req.on('close', onClose);
    });
    return Buffer.concat(chunks);
  }

  #parseJson(body: Buffer): Record<string, unknown> {
    try { return JSON.parse(body.toString('utf8')) as Record<string, unknown>; }
    catch { throw new HttpError(400, 'BAD_JSON', 'Request body is not valid JSON'); }
  }

  #pruneSessions(): void {
    const now = Date.now();
    for (const [k, s] of this.#sessions) {
      if (now > s.expiresAt) { s.keys.zeroize(); this.#sessions.delete(k); }
    }
    // Terminal transfers are kept briefly for status queries, then
    // dropped so a long-lived server does not accumulate them forever.
    for (const [id, t] of this.#transfers) {
      if (t.status !== 'active' && t.finishedAt !== undefined
        && now - t.finishedAt > 60 * 60_000) {
        this.#transfers.delete(id);
      }
    }
    for (const [ip, stamps] of this.#handshakeLog) {
      const fresh = stamps.filter((ts) => now - ts < 60_000);
      if (fresh.length) this.#handshakeLog.set(ip, fresh);
      else this.#handshakeLog.delete(ip);
    }
  }

  #sessionFor(req: http.IncomingMessage): Session | undefined {
    const cookie = /(?:^|;\s*)bl_session=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
    if (!cookie) return undefined;
    const key = crypto.createHash('sha256').update(cookie).digest('hex');
    const session = this.#sessions.get(key);
    if (!session) return undefined;
    if (Date.now() > session.expiresAt) {
      session.keys.zeroize();
      this.#sessions.delete(key);
      return undefined;
    }
    return session;
  }

  #requireSession(req: http.IncomingMessage): Session {
    const session = this.#sessionFor(req);
    if (!session) throw new HttpError(401, 'UNAUTHORIZED', 'Session expired or missing');
    return session;
  }

  /** Authenticated + SAS-confirmed + request signed under the session key. */
  #requireAuthed(
    req: http.IncomingMessage, pathname: string, body: Buffer,
    options: { sas?: boolean } = {},
  ): Session {
    const session = this.#requireSession(req);
    if (!session.authed) throw new HttpError(401, 'PAIRING_REQUIRED', 'Prove the PIN/ticket inside the channel first');
    const sig = String(req.headers['x-bylane-auth'] ?? '');
    const expected = requestSignature(session.keys.c2sKey, req.method ?? '', pathname, body);
    const a = Buffer.from(sig); const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      throw new HttpError(401, 'BAD_SIGNATURE', 'Request signature did not verify');
    }
    if (options.sas !== false && this.#opts.requireSasConfirmation && !session.sasConfirmed) {
      throw new HttpError(403, 'SAS_UNCONFIRMED', 'Host has not confirmed the pairing code yet');
    }
    return session;
  }

  async #withTransferLock<T>(transfer: Transfer, fn: () => Promise<T>): Promise<T> {
    const run = transfer.lock.then(fn, fn);
    transfer.lock = run.catch(() => undefined);
    return run;
  }

  async #acquireChunkSlot(): Promise<void> {
    if (this.#chunkSlots > 0) { this.#chunkSlots--; return; }
    if (this.#chunkWaiters.length >= 64) {
      throw new HttpError(429, 'TOO_MANY_UPLOADS', 'Too many concurrent chunk uploads');
    }
    await new Promise<void>((resolve) => this.#chunkWaiters.push(resolve));
  }
  #releaseChunkSlot(): void {
    const next = this.#chunkWaiters.shift();
    if (next) next(); else this.#chunkSlots++;
  }

  async #handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://bylane.local');
    const route = `${req.method} ${url.pathname}`;
    const session = this.#sessionFor(req);
    const bootstrap = url.pathname === '/api/v1/handshake' || url.pathname === '/api/v1/auth/prove';
    const guard = checkRequestGuard(req, {
      allowedHosts: this.#allowedHosts,
      allowNonLan: this.#opts.allowNonLan,
      strictHttps: false,
    }, session?.csrf ?? '', { csrfExempt: bootstrap || !session });
    if (!guard.ok) throw new HttpError(guard.code, guard.reason, guard.reason);
    applySecurityHeaders(res, crypto.randomBytes(16).toString('base64'), false);

    if (route === 'GET /api/v1/health') {
      return this.#sendJson(res, 200, { ok: true, version: '0.2.0', protoVersion: 3, alias: this.#opts.alias });
    }
    if (route === 'GET /api/v1/capabilities') {
      return this.#sendJson(res, 200, {
        alias: this.#opts.alias, protoVersion: 3,
        suites: [1, 2], pqc: 'X-Wing ML-KEM-768+X25519', signatures: 'ML-DSA-65+Ed25519',
        maxChunkBytes: 16 * 1024 * 1024, requiresPin: true, authInsideE2ee: true,
        projectSync: this.#opts.syncHandler ? 1 : 0,
        identity: { ed: b64(this.#identity.edPubRaw), ml: b64(this.#identity.mlPubRaw) },
      });
    }
    if (route === 'POST /api/v1/handshake') return this.#handshake(req, res);
    if (route === 'POST /api/v1/auth/prove') return this.#prove(req, res);
    if (route === 'POST /api/v1/auth/logout') {
      const body = await this.#readBody(req, JSON_LIMIT);
      // Logout needs auth + signature, not SAS: a peer whose SAS was
      // rejected must still be able to tear its session down.
      const s = this.#requireAuthed(req, url.pathname, body, { sas: false });
      s.keys.zeroize();
      this.#sessions.delete(s.cookieHash);
      await this.#log('LOGOUT', s.id);
      return this.#sendJson(res, 200, { ok: true });
    }
    if (route === 'POST /api/v1/transfers') return this.#createTransfer(req, res, url.pathname);
    const shareMatch = new RegExp(`^/api/v1/shares/${UUID_ROUTE}(?:/chunks/(\\d+))?$`).exec(url.pathname);
    if (req.method === 'GET' && shareMatch && shareMatch[2] === undefined) {
      return this.#shareManifest(req, res, url.pathname, shareMatch[1] as string);
    }
    if (req.method === 'GET' && shareMatch && shareMatch[2] !== undefined) {
      return this.#shareChunk(req, res, url.pathname, shareMatch[1] as string, Number(shareMatch[2]));
    }
    if (route === 'POST /api/v1/text') return this.#receiveText(req, res, url.pathname);

    const chunkMatch = new RegExp(`^/api/v1/transfers/${UUID_ROUTE}/files/(\\d+)/chunks/(\\d+)$`).exec(url.pathname);
    if (req.method === 'PUT' && chunkMatch) {
      return this.#putChunk(req, res, url.pathname, chunkMatch[1] as string, Number(chunkMatch[2]), Number(chunkMatch[3]));
    }
    const resumeMatch = new RegExp(`^/api/v1/transfers/${UUID_ROUTE}/resume$`).exec(url.pathname);
    if (req.method === 'POST' && resumeMatch) {
      return this.#resumeTransfer(req, res, url.pathname, resumeMatch[1] as string);
    }
    const transferMatch = new RegExp(`^/api/v1/transfers/${UUID_ROUTE}(/complete)?$`).exec(url.pathname);
    if (transferMatch && req.method === 'GET' && !transferMatch[2]) {
      return this.#transferStatus(req, res, url.pathname, transferMatch[1] as string);
    }
    if (transferMatch && req.method === 'POST' && transferMatch[2]) {
      return this.#completeTransfer(req, res, url.pathname, transferMatch[1] as string);
    }
    if (transferMatch && req.method === 'DELETE' && !transferMatch[2]) {
      return this.#cancelTransfer(req, res, url.pathname, transferMatch[1] as string);
    }
    if (url.pathname.startsWith('/api/v1/sync/')) {
      return this.#syncDispatch(req, res, url.pathname);
    }
    throw new HttpError(404, 'NOT_FOUND', 'No such route');
  }

  /**
   * Project-sync routes. Identical gates to transfers: an authenticated
   * (PIN-proven), SAS-confirmed session and a valid request signature are
   * required before the sync handler sees anything. The session check
   * runs before the (potentially large) body read so unauthenticated
   * peers cannot make the host buffer megabytes.
   */
  async #syncDispatch(
    req: http.IncomingMessage, res: http.ServerResponse, pathname: string,
  ): Promise<void> {
    const handler = this.#opts.syncHandler;
    if (!handler) throw new HttpError(404, 'NOT_FOUND', 'Project sync not enabled on this host');
    const session0 = this.#requireSession(req);
    if (!session0.authed) {
      throw new HttpError(401, 'PAIRING_REQUIRED', 'Prove the PIN/ticket inside the channel first');
    }
    const isBlob = pathname.startsWith('/api/v1/sync/blob/');
    const limit = isBlob ? 16 * 1024 * 1024 + 1024 : 32 * 1024 * 1024;
    const body = req.method === 'GET' || req.method === 'DELETE'
      ? Buffer.alloc(0)
      : await this.#readBody(req, limit);
    const session = this.#requireAuthed(req, pathname, body);
    const result = await handler({
      sessionId: session.id,
      peer: session.peer,
      suite: session.suite,
      keys: session.keys,
      remoteAddress: req.socket.remoteAddress ?? 'unknown',
    }, { method: req.method ?? '', pathname, body });
    res.writeHead(result.status, {
      'content-type': result.contentType ?? 'application/json',
      'content-length': result.body.length,
    });
    res.end(result.body);
  }

  // ---- handshake + in-channel pairing proof -------------------------------

  async #handshake(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    this.#pruneSessions();
    // Handshakes are unauthenticated and expensive (ML-DSA verify + sign,
    // X-Wing encapsulate, audit fsync): bound them per source address.
    const ip = req.socket.remoteAddress ?? 'unknown';
    const now = Date.now();
    const stamps = (this.#handshakeLog.get(ip) ?? []).filter((ts) => now - ts < 60_000);
    if (stamps.length >= 60) {
      throw new HttpError(429, 'TOO_MANY_HANDSHAKES', 'Too many handshakes; try again shortly');
    }
    stamps.push(now);
    this.#handshakeLog.set(ip, stamps);
    const existing = this.#sessionFor(req);
    if (existing) {
      const active = [...this.#transfers.values()]
        .some((t) => t.sessionId === existing.id && t.status === 'active');
      if (active) throw new HttpError(409, 'TRANSFER_ACTIVE', 'Finish or cancel active transfers before re-handshaking');
    }
    // Reserve the session slot synchronously: checking size before the
    // body-read await let parallel handshakes all pass the cap.
    const needsSlot = !existing;
    if (needsSlot && this.#sessions.size + this.#pendingHandshakes >= this.#opts.maxSessions) {
      // Drain the unread body so the 429 is not clobbered by a socket reset.
      req.resume();
      throw new HttpError(429, 'TOO_MANY_SESSIONS', 'Too many sessions; try again shortly');
    }
    if (needsSlot) this.#pendingHandshakes++;
    try {
      return await this.#handshakeInner(req, res, existing);
    } finally {
      if (needsSlot) this.#pendingHandshakes--;
    }
  }

  async #handshakeInner(
    req: http.IncomingMessage, res: http.ServerResponse, existing: Session | undefined,
  ): Promise<void> {
    const body = this.#parseJson(await this.#readBody(req, JSON_LIMIT));
    let suite: SuiteSpec;
    try { suite = suiteById(Number(body.suiteId)); }
    catch { throw new HttpError(400, 'BAD_SUITE', 'Unsupported suiteId'); }
    const initiatorPk = unb64(body.initiatorPk);
    const clientEd = unb64(body.identityEd);
    const clientMl = unb64(body.identityMl);
    const sig = { edSig: unb64(body.sigEd), mlSig: unb64(body.sigMl) };
    const initPayload = Buffer.concat([Buffer.from([suite.id]), initiatorPk, clientEd, clientMl]);
    if (!verifyDual(clientEd, clientMl, 'handshake-init', initPayload, sig)) {
      throw new HttpError(401, 'BAD_SIGNATURE', 'Client identity signature did not verify');
    }
    const responder = generateXWingKeyPair();
    let ct: Buffer; let sharedSecret: Buffer;
    try {
      ({ ct, sharedSecret } = xwingEncapsulate(initiatorPk));
    } catch {
      responder.skSeed.fill(0);
      throw new HttpError(400, 'BAD_HANDSHAKE', 'Invalid initiator public key');
    }
    const clientIdentity = Buffer.concat([clientEd, clientMl]);
    const serverIdentity = Buffer.concat([this.#identity.edPubRaw, this.#identity.mlPubRaw]);
    const th = transcriptHash({
      suiteId: suite.id, initiatorPk, responderPk: responder.pk, ct,
      initiatorIdentity: clientIdentity, responderIdentity: serverIdentity,
    });
    const keys = deriveSessionKeys(sharedSecret, th);
    sharedSecret.fill(0);
    responder.skSeed.fill(0);
    const cookie = crypto.randomBytes(32).toString('base64url');
    const cookieHash = crypto.createHash('sha256').update(cookie).digest('hex');
    const session: Session = {
      id: crypto.randomUUID(), cookieHash,
      csrf: crypto.randomBytes(32).toString('base64url'),
      // Unauthenticated handshake sessions are short-lived; proving the
      // PIN extends to the full session TTL.
      expiresAt: Date.now() + 5 * 60_000,
      suite, keys, sasPhrase: keys.sasPhrase, sasPin: keys.sasPin,
      authed: false,
      sasConfirmed: !this.#opts.requireSasConfirmation,
      // Identity keys were dual-signature-verified above and are bound
      // into the transcript hash, so this fingerprint cannot be spoofed
      // by a MITM without breaking the SAS comparison.
      peer: {
        peerId: peerIdFor(clientEd, clientMl),
        edPubRaw: Buffer.from(clientEd),
        mlPubRaw: Buffer.from(clientMl),
      },
    };
    // Only now retire the previous session: a failed re-handshake must
    // not destroy a working authenticated session.
    if (existing && this.#sessions.get(existing.cookieHash) === existing) {
      existing.keys.zeroize();
      this.#sessions.delete(existing.cookieHash);
    }
    this.#sessions.set(cookieHash, session);
    await this.#log('HANDSHAKE', req.socket.remoteAddress ?? 'unknown');
    const respSig = signDual(this.#identity, 'handshake-resp', th);
    this.#sendJson(res, 200, {
      suiteId: suite.id,
      responderPk: b64(responder.pk), ct: b64(ct),
      identityEd: b64(this.#identity.edPubRaw), identityMl: b64(this.#identity.mlPubRaw),
      sigEd: b64(respSig.edSig), sigMl: b64(respSig.mlSig),
      sasPin: keys.sasPin, sasPhrase: keys.sasPhrase,
      sessionId: session.id, csrfToken: session.csrf,
    }, { 'set-cookie': `bl_session=${cookie}; HttpOnly; SameSite=Strict; Path=/` });
  }

  async #prove(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const session = this.#requireSession(req);
    if (session.authed) throw new HttpError(409, 'ALREADY_AUTHED', 'Session is already authenticated');
    const body = this.#parseJson(await this.#readBody(req, JSON_LIMIT));
    if (body.kind !== 'pin' && body.kind !== 'ticket') {
      throw new HttpError(400, 'BAD_REQUEST', "kind must be 'pin' or 'ticket'");
    }
    const kind = body.kind;
    const proof = unb64(body.proof);
    const ip = req.socket.remoteAddress ?? 'unknown';
    const ok = await this.#guard.verifyProof(ip, kind, proof, session.keys.c2sKey);
    if (!ok) {
      await this.#log('PAIR_FAIL', ip);
      throw new HttpError(401, 'AUTH_FAILED', kind === 'pin' ? 'Incorrect PIN' : 'Invalid ticket');
    }
    session.authed = true;
    session.expiresAt = Date.now() + this.#opts.sessionTtlMs;
    await this.#log('PAIR_OK', ip);
    // Trust list: a previously paired identity may skip the manual SAS
    // comparison when the host opted in (--trust). PIN proof above is
    // still mandatory, and an unknown identity still waits for the host.
    if (!session.sasConfirmed && this.#opts.autoConfirmSasForPeer) {
      let trusted = false;
      try { trusted = await this.#opts.autoConfirmSasForPeer(session.peer); }
      catch (err) { console.error('bylane autoConfirmSasForPeer failed:', err); }
      if (trusted) {
        session.sasConfirmed = true;
        await this.#log('SAS_CONFIRM', `${session.id} (trusted peer ${session.peer.peerId.slice(0, 12)})`);
        try { this.#opts.onSasConfirmed?.(session.peer, session.id); }
        catch (err) { console.error('bylane onSasConfirmed failed:', err); }
      }
    }
    this.#sendJson(res, 200, {
      ok: true, sessionId: session.id, expiresAt: session.expiresAt,
      sasConfirmed: session.sasConfirmed,
    });
  }

  // ---- transfers ----------------------------------------------------------

  /** Persist manifest+bitmap+frame hashes so a restart can resume. */
  async #persistTransfer(transfer: Transfer): Promise<void> {
    const dir = path.join(this.#opts.stagingDir, transfer.id);
    const state = {
      version: 1, id: transfer.id, status: transfer.status,
      createdAt: transfer.createdAt,
      files: transfer.files.map((f) => ({
        relPath: f.relPath, size: f.size, sha256: f.sha256,
        chunkSize: f.chunkSize, totalChunks: f.totalChunks,
        bitmap: Buffer.from(f.bitmap.bytes).toString('base64'),
        frameHashes: [...f.frameHashes.entries()],
        warning: f.warning, finalName: f.finalName, done: f.done,
      })),
    };
    const tmp = path.join(dir, 'transfer.json.tmp');
    await fs.writeFile(tmp, JSON.stringify(state), { mode: 0o600 });
    await fs.rename(tmp, path.join(dir, 'transfer.json'));
  }

  /** Reload active transfers from staging after a restart. Restored
   *  transfers are unclaimed (sessionId '') until an authed+SAS session
   *  POSTs /resume — the old session keys are gone with the process. */
  async #restoreTransfers(): Promise<void> {
    let entries: string[] = [];
    try { entries = await fs.readdir(this.#opts.stagingDir); } catch { return; }
    for (const id of entries) {
      if (!UUID_RE.test(id) || this.#transfers.has(id)) continue;
      if (this.#transfers.size >= 64) break; // bound restored state
      try {
        const raw = await fs.readFile(
          path.join(this.#opts.stagingDir, id, 'transfer.json'), 'utf8');
        const state = JSON.parse(raw) as Record<string, unknown>;
        if (state.status !== 'active' || !Array.isArray(state.files)
          || state.files.length === 0 || state.files.length > 100) continue;
        const files: TransferFile[] = [];
        let valid = true;
        for (let i = 0; i < state.files.length; i++) {
          const f = state.files[i] as Record<string, unknown> | null;
          // Validate restored state with the same rules as a fresh
          // manifest: a corrupt/crafted transfer.json must not drive
          // huge bitmap allocations or inconsistent chunk math.
          if (!f || typeof f !== 'object' || Array.isArray(f)) { valid = false; break; }
          const size = Number(f.size);
          const chunkSize = Number(f.chunkSize);
          const totalChunks = Number(f.totalChunks);
          const relPath = typeof f.relPath === 'string' ? f.relPath : '';
          const sha256 = typeof f.sha256 === 'string' ? f.sha256 : '';
          if (!relPath || relPath.length > 4096 || !/^[0-9a-f]{64}$/.test(sha256)
            || !Number.isSafeInteger(size) || size < 0 || size > this.#opts.maxFileBytes
            || !Number.isSafeInteger(chunkSize)
            || chunkSize < 64 * 1024 || chunkSize > 16 * 1024 * 1024
            || totalChunks !== (size === 0 ? 0 : Math.ceil(size / chunkSize))) {
            valid = false; break;
          }
          const bitmapBytes = Buffer.from(String(f.bitmap ?? ''), 'base64');
          const bitmap = createChunkBitmap(totalChunks);
          if (bitmapBytes.length !== bitmap.bytes.length) { valid = false; break; }
          bitmap.bytes.set(bitmapBytes);
          if (!Array.isArray(f.frameHashes)
            || f.frameHashes.some((e) => !Array.isArray(e) || e.length !== 2
              || !Number.isSafeInteger(e[0]) || (e[0] as number) < 0
              || (e[0] as number) >= Math.max(totalChunks, 1)
              || typeof e[1] !== 'string' || !/^[0-9a-f]{64}$/.test(e[1] as string))) {
            valid = false; break;
          }
          const stagePath = path.join(this.#opts.stagingDir, id, `${i}.part`);
          if (!f.done) {
            const stat = await fs.stat(stagePath).catch(() => undefined);
            if (!stat || stat.size !== size) { valid = false; break; }
          }
          files.push({
            relPath, size, sha256, chunkSize,
            totalChunks, bitmap,
            frameHashes: new Map(f.frameHashes as [number, string][]),
            stagePath,
            warning: typeof f.warning === 'string' ? f.warning : undefined,
            finalName: typeof f.finalName === 'string' ? f.finalName : undefined,
            done: Boolean(f.done),
          });
        }
        if (!valid || files.length === 0) continue;
        this.#transfers.set(id, {
          id, sessionId: '', files, status: 'active',
          createdAt: Number(state.createdAt ?? Date.now()),
          lock: Promise.resolve(),
        });
      } catch (err) {
        console.error(`bylane: could not restore transfer ${id}:`, err);
      }
    }
  }

  async #resumeTransfer(
    req: http.IncomingMessage, res: http.ServerResponse, pathname: string, id: string,
  ): Promise<void> {
    const raw = await this.#readBody(req, JSON_LIMIT);
    const session = this.#requireAuthed(req, pathname, raw);
    const transfer = this.#transfers.get(id);
    if (!transfer) throw new HttpError(404, 'NOT_FOUND', 'No such transfer');
    const ownerAlive = transfer.sessionId !== ''
      && [...this.#sessions.values()].some((s) => s.id === transfer.sessionId);
    if (transfer.sessionId !== session.id && ownerAlive) {
      throw new HttpError(409, 'TRANSFER_OWNED', 'Transfer belongs to a live session');
    }
    if (transfer.status !== 'active') {
      throw new HttpError(409, 'TRANSFER_CLOSED', 'Transfer is not active');
    }
    transfer.sessionId = session.id;
    await this.#log('TRANSFER_RESUME', id);
    this.#sendJson(res, 200, this.#statusBody(transfer));
  }

  async #createTransfer(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): Promise<void> {
    // Reserve a slot synchronously, before any await, so parallel
    // manifests cannot race past the concurrency cap. The pending count
    // is per session: a global counter let one (even unauthenticated)
    // session block transfer creation for everyone else.
    const session = this.#requireSession(req);
    if (!session.authed) {
      throw new HttpError(401, 'PAIRING_REQUIRED', 'Prove the PIN/ticket inside the channel first');
    }
    const active = [...this.#transfers.values()]
      .filter((t) => t.sessionId === session.id && t.status === 'active').length;
    const pending = this.#pendingTransfers.get(session.id) ?? 0;
    let reservedId: string | undefined;
    if (active + pending >= 3) {
      throw new HttpError(429, 'TOO_MANY_TRANSFERS', 'Finish or cancel a transfer first');
    }
    this.#pendingTransfers.set(session.id, pending + 1);
    try {
      const raw = await this.#readBody(req, JSON_LIMIT);
      const authed = this.#requireAuthed(req, pathname, raw);
      const body = this.#parseJson(raw);
      const transferId = String(body.transferId ?? '');
      if (!UUID_RE.test(transferId)) throw new HttpError(400, 'BAD_REQUEST', 'transferId must be a UUID');
      // Reserve synchronously: two parallel creates with the same id
      // both passed the has() check and wrote into one staging dir.
      if (this.#transfers.has(transferId) || this.#reservedTransferIds.has(transferId)) {
        throw new HttpError(409, 'TRANSFER_EXISTS', 'transferId already used');
      }
      this.#reservedTransferIds.add(transferId);
      reservedId = transferId;
      let manifest: Record<string, unknown>;
      try {
        const plain = decryptChunk(authed.keys.c2sKey, {
          suite: authed.suite, direction: 'C2S', transferId: uuidToBytes(transferId),
          epoch: 0, chunkIndex: 0n, totalChunks: 1n, flags: FLAG_FINAL,
          fileIndex: MANIFEST_FILE_INDEX,
        }, unb64(body.frame));
        manifest = JSON.parse(plain.toString('utf8')) as Record<string, unknown>;
      } catch { throw new HttpError(400, 'BAD_MANIFEST', 'Sealed manifest did not open'); }
      const filesIn = manifest.files;
      if (!Array.isArray(filesIn) || filesIn.length === 0 || filesIn.length > 100) {
        throw new HttpError(400, 'BAD_MANIFEST', 'files must be an array of 1..100 entries');
      }
      const seenPaths: string[] = [];
      let declaredBytes = 0;
      const files: TransferFile[] = [];
      const stageDir = path.join(this.#opts.stagingDir, transferId);
      try {
        for (let i = 0; i < filesIn.length; i++) {
          const f = filesIn[i] as Record<string, unknown> | null;
          if (!f || typeof f !== 'object' || Array.isArray(f)) {
            throw new HttpError(400, 'BAD_MANIFEST', 'each file entry must be an object');
          }
          const relPath = String(f.relPath ?? '');
          const size = Number(f.size);
          const sha256 = String(f.sha256 ?? '');
          const chunkSize = Number(f.chunkSize ?? 4 * 1024 * 1024);
          if (!Number.isSafeInteger(size) || size < 0 || size > this.#opts.maxFileBytes) {
            throw new HttpError(400, 'BAD_MANIFEST', `invalid size for ${relPath}`);
          }
          declaredBytes += size;
          if (declaredBytes > this.#opts.maxTransferBytes) {
            throw new HttpError(413, 'TOO_LARGE', 'Transfer exceeds the size limit');
          }
          if (!/^[0-9a-f]{64}$/.test(sha256)) throw new HttpError(400, 'BAD_MANIFEST', 'sha256 must be 64 hex chars');
          if (!Number.isSafeInteger(chunkSize) || chunkSize < 64 * 1024 || chunkSize > 16 * 1024 * 1024) {
            throw new HttpError(400, 'BAD_MANIFEST', 'chunkSize must be 64 KiB..16 MiB');
          }
          let dest: string;
          try { dest = await resolveSafeDestination(this.#opts.inboxDir, relPath); }
          catch (err) {
            throw new HttpError(400, 'PATH_TRAVERSAL_REJECTED',
              err instanceof Error ? err.message : 'unsafe path');
          }
          // Overlap is judged on the sanitized destination (case-folded),
          // not the raw manifest path: 'a<b.txt' and 'a>b.txt' both land
          // on 'a_b.txt', and 'A.txt'/'a.txt' collide on case-insensitive
          // filesystems.
          const norm = dest.split(path.sep).join('/').toLowerCase();
          for (const seen of seenPaths) {
            if (norm === seen || norm.startsWith(`${seen}/`) || seen.startsWith(`${norm}/`)) {
              throw new HttpError(400, 'BAD_MANIFEST', `overlapping paths: ${seen} / ${norm}`);
            }
          }
          seenPaths.push(norm);
          const totalChunks = size === 0 ? 0 : Math.ceil(size / chunkSize);
          await fs.mkdir(stageDir, { recursive: true, mode: 0o700 });
          const stagePath = path.join(stageDir, `${i}.part`);
          const handle = await fs.open(stagePath, 'w', 0o600);
          try { if (size > 0) await handle.truncate(size); } finally { await handle.close(); }
          files.push({
            relPath, size, sha256, chunkSize, totalChunks,
            bitmap: createChunkBitmap(totalChunks),
            frameHashes: new Map(), stagePath, done: false,
          });
        }
      } catch (err) {
        await fs.rm(stageDir, { recursive: true, force: true });
        throw err;
      }
      const transfer: Transfer = {
        id: transferId, sessionId: authed.id, files,
        status: 'active', createdAt: Date.now(), lock: Promise.resolve(),
      };
      this.#transfers.set(transferId, transfer);
      await this.#persistTransfer(transfer);
      this.#sendJson(res, 201, { transferId, status: 'active' });
    } finally {
      const left = (this.#pendingTransfers.get(session.id) ?? 1) - 1;
      if (left > 0) this.#pendingTransfers.set(session.id, left);
      else this.#pendingTransfers.delete(session.id);
      if (reservedId) this.#reservedTransferIds.delete(reservedId);
    }
  }

  #transferFor(session: Session, id: string): Transfer {
    const transfer = this.#transfers.get(id);
    if (!transfer || transfer.sessionId !== session.id) {
      throw new HttpError(404, 'NOT_FOUND', 'No such transfer');
    }
    return transfer;
  }

  async #putChunk(
    req: http.IncomingMessage, res: http.ServerResponse, pathname: string,
    transferId: string, fileIdx: number, chunkIdx: number,
  ): Promise<void> {
    // Validate session/transfer/file before taking a chunk slot: slots
    // held during the body read are a scarce resource, and unauthenticated
    // slow uploads previously occupied all of them.
    const session0 = this.#requireSession(req);
    if (!session0.authed) {
      throw new HttpError(401, 'PAIRING_REQUIRED', 'Prove the PIN/ticket inside the channel first');
    }
    const transfer0 = this.#transferFor(session0, transferId);
    const file0 = transfer0.files[fileIdx];
    if (!file0) throw new HttpError(404, 'NOT_FOUND', 'No such file in transfer');
    await this.#acquireChunkSlot();
    try {
      const session = this.#requireSession(req);
      const transfer = this.#transferFor(session, transferId);
      const file = transfer.files[fileIdx];
      if (!file) throw new HttpError(404, 'NOT_FOUND', 'No such file in transfer');
      const frame = await this.#readBody(req, file.chunkSize + 1024);
      const authed = this.#requireAuthed(req, pathname, frame);
      const result = await this.#withTransferLock(transfer, async () => {
        if (transfer.status !== 'active') throw new HttpError(409, 'TRANSFER_CLOSED', 'Transfer is not active');
        if (file.done) throw new HttpError(409, 'FILE_DONE', 'File already committed');
        if (!Number.isSafeInteger(chunkIdx) || chunkIdx < 0 || chunkIdx >= file.totalChunks) {
          throw new HttpError(400, 'BAD_CHUNK', 'chunk index out of range');
        }
        const frameHash = crypto.createHash('sha256').update(frame).digest('hex');
        if (isChunkDone(file.bitmap, chunkIdx)) {
          if (file.frameHashes.get(chunkIdx) === frameHash) {
            return { verified: true, duplicate: true, chunksDone: countChunksDone(file.bitmap) };
          }
          throw new HttpError(409, 'CHUNK_CONFLICT', 'Chunk already received with different content');
        }
        const expectedLen = Math.min(file.chunkSize, file.size - chunkIdx * file.chunkSize);
        let plaintext: Buffer;
        try {
          plaintext = decryptChunk(authed.keys.c2sKey, {
            suite: authed.suite, direction: 'C2S', transferId: uuidToBytes(transferId),
            epoch: 0, chunkIndex: BigInt(chunkIdx), totalChunks: BigInt(file.totalChunks),
            flags: chunkIdx === file.totalChunks - 1 ? FLAG_FINAL : 0,
            fileIndex: fileIdx,
          }, frame);
        } catch {
          throw new HttpError(409, 'CHUNK_HASH_MISMATCH', `Chunk ${chunkIdx} failed AEAD verification; retry required`);
        }
        if (plaintext.length !== expectedLen) {
          throw new HttpError(400, 'BAD_CHUNK', `chunk plaintext ${plaintext.length} != expected ${expectedLen}`);
        }
        if (chunkIdx === 0 && detectDisguisedExecutable(file.relPath, plaintext.subarray(0, 512))) {
          file.warning = 'Disguised File Warning';
          await this.#log('SPOOF_BLOCKED', file.relPath);
        }
        const handle = await fs.open(file.stagePath, 'r+');
        try { await handle.write(plaintext, 0, plaintext.length, chunkIdx * file.chunkSize); }
        finally { await handle.close(); }
        markChunkDone(file.bitmap, chunkIdx);
        file.frameHashes.set(chunkIdx, frameHash);
        await this.#persistTransfer(transfer);
        return {
          verified: true, duplicate: false,
          chunksDone: countChunksDone(file.bitmap), totalChunks: file.totalChunks,
          ...(file.warning ? { warning: file.warning } : {}),
        };
      });
      this.#sendJson(res, 200, result);
    } finally { this.#releaseChunkSlot(); }
  }

  #statusBody(transfer: Transfer): Record<string, unknown> {
    return {
      transferId: transfer.id, status: transfer.status,
      files: transfer.files.map((f) => ({
        size: f.size, chunkSize: f.chunkSize, totalChunks: f.totalChunks,
        bitmap: Buffer.from(f.bitmap.bytes).toString('base64'),
        chunksDone: countChunksDone(f.bitmap), done: f.done,
        ...(f.warning ? { warning: f.warning } : {}),
        ...(f.finalName ? { finalName: f.finalName } : {}),
      })),
    };
  }

  async #transferStatus(req: http.IncomingMessage, res: http.ServerResponse, pathname: string, id: string): Promise<void> {
    const session = this.#requireAuthed(req, pathname, Buffer.alloc(0));
    this.#sendJson(res, 200, this.#statusBody(this.#transferFor(session, id)));
  }

  async #completeTransfer(req: http.IncomingMessage, res: http.ServerResponse, pathname: string, id: string): Promise<void> {
    const raw = await this.#readBody(req, JSON_LIMIT);
    const session = this.#requireAuthed(req, pathname, raw);
    const transfer = this.#transferFor(session, id);
    const result = await this.#withTransferLock(transfer, async () => {
      if (transfer.status === 'done') return this.#statusBody(transfer);
      if (transfer.status !== 'active') throw new HttpError(409, 'TRANSFER_CLOSED', 'Transfer is not active');
      for (const file of transfer.files) {
        if (file.done) continue;
        if (countChunksDone(file.bitmap) !== file.totalChunks) {
          throw new HttpError(409, 'INCOMPLETE', 'A file is missing chunks');
        }
        if (file.warning && this.#opts.blockDisguisedExecutables) {
          throw new HttpError(403, 'DISGUISED_FILE', 'A file looks like a disguised executable');
        }
        const hash = crypto.createHash('sha256');
        for await (const data of createReadStream(file.stagePath)) hash.update(data as Buffer);
        if (hash.digest('hex') !== file.sha256) {
          transfer.status = 'failed';
          transfer.finishedAt = Date.now();
          await this.#log('TRANSFER_FAIL', file.relPath);
          throw new HttpError(409, 'INTEGRITY_FAILED', 'Verification failed (SHA-256 mismatch). Nothing was saved to your Inbox.');
        }
      }
      // Commit is resumable: files already committed are skipped on retry.
      for (const file of transfer.files) {
        if (file.done) continue;
        let dest = await resolveSafeDestination(this.#opts.inboxDir, file.relPath);
        for (let n = 0; ; n++) {
          try { await commitStagedFile(file.stagePath, dest); break; }
          catch (err) {
            if (!(err instanceof Error) || err.message !== 'DESTINATION_EXISTS' || n > 99) throw err;
            const ext = path.extname(dest);
            const stem = dest.slice(0, dest.length - ext.length).replace(/ \(\d+\)$/, '');
            dest = `${stem} (${n + 1})${ext}`;
          }
        }
        file.done = true;
        file.finalName = path.basename(dest);
        await this.#persistTransfer(transfer).catch(() => undefined);
        await this.#log('TRANSFER_DONE', file.relPath);
      }
      transfer.status = 'done';
      transfer.finishedAt = Date.now();
      await fs.rm(path.join(this.#opts.stagingDir, id), { recursive: true, force: true });
      return this.#statusBody(transfer);
    });
    this.#sendJson(res, 200, result);
  }

  async #cancelTransfer(req: http.IncomingMessage, res: http.ServerResponse, pathname: string, id: string): Promise<void> {
    const session = this.#requireAuthed(req, pathname, Buffer.alloc(0));
    const transfer = this.#transferFor(session, id);
    await this.#withTransferLock(transfer, async () => {
      transfer.status = 'cancelled';
      transfer.finishedAt = Date.now();
      await fs.rm(path.join(this.#opts.stagingDir, id), { recursive: true, force: true });
    });
    await this.#log('TRANSFER_CANCEL', id);
    this.#sendJson(res, 200, { ok: true, status: 'cancelled' });
  }

  #shareFor(id: string): Share {
    const share = this.#shares.get(id);
    if (!share) throw new HttpError(404, 'NOT_FOUND', 'No such share');
    return share;
  }

  async #shareManifest(
    req: http.IncomingMessage, res: http.ServerResponse, pathname: string, id: string,
  ): Promise<void> {
    const session = this.#requireAuthed(req, pathname, Buffer.alloc(0));
    const share = this.#shareFor(id);
    await this.#log('SHARE_DOWNLOAD', share.name);
    const frame = encryptChunk(session.keys.s2cKey, {
      suite: session.suite, direction: 'S2C', transferId: uuidToBytes(id),
      epoch: 0, chunkIndex: 0n, totalChunks: 1n, flags: FLAG_FINAL,
      fileIndex: SHARE_MANIFEST_FILE_INDEX,
    }, Buffer.from(JSON.stringify({
      name: share.name, size: share.size, sha256: share.sha256,
      chunkSize: share.chunkSize, totalChunks: share.totalChunks,
    })));
    this.#sendJson(res, 200, { shareId: id, frame: b64(frame) });
  }

  async #shareChunk(
    req: http.IncomingMessage, res: http.ServerResponse, pathname: string,
    id: string, chunkIdx: number,
  ): Promise<void> {
    const session = this.#requireAuthed(req, pathname, Buffer.alloc(0));
    const share = this.#shareFor(id);
    if (!Number.isSafeInteger(chunkIdx) || chunkIdx < 0 || chunkIdx >= share.totalChunks) {
      throw new HttpError(400, 'BAD_CHUNK', 'chunk index out of range');
    }
    const len = Math.min(share.chunkSize, share.size - chunkIdx * share.chunkSize);
    // Downloads share the chunk concurrency budget with uploads so one
    // peer cannot saturate disk/CPU with parallel 16 MiB encryptions.
    await this.#acquireChunkSlot();
    try {
      return await this.#shareChunkInner(res, session, share, id, chunkIdx, len);
    } finally { this.#releaseChunkSlot(); }
  }

  async #shareChunkInner(
    res: http.ServerResponse, session: Session, share: Share,
    id: string, chunkIdx: number, len: number,
  ): Promise<void> {
    const buf = Buffer.alloc(len);
    const handle = await fs.open(share.filePath, 'r');
    try {
      const { bytesRead } = await handle.read(buf, 0, len, chunkIdx * share.chunkSize);
      if (bytesRead !== len) throw new HttpError(500, 'SHARE_CHANGED', 'Shared file changed on disk');
    } finally { await handle.close(); }
    const frame = encryptChunk(session.keys.s2cKey, {
      suite: session.suite, direction: 'S2C', transferId: uuidToBytes(id),
      epoch: 0, chunkIndex: BigInt(chunkIdx), totalChunks: BigInt(share.totalChunks),
      flags: chunkIdx === share.totalChunks - 1 ? FLAG_FINAL : 0,
      fileIndex: 0,
    }, buf);
    res.writeHead(200, {
      'content-type': 'application/octet-stream', 'content-length': frame.length,
    });
    res.end(frame);
  }

  async #receiveText(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): Promise<void> {
    const raw = await this.#readBody(req, 2 * 1024 * 1024);
    const session = this.#requireAuthed(req, pathname, raw);
    const body = this.#parseJson(raw);
    const transferId = String(body.transferId ?? '');
    if (!UUID_RE.test(transferId)) throw new HttpError(400, 'BAD_REQUEST', 'transferId must be a UUID');
    const frame = unb64(body.frame);
    if (frame.length > 1024 * 1024 + 1024) throw new HttpError(413, 'TOO_LARGE', 'Text snippet over 1 MiB');
    const replayKey = `${session.id}:${transferId}:${crypto.createHash('sha256').update(frame).digest('hex')}`;
    if (this.#seenTextFrames.has(replayKey)) throw new HttpError(409, 'REPLAY', 'Text frame already received');
    let plaintext: Buffer;
    try {
      plaintext = decryptChunk(session.keys.c2sKey, {
        suite: session.suite, direction: 'C2S', transferId: uuidToBytes(transferId),
        epoch: 0, chunkIndex: 0n, totalChunks: 1n, flags: FLAG_FINAL,
        fileIndex: TEXT_FILE_INDEX,
      }, frame);
    } catch { throw new HttpError(409, 'CHUNK_HASH_MISMATCH', 'Text frame failed verification'); }
    this.#seenTextFrames.add(replayKey);
    // Evict oldest entries (Set iterates in insertion order) instead of
    // clearing all, which reopened the replay window for every frame.
    while (this.#seenTextFrames.size > 10_000) {
      const oldest = this.#seenTextFrames.values().next().value as string;
      this.#seenTextFrames.delete(oldest);
    }
    this.receivedTexts.push(plaintext.toString('utf8'));
    if (this.receivedTexts.length > 100) this.receivedTexts.shift();
    await this.#log('TEXT_RECEIVED', transferId);
    this.#sendJson(res, 201, { ok: true });
  }
}
