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
  runSecuritySelfTest, ChunkEncryptor, commitStagedFile, applySecurityHeaders,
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
  const th = transcriptHash({ suiteId: 0x01, initiatorPk: a.pk, responderPk: b.pk, ct });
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
    checkRequestGuard(mk({ host: 'evil.example' }), cfg, 'tok-tok-tok-tok-tok1'),
    { ok: false, code: 421, reason: 'HOST_NOT_ALLOWED' });
  assert.equal(checkRequestGuard(
    mk({ host: '192.168.1.24:53321', origin: 'http://evil.example', 'x-bylane-csrf': 'tok-tok-tok-tok-tok1' }),
    cfg, 'tok-tok-tok-tok-tok1').ok, false);
  assert.equal(checkRequestGuard(
    mk({ host: '192.168.1.24:53321', 'sec-fetch-site': 'cross-site', 'x-bylane-csrf': 'tok-tok-tok-tok-tok1' }),
    cfg, 'tok-tok-tok-tok-tok1').ok, false);
  assert.ok(checkRequestGuard(
    mk({ host: '192.168.1.24:53321', origin: 'http://192.168.1.24:53321', 'x-bylane-csrf': 'tok-tok-tok-tok-tok1' }),
    cfg, 'tok-tok-tok-tok-tok1').ok);
  assert.equal(checkRequestGuard(mk({ host: '192.168.1.24:53321' }, 'GET', '8.8.8.8'), cfg, 'tok-tok-tok-tok-tok1').ok, false);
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
    // Double-encoded input is a literal filename here, not a traversal:
    // the HTTP layer decodes exactly once before calling.
    assert.ok((await resolveSafeDestination(root, '%252e%252e.txt')).startsWith(root));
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
    const checkpoint = chain.checkpoint();
    chain.close();
    const reopened = new AuditChain(file, salt);
    const ev = await reopened.append('PAIR_FAIL', 'device-c');
    assert.equal(ev.seq, 4);
    assert.deepEqual(await reopened.verify(), { valid: true, count: 4 });
    assert.equal((await reopened.verify(checkpoint)).valid, false, 'checkpoint detects extension');
    assert.ok((await reopened.verify(reopened.checkpoint())).valid);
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
  assert.equal(countChunksDone(bm), 2);
  assert.throws(() => markChunkDone(bm, 1000), RangeError);
  assertTransition({ kind: 'IDLE' }, { kind: 'HANDSHAKING', peerId: 'x' });
  assert.throws(() => assertTransition({ kind: 'IDLE' }, { kind: 'DONE', verifiedHash: 'x' }));
});

test('security self-test passes', async () => {
  const result = await runSecuritySelfTest();
  assert.ok(result.ok, JSON.stringify(result.checks));
});

// --- Regression tests from the adversarial review of PR #116 ---

test('PIN guard: parallel guessing cannot bypass lockout', async () => {
  const guard = new PairingAuthGuard();
  const creds = await guard.ready();
  const wrong = creds.pin === '000000' ? '111111' : '000000';
  const attempts = Array.from({ length: 20 }, () =>
    guard.verifyPin('192.168.1.50', wrong).catch(() => 'locked' as const));
  const results = await Promise.all(attempts);
  const evaluated = results.filter((r) => r === false).length;
  assert.ok(evaluated <= 5, `only the per-IP budget may be evaluated, got ${evaluated}`);
  // The attacking IP is locked even for the correct PIN; others are fine.
  await assert.rejects(() => guard.verifyPin('192.168.1.50', creds.pin), /RATE_LIMITED/);
  assert.ok(await guard.verifyPin('192.168.1.51', creds.pin));
});

test('PIN guard: concurrent rotates leave exactly one working PIN', async () => {
  const guard = new PairingAuthGuard();
  await guard.ready();
  const [r1, r2] = await Promise.all([guard.rotate(), guard.rotate()]);
  const results = [
    await guard.verifyPin('192.168.1.60', r1.pin).catch(() => false),
    await guard.verifyPin('192.168.1.61', r2.pin).catch(() => false),
  ];
  assert.equal(results.filter(Boolean).length, 1);
});

test('AEAD: same session key, two transfers, no nonce/key reuse', () => {
  const suite = SUITES[SUITE_ID.XWING_AES256GCM];
  const sessionKey = crypto.randomBytes(32);
  const mk = (transferId: Buffer) => ({
    suite, direction: 'C2S' as const, transferId, epoch: 0, chunkIndex: 0n, totalChunks: 1n, flags: 0,
  });
  const pt = Buffer.from('same plaintext, two files');
  const f1 = encryptChunk(sessionKey, mk(crypto.randomBytes(16)), pt);
  const f2 = encryptChunk(sessionKey, mk(crypto.randomBytes(16)), pt);
  assert.ok(!f1.subarray(56).equals(f2.subarray(56)), 'ciphertexts must differ across transfers');
  // Forged suite object cannot weaken the tag.
  const forged = { ...suite, tagLen: 4 } as typeof suite;
  const f3 = encryptChunk(sessionKey, { ...mk(crypto.randomBytes(16)), suite: forged }, pt);
  assert.equal(f3.length, f1.length);
  // Header validation.
  assert.throws(() => encryptChunk(sessionKey, { ...mk(crypto.randomBytes(16)), chunkIndex: 5n }, pt));
  assert.throws(() => encryptChunk(sessionKey, { ...mk(crypto.randomBytes(16)), flags: 0x80 }, pt));
});

test('ChunkEncryptor refuses to re-encrypt a chunk index', () => {
  const suite = SUITES[SUITE_ID.XWING_AES256GCM];
  const enc = new ChunkEncryptor(crypto.randomBytes(32), {
    suite, direction: 'C2S', transferId: crypto.randomBytes(16), epoch: 0, totalChunks: 4n,
  });
  enc.encrypt(0n, Buffer.from('a'));
  assert.throws(() => enc.encrypt(0n, Buffer.from('different')), /nonce reuse/);
  enc.setEpoch(1);
  enc.encrypt(0n, Buffer.from('a')); // new epoch, new nonce space
  enc.zeroize();
});

test('audit: truncation detected against checkpoint; unknown fields rejected', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bylane-audit2-'));
  const file = path.join(dir, 'audit.jsonl');
  const salt = crypto.randomBytes(32);
  const chain = new AuditChain(file, salt);
  try {
    await chain.append('PAIR_OK', 'a');
    await chain.append('REVOKE', 'b');
    await chain.append('PANIC_WIPE', 'c');
    const cp = chain.checkpoint();
    const lines = (await fs.readFile(file, 'utf8')).trim().split('\n');
    await fs.writeFile(file, lines.slice(0, 1).join('\n') + '\n'); // erase REVOKE+PANIC
    assert.ok((await chain.verify()).valid, 'prefix alone verifies (documented)');
    assert.equal((await chain.verify(cp)).valid, false, 'checkpoint catches truncation');
    // Unknown-field injection.
    await fs.writeFile(file, lines.join('\n') + '\n');
    const parsed = JSON.parse(lines[0] as string); parsed.extra = 'x';
    await fs.writeFile(file, [JSON.stringify(parsed), ...lines.slice(1)].join('\n') + '\n');
    assert.equal((await chain.verify()).valid, false);
    // Second live instance on the same file is refused.
    assert.throws(() => new AuditChain(file, salt), /already open/);
  } finally { chain.close(); await fs.rm(dir, { recursive: true, force: true }); }
});

test('audit: torn final line recovers instead of crashing', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bylane-audit3-'));
  const file = path.join(dir, 'audit.jsonl');
  const salt = crypto.randomBytes(32);
  const first = new AuditChain(file, salt);
  await first.append('PAIR_OK', 'a');
  first.close();
  await fs.appendFile(file, '{"seq":2,"ts":"2027-'); // crash mid-append
  const recovered = new AuditChain(file, salt);
  try {
    await recovered.ready();
    assert.ok(recovered.recoveredTornTail);
    const ev = await recovered.append('REVOKE', 'b');
    assert.equal(ev.seq, 2);
    assert.ok((await recovered.verify()).valid);
  } finally { recovered.close(); await fs.rm(dir, { recursive: true, force: true }); }
});

test('HTTP guard: empty CSRF token and WS upgrade fail closed; CSP nonce validated', () => {
  const cfg = { allowedHosts: new Set(['192.168.1.24:53321']), allowNonLan: false, strictHttps: false };
  const mk = (headers: Record<string, string>, method = 'POST') =>
    ({ method, headers, socket: { remoteAddress: '192.168.1.5' } }) as never;
  assert.equal(checkRequestGuard(mk({ host: '192.168.1.24:53321' }), cfg, '').ok, false);
  assert.equal(checkRequestGuard(mk({
    host: '192.168.1.24:53321', upgrade: 'websocket', origin: 'http://evil.example',
    'x-bylane-csrf': 'tok-tok-tok-tok-tok1',
  }, 'GET'), cfg, 'tok-tok-tok-tok-tok1').ok, false);
  assert.ok(isLanIp('::ffff:c0a8:0101'));
  const fakeRes = { setHeader: () => undefined } as never;
  assert.throws(() => applySecurityHeaders(fakeRes, "x'; script-src *", false), RangeError);
});

test('FS guard: dotfiles rejected, commit never overwrites, byte-length truncation', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bylane-fs2-'));
  try {
    await assert.rejects(() => resolveSafeDestination(root, '.git/hooks/pre-commit'), /TRAVERSAL/);
    await assert.rejects(() => resolveSafeDestination(root, '.ssh/authorized_keys'), /TRAVERSAL/);
    await assert.rejects(() => resolveSafeDestination(root, '/etc/passwd'), /TRAVERSAL/);
    const cjk = sanitizeFileName('あ'.repeat(150) + '.txt');
    assert.ok(Buffer.byteLength(cjk.name, 'utf8') <= 200);
    const stage = path.join(root, 'stage.part');
    const dest = path.join(root, 'out.txt');
    await fs.writeFile(stage, 'new');
    await fs.writeFile(dest, 'original');
    await assert.rejects(() => commitStagedFile(stage, dest), /DESTINATION_EXISTS/);
    assert.equal(await fs.readFile(dest, 'utf8'), 'original');
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('bitmap: huge and padding indices cannot alias', () => {
  const bm = createChunkBitmap(20);
  assert.throws(() => markChunkDone(bm, 2 ** 32), RangeError);
  assert.throws(() => markChunkDone(bm, 23), RangeError);
  assert.ok(!isChunkDone(bm, 0));
});

test('transcript hash: suite byte validated, identity binding matters', () => {
  const a = generateXWingKeyPair(); const b = generateXWingKeyPair();
  const { ct } = xwingEncapsulate(b.pk);
  assert.throws(() => transcriptHash({ suiteId: 257, initiatorPk: a.pk, responderPk: b.pk, ct }), RangeError);
  const base = transcriptHash({ suiteId: 1, initiatorPk: a.pk, responderPk: b.pk, ct });
  const bound = transcriptHash({
    suiteId: 1, initiatorPk: a.pk, responderPk: b.pk, ct,
    initiatorIdentity: Buffer.alloc(32, 1), responderIdentity: Buffer.alloc(32, 2),
  });
  assert.ok(!base.equals(bound));
});

test('FS guard: space-prefixed dot segments cannot become dotfiles', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bylane-fs3-'));
  try {
    await assert.rejects(() => resolveSafeDestination(root, ' .git/config'), /TRAVERSAL/);
    await assert.rejects(() => resolveSafeDestination(root, 'a/ .ssh/key'), /TRAVERSAL/);
    assert.ok(!sanitizeFileName(' .hidden').name.startsWith('.'));
    assert.ok(!sanitizeFileName('...hidden').name.startsWith('.'));
    // Depth cap: no thousand-level directory creation at commit time.
    await assert.rejects(
      () => resolveSafeDestination(root, Array(40).fill('d').join('/') + '/f.txt'),
      /TRAVERSAL/);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('disguised executable: trailing dot/space cannot hide the extension', () => {
  const mz = Buffer.from([0x4d, 0x5a, 0, 0]);
  assert.ok(detectDisguisedExecutable('invoice.pdf ', mz));
  assert.ok(detectDisguisedExecutable('invoice.pdf.', mz));
  assert.ok(detectDisguisedExecutable('invoice.pdf. .', mz));
  assert.ok(!detectDisguisedExecutable('invoice.pdf ', Buffer.from('%PDF-1.7')));
});

test('isLanIp: expanded loopback and mapped forms', () => {
  assert.ok(isLanIp('0:0:0:0:0:0:0:1'));
  assert.ok(isLanIp('::ffff:192.168.1.1'));
  assert.ok(isLanIp('::ffff:c0a8:0101'));
  assert.ok(isLanIp('0:0:0:0:0:ffff:c0a8:0101'));
  assert.ok(isLanIp('fe80::1%eth0'));
  assert.ok(!isLanIp('::ffff:8.8.8.8'));
  assert.ok(!isLanIp('2606:4700:4700::1111'));
  assert.ok(!isLanIp('not-an-ip'));
});

test('audit: append after close rejected; malformed entries fail verify/recover', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bylane-audit2-'));
  try {
    const file = path.join(dir, 'a.jsonl');
    const chain = new AuditChain(file, crypto.randomBytes(32));
    await chain.ready();
    await chain.append('PAIR_OK', 'x');
    chain.close();
    await assert.rejects(() => chain.append('PAIR_OK', 'y'), /closed/);

    const nullFile = path.join(dir, 'null.jsonl');
    await fs.writeFile(nullFile, 'null\n');
    const nullChain = new AuditChain(nullFile, crypto.randomBytes(32));
    await assert.rejects(() => nullChain.ready(), /malformed/);
    const verdict = await nullChain.verify().catch(() => undefined);
    assert.ok(verdict === undefined || verdict.valid === false);
    nullChain.close();
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('PIN guard: wipe cannot be undone by queued rotate; queue is bounded', async () => {
  const guard = new PairingAuthGuard();
  const creds = await guard.ready();
  const queued = guard.rotate();
  guard.wipe();
  await assert.rejects(queued, /PAIRING_EXPIRED/);
  await assert.rejects(() => guard.verifyPin('127.0.0.1', creds.pin), /PAIRING_EXPIRED/);

  const guard2 = new PairingAuthGuard();
  await guard2.ready();
  const attempts = Array.from({ length: 80 }, () => guard2.verifyPin('10.0.0.9', '000000'));
  const settled = await Promise.allSettled(attempts);
  assert.ok(settled.some((r) => r.status === 'rejected'
    && String(r.reason).includes('RATE_LIMITED')));
  guard2.wipe();
});
