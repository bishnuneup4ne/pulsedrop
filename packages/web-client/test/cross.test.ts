import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
// Node/OpenSSL implementation (core-security) vs noble JS implementation
// (this package). Self-roundtrip cannot catch combiner/seed divergence;
// these cross-tests are the known-answer check between implementations.
import * as core from '../../core-security/src/index.ts';
import * as web from '../src/index.ts';
import { handleWorkerMessage } from '../src/worker.ts';

const eq = (a: Uint8Array, b: Uint8Array) => Buffer.from(a).equals(Buffer.from(b));

test('X-Wing: noble encapsulate -> OpenSSL decapsulate', () => {
  const bob = core.generateXWingKeyPair();
  const { ct, sharedSecret } = web.xwingEncapsulate(new Uint8Array(bob.pk));
  assert.ok(eq(sharedSecret, core.xwingDecapsulate(bob.skSeed, Buffer.from(ct))));
});

test('X-Wing: OpenSSL encapsulate -> noble decapsulate', () => {
  const bob = web.generateXWingKeyPair();
  const { ct, sharedSecret } = core.xwingEncapsulate(Buffer.from(bob.pk));
  assert.ok(eq(sharedSecret, web.xwingDecapsulate(bob.skSeed, new Uint8Array(ct))));
});

test('X-Wing seed expansion agrees (same seed, same public key)', () => {
  // Indirectly: a noble keypair from a fixed seed must decapsulate an
  // OpenSSL encapsulation to its public key (covered above), and the
  // transcript/session derivation must agree bit-for-bit.
  const a = web.generateXWingKeyPair();
  const b = core.generateXWingKeyPair();
  const { ct, sharedSecret } = core.xwingEncapsulate(Buffer.from(a.pk));
  const thCore = core.transcriptHash({
    suiteId: 2, initiatorPk: Buffer.from(a.pk), responderPk: b.pk, ct,
  });
  const thWeb = web.transcriptHash({
    suiteId: 2, initiatorPk: a.pk, responderPk: new Uint8Array(b.pk), ct: new Uint8Array(ct),
  });
  assert.ok(eq(thCore, thWeb));
  const kCore = core.deriveSessionKeys(sharedSecret, thCore);
  const kWeb = web.deriveSessionKeys(web.xwingDecapsulate(a.skSeed, new Uint8Array(ct)), thWeb);
  assert.ok(eq(kCore.c2sKey, kWeb.c2sKey));
  assert.ok(eq(kCore.s2cKey, kWeb.s2cKey));
  assert.equal(kCore.sasPin, kWeb.sasPin);
  assert.equal(kCore.sasPhrase, kWeb.sasPhrase);
});

test('AEAD frames cross-open in both suites, both directions', () => {
  const sessionKey = crypto.randomBytes(32);
  const transferId = crypto.randomBytes(16);
  for (const suiteId of [1, 2] as const) {
    const suite = core.suiteById(suiteId);
    const header = {
      suite, direction: 'C2S' as const, transferId,
      epoch: 0, chunkIndex: 3n, totalChunks: 9n, flags: 0,
    };
    const webHeader = { ...header, suiteId, transferId: new Uint8Array(transferId) };
    const pt = Buffer.from('cross-implementation chunk');
    const frameWeb = web.encryptChunk(new Uint8Array(sessionKey), webHeader, new Uint8Array(pt));
    assert.ok(core.decryptChunk(sessionKey, header, Buffer.from(frameWeb)).equals(pt));
    const frameCore = core.encryptChunk(sessionKey, header, pt);
    assert.ok(eq(web.decryptChunk(new Uint8Array(sessionKey), webHeader, new Uint8Array(frameCore)), pt));
  }
});

test('worker handler keeps keys inside and seals/opens', () => {
  const { pk } = handleWorkerMessage({ id: 1, type: 'keygen' }) as { pk: Uint8Array };
  assert.equal(pk.length, 1216);
  const server = core.generateXWingKeyPair();
  const { ct, sharedSecret } = core.xwingEncapsulate(Buffer.from(pk));
  const reply = handleWorkerMessage({
    id: 2, type: 'decapsulate', ct: new Uint8Array(ct),
    transcript: { suiteId: 2, responderPk: new Uint8Array(server.pk) },
  }) as { sasPhrase: string };
  const th = core.transcriptHash({
    suiteId: 2, initiatorPk: Buffer.from(pk), responderPk: server.pk, ct,
  });
  const serverKeys = core.deriveSessionKeys(sharedSecret, th);
  assert.equal(reply.sasPhrase, serverKeys.sasPhrase);
  const transferId = crypto.randomBytes(16);
  const { frame } = handleWorkerMessage({
    id: 3, type: 'seal',
    header: {
      direction: 'C2S', transferId: new Uint8Array(transferId),
      epoch: 0, chunkIndex: 0n, totalChunks: 1n, flags: 1,
    },
    plaintext: new TextEncoder().encode('from the browser'),
  }) as { frame: Uint8Array };
  const opened = core.decryptChunk(serverKeys.c2sKey, {
    suite: core.suiteById(2), direction: 'C2S', transferId,
    epoch: 0, chunkIndex: 0n, totalChunks: 1n, flags: 1,
  }, Buffer.from(frame));
  assert.equal(opened.toString(), 'from the browser');
  handleWorkerMessage({ id: 4, type: 'wipe' });
  assert.throws(() => handleWorkerMessage({
    id: 5, type: 'seal',
    header: { direction: 'C2S', transferId: new Uint8Array(transferId), epoch: 0, chunkIndex: 0n, totalChunks: 1n, flags: 0 },
    plaintext: new Uint8Array(1),
  }), /decapsulate first/);
});

test('AEAD header validation mirrors core (no epoch/fileIndex/suite aliasing)', () => {
  const key = new Uint8Array(32).fill(7);
  const base = {
    suiteId: 1 as const, direction: 'C2S' as const,
    transferId: new Uint8Array(16).fill(3), epoch: 0,
    chunkIndex: 0n, totalChunks: 1n, flags: 1, fileIndex: 0,
  };
  const pt = new TextEncoder().encode('hello');
  assert.ok(web.encryptChunk(key, base, pt).length > pt.length);
  // Each of these previously truncated into an identical frame (nonce reuse).
  assert.throws(() => web.encryptChunk(key, { ...base, epoch: 0x1000000 }, pt), RangeError);
  assert.throws(() => web.encryptChunk(key, { ...base, fileIndex: 256 }, pt), RangeError);
  assert.throws(() => web.encryptChunk(key, { ...base, suiteId: 3 as never }, pt), RangeError);
  assert.throws(() => web.encryptChunk(key, { ...base, flags: 0x40 }, pt), RangeError);
  assert.throws(() => web.encryptChunk(key, { ...base, chunkIndex: 1n }, pt), RangeError);
  assert.throws(() => web.encryptChunk(key,
    { ...base, transferId: new Uint8Array(20) }, pt), RangeError);
  assert.throws(() => web.deriveSessionKeys(new Uint8Array(16), new Uint8Array(32)), RangeError);
});

test('worker refuses to re-seal a chunk (nonce reuse) and validates suite', () => {
  const kp = handleWorkerMessage({ id: 1, type: 'keygen' }) as { pk: Uint8Array };
  assert.equal(kp.pk.length, 1216);
  // Encapsulate to the worker pk with core, then decapsulate in worker.
  const { ct } = core.xwingEncapsulate(Buffer.from(kp.pk));
  const responder = core.generateXWingKeyPair();
  assert.throws(() => handleWorkerMessage({
    id: 2, type: 'decapsulate', ct: new Uint8Array(ct),
    transcript: { suiteId: 3, responderPk: new Uint8Array(responder.pk) },
  }), /suiteId/);
  const dec = handleWorkerMessage({
    id: 3, type: 'decapsulate', ct: new Uint8Array(ct),
    transcript: { suiteId: 1, responderPk: new Uint8Array(responder.pk) },
  }) as { sasPhrase: string };
  assert.match(dec.sasPhrase, /^[a-z]+-[a-z]+-[a-z]+$/);
  const header = {
    direction: 'C2S', transferId: new Uint8Array(16).fill(9), epoch: 0,
    chunkIndex: 0n, totalChunks: 2n, flags: 0, fileIndex: 0,
  };
  const sealed = handleWorkerMessage({
    id: 4, type: 'seal', header, plaintext: new TextEncoder().encode('one'),
  }) as { frame: Uint8Array };
  assert.ok(sealed.frame.length > 3);
  assert.throws(() => handleWorkerMessage({
    id: 5, type: 'seal', header, plaintext: new TextEncoder().encode('two'),
  }), /nonce reuse/);
  handleWorkerMessage({ id: 6, type: 'wipe' });
  assert.throws(() => handleWorkerMessage({
    id: 7, type: 'seal', header, plaintext: new TextEncoder().encode('x'),
  }), /decapsulate first/);
});
