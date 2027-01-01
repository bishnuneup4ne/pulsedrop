import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  generateXWingKeyPair, xwingDecapsulate, deriveSessionKeys, transcriptHash,
  generateDualIdentity, signDual, verifyDual, selectFastSuite, suiteById,
  ChunkEncryptor, encryptChunk, FLAG_FINAL,
  type SuiteSpec, type DualIdentityKeys, type SessionKeys,
} from '../../core-security/src/index.ts';

export interface HandshakeResult {
  sasPin: string;
  sasPhrase: string;
  sessionId: string;
  suite: SuiteSpec;
}

export class ByLaneClient {
  #base: string;
  #cookie = '';
  #csrf = '';
  #identity: DualIdentityKeys;
  #suite: SuiteSpec | undefined;
  #keys: SessionKeys | undefined;
  #sasConfirmed = false;
  sessionId = '';

  constructor(baseUrl: string, identity?: DualIdentityKeys) {
    this.#base = baseUrl.replace(/\/$/, '');
    this.#identity = identity ?? generateDualIdentity();
  }

  async #request(method: string, route: string, body?: unknown, raw?: Buffer): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = {};
    if (this.#cookie) headers.cookie = this.#cookie;
    if (this.#csrf && method !== 'GET') headers['x-bylane-csrf'] = this.#csrf;
    let payload: string | Buffer | undefined;
    if (raw) { payload = raw; headers['content-type'] = 'application/octet-stream'; }
    else if (body !== undefined) { payload = JSON.stringify(body); headers['content-type'] = 'application/json'; }
    const res = await fetch(`${this.#base}${route}`, { method, headers, body: payload as never });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) this.#cookie = setCookie.split(';')[0] as string;
    const text = await res.text();
    const json = text ? JSON.parse(text) as Record<string, unknown> : {};
    if (!res.ok) {
      const err = (json.error ?? {}) as Record<string, unknown>;
      throw new Error(`${res.status} ${String(err.code ?? 'ERROR')}: ${String(err.message ?? text)}`);
    }
    return json;
  }

  async authPin(pin: string): Promise<void> {
    const r = await this.#request('POST', '/api/v1/auth/pin', { pin });
    this.#csrf = String(r.csrfToken); this.sessionId = String(r.sessionId);
  }

  async authTicket(ticket: string): Promise<void> {
    const r = await this.#request('POST', '/api/v1/auth/ticket', { ticket });
    this.#csrf = String(r.csrfToken); this.sessionId = String(r.sessionId);
  }

  /**
   * X-Wing handshake with dual-signature identity binding both ways.
   * Returns the SAS; the caller must show it to the user and call
   * confirmSas() before any transfer is allowed.
   */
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
    this.#sasConfirmed = false;
    if (this.#keys.sasPhrase !== String(r.sasPhrase) || this.#keys.sasPin !== String(r.sasPin)) {
      throw new Error('SAS mismatch — possible MITM, aborting');
    }
    return { sasPin: this.#keys.sasPin, sasPhrase: this.#keys.sasPhrase, sessionId: String(r.sessionId), suite: chosen };
  }

  confirmSas(): void { this.#sasConfirmed = true; }

  #requireReady(): { suite: SuiteSpec; keys: SessionKeys } {
    if (!this.#suite || !this.#keys) throw new Error('handshake first');
    if (!this.#sasConfirmed) throw new Error('confirm the SAS code with the user before transferring');
    return { suite: this.#suite, keys: this.#keys };
  }

  async sendBuffer(relPath: string, data: Buffer, chunkSize = 4 * 1024 * 1024): Promise<Record<string, unknown>> {
    const { suite, keys } = this.#requireReady();
    const sha256 = crypto.createHash('sha256').update(data).digest('hex');
    const created = await this.#request('POST', '/api/v1/transfers', {
      files: [{ relPath, size: data.length, sha256, chunkSize }],
    });
    const transferId = String(created.transferId);
    const totalChunks = data.length === 0 ? 0 : Math.ceil(data.length / chunkSize);
    if (totalChunks > 0) {
      const enc = new ChunkEncryptor(keys.c2sKey, {
        suite, direction: 'C2S',
        transferId: Buffer.from(transferId.replaceAll('-', ''), 'hex'),
        epoch: 0, totalChunks: BigInt(totalChunks),
      });
      for (let i = 0; i < totalChunks; i++) {
        const slice = data.subarray(i * chunkSize, Math.min(data.length, (i + 1) * chunkSize));
        const frame = enc.encrypt(BigInt(i), Buffer.from(slice), i === totalChunks - 1 ? FLAG_FINAL : 0);
        await this.#request('PUT', `/api/v1/transfers/${transferId}/files/0/chunks/${i}`, undefined, frame);
      }
      enc.zeroize();
    }
    return this.#request('POST', `/api/v1/transfers/${transferId}/complete`, {});
  }

  /** Stream a file from disk: hash pass, then chunked encrypted upload. */
  async sendFile(filePath: string, relPath = path.basename(filePath), chunkSize = 4 * 1024 * 1024): Promise<Record<string, unknown>> {
    const { suite, keys } = this.#requireReady();
    const stat = await fs.stat(filePath);
    const hash = crypto.createHash('sha256');
    for await (const data of createReadStream(filePath)) hash.update(data as Buffer);
    const created = await this.#request('POST', '/api/v1/transfers', {
      files: [{ relPath, size: stat.size, sha256: hash.digest('hex'), chunkSize }],
    });
    const transferId = String(created.transferId);
    const totalChunks = stat.size === 0 ? 0 : Math.ceil(stat.size / chunkSize);
    if (totalChunks > 0) {
      const enc = new ChunkEncryptor(keys.c2sKey, {
        suite, direction: 'C2S',
        transferId: Buffer.from(transferId.replaceAll('-', ''), 'hex'),
        epoch: 0, totalChunks: BigInt(totalChunks),
      });
      const handle = await fs.open(filePath, 'r');
      try {
        for (let i = 0; i < totalChunks; i++) {
          const len = Math.min(chunkSize, stat.size - i * chunkSize);
          const buf = Buffer.alloc(len);
          await handle.read(buf, 0, len, i * chunkSize);
          const frame = enc.encrypt(BigInt(i), buf, i === totalChunks - 1 ? FLAG_FINAL : 0);
          await this.#request('PUT', `/api/v1/transfers/${transferId}/files/0/chunks/${i}`, undefined, frame);
        }
      } finally { await handle.close(); enc.zeroize(); }
    }
    return this.#request('POST', `/api/v1/transfers/${transferId}/complete`, {});
  }

  async sendText(text: string): Promise<void> {
    const { suite, keys } = this.#requireReady();
    const transferId = crypto.randomUUID();
    const frame = encryptChunk(keys.c2sKey, {
      suite, direction: 'C2S',
      transferId: Buffer.from(transferId.replaceAll('-', ''), 'hex'),
      epoch: 0, chunkIndex: 0n, totalChunks: 1n, flags: FLAG_FINAL,
    }, Buffer.from(text, 'utf8'));
    await this.#request('POST', '/api/v1/text', { transferId, frame: frame.toString('base64') });
  }

  async status(transferId: string): Promise<Record<string, unknown>> {
    return this.#request('GET', `/api/v1/transfers/${transferId}`);
  }

  async cancel(transferId: string): Promise<void> {
    await this.#request('DELETE', `/api/v1/transfers/${transferId}`);
  }

  close(): void { this.#keys?.zeroize(); }
}
