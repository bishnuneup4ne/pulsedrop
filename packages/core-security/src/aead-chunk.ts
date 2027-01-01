import crypto from 'node:crypto';
import type { SuiteSpec } from './suite.ts';

// Deterministic-nonce AEAD chunk framing.
// Nonce (12 B): direction(1) || epoch(3, BE) || chunkIndex(8, BE).
// Epoch is therefore capped at 2^24-1 in BOTH nonce and AAD (the draft
// wrote a 32-bit epoch into AAD while truncating it in the nonce).
// A (key, direction, epoch, chunkIndex) tuple must never repeat: callers
// rekey at suite.rekeyBytes / suite.rekeyChunkLimit and bump epoch.
export const FRAME_MAGIC = Buffer.from('BYL2', 'ascii');
export const FRAME_VERSION = 0x02;
export const FLAG_FINAL = 0x01;
export const FLAG_COMPRESSED = 0x02;
export const FLAG_BURN_ON_READ = 0x04;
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
}

function checkHeader(h: ChunkHeader): void {
  if (h.transferId.length !== 16) throw new RangeError('transferId must be 16 bytes');
  if (!Number.isInteger(h.epoch) || h.epoch < 0 || h.epoch > MAX_EPOCH) {
    throw new RangeError(`epoch must be 0..${MAX_EPOCH} — rekey with a fresh session instead`);
  }
  if (h.chunkIndex < 0n || h.chunkIndex > 0xffff_ffffn) throw new RangeError('Chunk counter exhausted — rekey required');
  if (h.totalChunks < 0n || h.totalChunks > 0xffff_ffff_ffff_ffffn) throw new RangeError('totalChunks out of range');
  if (!Number.isInteger(h.flags) || h.flags < 0 || h.flags > 0xff) throw new RangeError('flags must be a byte');
}

export function buildNonce(dir: Direction, epoch: number, chunkIndex: bigint): Buffer {
  const nonce = Buffer.alloc(12);
  nonce[0] = dir === 'C2S' ? 0x43 : 0x53;
  nonce[1] = (epoch >>> 16) & 0xff;
  nonce[2] = (epoch >>> 8) & 0xff;
  nonce[3] = epoch & 0xff;
  nonce.writeBigUInt64BE(chunkIndex, 4);
  return nonce;
}

export function buildAad(h: ChunkHeader): Buffer {
  checkHeader(h);
  const aad = Buffer.alloc(AAD_LEN);
  FRAME_MAGIC.copy(aad, 0);                 // 0..3
  aad[4] = FRAME_VERSION;                   // 4
  aad[5] = h.suite.id;                      // 5
  aad[6] = h.direction === 'C2S' ? 1 : 2;   // 6
  aad.writeUIntBE(h.epoch, 7, 3);           // 7..9 (matches nonce width)
  h.transferId.copy(aad, 10);               // 10..25
  aad.writeBigUInt64BE(h.chunkIndex, 26);   // 26..33
  aad.writeBigUInt64BE(h.totalChunks, 34);  // 34..41
  aad[42] = h.flags & 0xff;                 // 42
  aad[43] = 0;                              // 43 reserved, must be zero
  return aad;
}

export function encryptChunk(key: Buffer, h: ChunkHeader, plaintext: Buffer): Buffer {
  if (key.length !== h.suite.keyLen) throw new RangeError('key length does not match suite');
  const nonce = buildNonce(h.direction, h.epoch, h.chunkIndex);
  const aad = buildAad(h);
  const cipher = crypto.createCipheriv(h.suite.cipher, key, nonce, { authTagLength: h.suite.tagLen });
  cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([aad, nonce, ct, cipher.getAuthTag()]);
}

export function decryptChunk(key: Buffer, h: ChunkHeader, frame: Buffer): Buffer {
  if (key.length !== h.suite.keyLen) throw new RangeError('key length does not match suite');
  const minLen = AAD_LEN + 12 + h.suite.tagLen;
  if (frame.length < minLen) throw new Error('Truncated AEAD frame');
  const wireAad = frame.subarray(0, AAD_LEN);
  if (!crypto.timingSafeEqual(wireAad, buildAad(h))) {
    throw new Error('Frame AAD mismatch — potential swap, replay, or downgrade');
  }
  const nonce = frame.subarray(AAD_LEN, AAD_LEN + 12);
  if (!crypto.timingSafeEqual(nonce, buildNonce(h.direction, h.epoch, h.chunkIndex))) {
    throw new Error('Frame nonce mismatch');
  }
  const ct = frame.subarray(AAD_LEN + 12, frame.length - h.suite.tagLen);
  const tag = frame.subarray(frame.length - h.suite.tagLen);
  const decipher = crypto.createDecipheriv(h.suite.cipher, key, nonce, { authTagLength: h.suite.tagLen });
  decipher.setAAD(wireAad);
  decipher.setAuthTag(tag);
  // Throws on tag failure; callers must write nothing before this returns.
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}
