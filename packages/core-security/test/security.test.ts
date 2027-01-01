import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  SUITES, SUITE_ID, suiteById, UnsupportedSuiteError, selectFastSuite,
  generateXWingKeyPair, xwingEncapsulate, xwingDecapsulate,
  deriveSessionKeys, ratchetKey, transcriptHash,
  XWING_PK_LEN, XWING_CT_LEN,
  generateDualIdentity, signDual, verifyDual,
  encryptChunk, decryptChunk,
  PairingAuthGuard,
  checkRequestGuard, isLanIp,
  sanitizeFileName, resolveSafeDestination, detectDisguisedExecutable,
  AuditChain,
  createChunkBitmap, markChunkDone, isChunkDone, countChunksDone, assertTransition,
  runSecuritySelfTest,
} from '../src/index.ts';

test('X-Wing roundtrip produces identical 32-byte secrets', () => {
  const bob = generateXWingKeyPair();
  assert.equal(bob.pk.length, XWING_PK_LEN);
  const { ct, sharedSecret } = xwingEncapsulate(bob.pk);
  assert.equal(ct.length, XWING_CT_LEN);
  assert.equal(sharedSecret.length, 32);
  assert.ok(sharedSecret.equals(xwingDecapsulate(bob.skSeed, ct)));
  // Wrong key must not produce the same secret (implicit rejection).
  const eve = generateXWingKeyPair();
  assert.ok(!sharedSecret.equals(xwingDecapsulate(eve.skSeed, ct)));
});

test('session keys agree across peers; ratchet is forward-secret', () => {
  const a = generateXWingKeyPair(); const b = generateXWingKeyPair();
  const { ct, sharedSecret } = xwingEncapsulate(b.pk);
  const th = transcriptHash(0x01, a.pk, b.pk, ct);
  const k1 = deriveSessionKeys(sharedSecret, th);
  const k2 = deriveSessionKeys(xwingDecapsulate(b.skSeed, ct), th);
  assert.ok(k1.c2sKey.equals(k2.c2sKey));
  assert.ok(!k1.c2sKey.equals(k1.s2cKey));
  assert.match(k1.sasPin, /^\d{6}$/);
  assert.equal(k1.sasPhrase, k2.sasPhrase);
  const chain = Buffer.from(k1.rekeyChain);
  const { nextKey, nextChain } = ratchetKey(chain, 1);
  assert.ok(chain.every((x) => x === 0), 'old chain zeroized');
  assert.equal(nextKey.length, 32); assert.equal(nextChain.length, 32);
});

test('reserved suites fail closed, never downgrade', () => {
  assert.throws(() => suiteById(SUITE_ID.RESERVED_HQC_FNDSA), UnsupportedSuiteError);
  assert.throws(() => suiteById(0x7f), UnsupportedSuiteError);
  assert.ok(selectFastSuite().keyLen === 32);
});

test('AEAD chunk roundtrip; 1-bit tamper anywhere throws', () => {
  for (const suite of [SUITES[SUITE_ID.XWING_AES256GCM], SUITES[SUITE_ID.XWING_CHACHA20P1305]]) {
    const key = crypto.randomBytes(32);
    const header = {
      suite, direction: 'C2S' as const, transferId: crypto.randomBytes(16),
      epoch: 3, chunkIndex: 42n, totalChunks: 100n, flags: 0,
    };
    const frame = encryptChunk(key, header, Buffer.from('hello bylane'));
    assert.equal(decryptChunk(key, header, frame).toString(), 'hello bylane');
    for (const pos of [0, 5, 20, 44, 50, frame.length - 1]) {
      const bad = Buffer.from(frame);
      bad[pos] = (bad[pos] as number) ^ 1;
      assert.throws(() => decryptChunk(key, header, bad), undefined, `pos ${pos}`);
    }
    // Replay under a different chunk index / direction must fail.
    assert.throws(() => decryptChunk(key, { ...header, chunkIndex: 43n }, frame));
    assert.throws(() => decryptChunk(key, { ...header, direction: 'S2C' }, frame));
    assert.throws(() => encryptChunk(key, { ...header, epoch: 0x1000000 }, Buffer.alloc(1)));
  }
});

test('dual signature: both halves required', () => {
  const id = generateDualIdentity();
  const payload = Buffer.from('transcript');
  const sig = signDual(id, 'pair', payload);
  assert.ok(verifyDual(id.edPubRaw, id.mlPubRaw, 'pair', payload, sig));
  const badEd = { edSig: Buffer.from(sig.edSig), mlSig: sig.mlSig };
  badEd.edSig[10] = (badEd.edSig[10] as number) ^ 1;
  assert.ok(!verifyDual(id.edPubRaw, id.mlPubRaw, 'pair', payload, badEd));
  const badMl = { edSig: sig.edSig, mlSig: Buffer.from(sig.mlSig) };
  badMl.mlSig[100] = (badMl.mlSig[100] as number) ^ 1;
  assert.ok(!verifyDual(id.edPubRaw, id.mlPubRaw, 'pair', payload, badMl));
  assert.ok(!verifyDual(id.edPubRaw, id.mlPubRaw, 'other-context', payload, sig));
});

test('PIN guard: correct PIN passes, 5 fails lock the IP', async () => {
  const guard = new PairingAuthGuard();
  const creds = await guard.ready();
  assert.ok(await guard.verifyPin('192.168.1.5', creds.pin));
  assert.ok(await guard.verifyQrToken('192.168.1.5', creds.qrFragmentToken));
  const wrong = creds.pin === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i++) assert.ok(!(await guard.verifyPin('192.168.1.9', wrong)));
  await assert.rejects(() => guard.verifyPin('192.168.1.9', creds.pin), /RATE_LIMITED/);
  // A different IP is unaffected.
  assert.ok(await guard.verifyPin('192.168.1.10', creds.pin));
});

test('PIN guard: global failures rotate and host learns new PIN', async () => {
  let rotated: string | undefined;
  const guard = new PairingAuthGuard({
    maxGlobalFails: 3,
    onRotate: (creds, reason) => { if (reason === 'global-lockout') rotated = creds.pin; },
  });
  const creds = await guard.ready();
  const wrong = creds.pin === '000000' ? '111111' : '000000';
  for (let i = 0; i < 3; i++) await guard.verifyPin(`192.168.1.${20 + i}`, wrong);
  assert.ok(rotated, 'onRotate delivered new credentials');
  assert.ok(!(await guard.verifyPin('192.168.1.30', creds.pin)) || rotated === creds.pin);
  assert.ok(await guard.verifyPin('192.168.1.31', rotated as string));
});

test('HTTP guard: DNS rebinding 421, cross-origin POST 403, LAN scope', () => {
  const cfg = { allowedHosts: new Set(['192.168.1.24:53321']), allowNonLan: false, strictHttps: false };
  const mk = (headers: Record<string, string>, method = 'POST', ip = '192.168.1.5') =>
    ({ method, headers, socket: { remoteAddress: ip } }) as never;
  assert.deepEqual(
    checkRequestGuard(mk({ host: 'evil.example' }), cfg, 'tok'),
    { ok: false, code: 421, reason: 'HOST_NOT_ALLOWED' });
  assert.equal(checkRequestGuard(
    mk({ host: '192.168.1.24:53321', origin: 'http://evil.example', 'x-bylane-csrf': 'tok' }),
    cfg, 'tok').ok, false);
  assert.equal(checkRequestGuard(
    mk({ host: '192.168.1.24:53321', 'sec-fetch-site': 'cross-site', 'x-bylane-csrf': 'tok' }),
    cfg, 'tok').ok, false);
  assert.ok(checkRequestGuard(
    mk({ host: '192.168.1.24:53321', origin: 'http://192.168.1.24:53321', 'x-bylane-csrf': 'tok' }),
    cfg, 'tok').ok);
  assert.equal(checkRequestGuard(mk({ host: '192.168.1.24:53321' }, 'GET', '8.8.8.8'), cfg, 'tok').ok, false);
  assert.ok(isLanIp('10.0.0.1') && isLanIp('172.16.0.1') && isLanIp('::ffff:192.168.1.1'));
  assert.ok(isLanIp('fe80::1') && isLanIp('fd00::1') && isLanIp('::1'));
  assert.ok(!isLanIp('8.8.8.8') && !isLanIp('172.32.0.1') && !isLanIp('2001:db8::1'));
});

test('FS guard: traversal, BiDi, reserved names, disguised executables', async () => {
  assert.ok(sanitizeFileName('invoice.pdf\u202eexe').spoofFlag);
  assert.ok(sanitizeFileName('invoice.pdf.exe').spoofFlag);
  assert.equal(sanitizeFileName('CON.txt').name, '_CON.txt');
  assert.equal(sanitizeFileName('../../etc/passwd').name, 'passwd');
  assert.ok(detectDisguisedExecutable('a.pdf', Buffer.from([0x4d, 0x5a, 0, 0])));
  assert.ok(detectDisguisedExecutable('a.jpg', Buffer.from([0x7f, 0x45, 0x4c, 0x46])));
  assert.ok(!detectDisguisedExecutable('a.pdf', Buffer.from('%PDF-1.7')));

  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bylane-fs-'));
  try {
    await assert.rejects(() => resolveSafeDestination(root, '../../etc/passwd'), /TRAVERSAL/);
    await assert.rejects(() => resolveSafeDestination(root, '%2e%2e%2fetc%2fpasswd'), /TRAVERSAL/);
    await assert.rejects(() => resolveSafeDestination(root, '%252e%252e%252fetc'), /TRAVERSAL/);
    const ok = await resolveSafeDestination(root, 'photos/cat.jpg');
    assert.ok(ok.startsWith(root + path.sep));
    await fs.symlink('/etc', path.join(root, 'link'));
    await assert.rejects(() => resolveSafeDestination(root, 'link/passwd'), /UNSAFE_FILE_TYPE/);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('audit chain: append, restart recovery, tamper detection', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bylane-audit-'));
  const file = path.join(dir, 'audit.jsonl');
  const salt = crypto.randomBytes(32);
  try {
    const chain = new AuditChain(file, salt);
    await chain.append('PAIR_OK', 'device-a');
    await Promise.all([chain.append('TRANSFER_DONE', 'file-1'), chain.append('REVOKE', 'device-b')]);
    assert.deepEqual(await chain.verify(), { valid: true, count: 3 });
    // Restart: seq must continue, not restart at 1.
    const reopened = new AuditChain(file, salt);
    const ev = await reopened.append('PAIR_FAIL', 'device-c');
    assert.equal(ev.seq, 4);
    assert.deepEqual(await reopened.verify(), { valid: true, count: 4 });
    // Tamper with line 2.
    const lines = (await fs.readFile(file, 'utf8')).trim().split('\n');
    const parsed = JSON.parse(lines[1] as string);
    parsed.action = 'PAIR_OK';
    lines[1] = JSON.stringify(parsed);
    await fs.writeFile(file, lines.join('\n') + '\n');
    const result = await reopened.verify();
    assert.equal(result.valid, false);
    assert.equal(result.brokenAtSeq, 2);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('chunk bitmap + FSM transitions', () => {
  const bm = createChunkBitmap(20);
  assert.ok(markChunkDone(bm, 0));
  assert.ok(!markChunkDone(bm, 0), 'duplicate ignored');
  assert.ok(markChunkDone(bm, 19));
  assert.ok(isChunkDone(bm, 19) && !isChunkDone(bm, 1));
  assert.equal(countChunksDone(bm, 20), 2);
  assert.throws(() => markChunkDone(bm, 1000), RangeError);
  assertTransition({ kind: 'IDLE' }, { kind: 'HANDSHAKING', peerId: 'x' });
  assert.throws(() => assertTransition({ kind: 'IDLE' }, { kind: 'DONE', verifiedHash: 'x' }));
});

test('security self-test passes', async () => {
  const result = await runSecuritySelfTest();
  assert.ok(result.ok, JSON.stringify(result.checks));
});
