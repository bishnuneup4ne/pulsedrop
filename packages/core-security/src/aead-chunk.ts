import crypto from 'node:crypto';
import { suiteById, type SuiteSpec } from './suite.ts';

// Deterministic-nonce AEAD chunk framing.
//
// Nonce (12 B): direction(1) || epoch(3, BE) || chunkIndex(8, BE).
// The nonce alone repeats across transfers, so the chunk key is derived
// per transfer: HKDF(sessionKey, salt=transferId, info=direction+suite).
// Reusing a session key for a second file therefore cannot reuse an
// AES-GCM key+nonce pair (reproduced against the first version, where
// transferId was only in AAD). Within one transfer, re-encrypting the
// same (epoch, chunkIndex) with different plaintext would still reuse a
// nonce — ChunkEncryptor below enforces monotonic, never-repeated indices
// for senders; the stateless encryptChunk is for tests/one-shot use.
//
// Epoch is capped at 2^24-1 in both nonce and AAD. The SuiteSpec object
// passed in is never trusted: the canonical spec is resolved by suite id,
// so a forged {tagLen: 4} object cannot weaken framing.
const FRAME_MAGIC = Buffer.from('BYL2', 'ascii');
export const FRAME_VERSION = 0x02;
export const FLAG_FINAL = 0x01;
export const FLAG_COMPRESSED = 0x02;
export const FLAG_BURN_ON_READ = 0x04;
const KNOWN_FLAGS = FLAG_FINAL | FLAG_COMPRESSED | FLAG_BURN_ON_READ;
export const MAX_EPOCH = 0xff_ffff;
export const AAD_LEN = 44;

export type Direction = 'C2S' | 'S2C';

export interface ChunkHeader {
  suite: SuiteSpec;
  direction: Direction;
  transferId: Buffer; // 16 B
  epoch: number;
  chunkIndex: bigint;
  totalChunks: bigint;
  flags: number;
  /** File within a multi-file transfer (0..254; 255 = text/control). Bound
   *  into AAD + key derivation — without it, file 0 chunk 0 and file 1
   *  chunk 0 share key+nonce (AES-GCM nonce reuse, reproduced in review). */
  fileIndex?: number;
}

function checkHeader(h: ChunkHeader): SuiteSpec {
  const suite = suiteById(h.suite.id); // canonical, throws on reserved ids
  if (h.direction !== 'C2S' && h.direction !== 'S2C') throw new RangeError('invalid direction');
  if (h.transferId.length !== 16) throw new RangeError('transferId must be 16 bytes');
  if (!Number.isInteger(h.epoch) || h.epoch < 0 || h.epoch > MAX_EPOCH) {
    throw new RangeError(`epoch must be 0..${MAX_EPOCH} — rekey with a fresh session instead`);
  }
  if (h.totalChunks < 1n || h.totalChunks > 0xffff_ffffn) throw new RangeError('totalChunks out of range');
  if (h.chunkIndex < 0n || h.chunkIndex >= h.totalChunks) {
    throw new RangeError('chunkIndex must be < totalChunks');
  }
  if (!Number.isInteger(h.flags) || h.flags < 0 || (h.flags & ~KNOWN_FLAGS) !== 0) {
    throw new RangeError('unknown flag bits set');
  }
  const fileIndex = h.fileIndex ?? 0;
  if (!Number.isInteger(fileIndex) || fileIndex < 0 || fileIndex > 0xff) {
    throw new RangeError('fileIndex must be 0..255');
  }
  return suite;
}

export function buildNonce(dir: Direction, epoch: number, chunkIndex: bigint): Buffer {
  if (dir !== 'C2S' && dir !== 'S2C') throw new RangeError('invalid direction');
  if (!Number.isInteger(epoch) || epoch < 0 || epoch > MAX_EPOCH) throw new RangeError('epoch out of range');
  if (chunkIndex < 0n || chunkIndex > 0xffff_ffff_ffff_ffffn) throw new RangeError('chunkIndex out of range');
  const nonce = Buffer.alloc(12);
  nonce[0] = dir === 'C2S' ? 0x43 : 0x53;
  nonce.writeUIntBE(epoch, 1, 3);
  nonce.writeBigUInt64BE(chunkIndex, 4);
  return nonce;
}

export function buildAad(h: ChunkHeader): Buffer {
  const suite = checkHeader(h);
  const aad = Buffer.alloc(AAD_LEN);
  FRAME_MAGIC.copy(aad, 0);                 // 0..3
  aad[4] = FRAME_VERSION;                   // 4
  aad[5] = suite.id;                        // 5
  aad[6] = h.direction === 'C2S' ? 1 : 2;   // 6
  aad.writeUIntBE(h.epoch, 7, 3);           // 7..9 (matches nonce width)
  h.transferId.copy(aad, 10);               // 10..25
  aad.writeBigUInt64BE(h.chunkIndex, 26);   // 26..33
  aad.writeBigUInt64BE(h.totalChunks, 34);  // 34..41
  aad[42] = h.flags & 0xff;                 // 42
  aad[43] = h.fileIndex ?? 0;               // 43 file index within transfer
  return aad;
}

function transferKey(sessionKey: Buffer, h: ChunkHeader, suite: SuiteSpec): Buffer {
  if (sessionKey.length !== suite.keyLen) throw new RangeError('key length does not match suite');
  const info = Buffer.concat([
    Buffer.from('bylane-v2-transfer-key\0', 'ascii'),
    Buffer.from([suite.id, h.direction === 'C2S' ? 1 : 2, h.fileIndex ?? 0]),
  ]);
  return Buffer.from(crypto.hkdfSync('sha256', sessionKey, h.transferId, info, suite.keyLen));
}

export function encryptChunk(sessionKey: Buffer, h: ChunkHeader, plaintext: Buffer): Buffer {
  const suite = checkHeader(h);
  const key = transferKey(sessionKey, h, suite);
  try {
    const nonce = buildNonce(h.direction, h.epoch, h.chunkIndex);
    const aad = buildAad(h);
    const cipher = crypto.createCipheriv(suite.cipher, key, nonce, { authTagLength: suite.tagLen });
    cipher.setAAD(aad);
    const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return Buffer.concat([aad, nonce, ct, cipher.getAuthTag()]);
  } finally { key.fill(0); }
}

export function decryptChunk(sessionKey: Buffer, h: ChunkHeader, frame: Buffer): Buffer {
  const suite = checkHeader(h);
  const minLen = AAD_LEN + 12 + suite.tagLen;
  if (frame.length < minLen) throw new Error('Truncated AEAD frame');
  const wireAad = frame.subarray(0, AAD_LEN);
  if (!crypto.timingSafeEqual(wireAad, buildAad(h))) {
    throw new Error('Frame AAD mismatch — potential swap, replay, or downgrade');
  }
  const nonce = frame.subarray(AAD_LEN, AAD_LEN + 12);
  if (!crypto.timingSafeEqual(nonce, buildNonce(h.direction, h.epoch, h.chunkIndex))) {
    throw new Error('Frame nonce mismatch');
  }
  const key = transferKey(sessionKey, h, suite);
  try {
    const ct = frame.subarray(AAD_LEN + 12, frame.length - suite.tagLen);
    const tag = frame.subarray(frame.length - suite.tagLen);
    const decipher = crypto.createDecipheriv(suite.cipher, key, nonce, { authTagLength: suite.tagLen });
    decipher.setAAD(wireAad);
    decipher.setAuthTag(tag);
    // Throws on tag failure; callers must write nothing before this returns.
    return Buffer.concat([decipher.update(ct), decipher.final()]);
  } finally { key.fill(0); }
}

/**
 * Stateful sender: refuses to encrypt the same (epoch, chunkIndex) twice
 * within a transfer, closing the retry-with-changed-plaintext nonce-reuse
 * hole that a stateless API cannot.
 */
export class ChunkEncryptor {
  #sessionKey: Buffer;
  #base: Omit<ChunkHeader, 'chunkIndex' | 'flags'>;
  #seen = new Set<string>();

  constructor(sessionKey: Buffer, base: Omit<ChunkHeader, 'chunkIndex' | 'flags'>) {
    checkHeader({ ...base, chunkIndex: 0n, flags: 0 });
    this.#sessionKey = Buffer.from(sessionKey);
    this.#base = { ...base, transferId: Buffer.from(base.transferId) };
  }

  encrypt(chunkIndex: bigint, plaintext: Buffer, flags = 0): Buffer {
    const id = `${this.#base.epoch}:${chunkIndex}`;
    if (this.#seen.has(id)) throw new Error(`chunk ${id} already encrypted — nonce reuse refused`);
    const frame = encryptChunk(this.#sessionKey, { ...this.#base, chunkIndex, flags }, plaintext);
    this.#seen.add(id);
    return frame;
  }

  /** Advance to a rekey epoch; indices may restart under the new epoch. */
  setEpoch(epoch: number): void {
    if (!Number.isInteger(epoch) || epoch <= this.#base.epoch || epoch > MAX_EPOCH) {
      throw new RangeError('epoch must increase');
    }
    this.#base = { ...this.#base, epoch };
    // Old-epoch ids can never recur (epoch only increases); drop them so
    // a long transfer does not accumulate one string per chunk forever.
    this.#seen.clear();
  }

  zeroize(): void { this.#sessionKey.fill(0); }
}
