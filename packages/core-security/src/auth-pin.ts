import crypto from 'node:crypto';
import { promisify } from 'node:util';

// Pairing PIN + QR fragment-token guard.
//
// Review fixes baked in:
// - Every operation is serialised through one queue. Without that, parallel
//   guesses all pass the lock check before any failure is recorded (60
//   concurrent guesses against a 5-attempt lockout, reproduced), and
//   concurrent rotate() calls interleave salt/hash pairs so neither PIN
//   verifies. Serialising also caps concurrent scrypt (CPU DoS).
// - rotate() builds the new state fully, then swaps it atomically, and
//   delivers credentials via onRotate instead of silently locking the host
//   out. A throwing onRotate callback cannot crash the guard.
// - scrypt maxmem is raised: N=32768,r=8 exceeds Node's 32 MiB default and
//   the PRD draft parameters throw ERR_CRYPTO_INVALID_SCRYPT_PARAMS.
const scryptAsync = promisify(crypto.scrypt) as (
  password: string, salt: Buffer, keylen: number, options: crypto.ScryptOptions,
) => Promise<Buffer>;
const SCRYPT_OPTS: crypto.ScryptOptions = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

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

/**
 * Proof of PIN/ticket knowledge inside an established E2EE channel, so the
 * secret itself never crosses the wire (a passive LAN sniffer previously
 * learned the PIN from the plaintext auth request). proofKey must be
 * session-bound (derived from the handshake secret); without it the proof
 * cannot be brute-forced offline.
 */
export function computePairingProof(
  kind: 'pin' | 'ticket', secret: string, proofKey: Buffer,
): Buffer {
  return crypto.createHmac('sha256', proofKey)
    .update(`bylane-v2-${kind}-proof\0`).update(secret).digest();
}

export class PairingAuthGuard {
  #pinPlain = '';
  #ticketPlain = '';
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
  #queue: Promise<unknown> = Promise.resolve();
  #pending = 0;
  #wiped = false;
  #ready: Promise<PairingCredentials>;

  constructor(options: PairingAuthOptions = {}) {
    this.#ttlMs = options.ttlMs ?? 10 * 60_000;
    this.#maxIpFails = options.maxIpFails ?? 5;
    this.#maxGlobalFails = options.maxGlobalFails ?? 15;
    this.#onRotate = options.onRotate;
    this.#now = options.now ?? Date.now;
    this.#ready = this.#enqueue(() => this.#rotateLocked('initial'));
    // Prevent an unhandled rejection if the caller awaits ready() late;
    // ready() still surfaces the error to whoever does await it.
    this.#ready.catch(() => undefined);
  }

  ready(): Promise<PairingCredentials> { return this.#ready; }
  get expiresAt(): number { return this.#expiresAt; }

  #enqueue<T>(fn: () => Promise<T>): Promise<T> {
    // Bound the queue: operations are serialised (scrypt for verifyPin),
    // so a guess flood must not accumulate unbounded pending work or
    // starve legitimate pairing behind thousands of queued attempts.
    if (this.#pending >= 64) {
      return Promise.reject(new Error('RATE_LIMITED:5'));
    }
    this.#pending++;
    const guarded = async (): Promise<T> => {
      // A rotate/verify queued before wipe() must not resurrect
      // credentials after the host shut the guard down.
      if (this.#wiped) throw new Error('PAIRING_EXPIRED');
      return fn();
    };
    const result = this.#queue.then(guarded, guarded);
    this.#queue = result.catch(() => undefined);
    return result.finally(() => { this.#pending--; });
  }

  rotate(reason: 'manual' | 'global-lockout' = 'manual'): Promise<PairingCredentials> {
    return this.#enqueue(() => this.#rotateLocked(reason));
  }

  async #rotateLocked(reason: 'initial' | 'manual' | 'global-lockout'): Promise<PairingCredentials> {
    const pin = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    const qrToken = crypto.randomBytes(32);
    const salt = crypto.randomBytes(16);
    const pinHash = await scryptAsync(pin, salt, 32, SCRYPT_OPTS);
    const qrTokenHash = crypto.createHash('sha3-256').update(qrToken).digest();
    // Atomic swap: no observer can see a mismatched salt/hash pair.
    this.#pinHash.fill(0);
    this.#qrTokenHash.fill(0);
    this.#salt = salt;
    this.#pinPlain = pin;
    this.#ticketPlain = qrToken.toString('base64url');
    this.#pinHash = pinHash;
    this.#qrTokenHash = qrTokenHash;
    this.#globalFailures = 0;
    this.#ipLocks.clear();
    this.#expiresAt = this.#now() + this.#ttlMs;
    const creds = { pin, qrFragmentToken: qrToken.toString('base64url'), expiresAt: this.#expiresAt };
    qrToken.fill(0);
    try { this.#onRotate?.(creds, reason); } catch { /* host callback must not break the guard */ }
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
      await this.#rotateLocked('global-lockout');
      return;
    }
    const rec = this.#ipLocks.get(ip) ?? { failures: 0, lockedUntil: 0 };
    // Decay: a lockout that has fully expired resets the escalation.
    if (rec.lockedUntil > 0 && this.#now() >= rec.lockedUntil) rec.failures = 0;
    rec.failures++;
    if (rec.failures >= this.#maxIpFails) {
      const step = Math.min(rec.failures - this.#maxIpFails, BACKOFF_MS.length - 1);
      rec.lockedUntil = this.#now() + (BACKOFF_MS[step] as number);
    }
    this.#ipLocks.set(ip, rec);
    // Bound lock-table growth from many source addresses: drop records
    // that are neither locked nor near lockout, then oldest first.
    if (this.#ipLocks.size > 1024) {
      for (const [key, value] of this.#ipLocks) {
        if (this.#ipLocks.size <= 1024) break;
        if (key !== ip && this.#now() >= value.lockedUntil) this.#ipLocks.delete(key);
      }
      for (const key of this.#ipLocks.keys()) {
        if (this.#ipLocks.size <= 1024) break;
        if (key !== ip) this.#ipLocks.delete(key);
      }
    }
  }

  #recordSuccess(ip: string): void {
    this.#ipLocks.delete(ip);
    this.#globalFailures = 0;
  }

  verifyPin(ip: string, candidatePin: string): Promise<boolean> {
    return this.#enqueue(async () => {
      this.#assertNotLocked(ip);
      if (!/^\d{6}$/.test(candidatePin)) { await this.#recordFailure(ip); return false; }
      const candidateHash = await scryptAsync(candidatePin, this.#salt, 32, SCRYPT_OPTS);
      const ok = candidateHash.length === this.#pinHash.length
        && crypto.timingSafeEqual(candidateHash, this.#pinHash);
      candidateHash.fill(0);
      if (!ok) { await this.#recordFailure(ip); return false; }
      this.#recordSuccess(ip);
      return true;
    });
  }

  verifyQrToken(ip: string, tokenB64Url: string): Promise<boolean> {
    return this.#enqueue(async () => {
      this.#assertNotLocked(ip);
      const raw = Buffer.from(tokenB64Url, 'base64url');
      if (raw.length !== 32) { raw.fill(0); await this.#recordFailure(ip); return false; }
      const digest = crypto.createHash('sha3-256').update(raw).digest();
      raw.fill(0);
      const ok = crypto.timingSafeEqual(digest, this.#qrTokenHash);
      digest.fill(0);
      if (!ok) { await this.#recordFailure(ip); return false; }
      this.#recordSuccess(ip);
      return true;
    });
  }

  /** Verify an in-channel pairing proof; same lockout accounting as
   *  verifyPin/verifyQrToken. The secret never leaves either side. */
  verifyProof(ip: string, kind: 'pin' | 'ticket', proof: Buffer, proofKey: Buffer): Promise<boolean> {
    return this.#enqueue(async () => {
      this.#assertNotLocked(ip);
      const secret = kind === 'pin' ? this.#pinPlain : this.#ticketPlain;
      const expected = computePairingProof(kind, secret, proofKey);
      const ok = proof.length === expected.length && crypto.timingSafeEqual(proof, expected);
      expected.fill(0);
      if (!ok) { await this.#recordFailure(ip); return false; }
      this.#recordSuccess(ip);
      return true;
    });
  }

  wipe(): void {
    this.#wiped = true;
    this.#pinPlain = ''; this.#ticketPlain = '';
    this.#pinHash.fill(0); this.#qrTokenHash.fill(0); this.#salt.fill(0);
    this.#expiresAt = 0; this.#ipLocks.clear();
  }
}
