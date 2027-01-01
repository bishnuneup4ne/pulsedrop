import fs from 'node:fs/promises';
import crypto from 'node:crypto';

// Tamper-evident SHA3-256 hash-chained audit log (append-only JSONL).
// Fixes vs draft: state is recovered from the existing file on init (the
// draft restarted seq at 0, breaking verify() after any reboot), appends
// are serialised, and each append is fsynced before resolving.
export interface AuditEvent {
  seq: number;
  ts: string;
  action: 'PAIR_OK' | 'PAIR_FAIL' | 'TRANSFER_DONE' | 'TRANSFER_FAIL'
    | 'SPOOF_BLOCKED' | 'PANIC_WIPE' | 'REVOKE';
  subjectDigest: string; // salted, truncated — no raw filenames/IPs
  prevHash: string;
  entryHash: string;
}

const GENESIS = '0'.repeat(64);

function computeEntryHash(e: Omit<AuditEvent, 'entryHash'>): string {
  const canonical = JSON.stringify([e.seq, e.ts, e.action, e.subjectDigest, e.prevHash]);
  return crypto.createHash('sha3-256').update(canonical).digest('hex');
}

export class AuditChain {
  #filePath: string;
  #logSalt: Buffer;
  #lastHash = GENESIS;
  #seq = 0;
  #queue: Promise<unknown> = Promise.resolve();
  #ready: Promise<void>;

  constructor(filePath: string, logSalt: Buffer) {
    if (logSalt.length < 16) throw new RangeError('logSalt must be at least 16 bytes');
    this.#filePath = filePath;
    this.#logSalt = Buffer.from(logSalt);
    this.#ready = this.#recover();
  }

  async #recover(): Promise<void> {
    let content: string;
    try { content = await fs.readFile(this.#filePath, 'utf8'); }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    const lines = content.trim().split('\n').filter(Boolean);
    if (lines.length === 0) return;
    const last = JSON.parse(lines[lines.length - 1] as string) as AuditEvent;
    this.#seq = last.seq;
    this.#lastHash = last.entryHash;
  }

  ready(): Promise<void> { return this.#ready; }

  digestSubject(raw: string): string {
    return crypto.createHash('sha3-256').update(this.#logSalt).update(raw).digest('hex').slice(0, 16);
  }

  append(action: AuditEvent['action'], rawSubject: string): Promise<AuditEvent> {
    const run = async (): Promise<AuditEvent> => {
      await this.#ready;
      const base = {
        seq: this.#seq + 1,
        ts: new Date().toISOString(),
        action,
        subjectDigest: this.digestSubject(rawSubject),
        prevHash: this.#lastHash,
      };
      const entry: AuditEvent = { ...base, entryHash: computeEntryHash(base) };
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
    return result;
  }

  async verify(): Promise<{ valid: boolean; count: number; brokenAtSeq?: number }> {
    await this.#ready;
    let content: string;
    try { content = await fs.readFile(this.#filePath, 'utf8'); }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { valid: true, count: 0 };
      throw err;
    }
    const lines = content.trim().split('\n').filter(Boolean);
    let expectedPrev = GENESIS;
    for (let i = 0; i < lines.length; i++) {
      let ev: AuditEvent;
      try { ev = JSON.parse(lines[i] as string) as AuditEvent; }
      catch { return { valid: false, count: lines.length, brokenAtSeq: i + 1 }; }
      if (ev.seq !== i + 1 || ev.prevHash !== expectedPrev) {
        return { valid: false, count: lines.length, brokenAtSeq: ev.seq };
      }
      const { entryHash, ...base } = ev;
      if (computeEntryHash(base) !== entryHash) {
        return { valid: false, count: lines.length, brokenAtSeq: ev.seq };
      }
      expectedPrev = entryHash;
    }
    return { valid: true, count: lines.length };
  }
}
