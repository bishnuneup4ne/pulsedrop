import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

// Hash-chained audit log (append-only JSONL), HMAC-keyed with logSalt.
//
// Honest scope (review finding): the chain detects edits, insertions and
// reordering by anyone who does not hold logSalt. It does NOT by itself
// detect truncation — a valid prefix verifies — unless the caller anchors
// checkpoint() somewhere the log writer cannot rewrite and later passes it
// to verify(checkpoint). Keep logSalt out of the log directory.
export interface AuditEvent {
  seq: number;
  ts: string;
  action: 'PAIR_OK' | 'PAIR_FAIL' | 'TRANSFER_DONE' | 'TRANSFER_FAIL'
    | 'SPOOF_BLOCKED' | 'PANIC_WIPE' | 'REVOKE'
    | 'HANDSHAKE' | 'SAS_CONFIRM' | 'TRANSFER_CANCEL' | 'TEXT_RECEIVED' | 'LOGOUT'
    | 'TRANSFER_RESUME' | 'SHARE_DOWNLOAD';
  subjectDigest: string; // salted, truncated — no raw filenames/IPs
  prevHash: string;
  entryHash: string;
}
export interface AuditCheckpoint { seq: number; lastHash: string }

const GENESIS = '0'.repeat(64);
const KNOWN_FIELDS = new Set(['seq', 'ts', 'action', 'subjectDigest', 'prevHash', 'entryHash']);
// One live instance per file per process; two instances would both append
// the same seq and permanently corrupt the chain (reproduced in review).
const OPEN_FILES = new Set<string>();

export class AuditChain {
  #filePath: string;
  #logSalt: Buffer;
  #lastHash = GENESIS;
  #seq = 0;
  #queue: Promise<unknown> = Promise.resolve();
  #pendingAppends = 0;
  #closed = false;
  #ready: Promise<void>;
  #recoverError: Error | undefined;
  recoveredTornTail = false;

  constructor(filePath: string, logSalt: Buffer) {
    if (logSalt.length < 16) throw new RangeError('logSalt must be at least 16 bytes');
    this.#filePath = path.resolve(filePath);
    if (OPEN_FILES.has(this.#filePath)) {
      throw new Error(`AuditChain already open for ${this.#filePath} in this process`);
    }
    OPEN_FILES.add(this.#filePath);
    this.#logSalt = Buffer.from(logSalt);
    this.#ready = this.#recover().catch((err: Error) => { this.#recoverError = err; });
  }

  async ready(): Promise<void> {
    await this.#ready;
    if (this.#recoverError) throw this.#recoverError;
  }

  close(): void {
    this.#closed = true;
    OPEN_FILES.delete(this.#filePath);
  }

  #entryHash(e: Omit<AuditEvent, 'entryHash'>): string {
    const canonical = JSON.stringify([e.seq, e.ts, e.action, e.subjectDigest, e.prevHash]);
    return crypto.createHmac('sha256', this.#logSalt).update(canonical).digest('hex');
  }

  async #recover(): Promise<void> {
    await fs.mkdir(path.dirname(this.#filePath), { recursive: true, mode: 0o700 });
    let content: string;
    try { content = await fs.readFile(this.#filePath, 'utf8'); }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    const lines = content.split('\n').filter(Boolean);
    if (lines.length === 0) return;
    let last: AuditEvent;
    try {
      last = JSON.parse(lines[lines.length - 1] as string) as AuditEvent;
    } catch {
      // Torn final line = crash mid-append. Quarantine it by truncating to
      // the last complete entry instead of crashing the process; the flag
      // lets the host surface that recovery happened.
      const good = lines.slice(0, -1);
      await fs.writeFile(this.#filePath, good.length ? good.join('\n') + '\n' : '', { mode: 0o600 });
      this.recoveredTornTail = true;
      if (good.length === 0) return;
      last = JSON.parse(good[good.length - 1] as string) as AuditEvent;
    }
    // A parseable but malformed tail is corruption/tampering, not a torn
    // write: fail closed instead of chaining appends onto garbage state
    // (seq: 'evil' used to poison every later entry).
    if (!last || typeof last !== 'object' || Array.isArray(last)
      || !Number.isSafeInteger(last.seq) || last.seq < 1
      || typeof last.entryHash !== 'string' || !/^[0-9a-f]{64}$/.test(last.entryHash)) {
      throw new Error('audit log tail is malformed; refusing to append');
    }
    this.#seq = last.seq;
    this.#lastHash = last.entryHash;
  }

  digestSubject(raw: string): string {
    return crypto.createHmac('sha256', this.#logSalt).update(raw).digest('hex').slice(0, 16);
  }

  checkpoint(): AuditCheckpoint { return { seq: this.#seq, lastHash: this.#lastHash }; }

  append(action: AuditEvent['action'], rawSubject: string): Promise<AuditEvent> {
    if (this.#closed) return Promise.reject(new Error('audit log is closed'));
    // Bound the queue: appends are fsync-serialised, so an event flood
    // (e.g. unauthenticated handshakes) must not grow memory unboundedly.
    if (this.#pendingAppends >= 4096) {
      return Promise.reject(new Error('audit append queue full'));
    }
    this.#pendingAppends++;
    const run = async (): Promise<AuditEvent> => {
      await this.ready();
      const base = {
        seq: this.#seq + 1,
        ts: new Date().toISOString(),
        action,
        subjectDigest: this.digestSubject(rawSubject),
        prevHash: this.#lastHash,
      };
      const entry: AuditEvent = { ...base, entryHash: this.#entryHash(base) };
      const handle = await fs.open(this.#filePath, 'a', 0o600);
      try {
        await handle.appendFile(JSON.stringify(entry) + '\n');
        await handle.sync();
      } finally { await handle.close(); }
      this.#seq = entry.seq;
      this.#lastHash = entry.entryHash;
      return entry;
    };
    const result = this.#queue.then(run, run);
    this.#queue = result.catch(() => undefined);
    return result.finally(() => { this.#pendingAppends--; });
  }

  async verify(
    expected?: AuditCheckpoint,
  ): Promise<{ valid: boolean; count: number; brokenAtSeq?: number; reason?: string }> {
    await this.#queue.catch(() => undefined);
    await this.ready();
    let content: string;
    try { content = await fs.readFile(this.#filePath, 'utf8'); }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return expected && expected.seq > 0
          ? { valid: false, count: 0, reason: 'log missing but checkpoint expects entries' }
          : { valid: true, count: 0 };
      }
      throw err;
    }
    const lines = content.trim().split('\n').filter(Boolean);
    let expectedPrev = GENESIS;
    for (let i = 0; i < lines.length; i++) {
      let ev: AuditEvent;
      try { ev = JSON.parse(lines[i] as string) as AuditEvent; }
      catch { return { valid: false, count: lines.length, brokenAtSeq: i + 1, reason: 'unparseable line' }; }
      if (!ev || typeof ev !== 'object' || Array.isArray(ev)) {
        return { valid: false, count: lines.length, brokenAtSeq: i + 1, reason: 'entry is not an object' };
      }
      if (Object.keys(ev).some((k) => !KNOWN_FIELDS.has(k))) {
        return { valid: false, count: lines.length, brokenAtSeq: ev.seq, reason: 'unknown field' };
      }
      if (ev.seq !== i + 1 || ev.prevHash !== expectedPrev) {
        return { valid: false, count: lines.length, brokenAtSeq: ev.seq, reason: 'sequence/chain break' };
      }
      const { entryHash, ...base } = ev;
      if (this.#entryHash(base) !== entryHash) {
        return { valid: false, count: lines.length, brokenAtSeq: ev.seq, reason: 'hash mismatch' };
      }
      expectedPrev = entryHash;
    }
    if (expected && (expected.seq !== lines.length || expected.lastHash !== expectedPrev)) {
      return { valid: false, count: lines.length, reason: 'checkpoint mismatch (truncated or extended)' };
    }
    return { valid: true, count: lines.length };
  }
}
