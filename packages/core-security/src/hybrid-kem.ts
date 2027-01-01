import crypto from 'node:crypto';

// X-Wing hybrid KEM: ML-KEM-768 (FIPS 203) + X25519, SHA3-256 combiner.
// draft-connolly-cfrg-xwing-kem label "\.//^\\".
const XWING_LABEL = Buffer.from('5c2e2f2f5e5c', 'hex');
export const XWING_SK_LEN = 32;
export const XWING_PK_LEN = 1216; // 1184 ML-KEM-768 + 32 X25519
export const XWING_CT_LEN = 1120; // 1088 ML-KEM-768 + 32 X25519
const MLKEM_PK_LEN = 1184;
const MLKEM_CT_LEN = 1088;

const SAS_WORDS = [
  'alpha','amber','atlas','birch','breeze','cedar','cinder','cloud',
  'comet','coral','crisp','delta','drift','ember','fable','flint',
  'frost','grove','harbor','hazel','ivory','jade','juniper','kelp',
  'linen','lotus','maple','meadow','mint','moss','nebula','north',
  'oak','opal','orbit','pebble','pine','plume','prism','quartz',
  'quill','raven','ridge','river','sage','sierra','slate','solar',
  'spark','spruce','stone','storm','swift','terra','thorn','timber',
  'topaz','trail','tulip','ultra','umber','vale','vapor','willow',
] as const;

export interface XWingKeyPair { skSeed: Buffer; pk: Buffer }

function expandSeed(skSeed: Buffer) {
  if (skSeed.length !== XWING_SK_LEN) throw new RangeError(`Expected ${XWING_SK_LEN}-byte X-Wing seed`);
  const expanded = crypto.createHash('shake256', { outputLength: 96 }).update(skSeed).digest();
  try {
    const mlSeed = Buffer.from(expanded.subarray(0, 64));
    const xRawPriv = Buffer.from(expanded.subarray(64, 96));
    try {
      const mlPriv = crypto.createPrivateKey({ key: mlSeed, format: 'raw-seed', asymmetricKeyType: 'ml-kem-768' });
      const xPriv = crypto.createPrivateKey({ key: xRawPriv, format: 'raw-private', asymmetricKeyType: 'x25519' });
      return { mlPriv, mlPub: crypto.createPublicKey(mlPriv), xPriv, xPub: crypto.createPublicKey(xPriv) };
    } finally { mlSeed.fill(0); xRawPriv.fill(0); }
  } finally { expanded.fill(0); }
}

function combineXWing(ssM: Buffer, ssX: Buffer, ctX: Buffer, pkX: Buffer): Buffer {
  // RFC 7748 s6.1: reject low-order X25519 points (all-zero shared secret).
  let orAcc = 0;
  for (const b of ssX) orAcc |= b;
  if (orAcc === 0) throw new Error('Invalid X25519 shared secret (all zeros)');
  return crypto.createHash('sha3-256')
    .update(ssM).update(ssX).update(ctX).update(pkX).update(XWING_LABEL).digest();
}

export function generateXWingKeyPair(): XWingKeyPair {
  const skSeed = crypto.randomBytes(XWING_SK_LEN);
  const { mlPub, xPub } = expandSeed(skSeed);
  const pk = Buffer.concat([mlPub.export({ format: 'raw-public' }), xPub.export({ format: 'raw-public' })]);
  if (pk.length !== XWING_PK_LEN) throw new Error(`Unexpected X-Wing pk length: ${pk.length}`);
  return { skSeed, pk };
}

export function xwingEncapsulate(recipientPk: Buffer): { ct: Buffer; sharedSecret: Buffer } {
  if (recipientPk.length !== XWING_PK_LEN) throw new RangeError(`Expected ${XWING_PK_LEN}-byte X-Wing public key`);
  const pkM = recipientPk.subarray(0, MLKEM_PK_LEN);
  const pkX = recipientPk.subarray(MLKEM_PK_LEN);
  const mlPubKey = crypto.createPublicKey({ key: Buffer.from(pkM), format: 'raw-public', asymmetricKeyType: 'ml-kem-768' });
  const xPubKey = crypto.createPublicKey({ key: Buffer.from(pkX), format: 'raw-public', asymmetricKeyType: 'x25519' });
  const { ciphertext: ctM, sharedKey: ssM } = crypto.encapsulate(mlPubKey);
  const eph = crypto.generateKeyPairSync('x25519');
  const ctX = eph.publicKey.export({ format: 'raw-public' });
  const ssX = crypto.diffieHellman({ privateKey: eph.privateKey, publicKey: xPubKey });
  try {
    if (ctM.length !== MLKEM_CT_LEN || ctX.length !== 32) throw new Error('Unexpected KEM ciphertext lengths');
    return { ct: Buffer.concat([ctM, ctX]), sharedSecret: combineXWing(ssM, ssX, ctX, Buffer.from(pkX)) };
  } finally { ssM.fill(0); ssX.fill(0); }
}

export function xwingDecapsulate(skSeed: Buffer, ct: Buffer): Buffer {
  if (ct.length !== XWING_CT_LEN) throw new RangeError(`Expected ${XWING_CT_LEN}-byte X-Wing ciphertext`);
  const ctM = ct.subarray(0, MLKEM_CT_LEN);
  const ctX = ct.subarray(MLKEM_CT_LEN);
  const { mlPriv, xPriv, xPub } = expandSeed(skSeed);
  const pkX = xPub.export({ format: 'raw-public' });
  const ephPub = crypto.createPublicKey({ key: Buffer.from(ctX), format: 'raw-public', asymmetricKeyType: 'x25519' });
  const ssM = crypto.decapsulate(mlPriv, Buffer.from(ctM));
  const ssX = crypto.diffieHellman({ privateKey: xPriv, publicKey: ephPub });
  try { return combineXWing(ssM, ssX, Buffer.from(ctX), pkX); }
  finally { ssM.fill(0); ssX.fill(0); }
}

export interface SessionKeys {
  c2sKey: Buffer; s2cKey: Buffer; rekeyChain: Buffer;
  sasPin: string; sasPhrase: string; zeroize: () => void;
}

/**
 * Directional session keys + SAS, bound to the handshake transcript.
 * NOTE: 3 words from a 64-word list is 18 bits and a 6-digit PIN ~20 bits.
 * That is a human comparison aid against an active MITM who gets one guess,
 * not a secret. Pairing must burn on mismatch (see auth-pin lockout).
 */
export function deriveSessionKeys(sharedSecret: Buffer, transcriptHash: Buffer): SessionKeys {
  if (sharedSecret.length !== 32) throw new RangeError('sharedSecret must be 32 bytes');
  if (transcriptHash.length !== 32) throw new RangeError('transcriptHash must be 32 bytes');
  const expand = (label: string, len = 32): Buffer =>
    Buffer.from(crypto.hkdfSync('sha256', sharedSecret, transcriptHash, Buffer.from(label, 'utf8'), len));
  const c2sKey = expand('bylane-v2-key-c2s');
  const s2cKey = expand('bylane-v2-key-s2c');
  const rekeyChain = expand('bylane-v2-rekey-chain');
  const sasBytes = expand('bylane-v2-sas', 8);
  // Rejection-free enough for a display code; document the modulo bias (~2^-26).
  const sasPin = String(sasBytes.readUInt32BE(0) % 1_000_000).padStart(6, '0');
  const sasPhrase = [4, 5, 6].map((i) => SAS_WORDS[(sasBytes[i] as number) & 63]).join('-');
  sasBytes.fill(0);
  return {
    c2sKey, s2cKey, rekeyChain, sasPin, sasPhrase,
    zeroize: () => { c2sKey.fill(0); s2cKey.fill(0); rekeyChain.fill(0); },
  };
}

/** Forward-secret ratchet step. Zeroizes the old chain in place. */
export function ratchetKey(currentChain: Buffer, epoch: number): { nextKey: Buffer; nextChain: Buffer } {
  if (currentChain.length !== 32) throw new RangeError('chain must be 32 bytes');
  if (!Number.isSafeInteger(epoch) || epoch < 0) throw new RangeError('epoch must be a non-negative integer');
  const info = Buffer.alloc(16);
  info.write('bylane-r', 0, 'ascii');
  info.writeBigUInt64BE(BigInt(epoch), 8);
  const derived = Buffer.from(crypto.hkdfSync('sha256', currentChain, Buffer.alloc(32), info, 64));
  const nextKey = Buffer.from(derived.subarray(0, 32));
  const nextChain = Buffer.from(derived.subarray(32, 64));
  derived.fill(0);
  currentChain.fill(0);
  return { nextKey, nextChain };
}

export interface TranscriptParts {
  suiteId: number;
  initiatorPk: Buffer;
  responderPk: Buffer;
  ct: Buffer;
  /** Dual-sig identity public keys, when pairing auth is in play. Binding
   *  them here is what ties the SAS to the identity — without them a MITM
   *  can relay SAS while substituting identities. */
  initiatorIdentity?: Buffer;
  responderIdentity?: Buffer;
}

/** Transcript hash: domain-separated, length-prefixed fields, suite byte
 *  validated (257 must not alias to 1). */
export function transcriptHash(parts: TranscriptParts): Buffer {
  if (!Number.isInteger(parts.suiteId) || parts.suiteId < 0 || parts.suiteId > 0xff) {
    throw new RangeError('suiteId must be a byte');
  }
  const hash = crypto.createHash('sha3-256')
    .update(Buffer.from('bylane-v2-transcript\0', 'ascii'))
    .update(Buffer.from([parts.suiteId]));
  const fields = [parts.initiatorPk, parts.responderPk, parts.ct,
    parts.initiatorIdentity ?? Buffer.alloc(0), parts.responderIdentity ?? Buffer.alloc(0)];
  for (const f of fields) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(f.length, 0);
    hash.update(len).update(f);
  }
  return hash.digest();
}
