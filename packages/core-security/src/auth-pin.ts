import crypto from 'node:crypto';
import { promisify } from 'node:util';

// Pairing PIN + QR fragment-token guard.
// Fixes vs draft: scrypt runs async (scryptSync lets an attacker stall the
// event loop), global-failure rotation RETURNS the new credentials via
// onRotate instead of silently locking the legitimate host out, and
// maxmem is raised — N=32768,r=8 exceeds Node's 32 MiB default and the
// draft parameters throw ERR_CRYPTO_INVALID_SCRYPT_PARAMS as written.
const scryptAsync = promisify(crypto.scrypt) as (
  password: string, salt: Buffer, keylen: number, options: crypto.ScryptOptions,
) => Promise<Buffer>;

export interface PairingCredentials { pin: string; qrFragmentToken: string; expiresAt: number }
export interface PairingAuthOptions {
  ttlMs?: number;
  maxIpFails?: number;
  maxGlobalFails?: number;
  onRotate?: (creds: PairingCredentials, reason: 'initial' | 'manual' | 'global-lockout') => void;
  now?: () => number;
}

interface LockRecord { failures: number; lockedUntil: number }
const BACKOFF_MS = [30_000, 120_000, 600_000, 1_800_000, 3_600_000];

export class PairingAuthGuard {
  #pinHash: Buffer = Buffer.alloc(0);
  #salt: Buffer = Buffer.alloc(0);
  #qrTokenHash: Buffer = Buffer.alloc(0);
  #ipLocks = new Map<string, LockRecord>();
  #globalFailures = 0;
  #expiresAt = 0;
  #ttlMs: number;
  #maxIpFails: number;
  #maxGlobalFails: number;
  #onRotate?: PairingAuthOptions['onRotate'];
  #now: () => number;
  #ready: Promise<PairingCredentials>;

  constructor(options: PairingAuthOptions = {}) {
    this.#ttlMs = options.ttlMs ?? 10 * 60_000;
    this.#maxIpFails = options.maxIpFails ?? 5;
    this.#maxGlobalFails = options.maxGlobalFails ?? 15;
    this.#onRotate = options.onRotate;
    this.#now = options.now ?? Date.now;
    this.#ready = this.rotate('initial');
  }

  /** Resolves once the initial PIN hash exists. Await before serving. */
  ready(): Promise<PairingCredentials> { return this.#ready; }
  get expiresAt(): number { return this.#expiresAt; }

  async rotate(reason: 'initial' | 'manual' | 'global-lockout' = 'manual'): Promise<PairingCredentials> {
    const pin = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    const qrToken = crypto.randomBytes(32);
    this.#salt = crypto.randomBytes(16);
    const pinHash = await scryptAsync(pin, this.#salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
    this.#pinHash.fill(0);
    this.#qrTokenHash.fill(0);
    this.#pinHash = pinHash;
    this.#qrTokenHash = crypto.createHash('sha3-256').update(qrToken).digest();
    this.#globalFailures = 0;
    this.#ipLocks.clear();
    this.#expiresAt = this.#now() + this.#ttlMs;
    const creds = { pin, qrFragmentToken: qrToken.toString('base64url'), expiresAt: this.#expiresAt };
    qrToken.fill(0);
    this.#onRotate?.(creds, reason);
    return creds;
  }

  #assertNotLocked(ip: string): void {
    if (this.#now() > this.#expiresAt) throw new Error('PAIRING_EXPIRED');
    const rec = this.#ipLocks.get(ip);
    if (rec && this.#now() < rec.lockedUntil) {
      throw new Error(`RATE_LIMITED:${Math.ceil((rec.lockedUntil - this.#now()) / 1000)}`);
    }
  }

  async #recordFailure(ip: string): Promise<void> {
    this.#globalFailures++;
    if (this.#globalFailures >= this.#maxGlobalFails) {
      await this.rotate('global-lockout'); // new creds reach host via onRotate
      return;
    }
    const rec = this.#ipLocks.get(ip) ?? { failures: 0, lockedUntil: 0 };
    rec.failures++;
    if (rec.failures >= this.#maxIpFails) {
      const step = Math.min(rec.failures - this.#maxIpFails, BACKOFF_MS.length - 1);
      rec.lockedUntil = this.#now() + (BACKOFF_MS[step] as number);
    }
    this.#ipLocks.set(ip, rec);
  }

  async verifyPin(ip: string, candidatePin: string): Promise<boolean> {
    await this.#ready;
    this.#assertNotLocked(ip);
    if (!/^\d{6}$/.test(candidatePin)) { await this.#recordFailure(ip); return false; }
    const candidateHash = await scryptAsync(candidatePin, this.#salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
    const ok = candidateHash.length === this.#pinHash.length
      && crypto.timingSafeEqual(candidateHash, this.#pinHash);
    candidateHash.fill(0);
    if (!ok) { await this.#recordFailure(ip); return false; }
    this.#ipLocks.delete(ip);
    return true;
  }

  async verifyQrToken(ip: string, tokenB64Url: string): Promise<boolean> {
    await this.#ready;
    this.#assertNotLocked(ip);
    const raw = Buffer.from(tokenB64Url, 'base64url');
    if (raw.length !== 32) { raw.fill(0); await this.#recordFailure(ip); return false; }
    const digest = crypto.createHash('sha3-256').update(raw).digest();
    raw.fill(0);
    const ok = crypto.timingSafeEqual(digest, this.#qrTokenHash);
    digest.fill(0);
    if (!ok) { await this.#recordFailure(ip); return false; }
    this.#ipLocks.delete(ip);
    return true;
  }

  wipe(): void {
    this.#pinHash.fill(0); this.#qrTokenHash.fill(0); this.#salt.fill(0);
    this.#expiresAt = 0; this.#ipLocks.clear();
  }
}
