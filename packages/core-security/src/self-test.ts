import crypto from 'node:crypto';
import { selectFastSuite, SUITE_ID, SUITES } from './suite.ts';
import { generateXWingKeyPair, xwingEncapsulate, xwingDecapsulate, deriveSessionKeys, transcriptHash } from './hybrid-kem.ts';
import { generateDualIdentity, signDual, verifyDual } from './dual-sig.ts';
import { encryptChunk, decryptChunk } from './aead-chunk.ts';
import { sanitizeFileName, detectDisguisedExecutable } from './fs-guard.ts';

export interface SelfTestResult {
  ok: boolean;
  suite: string;
  checks: Record<string, boolean>;
  durationMs: number;
}

/** In-app "Verify My Security" checks. No network, no disk writes. */
export async function runSecuritySelfTest(): Promise<SelfTestResult> {
  const start = Date.now();
  const checks: Record<string, boolean> = {};
  const suite = selectFastSuite();

  // X-Wing roundtrip + session-key agreement
  const a = generateXWingKeyPair();
  const b = generateXWingKeyPair();
  const { ct, sharedSecret } = xwingEncapsulate(b.pk);
  const shared2 = xwingDecapsulate(b.skSeed, ct);
  checks.xwingRoundtrip = crypto.timingSafeEqual(sharedSecret, shared2);
  const th = transcriptHash({ suiteId: suite.id, initiatorPk: a.pk, responderPk: b.pk, ct });
  const k1 = deriveSessionKeys(sharedSecret, th);
  const k2 = deriveSessionKeys(shared2, th);
  checks.sessionKeysAgree = k1.sasPhrase === k2.sasPhrase && k1.c2sKey.equals(k2.c2sKey);

  // AEAD roundtrip + 1-bit tamper rejection, both suites
  for (const s of [SUITES[SUITE_ID.XWING_AES256GCM], SUITES[SUITE_ID.XWING_CHACHA20P1305]]) {
    const header = {
      suite: s, direction: 'C2S' as const, transferId: crypto.randomBytes(16),
      epoch: 0, chunkIndex: 7n, totalChunks: 10n, flags: 0,
    };
    const cipherKey = crypto.createHash('sha256').update(k1.c2sKey).update(s.cipher).digest();
    const frame = encryptChunk(cipherKey, header, Buffer.from('bylane self-test'));
    checks[`aeadRoundtrip:${s.cipher}`] =
      decryptChunk(cipherKey, header, frame).toString() === 'bylane self-test';
    const tampered = Buffer.from(frame);
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] as number) ^ 1;
    try { decryptChunk(cipherKey, header, tampered); checks[`aeadTamperRejected:${s.cipher}`] = false; }
    catch { checks[`aeadTamperRejected:${s.cipher}`] = true; }
  }

  // Dual signature: valid verifies, 1-bit flip in either half fails
  const id = generateDualIdentity();
  const payload = Buffer.from('pairing-transcript');
  const sig = signDual(id, 'pair', payload);
  checks.dualSigValid = verifyDual(id.edPubRaw, id.mlPubRaw, 'pair', payload, sig);
  const badEd = { edSig: Buffer.from(sig.edSig), mlSig: sig.mlSig };
  badEd.edSig[0] = (badEd.edSig[0] as number) ^ 1;
  checks.dualSigEdTamperRejected = !verifyDual(id.edPubRaw, id.mlPubRaw, 'pair', payload, badEd);
  const badMl = { edSig: sig.edSig, mlSig: Buffer.from(sig.mlSig) };
  badMl.mlSig[0] = (badMl.mlSig[0] as number) ^ 1;
  checks.dualSigMlTamperRejected = !verifyDual(id.edPubRaw, id.mlPubRaw, 'pair', payload, badMl);

  // Filename / disguise shields
  checks.bidiSpoofFlagged = sanitizeFileName('invoice.pdf\u202eexe').spoofFlag;
  checks.disguisedElfFlagged = detectDisguisedExecutable('report.pdf',
    Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 0]));

  k1.zeroize(); k2.zeroize();
  sharedSecret.fill(0); shared2.fill(0);
  a.skSeed.fill(0); b.skSeed.fill(0);

  return {
    ok: Object.values(checks).every(Boolean),
    suite: suite.name,
    checks,
    durationMs: Date.now() - start,
  };
}
