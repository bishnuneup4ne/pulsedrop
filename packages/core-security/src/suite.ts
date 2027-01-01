import os from 'node:os';
import crypto from 'node:crypto';

export const SUITE_ID = {
  XWING_AES256GCM: 0x01,
  XWING_CHACHA20P1305: 0x02,
  RESERVED_HQC_FNDSA: 0x03,
  OPTIONAL_XWING_AEGIS256: 0x04,
} as const;

export type ActiveSuiteId =
  | typeof SUITE_ID.XWING_AES256GCM
  | typeof SUITE_ID.XWING_CHACHA20P1305;

export interface SuiteSpec {
  readonly id: ActiveSuiteId;
  readonly name: string;
  readonly cipher: 'aes-256-gcm' | 'chacha20-poly1305';
  readonly keyLen: 32;
  readonly nonceLen: 12;
  readonly tagLen: 16;
  readonly rekeyBytes: bigint;
  readonly rekeyChunkLimit: bigint;
}

const SIXTEEN_GIB = 16n * 1024n * 1024n * 1024n;

// Frozen: mutating a spec must not change crypto behaviour process-wide.
export const SUITES: Record<ActiveSuiteId, SuiteSpec> = Object.freeze({
  [SUITE_ID.XWING_AES256GCM]: {
    id: SUITE_ID.XWING_AES256GCM,
    name: 'X-Wing + AES-256-GCM + ML-DSA-65/Ed25519',
    cipher: 'aes-256-gcm', keyLen: 32, nonceLen: 12, tagLen: 16,
    rekeyBytes: SIXTEEN_GIB, rekeyChunkLimit: 0xffff_ffffn,
  },
  [SUITE_ID.XWING_CHACHA20P1305]: {
    id: SUITE_ID.XWING_CHACHA20P1305,
    name: 'X-Wing + ChaCha20-Poly1305 + ML-DSA-65/Ed25519',
    cipher: 'chacha20-poly1305', keyLen: 32, nonceLen: 12, tagLen: 16,
    rekeyBytes: SIXTEEN_GIB, rekeyChunkLimit: 0xffff_ffffn,
  },
});
for (const spec of Object.values(SUITES)) Object.freeze(spec);

export class UnsupportedSuiteError extends Error {}

/** Resolve a wire suite_id. Reserved slots fail closed, never downgrade. */
export function suiteById(id: number): SuiteSpec {
  if (id === SUITE_ID.XWING_AES256GCM || id === SUITE_ID.XWING_CHACHA20P1305) {
    return SUITES[id as ActiveSuiteId];
  }
  throw new UnsupportedSuiteError(`Unsupported suite_id 0x${id.toString(16)}`);
}

/**
 * Pick the fast AEAD for this machine.
 * No startup micro-benchmark: the draft benchmark reused one AES-GCM
 * key+IV pair repeatedly (nonce reuse, even if only for timing) and its
 * result was noise-dominated. x64/arm64 in practice ship AES instructions;
 * other arches get constant-time software ChaCha20-Poly1305.
 */
export function selectFastSuite(override?: ActiveSuiteId): SuiteSpec {
  if (override !== undefined) return suiteById(override);
  const ciphers = crypto.getCiphers();
  const aes = ciphers.includes('aes-256-gcm');
  const chacha = ciphers.includes('chacha20-poly1305');
  if (!aes && !chacha) throw new Error('No approved 256-bit AEAD cipher available');
  if (aes && !chacha) return SUITES[SUITE_ID.XWING_AES256GCM];
  if (!aes && chacha) return SUITES[SUITE_ID.XWING_CHACHA20P1305];
  const arch = os.arch();
  return (arch === 'x64' || arch === 'arm64')
    ? SUITES[SUITE_ID.XWING_AES256GCM]
    : SUITES[SUITE_ID.XWING_CHACHA20P1305];
}
