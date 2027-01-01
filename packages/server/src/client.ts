import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  generateXWingKeyPair, xwingDecapsulate, deriveSessionKeys, transcriptHash,
  generateDualIdentity, signDual, verifyDual, selectFastSuite, suiteById,
  ChunkEncryptor, encryptChunk, decryptChunk, computePairingProof, FLAG_FINAL,
  type SuiteSpec, type DualIdentityKeys, type SessionKeys,
} from '../../core-security/src/index.ts';
import { requestSignature, uuidToBytes, peerIdFor, type PeerIdentity } from './server.ts';

// Sync AEAD fileIndex allocations (see docs/Protocol-V3.md): 254 transfer
// manifest, 255 text, 253 share manifest, 252 sync RPC, 251 sync blob.
export const SYNC_RPC_FILE_INDEX = 252;
export const SYNC_BLOB_FILE_INDEX = 251;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function requireUuid(id: string, what: string): string {
  // Ids are interpolated into request paths; anything else (including
  // '../' segments) must never reach the signed URL.
  if (!UUID_RE.test(id)) throw new Error(`${what} must be a UUID`);
  return id;
}
function requireChunkSize(chunkSize: number): void {
  if (!Number.isSafeInteger(chunkSize) || chunkSize < 64 * 1024 || chunkSize > 16 * 1024 * 1024) {
    throw new RangeError('chunkSize must be 64 KiB..16 MiB');
  }
}

/** Read a response body with a hard cap enforced while streaming. */
async function readCapped(res: Response, maxBytes: number): Promise<Buffer> {
  const declared = Number(res.headers.get('content-length') ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error('response too large');
  }
  if (!res.body) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
    total += chunk.length;
    if (total > maxBytes) throw new Error('response too large');
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

export interface HandshakeResult {
  sasPin: string;
  sasPhrase: string;
  sessionId: string;
  suite: SuiteSpec;
}

/**
 * Flow: handshake() first (X-Wing E2EE), then authPin()/authTicket()
 * prove the secret by HMAC inside the channel — it never crosses the
 * wire. Then confirmSas() after the user compares codes, then transfer.
 * Every authenticated request is HMAC-signed under the session key.
 */
export class ByLaneClient {
  #base: string;
  #cookie = '';
  #csrf = '';
  #identity: DualIdentityKeys;
  #suite: SuiteSpec | undefined;
  #keys: SessionKeys | undefined;
  #authed = false;
  #sasConfirmed = false;
  #serverPeer: PeerIdentity | undefined;
  sessionId = '';

  get identityPublic(): { edPubRaw: Buffer; mlPubRaw: Buffer } {
    return { edPubRaw: this.#identity.edPubRaw, mlPubRaw: this.#identity.mlPubRaw };
  }
  get peerId(): string {
    return peerIdFor(this.#identity.edPubRaw, this.#identity.mlPubRaw);
  }
  /** Host identity from the verified handshake, once handshaken. */
  get serverPeer(): PeerIdentity | undefined { return this.#serverPeer; }

  constructor(baseUrl: string, identity?: DualIdentityKeys) {
    let url: URL;
    try { url = new URL(baseUrl); }
    catch { throw new Error(`invalid base URL: ${baseUrl}`); }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error('base URL must be http(s)');
    }
    if (url.pathname !== '/' && url.pathname !== '') {
      throw new Error('base URL must not contain a path');
    }
    this.#base = url.origin;
    this.#identity = identity ?? generateDualIdentity();
  }

  async #request(
    method: string, route: string, body?: unknown, raw?: Buffer, timeoutMs = 30_000,
    maxResponseBytes = 1024 * 1024,
  ): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = {};
    if (this.#cookie) headers.cookie = this.#cookie;
    if (this.#csrf && method !== 'GET') headers['x-bylane-csrf'] = this.#csrf;
    let payload: Buffer | undefined;
    if (raw) { payload = raw; headers['content-type'] = 'application/octet-stream'; }
    else if (body !== undefined) { payload = Buffer.from(JSON.stringify(body)); headers['content-type'] = 'application/json'; }
    if (this.#keys && this.#authed) {
      headers['x-bylane-auth'] = requestSignature(
        this.#keys.c2sKey, method, route, payload ?? Buffer.alloc(0));
    }
    const res = await fetch(`${this.#base}${route}`, {
      method, headers, body: payload as never,
      redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
    });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) this.#cookie = setCookie.split(';')[0] as string;
    const text = (await readCapped(res, maxResponseBytes)).toString('utf8');
    let json: Record<string, unknown> = {};
    if (text) {
      try { json = JSON.parse(text) as Record<string, unknown>; }
      catch { throw new Error(`${res.status} non-JSON response from server`); }
    }
    if (!res.ok) {
      const err = (json.error ?? {}) as Record<string, unknown>;
      throw new Error(`${res.status} ${String(err.code ?? 'ERROR')}: ${String(err.message ?? text)}`);
    }
    return json;
  }

  async #requestRaw(
    route: string, maxBytes: number, method = 'GET', rawBody?: Buffer,
  ): Promise<Buffer> {
    const headers: Record<string, string> = {};
    if (this.#cookie) headers.cookie = this.#cookie;
    if (this.#csrf && method !== 'GET') headers['x-bylane-csrf'] = this.#csrf;
    if (rawBody) headers['content-type'] = 'application/octet-stream';
    if (this.#keys && this.#authed) {
      headers['x-bylane-auth'] = requestSignature(
        this.#keys.c2sKey, method, route, rawBody ?? Buffer.alloc(0));
    }
    const res = await fetch(`${this.#base}${route}`, {
      method, headers, body: rawBody as never, redirect: 'manual',
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) {
      const text = (await readCapped(res, 64 * 1024)).toString('utf8');
      let code = 'ERROR';
      try { code = String((JSON.parse(text).error ?? {}).code ?? code); } catch { /* keep */ }
      throw new Error(`${res.status} ${code}`);
    }
    return readCapped(res, maxBytes);
  }

  async handshake(suite?: SuiteSpec): Promise<HandshakeResult> {
    const chosen = suite ?? selectFastSuite();
    // A re-handshake invalidates the old session server-side; do not keep
    // signing with stale keys if the new handshake fails midway.
    this.#authed = false;
    this.#sasConfirmed = false;
    const kp = generateXWingKeyPair();
    try {
      return await this.#handshakeInner(chosen, kp);
    } finally {
      kp.skSeed.fill(0);
    }
  }

  async #handshakeInner(
    chosen: SuiteSpec, kp: ReturnType<typeof generateXWingKeyPair>,
  ): Promise<HandshakeResult> {
    const initPayload = Buffer.concat([
      Buffer.from([chosen.id]), kp.pk, this.#identity.edPubRaw, this.#identity.mlPubRaw,
    ]);
    const sig = signDual(this.#identity, 'handshake-init', initPayload);
    const r = await this.#request('POST', '/api/v1/handshake', {
      suiteId: chosen.id,
      initiatorPk: kp.pk.toString('base64'),
      identityEd: this.#identity.edPubRaw.toString('base64'),
      identityMl: this.#identity.mlPubRaw.toString('base64'),
      sigEd: sig.edSig.toString('base64'),
      sigMl: sig.mlSig.toString('base64'),
    });
    const serverSuite = suiteById(Number(r.suiteId));
    if (serverSuite.id !== chosen.id) throw new Error('server changed suite — downgrade refused');
    const responderPk = Buffer.from(String(r.responderPk), 'base64');
    const ct = Buffer.from(String(r.ct), 'base64');
    const serverEd = Buffer.from(String(r.identityEd), 'base64');
    const serverMl = Buffer.from(String(r.identityMl), 'base64');
    const th = transcriptHash({
      suiteId: chosen.id, initiatorPk: kp.pk, responderPk, ct,
      initiatorIdentity: Buffer.concat([this.#identity.edPubRaw, this.#identity.mlPubRaw]),
      responderIdentity: Buffer.concat([serverEd, serverMl]),
    });
    const respSig = {
      edSig: Buffer.from(String(r.sigEd), 'base64'),
      mlSig: Buffer.from(String(r.sigMl), 'base64'),
    };
    if (!verifyDual(serverEd, serverMl, 'handshake-resp', th, respSig)) {
      throw new Error('server identity signature did not verify');
    }
    this.#serverPeer = {
      peerId: peerIdFor(serverEd, serverMl),
      edPubRaw: Buffer.from(serverEd),
      mlPubRaw: Buffer.from(serverMl),
    };
    const shared = xwingDecapsulate(kp.skSeed, ct);
    this.#keys?.zeroize();
    this.#keys = deriveSessionKeys(shared, th);
    shared.fill(0);
    this.#suite = chosen;
    if (typeof r.csrfToken !== 'string' || !r.csrfToken
      || typeof r.sessionId !== 'string' || !r.sessionId) {
      throw new Error('handshake response missing csrfToken/sessionId');
    }
    this.#csrf = r.csrfToken;
    this.sessionId = r.sessionId;
    if (this.#keys.sasPhrase !== String(r.sasPhrase) || this.#keys.sasPin !== String(r.sasPin)) {
      throw new Error('SAS mismatch — possible MITM, aborting');
    }
    return { sasPin: this.#keys.sasPin, sasPhrase: this.#keys.sasPhrase, sessionId: this.sessionId, suite: chosen };
  }

  async #prove(kind: 'pin' | 'ticket', secret: string): Promise<void> {
    if (!this.#keys) throw new Error('handshake first, then prove the PIN inside the channel');
    const proof = computePairingProof(kind, secret, this.#keys.c2sKey);
    await this.#request('POST', '/api/v1/auth/prove', { kind, proof: proof.toString('base64') });
    this.#authed = true;
  }

  authPin(pin: string): Promise<void> {
    if (!/^\d{6}$/.test(pin)) {
      return Promise.reject(new Error('PIN must be exactly 6 digits'));
    }
    return this.#prove('pin', pin);
  }
  authTicket(ticket: string): Promise<void> {
    if (!ticket) return Promise.reject(new Error('ticket must not be empty'));
    return this.#prove('ticket', ticket);
  }

  confirmSas(): void { this.#sasConfirmed = true; }

  #requireReady(): { suite: SuiteSpec; keys: SessionKeys } {
    if (!this.#suite || !this.#keys) throw new Error('handshake first');
    if (!this.#authed) throw new Error('prove the PIN/ticket first');
    if (!this.#sasConfirmed) throw new Error('confirm the SAS code with the user before transferring');
    return { suite: this.#suite, keys: this.#keys };
  }

  async #createTransfer(
    files: { relPath: string; size: number; sha256: string; chunkSize: number }[],
  ): Promise<string> {
    const { suite, keys } = this.#requireReady();
    const transferId = crypto.randomUUID();
    const frame = encryptChunk(keys.c2sKey, {
      suite, direction: 'C2S', transferId: uuidToBytes(transferId),
      epoch: 0, chunkIndex: 0n, totalChunks: 1n, flags: FLAG_FINAL, fileIndex: 254,
    }, Buffer.from(JSON.stringify({ files })));
    await this.#request('POST', '/api/v1/transfers', {
      transferId, frame: frame.toString('base64'),
    });
    return transferId;
  }

  /** Claim a transfer left behind by a previous session/server restart. */
  async resumeTransfer(transferId: string): Promise<Record<string, unknown>> {
    this.#requireReady();
    return this.#request('POST', `/api/v1/transfers/${requireUuid(transferId, 'transferId')}/resume`, {});
  }

  /**
   * Upload files, optionally resuming an existing transfer (chunks the
   * server already has are skipped via its bitmap) and/or stopping after
   * `chunkLimit` chunks per file without completing (interrupted upload).
   * Returns the transfer status; `transferId` is included for resume.
   */
  async uploadFiles(
    files: { relPath: string; data: Buffer }[],
    chunkSize = 4 * 1024 * 1024,
    options: { resumeTransferId?: string; chunkLimit?: number; complete?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    const { suite, keys } = this.#requireReady();
    requireChunkSize(chunkSize);
    if (!Array.isArray(files) || files.length === 0 || files.length > 100) {
      throw new Error('files must contain 1..100 entries');
    }
    if (options.chunkLimit !== undefined
      && (!Number.isSafeInteger(options.chunkLimit) || options.chunkLimit < 0)) {
      throw new RangeError('chunkLimit must be a non-negative integer');
    }
    if (options.resumeTransferId) requireUuid(options.resumeTransferId, 'resumeTransferId');
    let transferId: string;
    let doneBitmaps: (Buffer | undefined)[] = [];
    if (options.resumeTransferId) {
      transferId = options.resumeTransferId;
      const status = await this.resumeTransfer(transferId);
      const remote = status.files as Record<string, unknown>[];
      if (!Array.isArray(remote) || remote.length !== files.length) {
        throw new Error('resume manifest mismatch: file count differs');
      }
      remote.forEach((f, i) => {
        if (Number(f.size) !== (files[i]?.data.length ?? -1)
          || Number(f.chunkSize) !== chunkSize) {
          throw new Error(`resume manifest mismatch for file ${i} (size/chunkSize)`);
        }
      });
      doneBitmaps = remote.map((f) => Buffer.from(String(f.bitmap ?? ''), 'base64'));
      if (status.status === 'done') return { ...status, transferId };
    } else {
      transferId = await this.#createTransfer(files.map((f) => ({
        relPath: f.relPath, size: f.data.length,
        sha256: crypto.createHash('sha256').update(f.data).digest('hex'), chunkSize,
      })));
    }
    const isDone = (fileIdx: number, chunkIdx: number): boolean => {
      const bm = doneBitmaps[fileIdx];
      if (!bm) return false;
      const byte = bm[Math.floor(chunkIdx / 8)] ?? 0;
      return (byte & (1 << (chunkIdx % 8))) !== 0;
    };
    for (let fileIdx = 0; fileIdx < files.length; fileIdx++) {
      const data = files[fileIdx]?.data as Buffer;
      const totalChunks = data.length === 0 ? 0 : Math.ceil(data.length / chunkSize);
      if (totalChunks === 0) continue;
      const enc = new ChunkEncryptor(keys.c2sKey, {
        suite, direction: 'C2S', transferId: uuidToBytes(transferId),
        epoch: 0, totalChunks: BigInt(totalChunks), fileIndex: fileIdx,
      });
      let sent = 0;
      for (let i = 0; i < totalChunks; i++) {
        if (isDone(fileIdx, i)) continue;
        if (options.chunkLimit !== undefined && sent >= options.chunkLimit) break;
        const slice = data.subarray(i * chunkSize, Math.min(data.length, (i + 1) * chunkSize));
        const frame = enc.encrypt(BigInt(i), Buffer.from(slice), i === totalChunks - 1 ? FLAG_FINAL : 0);
        await this.#request('PUT', `/api/v1/transfers/${transferId}/files/${fileIdx}/chunks/${i}`,
          undefined, frame, 120_000);
        sent++;
      }
      enc.zeroize();
    }
    if (options.complete === false) {
      const status = await this.status(transferId);
      return { ...status, transferId };
    }
    const result = await this.#request('POST', `/api/v1/transfers/${transferId}/complete`, {});
    return { ...result, transferId };
  }

  sendFiles(
    files: { relPath: string; data: Buffer }[],
    chunkSize = 4 * 1024 * 1024,
    options: { resumeTransferId?: string } = {},
  ): Promise<Record<string, unknown>> {
    return this.uploadFiles(files, chunkSize, options);
  }

  sendBuffer(relPath: string, data: Buffer, chunkSize = 4 * 1024 * 1024): Promise<Record<string, unknown>> {
    return this.sendFiles([{ relPath, data }], chunkSize);
  }

  async sendFile(filePath: string, relPath = path.basename(filePath), chunkSize = 4 * 1024 * 1024): Promise<Record<string, unknown>> {
    const { suite, keys } = this.#requireReady();
    requireChunkSize(chunkSize);
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) throw new Error(`not a file: ${filePath}`);
    const hash = crypto.createHash('sha256');
    for await (const data of createReadStream(filePath)) hash.update(data as Buffer);
    const transferId = await this.#createTransfer([{
      relPath, size: stat.size, sha256: hash.digest('hex'), chunkSize,
    }]);
    const totalChunks = stat.size === 0 ? 0 : Math.ceil(stat.size / chunkSize);
    if (totalChunks > 0) {
      const enc = new ChunkEncryptor(keys.c2sKey, {
        suite, direction: 'C2S', transferId: uuidToBytes(transferId),
        epoch: 0, totalChunks: BigInt(totalChunks), fileIndex: 0,
      });
      const handle = await fs.open(filePath, 'r');
      try {
        for (let i = 0; i < totalChunks; i++) {
          const len = Math.min(chunkSize, stat.size - i * chunkSize);
          const buf = Buffer.alloc(len);
          const { bytesRead } = await handle.read(buf, 0, len, i * chunkSize);
          if (bytesRead !== len) throw new Error(`short read on ${filePath}`);
          const frame = enc.encrypt(BigInt(i), buf, i === totalChunks - 1 ? FLAG_FINAL : 0);
          await this.#request('PUT', `/api/v1/transfers/${transferId}/files/0/chunks/${i}`,
            undefined, frame, 120_000);
        }
      } finally { await handle.close(); enc.zeroize(); }
    }
    return this.#request('POST', `/api/v1/transfers/${transferId}/complete`, {});
  }

  async sendText(text: string): Promise<void> {
    const { suite, keys } = this.#requireReady();
    if (Buffer.byteLength(text, 'utf8') > 1024 * 1024) {
      throw new Error('text snippet over 1 MiB');
    }
    const transferId = crypto.randomUUID();
    const frame = encryptChunk(keys.c2sKey, {
      suite, direction: 'C2S', transferId: uuidToBytes(transferId),
      epoch: 0, chunkIndex: 0n, totalChunks: 1n, flags: FLAG_FINAL, fileIndex: 255,
    }, Buffer.from(text, 'utf8'));
    await this.#request('POST', '/api/v1/text', { transferId, frame: frame.toString('base64') });
  }

  /** Download a host-shared file; SHA-256 verified before it lands. */
  async download(
    shareId: string, destPath: string, maxBytes = 100 * 1024 * 1024 * 1024,
  ): Promise<{ name: string; size: number; sha256: string; destPath: string }> {
    const { suite, keys } = this.#requireReady();
    requireUuid(shareId, 'shareId');
    // Fail before downloading gigabytes into a destination that exists.
    const existing = await fs.lstat(destPath).catch(() => undefined);
    if (existing) throw new Error(`destination already exists: ${destPath}`);
    const manifestRes = await this.#request('GET', `/api/v1/shares/${shareId}`);
    let manifest: Record<string, unknown>;
    try {
      const plain = decryptChunk(keys.s2cKey, {
        suite, direction: 'S2C', transferId: uuidToBytes(shareId),
        epoch: 0, chunkIndex: 0n, totalChunks: 1n, flags: FLAG_FINAL, fileIndex: 253,
      }, Buffer.from(String(manifestRes.frame ?? ''), 'base64'));
      manifest = JSON.parse(plain.toString('utf8')) as Record<string, unknown>;
    } catch { throw new Error('share manifest did not open'); }
    const name = String(manifest.name ?? '');
    const size = Number(manifest.size);
    const sha256 = String(manifest.sha256 ?? '');
    const chunkSize = Number(manifest.chunkSize);
    const totalChunks = Number(manifest.totalChunks);
    if (!name || !Number.isSafeInteger(size) || size < 0
      || !/^[0-9a-f]{64}$/.test(sha256)
      || !Number.isSafeInteger(chunkSize) || chunkSize < 64 * 1024 || chunkSize > 16 * 1024 * 1024
      || totalChunks !== (size === 0 ? 0 : Math.ceil(size / chunkSize))) {
      throw new Error('invalid share manifest');
    }
    if (size > maxBytes) throw new Error(`shared file exceeds ${maxBytes} byte download cap`);
    await fs.mkdir(path.dirname(path.resolve(destPath)), { recursive: true });
    const tmpPath = `${destPath}.bylane-part-${crypto.randomUUID()}`;
    const handle = await fs.open(tmpPath, 'wx', 0o600);
    try {
      if (size > 0) await handle.truncate(size);
      for (let i = 0; i < totalChunks; i++) {
        const frame = await this.#requestRaw(
          `/api/v1/shares/${shareId}/chunks/${i}`, chunkSize + 1024);
        const plain = decryptChunk(keys.s2cKey, {
          suite, direction: 'S2C', transferId: uuidToBytes(shareId),
          epoch: 0, chunkIndex: BigInt(i), totalChunks: BigInt(totalChunks),
          flags: i === totalChunks - 1 ? FLAG_FINAL : 0, fileIndex: 0,
        }, frame);
        const expected = Math.min(chunkSize, size - i * chunkSize);
        if (plain.length !== expected) throw new Error(`chunk ${i} length mismatch`);
        await handle.write(plain, 0, plain.length, i * chunkSize);
      }
    } catch (err) {
      await handle.close().catch(() => undefined);
      await fs.rm(tmpPath, { force: true });
      throw err;
    }
    await handle.close();
    const hash = crypto.createHash('sha256');
    for await (const data of createReadStream(tmpPath)) hash.update(data as Buffer);
    if (hash.digest('hex') !== sha256) {
      await fs.rm(tmpPath, { force: true });
      throw new Error('download integrity check failed (SHA-256 mismatch); nothing saved');
    }
    // Never overwrite: link fails if dest exists, then drop the temp name.
    try {
      await fs.link(tmpPath, destPath);
    } catch (err) {
      await fs.rm(tmpPath, { force: true });
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new Error(`destination already exists: ${destPath}`);
      }
      throw err;
    }
    await fs.rm(tmpPath, { force: true });
    return { name, size, sha256, destPath };
  }

  // ---- project sync (sealed RPC + blob chunks; see sync.ts) --------------

  /**
   * One sealed sync RPC: the JSON payload is an AEAD frame (C2S,
   * fileIndex 252) under a fresh per-RPC transferId, and the reply is
   * sealed S2C under the same id — filenames, hashes, claims and
   * presence never cross the wire in plaintext. Requires the same
   * handshake + PIN proof + SAS confirmation as transfers; the server
   * enforces its side of the SAS gate regardless of confirmSas() here.
   */
  async syncRpc(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const { suite, keys } = this.#requireReady();
    const transferId = crypto.randomUUID();
    const frame = encryptChunk(keys.c2sKey, {
      suite, direction: 'C2S', transferId: uuidToBytes(transferId),
      epoch: 0, chunkIndex: 0n, totalChunks: 1n, flags: FLAG_FINAL,
      fileIndex: SYNC_RPC_FILE_INDEX,
    }, Buffer.from(JSON.stringify(payload), 'utf8'));
    const res = await this.#request('POST', '/api/v1/sync/rpc', {
      transferId, frame: frame.toString('base64'),
    }, undefined, 120_000, 32 * 1024 * 1024);
    let plain: Buffer;
    try {
      plain = decryptChunk(keys.s2cKey, {
        suite, direction: 'S2C', transferId: uuidToBytes(transferId),
        epoch: 0, chunkIndex: 0n, totalChunks: 1n, flags: FLAG_FINAL,
        fileIndex: SYNC_RPC_FILE_INDEX,
      }, Buffer.from(String(res.frame ?? ''), 'base64'));
    } catch { throw new Error('sync RPC reply did not open'); }
    const parsed = JSON.parse(plain.toString('utf8')) as Record<string, unknown>;
    if (parsed.ok === false) {
      const err = (parsed.error ?? {}) as Record<string, unknown>;
      throw new Error(`SYNC_${String(err.code ?? 'ERROR')}: ${String(err.message ?? 'sync RPC failed')}`);
    }
    return parsed;
  }

  /** Upload one AEAD chunk of a sync blob begun via syncRpc beginUpload. */
  async syncPutBlobChunk(
    uploadId: string, chunkIndex: number, totalChunks: number, data: Buffer,
  ): Promise<void> {
    const { suite, keys } = this.#requireReady();
    requireUuid(uploadId, 'uploadId');
    if (!Number.isSafeInteger(totalChunks) || totalChunks < 1
      || !Number.isSafeInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= totalChunks) {
      throw new RangeError('chunkIndex/totalChunks out of range');
    }
    const frame = encryptChunk(keys.c2sKey, {
      suite, direction: 'C2S', transferId: uuidToBytes(uploadId),
      epoch: 0, chunkIndex: BigInt(chunkIndex), totalChunks: BigInt(totalChunks),
      flags: chunkIndex === totalChunks - 1 ? FLAG_FINAL : 0,
      fileIndex: SYNC_BLOB_FILE_INDEX,
    }, data);
    const body = await this.#requestRaw(
      `/api/v1/sync/blob/${uploadId}/chunks/${chunkIndex}`,
      64 * 1024, 'PUT', frame);
    const parsed = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
    if (parsed.ok !== true) throw new Error('sync chunk upload was not acknowledged');
  }

  /** Download and open one AEAD chunk of a sync blob (beginDownload). */
  async syncGetBlobChunk(
    downloadId: string, chunkIndex: number, totalChunks: number, chunkSize: number,
  ): Promise<Buffer> {
    const { suite, keys } = this.#requireReady();
    requireUuid(downloadId, 'downloadId');
    if (!Number.isSafeInteger(totalChunks) || totalChunks < 1
      || !Number.isSafeInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= totalChunks) {
      throw new RangeError('chunkIndex/totalChunks out of range');
    }
    requireChunkSize(chunkSize);
    const frame = await this.#requestRaw(
      `/api/v1/sync/blob/${downloadId}/chunks/${chunkIndex}`, chunkSize + 1024);
    return decryptChunk(keys.s2cKey, {
      suite, direction: 'S2C', transferId: uuidToBytes(downloadId),
      epoch: 0, chunkIndex: BigInt(chunkIndex), totalChunks: BigInt(totalChunks),
      flags: chunkIndex === totalChunks - 1 ? FLAG_FINAL : 0,
      fileIndex: SYNC_BLOB_FILE_INDEX,
    }, frame);
  }

  async status(transferId: string): Promise<Record<string, unknown>> {
    return this.#request('GET', `/api/v1/transfers/${requireUuid(transferId, 'transferId')}`);
  }

  async cancel(transferId: string): Promise<void> {
    await this.#request('DELETE', `/api/v1/transfers/${requireUuid(transferId, 'transferId')}`);
  }

  async close(): Promise<void> {
    try { if (this.#authed) await this.#request('POST', '/api/v1/auth/logout', {}); }
    catch { /* already gone */ }
    this.#keys?.zeroize();
    this.#keys = undefined; this.#suite = undefined;
    this.#cookie = ''; this.#csrf = ''; this.#authed = false; this.#sasConfirmed = false;
  }
}
