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
}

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
  peerIdentity: Buffer;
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
  lock: Promise<unknown>;
}

const JSON_LIMIT = 128 * 1024;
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
  #opts: Required<Omit<ByLaneServerOptions, 'identity' | 'auditSalt' | 'publicHosts'>> & ByLaneServerOptions;
  #http: http.Server | undefined;
  #guard: PairingAuthGuard;
  #audit: AuditChain;
  #identity: DualIdentityKeys;
  #sessions = new Map<string, Session>();
  #transfers = new Map<string, Transfer>();
  #pairing: PairingCredentials | undefined;
  #allowedHosts = new Set<string>();
  #pendingTransfers = 0;
  /** Handshakes that reserved a session slot but have not created the
   *  session yet. Invariant: #sessions.size + #pendingHandshakes never
   *  exceeds maxSessions. */
  #pendingHandshakes = 0;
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
    this.#audit = new AuditChain(
      path.join(this.#opts.stagingDir, 'audit.jsonl'),
      options.auditSalt ?? crypto.randomBytes(32),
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

  async #log(event: Parameters<AuditChain['append']>[0], detail: string): Promise<void> {
    try { await this.#audit.append(event, detail); }
    catch (err) { console.error('bylane audit append failed:', err); }
  }

  async start(): Promise<{ host: string; port: number }> {
    await fs.mkdir(this.#opts.inboxDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(this.#opts.stagingDir, { recursive: true, mode: 0o700 });
    await this.#guard.ready();
    await this.#audit.ready();
    await this.#restoreTransfers();
    this.#http = http.createServer((req, res) => {
      this.#handle(req, res).catch((err) => this.#sendError(res, err));
    });
    this.#http.requestTimeout = 120_000;
    this.#http.headersTimeout = 10_000;
    await new Promise<void>((resolve, reject) => {
      this.#http?.once('error', reject);
      this.#http?.listen(this.#opts.port, this.#opts.host, resolve);
    });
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
        s.sasConfirmed = true;
        void this.#log('SAS_CONFIRM', sessionId);
        return true;
      }
    }
    return false;
  }

  pendingSessions(): { id: string; sasPhrase: string; sasPin: string; confirmed: boolean }[] {
    return [...this.#sessions.values()].filter((s) => s.authed).map((s) => ({
      id: s.id, sasPhrase: s.sasPhrase, sasPin: s.sasPin, confirmed: s.sasConfirmed,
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
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      total += (chunk as Buffer).length;
      if (total > limit) throw new HttpError(413, 'TOO_LARGE', 'Request body too large');
      chunks.push(chunk as Buffer);
    }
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
  #requireAuthed(req: http.IncomingMessage, pathname: string, body: Buffer): Session {
    const session = this.#requireSession(req);
    if (!session.authed) throw new HttpError(401, 'PAIRING_REQUIRED', 'Prove the PIN/ticket inside the channel first');
    const sig = String(req.headers['x-bylane-auth'] ?? '');
    const expected = requestSignature(session.keys.c2sKey, req.method ?? '', pathname, body);
    const a = Buffer.from(sig); const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      throw new HttpError(401, 'BAD_SIGNATURE', 'Request signature did not verify');
    }
    if (this.#opts.requireSasConfirmation && !session.sasConfirmed) {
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
        identity: { ed: b64(this.#identity.edPubRaw), ml: b64(this.#identity.mlPubRaw) },
      });
    }
    if (route === 'POST /api/v1/handshake') return this.#handshake(req, res);
    if (route === 'POST /api/v1/auth/prove') return this.#prove(req, res);
    if (route === 'POST /api/v1/auth/logout') {
      const body = await this.#readBody(req, JSON_LIMIT);
      const s = this.#requireAuthed(req, url.pathname, body);
      s.keys.zeroize();
      this.#sessions.delete(s.cookieHash);
      await this.#log('LOGOUT', s.id);
      return this.#sendJson(res, 200, { ok: true });
    }
    if (route === 'POST /api/v1/transfers') return this.#createTransfer(req, res, url.pathname);
    const shareMatch = /^\/api\/v1\/shares\/([0-9a-f-]{36})(?:\/chunks\/(\d+))?$/.exec(url.pathname);
    if (req.method === 'GET' && shareMatch && shareMatch[2] === undefined) {
      return this.#shareManifest(req, res, url.pathname, shareMatch[1] as string);
    }
    if (req.method === 'GET' && shareMatch && shareMatch[2] !== undefined) {
      return this.#shareChunk(req, res, url.pathname, shareMatch[1] as string, Number(shareMatch[2]));
    }
    if (route === 'POST /api/v1/text') return this.#receiveText(req, res, url.pathname);

    const chunkMatch = /^\/api\/v1\/transfers\/([0-9a-f-]{36})\/files\/(\d+)\/chunks\/(\d+)$/.exec(url.pathname);
    if (req.method === 'PUT' && chunkMatch) {
      return this.#putChunk(req, res, url.pathname, chunkMatch[1] as string, Number(chunkMatch[2]), Number(chunkMatch[3]));
    }
    const resumeMatch = /^\/api\/v1\/transfers\/([0-9a-f-]{36})\/resume$/.exec(url.pathname);
    if (req.method === 'POST' && resumeMatch) {
      return this.#resumeTransfer(req, res, url.pathname, resumeMatch[1] as string);
    }
    const transferMatch = /^\/api\/v1\/transfers\/([0-9a-f-]{36})(\/complete)?$/.exec(url.pathname);
    if (transferMatch && req.method === 'GET' && !transferMatch[2]) {
      return this.#transferStatus(req, res, url.pathname, transferMatch[1] as string);
    }
    if (transferMatch && req.method === 'POST' && transferMatch[2]) {
      return this.#completeTransfer(req, res, url.pathname, transferMatch[1] as string);
    }
    if (transferMatch && req.method === 'DELETE' && !transferMatch[2]) {
      return this.#cancelTransfer(req, res, url.pathname, transferMatch[1] as string);
    }
    throw new HttpError(404, 'NOT_FOUND', 'No such route');
  }

  // ---- handshake + in-channel pairing proof -------------------------------

  async #handshake(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    this.#pruneSessions();
    const existing = this.#sessionFor(req);
    if (existing) {
      const active = [...this.#transfers.values()]
        .some((t) => t.sessionId === existing.id && t.status === 'active');
      if (active) throw new HttpError(409, 'TRANSFER_ACTIVE', 'Finish or cancel active transfers before re-handshaking');
      existing.keys.zeroize();
      this.#sessions.delete(existing.cookieHash);
    }
    // Check-and-reserve atomically: no await between the cap check and
    // taking the reservation, so parallel handshakes cannot all pass the
    // check before any session exists (the body read and audit log below
    // are async). The reservation is held across that async work and
    // released on any failure — bad body/signature, client abort, or the
    // request timeout destroying the socket mid-body. On success it
    // converts into the session itself (see #completeHandshake).
    if (this.#sessions.size + this.#pendingHandshakes >= this.#opts.maxSessions) {
      // Drain the unread body so the 429 is not clobbered by a socket
      // reset; the rejected handshake holds no slot while draining.
      req.resume();
      throw new HttpError(429, 'TOO_MANY_SESSIONS', 'Too many sessions; try again shortly');
    }
    this.#pendingHandshakes++;
    let released = false;
    const releaseSlot = () => {
      if (!released) { released = true; this.#pendingHandshakes--; }
    };
    try {
      await this.#completeHandshake(req, res, releaseSlot);
    } finally {
      releaseSlot();
    }
  }

  async #completeHandshake(
    req: http.IncomingMessage, res: http.ServerResponse, releaseSlot: () => void,
  ): Promise<void> {
    const body = this.#parseJson(await this.#readBody(req, JSON_LIMIT));
    const suite = suiteById(Number(body.suiteId));
    const initiatorPk = unb64(body.initiatorPk);
    const clientEd = unb64(body.identityEd);
    const clientMl = unb64(body.identityMl);
    const sig = { edSig: unb64(body.sigEd), mlSig: unb64(body.sigMl) };
    const initPayload = Buffer.concat([Buffer.from([suite.id]), initiatorPk, clientEd, clientMl]);
    if (!verifyDual(clientEd, clientMl, 'handshake-init', initPayload, sig)) {
      throw new HttpError(401, 'BAD_SIGNATURE', 'Client identity signature did not verify');
    }
    const responder = generateXWingKeyPair();
    const { ct, sharedSecret } = xwingEncapsulate(initiatorPk);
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
      peerIdentity: clientIdentity,
    };
    // Convert the reservation into the session in the same synchronous
    // block, so the slot is counted exactly once at all times.
    this.#sessions.set(cookieHash, session);
    releaseSlot();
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
    const body = this.#parseJson(await this.#readBody(req, JSON_LIMIT));
    const kind = body.kind === 'ticket' ? 'ticket' : 'pin';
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
    this.#sendJson(res, 200, { ok: true, sessionId: session.id, expiresAt: session.expiresAt });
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
      if (!/^[0-9a-f-]{36}$/.test(id) || this.#transfers.has(id)) continue;
      try {
        const raw = await fs.readFile(
          path.join(this.#opts.stagingDir, id, 'transfer.json'), 'utf8');
        const state = JSON.parse(raw) as Record<string, unknown>;
        if (state.status !== 'active' || !Array.isArray(state.files)) continue;
        const files: TransferFile[] = [];
        let valid = true;
        for (let i = 0; i < state.files.length; i++) {
          const f = state.files[i] as Record<string, unknown>;
          const totalChunks = Number(f.totalChunks);
          const bitmapBytes = Buffer.from(String(f.bitmap ?? ''), 'base64');
          const bitmap = createChunkBitmap(totalChunks);
          if (bitmapBytes.length !== bitmap.bytes.length) { valid = false; break; }
          bitmap.bytes.set(bitmapBytes);
          const stagePath = path.join(this.#opts.stagingDir, id, `${i}.part`);
          if (!f.done) {
            const stat = await fs.stat(stagePath).catch(() => undefined);
            if (!stat || stat.size !== Number(f.size)) { valid = false; break; }
          }
          files.push({
            relPath: String(f.relPath), size: Number(f.size),
            sha256: String(f.sha256), chunkSize: Number(f.chunkSize),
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
    // manifests cannot race past the concurrency cap.
    const session = this.#requireSession(req);
    const active = [...this.#transfers.values()]
      .filter((t) => t.sessionId === session.id && t.status === 'active').length;
    if (active + this.#pendingTransfers >= 3) {
      throw new HttpError(429, 'TOO_MANY_TRANSFERS', 'Finish or cancel a transfer first');
    }
    this.#pendingTransfers++;
    try {
      const raw = await this.#readBody(req, JSON_LIMIT);
      const authed = this.#requireAuthed(req, pathname, raw);
      const body = this.#parseJson(raw);
      const transferId = String(body.transferId ?? '');
      if (!/^[0-9a-f-]{36}$/.test(transferId)) throw new HttpError(400, 'BAD_REQUEST', 'transferId required');
      if (this.#transfers.has(transferId)) throw new HttpError(409, 'TRANSFER_EXISTS', 'transferId already used');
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
          const f = filesIn[i] as Record<string, unknown>;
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
          const norm = relPath.replaceAll('\\', '/').replace(/\/+$/, '');
          for (const seen of seenPaths) {
            if (norm === seen || norm.startsWith(`${seen}/`) || seen.startsWith(`${norm}/`)) {
              throw new HttpError(400, 'BAD_MANIFEST', `overlapping paths: ${seen} / ${norm}`);
            }
          }
          seenPaths.push(norm);
          try { await resolveSafeDestination(this.#opts.inboxDir, relPath); }
          catch (err) {
            throw new HttpError(400, 'PATH_TRAVERSAL_REJECTED',
              err instanceof Error ? err.message : 'unsafe path');
          }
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
    } finally { this.#pendingTransfers--; }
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
    if (!/^[0-9a-f-]{36}$/.test(transferId)) throw new HttpError(400, 'BAD_REQUEST', 'transferId required');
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
    if (this.#seenTextFrames.size > 10_000) this.#seenTextFrames.clear();
    this.receivedTexts.push(plaintext.toString('utf8'));
    if (this.receivedTexts.length > 100) this.receivedTexts.shift();
    await this.#log('TEXT_RECEIVED', transferId);
    this.#sendJson(res, 201, { ok: true });
  }
}
