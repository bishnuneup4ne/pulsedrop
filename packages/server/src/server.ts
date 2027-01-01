import http from 'node:http';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  PairingAuthGuard, AuditChain, checkRequestGuard, applySecurityHeaders,
  generateXWingKeyPair, xwingEncapsulate, deriveSessionKeys, transcriptHash,
  generateDualIdentity, signDual, verifyDual, suiteById,
  decryptChunk, resolveSafeDestination,
  detectDisguisedExecutable, commitStagedFile,
  createChunkBitmap, markChunkDone, isChunkDone, countChunksDone,
  FLAG_FINAL, type SuiteSpec, type DualIdentityKeys, type SessionKeys,
  type PairingCredentials, type ChunkBitmap,
} from '../../core-security/src/index.ts';

// ByLane Phase 2 server. Protocol decisions (docs/Protocol-V3.md):
// port 53321, SHA-256 file verification, both SAS forms, PRD v2 lockout
// numbers, X-Wing suites only (no classical-only downgrade path exists).

export interface ByLaneServerOptions {
  host?: string;
  port?: number;
  inboxDir: string;
  stagingDir?: string;
  alias?: string;
  identity?: DualIdentityKeys;
  auditSalt?: Buffer;
  allowNonLan?: boolean;
  requireSasConfirmation?: boolean;
  blockDisguisedExecutables?: boolean;
  maxFileBytes?: number;
  sessionTtlMs?: number;
}

interface Session {
  id: string;
  csrf: string;
  expiresAt: number;
  suite?: SuiteSpec;
  keys?: SessionKeys;
  sasPhrase?: string;
  sasPin?: string;
  sasConfirmed: boolean;
  peerIdentity?: Buffer;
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
}

const JSON_LIMIT = 128 * 1024;
const b64 = (b: Buffer) => b.toString('base64');
const unb64 = (s: unknown): Buffer => {
  if (typeof s !== 'string') throw new HttpError(400, 'BAD_REQUEST', 'expected base64 string');
  return Buffer.from(s, 'base64');
};

export class HttpError extends Error {
  status: number; code: string;
  constructor(status: number, code: string, message: string) {
    super(message); this.status = status; this.code = code;
  }
}

export class ByLaneServer {
  #opts: Required<Omit<ByLaneServerOptions, 'identity' | 'auditSalt'>> & ByLaneServerOptions;
  #http: http.Server | undefined;
  #guard: PairingAuthGuard;
  #audit: AuditChain;
  #identity: DualIdentityKeys;
  #sessions = new Map<string, Session>(); // sha256(cookie) -> session
  #transfers = new Map<string, Transfer>();
  #pairing: PairingCredentials | undefined;
  #allowedHosts = new Set<string>();
  receivedTexts: string[] = [];
  port = 0;

  constructor(options: ByLaneServerOptions) {
    this.#opts = {
      host: '0.0.0.0', port: 53321, alias: 'ByLane',
      stagingDir: path.join(options.inboxDir, '.bylane-staging'),
      allowNonLan: false, requireSasConfirmation: true,
      blockDisguisedExecutables: false,
      maxFileBytes: 100 * 1024 * 1024 * 1024,
      sessionTtlMs: 30 * 60_000,
      ...options,
    };
    this.#identity = options.identity ?? generateDualIdentity();
    this.#guard = new PairingAuthGuard({
      onRotate: (creds) => { this.#pairing = creds; },
    });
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

  async start(): Promise<{ host: string; port: number }> {
    await fs.mkdir(this.#opts.inboxDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(this.#opts.stagingDir, { recursive: true, mode: 0o700 });
    await this.#guard.ready();
    await this.#audit.ready();
    this.#http = http.createServer((req, res) => {
      this.#handle(req, res).catch((err) => this.#sendError(res, err));
    });
    await new Promise<void>((resolve) => {
      this.#http?.listen(this.#opts.port, this.#opts.host, resolve);
    });
    const addr = this.#http.address();
    this.port = typeof addr === 'object' && addr ? addr.port : this.#opts.port;
    for (const h of [this.#opts.host, '127.0.0.1', 'localhost', '[::1]']) {
      this.#allowedHosts.add(`${h}:${this.port}`.toLowerCase());
    }
    return { host: this.#opts.host, port: this.port };
  }

  async stop(): Promise<void> {
    for (const s of this.#sessions.values()) s.keys?.zeroize();
    this.#sessions.clear();
    this.#guard.wipe();
    this.#audit.close();
    await new Promise<void>((resolve) => {
      if (!this.#http) return resolve();
      this.#http.close(() => resolve());
      this.#http.closeAllConnections?.();
    });
  }

  /** Host UI confirms the SAS shown on both screens for a session. */
  confirmSas(sessionId: string): boolean {
    for (const s of this.#sessions.values()) {
      if (s.id === sessionId) { s.sasConfirmed = true; return true; }
    }
    return false;
  }

  pendingSessions(): { id: string; sasPhrase?: string; sasPin?: string; confirmed: boolean }[] {
    return [...this.#sessions.values()].map((s) => ({
      id: s.id, sasPhrase: s.sasPhrase, sasPin: s.sasPin, confirmed: s.sasConfirmed,
    }));
  }

  // ---- plumbing -----------------------------------------------------------

  #sendJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
    const data = Buffer.from(JSON.stringify(body));
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': data.length, ...headers });
    res.end(data);
  }

  #sendError(res: http.ServerResponse, err: unknown): void {
    if (res.headersSent) { res.end(); return; }
    if (err instanceof HttpError) {
      this.#sendJson(res, err.status, { error: { code: err.code, message: err.message, retryable: err.status >= 500 } });
    } else if (err instanceof Error && err.message.startsWith('RATE_LIMITED:')) {
      const secs = Number(err.message.split(':')[1]);
      this.#sendJson(res, 423, { error: { code: 'LOCKED', message: `Too many failed attempts. Locked for ${secs}s.`, retryable: true, retryAfterMs: secs * 1000 } });
    } else if (err instanceof Error && err.message === 'PAIRING_EXPIRED') {
      this.#sendJson(res, 410, { error: { code: 'PAIRING_EXPIRED', message: 'Pairing code expired. Ask the host for a new code.', retryable: false } });
    } else {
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

  async #readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    const body = await this.#readBody(req, JSON_LIMIT);
    try { return JSON.parse(body.toString('utf8')) as Record<string, unknown>; }
    catch { throw new HttpError(400, 'BAD_JSON', 'Request body is not valid JSON'); }
  }

  #sessionFor(req: http.IncomingMessage): Session | undefined {
    const cookie = /(?:^|;\s*)bl_session=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
    if (!cookie) return undefined;
    const key = crypto.createHash('sha256').update(cookie).digest('hex');
    const session = this.#sessions.get(key);
    if (!session) return undefined;
    if (Date.now() > session.expiresAt) {
      session.keys?.zeroize();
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

  #requireE2ee(session: Session): { suite: SuiteSpec; keys: SessionKeys } {
    if (!session.suite || !session.keys) throw new HttpError(409, 'NO_HANDSHAKE', 'Complete the X-Wing handshake first');
    if (this.#opts.requireSasConfirmation && !session.sasConfirmed) {
      throw new HttpError(403, 'SAS_UNCONFIRMED', 'Host has not confirmed the pairing code yet');
    }
    return { suite: session.suite, keys: session.keys };
  }

  async #handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://bylane.local');
    const route = `${req.method} ${url.pathname}`;
    const session = this.#sessionFor(req);
    const isAuthRoute = url.pathname === '/api/v1/auth/pin' || url.pathname === '/api/v1/auth/ticket';
    const guard = checkRequestGuard(req, {
      allowedHosts: this.#allowedHosts,
      allowNonLan: this.#opts.allowNonLan,
      strictHttps: false,
    }, session?.csrf ?? '', { csrfExempt: isAuthRoute || !session });
    if (!guard.ok) throw new HttpError(guard.code, guard.reason, guard.reason);
    applySecurityHeaders(res, crypto.randomBytes(16).toString('base64'), false);

    if (route === 'GET /api/v1/health') {
      return this.#sendJson(res, 200, { ok: true, version: '0.1.0', protoVersion: 3, alias: this.#opts.alias });
    }
    if (route === 'GET /api/v1/capabilities') {
      return this.#sendJson(res, 200, {
        alias: this.#opts.alias, protoVersion: 3,
        suites: [1, 2], pqc: 'X-Wing ML-KEM-768+X25519', signatures: 'ML-DSA-65+Ed25519',
        maxChunkBytes: 16 * 1024 * 1024, requiresPin: true,
        identity: { ed: b64(this.#identity.edPubRaw), ml: b64(this.#identity.mlPubRaw) },
      });
    }
    if (route === 'POST /api/v1/auth/pin') return this.#auth(req, res, 'pin');
    if (route === 'POST /api/v1/auth/ticket') return this.#auth(req, res, 'ticket');
    if (route === 'POST /api/v1/auth/logout') {
      const s = this.#requireSession(req);
      s.keys?.zeroize();
      for (const [k, v] of this.#sessions) if (v === s) this.#sessions.delete(k);
      return this.#sendJson(res, 200, { ok: true });
    }
    if (route === 'POST /api/v1/handshake') return this.#handshake(req, res);
    if (route === 'POST /api/v1/transfers') return this.#createTransfer(req, res);
    if (route === 'POST /api/v1/text') return this.#receiveText(req, res);

    const chunkMatch = /^\/api\/v1\/transfers\/([0-9a-f-]{36})\/files\/(\d+)\/chunks\/(\d+)$/.exec(url.pathname);
    if (req.method === 'PUT' && chunkMatch) {
      return this.#putChunk(req, res, chunkMatch[1] as string, Number(chunkMatch[2]), Number(chunkMatch[3]));
    }
    const transferMatch = /^\/api\/v1\/transfers\/([0-9a-f-]{36})(\/complete)?$/.exec(url.pathname);
    if (transferMatch && req.method === 'GET' && !transferMatch[2]) {
      return this.#transferStatus(req, res, transferMatch[1] as string);
    }
    if (transferMatch && req.method === 'POST' && transferMatch[2]) {
      return this.#completeTransfer(req, res, transferMatch[1] as string);
    }
    if (transferMatch && req.method === 'DELETE' && !transferMatch[2]) {
      return this.#cancelTransfer(req, res, transferMatch[1] as string);
    }
    throw new HttpError(404, 'NOT_FOUND', 'No such route');
  }

  // ---- auth + handshake ---------------------------------------------------

  async #auth(req: http.IncomingMessage, res: http.ServerResponse, kind: 'pin' | 'ticket'): Promise<void> {
    const body = await this.#readJson(req);
    const ip = req.socket.remoteAddress ?? 'unknown';
    const ok = kind === 'pin'
      ? await this.#guard.verifyPin(ip, String(body.pin ?? ''))
      : await this.#guard.verifyQrToken(ip, String(body.ticket ?? ''));
    if (!ok) {
      await this.#audit.append('PAIR_FAIL', ip).catch(() => undefined);
      throw new HttpError(401, 'AUTH_FAILED', kind === 'pin' ? 'Incorrect PIN' : 'Invalid ticket');
    }
    const cookie = crypto.randomBytes(32).toString('base64url');
    const session: Session = {
      id: crypto.randomUUID(),
      csrf: crypto.randomBytes(32).toString('base64url'),
      expiresAt: Date.now() + this.#opts.sessionTtlMs,
      sasConfirmed: !this.#opts.requireSasConfirmation,
    };
    this.#sessions.set(crypto.createHash('sha256').update(cookie).digest('hex'), session);
    await this.#audit.append('PAIR_OK', ip).catch(() => undefined);
    this.#sendJson(res, 200, {
      sessionId: session.id, csrfToken: session.csrf, expiresAt: session.expiresAt,
    }, { 'set-cookie': `bl_session=${cookie}; HttpOnly; SameSite=Strict; Path=/` });
  }

  async #handshake(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const session = this.#requireSession(req);
    const body = await this.#readJson(req);
    const suite = suiteById(Number(body.suiteId)); // throws on reserved/classical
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
    session.keys?.zeroize();
    session.suite = suite;
    session.keys = keys;
    session.sasPhrase = keys.sasPhrase;
    session.sasPin = keys.sasPin;
    session.sasConfirmed = !this.#opts.requireSasConfirmation;
    session.peerIdentity = clientIdentity;
    const respSig = signDual(this.#identity, 'handshake-resp', th);
    this.#sendJson(res, 200, {
      suiteId: suite.id,
      responderPk: b64(responder.pk),
      ct: b64(ct),
      identityEd: b64(this.#identity.edPubRaw),
      identityMl: b64(this.#identity.mlPubRaw),
      sigEd: b64(respSig.edSig),
      sigMl: b64(respSig.mlSig),
      sasPin: keys.sasPin,
      sasPhrase: keys.sasPhrase,
      sessionId: session.id,
    });
  }

  // ---- transfers ----------------------------------------------------------

  async #createTransfer(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const session = this.#requireSession(req);
    this.#requireE2ee(session);
    const active = [...this.#transfers.values()]
      .filter((t) => t.sessionId === session.id && t.status === 'active').length;
    if (active >= 3) throw new HttpError(429, 'TOO_MANY_TRANSFERS', 'Finish or cancel a transfer first');
    const body = await this.#readJson(req);
    const filesIn = body.files;
    if (!Array.isArray(filesIn) || filesIn.length === 0 || filesIn.length > 100) {
      throw new HttpError(400, 'BAD_MANIFEST', 'files must be an array of 1..100 entries');
    }
    const id = crypto.randomUUID();
    const files: TransferFile[] = [];
    for (let i = 0; i < filesIn.length; i++) {
      const f = filesIn[i] as Record<string, unknown>;
      const relPath = String(f.relPath ?? '');
      const size = Number(f.size);
      const sha256 = String(f.sha256 ?? '');
      const chunkSize = Number(f.chunkSize ?? 4 * 1024 * 1024);
      if (!Number.isSafeInteger(size) || size < 0 || size > this.#opts.maxFileBytes) {
        throw new HttpError(400, 'BAD_MANIFEST', `invalid size for ${relPath}`);
      }
      if (!/^[0-9a-f]{64}$/.test(sha256)) throw new HttpError(400, 'BAD_MANIFEST', 'sha256 must be 64 hex chars');
      if (!Number.isSafeInteger(chunkSize) || chunkSize < 64 * 1024 || chunkSize > 16 * 1024 * 1024) {
        throw new HttpError(400, 'BAD_MANIFEST', 'chunkSize must be 64 KiB..16 MiB');
      }
      // Validates traversal/dotfiles/symlinks against the inbox now, so a
      // bad path fails at manifest time, not after gigabytes of upload.
      try {
        await resolveSafeDestination(this.#opts.inboxDir, relPath);
      } catch (err) {
        throw new HttpError(400, 'PATH_TRAVERSAL_REJECTED',
          err instanceof Error ? err.message : 'unsafe path');
      }
      const totalChunks = size === 0 ? 0 : Math.ceil(size / chunkSize);
      const stageDir = path.join(this.#opts.stagingDir, id);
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
    this.#transfers.set(id, { id, sessionId: session.id, files, status: 'active', createdAt: Date.now() });
    this.#sendJson(res, 201, { transferId: id, status: 'active' });
  }

  #transferFor(session: Session, id: string): Transfer {
    const transfer = this.#transfers.get(id);
    if (!transfer || transfer.sessionId !== session.id) {
      throw new HttpError(404, 'NOT_FOUND', 'No such transfer');
    }
    return transfer;
  }

  async #putChunk(
    req: http.IncomingMessage, res: http.ServerResponse,
    transferId: string, fileIdx: number, chunkIdx: number,
  ): Promise<void> {
    const session = this.#requireSession(req);
    const { suite, keys } = this.#requireE2ee(session);
    const transfer = this.#transferFor(session, transferId);
    if (transfer.status !== 'active') throw new HttpError(409, 'TRANSFER_CLOSED', 'Transfer is not active');
    const file = transfer.files[fileIdx];
    if (!file) throw new HttpError(404, 'NOT_FOUND', 'No such file in transfer');
    if (!Number.isSafeInteger(chunkIdx) || chunkIdx < 0 || chunkIdx >= file.totalChunks) {
      throw new HttpError(400, 'BAD_CHUNK', 'chunk index out of range');
    }
    const frame = await this.#readBody(req, file.chunkSize + 1024);
    const frameHash = crypto.createHash('sha256').update(frame).digest('hex');
    if (isChunkDone(file.bitmap, chunkIdx)) {
      if (file.frameHashes.get(chunkIdx) === frameHash) {
        return this.#sendJson(res, 200, { verified: true, duplicate: true, chunksDone: countChunksDone(file.bitmap) });
      }
      throw new HttpError(409, 'CHUNK_CONFLICT', 'Chunk already received with different content');
    }
    const expectedLen = Math.min(file.chunkSize, file.size - chunkIdx * file.chunkSize);
    let plaintext: Buffer;
    try {
      plaintext = decryptChunk(keys.c2sKey, {
        suite, direction: 'C2S',
        transferId: Buffer.from(transferId.replaceAll('-', ''), 'hex'),
        epoch: 0, chunkIndex: BigInt(chunkIdx), totalChunks: BigInt(file.totalChunks),
        flags: chunkIdx === file.totalChunks - 1 ? FLAG_FINAL : 0,
      }, frame);
    } catch {
      throw new HttpError(409, 'CHUNK_HASH_MISMATCH', `Chunk ${chunkIdx} failed AEAD verification; retry required`);
    }
    if (plaintext.length !== expectedLen) {
      throw new HttpError(400, 'BAD_CHUNK', `chunk plaintext ${plaintext.length} != expected ${expectedLen}`);
    }
    if (chunkIdx === 0 && detectDisguisedExecutable(file.relPath, plaintext.subarray(0, 512))) {
      file.warning = 'Disguised File Warning';
      await this.#audit.append('SPOOF_BLOCKED', file.relPath).catch(() => undefined);
    }
    const handle = await fs.open(file.stagePath, 'r+');
    try { await handle.write(plaintext, 0, plaintext.length, chunkIdx * file.chunkSize); }
    finally { await handle.close(); }
    markChunkDone(file.bitmap, chunkIdx);
    file.frameHashes.set(chunkIdx, frameHash);
    this.#sendJson(res, 200, {
      verified: true, duplicate: false,
      chunksDone: countChunksDone(file.bitmap), totalChunks: file.totalChunks,
      ...(file.warning ? { warning: file.warning } : {}),
    });
  }

  #transferStatus(req: http.IncomingMessage, res: http.ServerResponse, id: string): void {
    const session = this.#requireSession(req);
    const transfer = this.#transferFor(session, id);
    this.#sendJson(res, 200, {
      transferId: id, status: transfer.status,
      files: transfer.files.map((f) => ({
        relPath: f.relPath, size: f.size, totalChunks: f.totalChunks,
        chunksDone: countChunksDone(f.bitmap), done: f.done,
        ...(f.warning ? { warning: f.warning } : {}),
        ...(f.finalName ? { finalName: f.finalName } : {}),
      })),
    });
  }

  async #completeTransfer(req: http.IncomingMessage, res: http.ServerResponse, id: string): Promise<void> {
    const session = this.#requireSession(req);
    this.#requireE2ee(session);
    await this.#readBody(req, JSON_LIMIT).catch(() => Buffer.alloc(0));
    const transfer = this.#transferFor(session, id);
    if (transfer.status === 'done') return this.#transferStatus(req, res, id);
    if (transfer.status !== 'active') throw new HttpError(409, 'TRANSFER_CLOSED', 'Transfer is not active');
    for (const file of transfer.files) {
      if (countChunksDone(file.bitmap) !== file.totalChunks) {
        throw new HttpError(409, 'INCOMPLETE', `${file.relPath} is missing chunks`);
      }
      if (file.warning && this.#opts.blockDisguisedExecutables) {
        throw new HttpError(403, 'DISGUISED_FILE', `${file.relPath} looks like a disguised executable`);
      }
      const hash = crypto.createHash('sha256');
      for await (const data of createReadStream(file.stagePath)) hash.update(data as Buffer);
      if (hash.digest('hex') !== file.sha256) {
        transfer.status = 'failed';
        await this.#audit.append('TRANSFER_FAIL', file.relPath).catch(() => undefined);
        throw new HttpError(409, 'INTEGRITY_FAILED', `Verification failed (SHA-256 mismatch) for ${file.relPath}. Nothing was saved to your Inbox.`);
      }
    }
    for (const file of transfer.files) {
      let dest = await resolveSafeDestination(this.#opts.inboxDir, file.relPath);
      // Auto-rename conflict policy: file (1).ext, file (2).ext, ...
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
      await this.#audit.append('TRANSFER_DONE', file.relPath).catch(() => undefined);
    }
    transfer.status = 'done';
    await fs.rm(path.join(this.#opts.stagingDir, id), { recursive: true, force: true });
    this.#transferStatus(req, res, id);
  }

  async #cancelTransfer(req: http.IncomingMessage, res: http.ServerResponse, id: string): Promise<void> {
    const session = this.#requireSession(req);
    const transfer = this.#transferFor(session, id);
    transfer.status = 'cancelled';
    await fs.rm(path.join(this.#opts.stagingDir, id), { recursive: true, force: true });
    this.#sendJson(res, 200, { ok: true, status: 'cancelled' });
  }

  async #receiveText(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const session = this.#requireSession(req);
    const { suite, keys } = this.#requireE2ee(session);
    const body = await this.#readJson(req);
    const transferId = String(body.transferId ?? '');
    if (!/^[0-9a-f-]{36}$/.test(transferId)) throw new HttpError(400, 'BAD_REQUEST', 'transferId required');
    const frame = unb64(body.frame);
    if (frame.length > 1024 * 1024 + 1024) throw new HttpError(413, 'TOO_LARGE', 'Text snippet over 1 MiB');
    let plaintext: Buffer;
    try {
      plaintext = decryptChunk(keys.c2sKey, {
        suite, direction: 'C2S',
        transferId: Buffer.from(transferId.replaceAll('-', ''), 'hex'),
        epoch: 0, chunkIndex: 0n, totalChunks: 1n, flags: FLAG_FINAL,
      }, frame);
    } catch { throw new HttpError(409, 'CHUNK_HASH_MISMATCH', 'Text frame failed verification'); }
    this.receivedTexts.push(plaintext.toString('utf8'));
    this.#sendJson(res, 201, { ok: true });
  }
}
