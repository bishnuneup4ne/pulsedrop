// Browser X-Wing + session keys + AEAD framing, wire-compatible with
// @bylane/core-security. Runs where crypto.subtle is unavailable (plain
// http://192.168.x.x): randomness comes from crypto.getRandomValues,
// which works on insecure origins. Long-lived identity signing stays
// native — JS ML-DSA is not constant-time enough for identity keys.
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import { x25519 } from '@noble/curves/ed25519.js';
import { chacha20poly1305 } from '@noble/ciphers/chacha.js';
import { gcm } from '@noble/ciphers/aes.js';
import { sha3_256, shake256 } from '@noble/hashes/sha3.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';

const XWING_LABEL = new Uint8Array([0x5c, 0x2e, 0x2f, 0x2f, 0x5e, 0x5c]);
export const XWING_PK_LEN = 1216;
export const XWING_CT_LEN = 1120;

const SAS_WORDS = [
  'alpha','amber','atlas','birch','breeze','cedar','cinder','cloud',
  'comet','coral','crisp','delta','drift','ember','fable','flint',
  'frost','grove','harbor','hazel','ivory','jade','juniper','kelp',
  'linen','lotus','maple','meadow','mint','moss','nebula','north',
  'oak','opal','orbit','pebble','pine','plume','prism','quartz',
  'quill','raven','ridge','river','sage','sierra','slate','solar',
  'spark','spruce','stone','storm','swift','terra','thorn','timber',
  'topaz','trail','tulip','ultra','umber','vale','vapor','willow',
];

export function concat(...arrays: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(arrays.reduce((s, a) => s + a.length, 0));
  let off = 0;
  for (const a of arrays) { out.set(a, off); off += a.length; }
  return out;
}

function expandSeed(skSeed: Uint8Array): { mlSecret: Uint8Array; mlPublic: Uint8Array; xSecret: Uint8Array; xPublic: Uint8Array } {
  if (skSeed.length !== 32) throw new RangeError('X-Wing seed must be 32 bytes');
  const expanded = shake256(skSeed, { dkLen: 96 });
  const mlSeed = expanded.slice(0, 64);
  const xSecret = expanded.slice(64, 96);
  const ml = ml_kem768.keygen(mlSeed);
  mlSeed.fill(0); expanded.fill(0);
  return {
    mlSecret: ml.secretKey, mlPublic: ml.publicKey,
    xSecret, xPublic: x25519.getPublicKey(xSecret),
  };
}

export interface XWingKeyPair { skSeed: Uint8Array; pk: Uint8Array }

export function generateXWingKeyPair(): XWingKeyPair {
  const skSeed = crypto.getRandomValues(new Uint8Array(32));
  const expanded = expandSeed(skSeed);
  try {
    return { skSeed, pk: concat(expanded.mlPublic, expanded.xPublic) };
  } finally {
    // Only the seed is retained; expanded secrets must not linger.
    expanded.mlSecret.fill(0);
    expanded.xSecret.fill(0);
  }
}

function combine(ssM: Uint8Array, ssX: Uint8Array, ctX: Uint8Array, pkX: Uint8Array): Uint8Array {
  if (ssX.every((b) => b === 0)) throw new Error('Invalid X25519 shared secret (all zeros)');
  return sha3_256(concat(ssM, ssX, ctX, pkX, XWING_LABEL));
}

export function xwingEncapsulate(recipientPk: Uint8Array): { ct: Uint8Array; sharedSecret: Uint8Array } {
  if (recipientPk.length !== XWING_PK_LEN) throw new RangeError('bad X-Wing public key length');
  const pkM = recipientPk.slice(0, 1184);
  const pkX = recipientPk.slice(1184);
  const { cipherText: ctM, sharedSecret: ssM } = ml_kem768.encapsulate(pkM);
  const eph = x25519.keygen();
  const ssX = x25519.getSharedSecret(eph.secretKey, pkX);
  try {
    return { ct: concat(ctM, eph.publicKey), sharedSecret: combine(ssM, ssX, eph.publicKey, pkX) };
  } finally { ssM.fill(0); ssX.fill(0); eph.secretKey.fill(0); }
}

export function xwingDecapsulate(skSeed: Uint8Array, ct: Uint8Array): Uint8Array {
  if (ct.length !== XWING_CT_LEN) throw new RangeError('bad X-Wing ciphertext length');
  const { mlSecret, xSecret, xPublic } = expandSeed(skSeed);
  const ssM = ml_kem768.decapsulate(ct.slice(0, 1088), mlSecret);
  const ssX = x25519.getSharedSecret(xSecret, ct.slice(1088));
  try { return combine(ssM, ssX, ct.slice(1088), xPublic); }
  finally { ssM.fill(0); ssX.fill(0); mlSecret.fill(0); xSecret.fill(0); }
}

export interface SessionKeys {
  c2sKey: Uint8Array; s2cKey: Uint8Array; rekeyChain: Uint8Array;
  sasPin: string; sasPhrase: string;
}

export function deriveSessionKeys(sharedSecret: Uint8Array, transcriptHash: Uint8Array): SessionKeys {
  if (sharedSecret.length !== 32) throw new RangeError('sharedSecret must be 32 bytes');
  if (transcriptHash.length !== 32) throw new RangeError('transcriptHash must be 32 bytes');
  const expand = (label: string, len = 32) =>
    hkdf(sha256, sharedSecret, transcriptHash, new TextEncoder().encode(label), len);
  const sas = expand('bylane-v2-sas', 8);
  const pinNum = ((sas[0] as number) << 24 | (sas[1] as number) << 16
    | (sas[2] as number) << 8 | (sas[3] as number)) >>> 0;
  const result: SessionKeys = {
    c2sKey: expand('bylane-v2-key-c2s'),
    s2cKey: expand('bylane-v2-key-s2c'),
    rekeyChain: expand('bylane-v2-rekey-chain'),
    sasPin: String(pinNum % 1_000_000).padStart(6, '0'),
    sasPhrase: [4, 5, 6].map((i) => SAS_WORDS[(sas[i] as number) & 63]).join('-'),
  };
  sas.fill(0);
  return result;
}

export function transcriptHash(parts: {
  suiteId: number; initiatorPk: Uint8Array; responderPk: Uint8Array; ct: Uint8Array;
  initiatorIdentity?: Uint8Array; responderIdentity?: Uint8Array;
}): Uint8Array {
  if (!Number.isInteger(parts.suiteId) || parts.suiteId < 0 || parts.suiteId > 0xff) {
    throw new RangeError('suiteId must be a byte');
  }
  const fields = [parts.initiatorPk, parts.responderPk, parts.ct,
    parts.initiatorIdentity ?? new Uint8Array(0),
    parts.responderIdentity ?? new Uint8Array(0)];
  const chunks: Uint8Array[] = [
    new TextEncoder().encode('bylane-v2-transcript\0'),
    new Uint8Array([parts.suiteId]),
  ];
  for (const f of fields) {
    const len = new Uint8Array(4);
    new DataView(len.buffer).setUint32(0, f.length);
    chunks.push(len, f);
  }
  return sha3_256(concat(...chunks));
}

// ---- AEAD chunk framing (identical wire format to core-security) ----

export interface ChunkHeader {
  suiteId: 1 | 2;
  direction: 'C2S' | 'S2C';
  transferId: Uint8Array;
  epoch: number;
  chunkIndex: bigint;
  totalChunks: bigint;
  flags: number;
  fileIndex?: number;
}

export const MAX_EPOCH = 0xff_ffff;
const KNOWN_FLAGS = 0x01 | 0x02 | 0x04;

/**
 * Mirror core-security's checkHeader. Without it, out-of-range fields
 * silently truncated into the AAD/nonce/key-info bytes: epoch 2^24
 * aliased epoch 0 and fileIndex 256 aliased file 0, producing identical
 * frames — AES-GCM nonce reuse under the same key (reproduced).
 */
function checkHeader(h: ChunkHeader): void {
  if (h.suiteId !== 1 && h.suiteId !== 2) throw new RangeError('suiteId must be 1 or 2');
  if (h.direction !== 'C2S' && h.direction !== 'S2C') throw new RangeError('invalid direction');
  if (!h.transferId || h.transferId.length !== 16) throw new RangeError('transferId must be 16 bytes');
  if (!Number.isInteger(h.epoch) || h.epoch < 0 || h.epoch > MAX_EPOCH) {
    throw new RangeError(`epoch must be 0..${MAX_EPOCH}`);
  }
  if (typeof h.totalChunks !== 'bigint' || h.totalChunks < 1n || h.totalChunks > 0xffff_ffffn) {
    throw new RangeError('totalChunks out of range');
  }
  if (typeof h.chunkIndex !== 'bigint' || h.chunkIndex < 0n || h.chunkIndex >= h.totalChunks) {
    throw new RangeError('chunkIndex must be < totalChunks');
  }
  if (!Number.isInteger(h.flags) || h.flags < 0 || (h.flags & ~KNOWN_FLAGS) !== 0) {
    throw new RangeError('unknown flag bits set');
  }
  const fileIndex = h.fileIndex ?? 0;
  if (!Number.isInteger(fileIndex) || fileIndex < 0 || fileIndex > 0xff) {
    throw new RangeError('fileIndex must be 0..255');
  }
}

function buildNonce(h: ChunkHeader): Uint8Array {
  const nonce = new Uint8Array(12);
  nonce[0] = h.direction === 'C2S' ? 0x43 : 0x53;
  nonce[1] = (h.epoch >>> 16) & 0xff;
  nonce[2] = (h.epoch >>> 8) & 0xff;
  nonce[3] = h.epoch & 0xff;
  new DataView(nonce.buffer).setBigUint64(4, h.chunkIndex);
  return nonce;
}

function buildAad(h: ChunkHeader): Uint8Array {
  const aad = new Uint8Array(44);
  aad.set(new TextEncoder().encode('BYL2'), 0);
  aad[4] = 0x02;
  aad[5] = h.suiteId;
  aad[6] = h.direction === 'C2S' ? 1 : 2;
  aad[7] = (h.epoch >>> 16) & 0xff;
  aad[8] = (h.epoch >>> 8) & 0xff;
  aad[9] = h.epoch & 0xff;
  aad.set(h.transferId, 10);
  const view = new DataView(aad.buffer);
  view.setBigUint64(26, h.chunkIndex);
  view.setBigUint64(34, h.totalChunks);
  aad[42] = h.flags & 0xff;
  aad[43] = (h.fileIndex ?? 0) & 0xff;
  return aad;
}

function transferKey(sessionKey: Uint8Array, h: ChunkHeader): Uint8Array {
  const info = concat(
    new TextEncoder().encode('bylane-v2-transfer-key\0'),
    new Uint8Array([h.suiteId, h.direction === 'C2S' ? 1 : 2, h.fileIndex ?? 0]),
  );
  return hkdf(sha256, sessionKey, h.transferId, info, 32);
}

function aead(suiteId: 1 | 2, key: Uint8Array, nonce: Uint8Array, aad: Uint8Array) {
  return suiteId === 1 ? gcm(key, nonce, aad) : chacha20poly1305(key, nonce, aad);
}

export function encryptChunk(sessionKey: Uint8Array, h: ChunkHeader, plaintext: Uint8Array): Uint8Array {
  checkHeader(h);
  if (sessionKey.length !== 32) throw new RangeError('session key must be 32 bytes');
  const key = transferKey(sessionKey, h);
  try {
    const nonce = buildNonce(h);
    const aad = buildAad(h);
    const sealed = aead(h.suiteId, key, nonce, aad).encrypt(plaintext);
    return concat(aad, nonce, sealed);
  } finally { key.fill(0); }
}

export function decryptChunk(sessionKey: Uint8Array, h: ChunkHeader, frame: Uint8Array): Uint8Array {
  checkHeader(h);
  if (sessionKey.length !== 32) throw new RangeError('session key must be 32 bytes');
  const aad = buildAad(h);
  const nonce = buildNonce(h);
  if (frame.length < 44 + 12 + 16) throw new Error('Truncated AEAD frame');
  for (let i = 0; i < 44; i++) if (frame[i] !== aad[i]) throw new Error('Frame AAD mismatch');
  for (let i = 0; i < 12; i++) if (frame[44 + i] !== nonce[i]) throw new Error('Frame nonce mismatch');
  const key = transferKey(sessionKey, h);
  try {
    return aead(h.suiteId, key, nonce, aad).decrypt(frame.slice(56));
  } finally { key.fill(0); }
}
