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
import { requestSignature, uuidToBytes } from './server.ts';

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
  sessionId = '';

  constructor(baseUrl: string, identity?: DualIdentityKeys) {
    this.#base = baseUrl.replace(/\/$/, '');
    this.#identity = identity ?? generateDualIdentity();
  }

  async #request(
    method: string, route: string, body?: unknown, raw?: Buffer, timeoutMs = 30_000,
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
    const text = await res.text();
    if (text.length > 1024 * 1024) throw new Error('response too large');
    const json = text ? JSON.parse(text) as Record<string, unknown> : {};
    if (!res.ok) {
      const err = (json.error ?? {}) as Record<string, unknown>;
      throw new Error(`${res.status} ${String(err.code ?? 'ERROR')}: ${String(err.message ?? text)}`);
    }
    return json;
  }

  async #requestRaw(route: string, maxBytes: number): Promise<Buffer> {
    const headers: Record<string, string> = {};
    if (this.#cookie) headers.cookie = this.#cookie;
    if (this.#keys && this.#authed) {
      headers['x-bylane-auth'] = requestSignature(
        this.#keys.c2sKey, 'GET', route, Buffer.alloc(0));
    }
    const res = await fetch(`${this.#base}${route}`, {
      method: 'GET', headers, redirect: 'manual',
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) {
      const text = await res.text();
      let code = 'ERROR';
      try { code = String((JSON.parse(text).error ?? {}).code ?? code); } catch { /* keep */ }
      throw new Error(`${res.status} ${code}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) throw new Error('response too large');
    return buf;
  }

  async handshake(suite?: SuiteSpec): Promise<HandshakeResult> {
    const chosen = suite ?? selectFastSuite();
    const kp = generateXWingKeyPair();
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
    const shared = xwingDecapsulate(kp.skSeed, ct);
    kp.skSeed.fill(0);
    this.#keys?.zeroize();
    this.#keys = deriveSessionKeys(shared, th);
    shared.fill(0);
    this.#suite = chosen;
    this.#authed = false;
    this.#sasConfirmed = false;
    this.#csrf = String(r.csrfToken);
    this.sessionId = String(r.sessionId);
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

  authPin(pin: string): Promise<void> { return this.#prove('pin', pin); }
  authTicket(ticket: string): Promise<void> { return this.#prove('ticket', ticket); }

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
    return this.#request('POST', `/api/v1/transfers/${transferId}/resume`, {});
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
    const stat = await fs.stat(filePath);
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
    const transferId = crypto.randomUUID();
    const frame = encryptChunk(keys.c2sKey, {
      suite, direction: 'C2S', transferId: uuidToBytes(transferId),
      epoch: 0, chunkIndex: 0n, totalChunks: 1n, flags: FLAG_FINAL, fileIndex: 255,
    }, Buffer.from(text, 'utf8'));
    await this.#request('POST', '/api/v1/text', { transferId, frame: frame.toString('base64') });
  }

  /** Download a host-shared file; SHA-256 verified before it lands. */
  async download(
    shareId: string, destPath: string,
  ): Promise<{ name: string; size: number; sha256: string; destPath: string }> {
    const { suite, keys } = this.#requireReady();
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

  async status(transferId: string): Promise<Record<string, unknown>> {
    return this.#request('GET', `/api/v1/transfers/${transferId}`);
  }

  async cancel(transferId: string): Promise<void> {
    await this.#request('DELETE', `/api/v1/transfers/${transferId}`);
  }

  async close(): Promise<void> {
    try { if (this.#authed) await this.#request('POST', '/api/v1/auth/logout', {}); }
    catch { /* already gone */ }
    this.#keys?.zeroize();
    this.#keys = undefined; this.#suite = undefined;
    this.#cookie = ''; this.#csrf = ''; this.#authed = false; this.#sasConfirmed = false;
  }
}
