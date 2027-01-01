import crypto from 'node:crypto';

// Raw key import/export without Node's 'raw-public' / 'raw-private' /
// 'raw-seed' formats: those only landed after Node 24.7.0 (CI pins 24.7.0,
// where they throw "options.format is invalid"). SPKI/PKCS#8 DER works on
// every supported Node, and the raw key is exactly the BIT STRING payload
// of the SPKI, so this is byte-identical to the native raw formats.

export type RawKeyType = 'ed25519' | 'x25519' | 'ml-kem-768' | 'ml-dsa-65';

const OID: Record<RawKeyType, Buffer> = {
  'ed25519': Buffer.from('06032b6570', 'hex'), // 1.3.101.112
  'x25519': Buffer.from('06032b656e', 'hex'), // 1.3.101.110
  'ml-kem-768': Buffer.from('0609608648016503040402', 'hex'), // 2.16.840.1.101.3.4.4.2
  'ml-dsa-65': Buffer.from('0609608648016503040312', 'hex'), // 2.16.840.1.101.3.4.3.18
};

function derLen(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  for (let n = len; n > 0; n >>= 8) bytes.unshift(n & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
function tlv(tag: number, body: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
}
const seq = (body: Buffer) => tlv(0x30, body);
const algId = (type: RawKeyType) => seq(OID[type]);

/** Raw public key bytes from a public KeyObject (SPKI BIT STRING payload). */
export function exportRawPublic(key: crypto.KeyObject): Buffer {
  const spki = key.export({ format: 'der', type: 'spki' });
  // SPKI ::= SEQUENCE { algorithm AlgorithmIdentifier, subjectPublicKey BIT STRING }
  let off = 0;
  const readTlv = (expectTag: number): Buffer => {
    if (spki[off] !== expectTag) throw new Error('unexpected SPKI structure');
    off += 1;
    let len = spki[off++] as number;
    if (len & 0x80) {
      const n = len & 0x7f;
      len = 0;
      for (let i = 0; i < n; i++) len = (len << 8) | (spki[off++] as number);
    }
    const body = spki.subarray(off, off + len);
    if (body.length !== len) throw new Error('truncated SPKI');
    off += len;
    return Buffer.from(body);
  };
  if (spki[0] !== 0x30) throw new Error('unexpected SPKI structure');
  off = 1 + (spki[1]! & 0x80 ? 1 + (spki[1]! & 0x7f) : 1); // skip outer header
  readTlv(0x30); // algorithm identifier
  const bitString = readTlv(0x03);
  if (bitString[0] !== 0) throw new Error('SPKI BIT STRING must have 0 unused bits');
  return Buffer.from(bitString.subarray(1));
}

/** Public KeyObject from raw public key bytes. */
export function importRawPublic(raw: Buffer, type: RawKeyType): crypto.KeyObject {
  const spki = seq(Buffer.concat([
    algId(type),
    tlv(0x03, Buffer.concat([Buffer.from([0]), raw])),
  ]));
  return crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
}

/** X25519 private KeyObject from 32 raw bytes (PKCS#8 CurvePrivateKey). */
export function importRawX25519Private(raw: Buffer): crypto.KeyObject {
  if (raw.length !== 32) throw new RangeError('X25519 private key must be 32 bytes');
  const pkcs8 = seq(Buffer.concat([
    Buffer.from('020100', 'hex'), // version 0
    algId('x25519'),
    tlv(0x04, tlv(0x04, raw)),
  ]));
  return crypto.createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' });
}

/** ML-KEM-768 private KeyObject from the 64-byte seed (PKCS#8 seed CHOICE). */
export function importMlKemSeed(seed: Buffer): crypto.KeyObject {
  if (seed.length !== 64) throw new RangeError('ML-KEM-768 seed must be 64 bytes');
  const pkcs8 = seq(Buffer.concat([
    Buffer.from('020100', 'hex'),
    algId('ml-kem-768'),
    tlv(0x04, tlv(0x80, seed)), // [0] IMPLICIT OCTET STRING seed
  ]));
  return crypto.createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' });
}
