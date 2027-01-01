import crypto from 'node:crypto';

// Hybrid identity signatures: ML-DSA-65 (FIPS 204) + Ed25519 (RFC 8032).
// BOTH must verify; either one failing is a hard failure (no downgrade).
const SIG_DOMAIN = Buffer.from('BYLANE-DUALSIG-V2\0', 'ascii');
export const ED_SIG_LEN = 64;
export const MLDSA65_SIG_LEN = 3309;
export const ED_PUB_LEN = 32;
export const MLDSA65_PUB_LEN = 1952;

export interface DualIdentityKeys {
  edPriv: crypto.KeyObject; edPubRaw: Buffer;
  mlPriv: crypto.KeyObject; mlPubRaw: Buffer;
}
export interface DualSignature { edSig: Buffer; mlSig: Buffer }

export function generateDualIdentity(): DualIdentityKeys {
  const ed = crypto.generateKeyPairSync('ed25519');
  const ml = crypto.generateKeyPairSync('ml-dsa-65');
  return {
    edPriv: ed.privateKey, edPubRaw: ed.publicKey.export({ format: 'raw-public' }),
    mlPriv: ml.privateKey, mlPubRaw: ml.publicKey.export({ format: 'raw-public' }),
  };
}

function message(context: string, payload: Buffer): Buffer {
  if (!context || context.includes('\0')) throw new Error('context must be non-empty and NUL-free');
  return Buffer.concat([SIG_DOMAIN, Buffer.from(context + '\0', 'utf8'), payload]);
}

export function signDual(keys: DualIdentityKeys, context: string, payload: Buffer): DualSignature {
  const msg = message(context, payload);
  return { edSig: crypto.sign(null, msg, keys.edPriv), mlSig: crypto.sign(null, msg, keys.mlPriv) };
}

export function verifyDual(
  edPubRaw: Buffer, mlPubRaw: Buffer, context: string, payload: Buffer, sig: DualSignature,
): boolean {
  if (edPubRaw.length !== ED_PUB_LEN || mlPubRaw.length !== MLDSA65_PUB_LEN) return false;
  if (sig.edSig.length !== ED_SIG_LEN || sig.mlSig.length !== MLDSA65_SIG_LEN) return false;
  try {
    const msg = message(context, payload);
    const edPub = crypto.createPublicKey({ key: edPubRaw, format: 'raw-public', asymmetricKeyType: 'ed25519' });
    const mlPub = crypto.createPublicKey({ key: mlPubRaw, format: 'raw-public', asymmetricKeyType: 'ml-dsa-65' });
    // Evaluate both before combining so timing does not reveal which failed.
    const edOk = crypto.verify(null, msg, edPub, sig.edSig);
    const mlOk = crypto.verify(null, msg, mlPub, sig.mlSig);
    return edOk && mlOk;
  } catch { return false; }
}
