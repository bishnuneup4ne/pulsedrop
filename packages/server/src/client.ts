import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  generateXWingKeyPair, xwingDecapsulate, deriveSessionKeys, transcriptHash,
  generateDualIdentity, signDual, verifyDual, selectFastSuite, suiteById,
  ChunkEncryptor, encryptChunk, computePairingProof, FLAG_FINAL,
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

  async sendFiles(
    files: { relPath: string; data: Buffer }[], chunkSize = 4 * 1024 * 1024,
  ): Promise<Record<string, unknown>> {
    const { suite, keys } = this.#requireReady();
    const transferId = await this.#createTransfer(files.map((f) => ({
      relPath: f.relPath, size: f.data.length,
      sha256: crypto.createHash('sha256').update(f.data).digest('hex'), chunkSize,
    })));
    for (let fileIdx = 0; fileIdx < files.length; fileIdx++) {
      const data = files[fileIdx]?.data as Buffer;
      const totalChunks = data.length === 0 ? 0 : Math.ceil(data.length / chunkSize);
      if (totalChunks === 0) continue;
      const enc = new ChunkEncryptor(keys.c2sKey, {
        suite, direction: 'C2S', transferId: uuidToBytes(transferId),
        epoch: 0, totalChunks: BigInt(totalChunks), fileIndex: fileIdx,
      });
      for (let i = 0; i < totalChunks; i++) {
        const slice = data.subarray(i * chunkSize, Math.min(data.length, (i + 1) * chunkSize));
        const frame = enc.encrypt(BigInt(i), Buffer.from(slice), i === totalChunks - 1 ? FLAG_FINAL : 0);
        await this.#request('PUT', `/api/v1/transfers/${transferId}/files/${fileIdx}/chunks/${i}`,
          undefined, frame, 120_000);
      }
      enc.zeroize();
    }
    return this.#request('POST', `/api/v1/transfers/${transferId}/complete`, {});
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
