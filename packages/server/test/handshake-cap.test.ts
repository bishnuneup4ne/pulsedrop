import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { ByLaneServer } from '../src/index.ts';
import {
  generateDualIdentity, generateXWingKeyPair, selectFastSuite, signDual,
} from '../../core-security/src/index.ts';

// Regression tests for the handshake session-cap race: the cap check and
// session creation must be atomic, so parallel handshakes can never push
// the live-session count past maxSessions.

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function startServer(maxSessions: number) {
  const inbox = await fs.mkdtemp(path.join(os.tmpdir(), 'bylane-cap-'));
  const server = new ByLaneServer({ host: '127.0.0.1', port: 0, inboxDir: inbox, maxSessions });
  const { port } = await server.start();
  return {
    server, port,
    cleanup: async () => {
      await server.stop();
      await fs.rm(inbox, { recursive: true, force: true });
    },
  };
}

/** One valid handshake-init payload (replayed by every parallel request,
 *  exactly like a flood; the server must still cap session creation). */
function handshakePayload(): Buffer {
  const suite = selectFastSuite();
  const identity = generateDualIdentity();
  const kp = generateXWingKeyPair();
  const initPayload = Buffer.concat([
    Buffer.from([suite.id]), kp.pk, identity.edPubRaw, identity.mlPubRaw,
  ]);
  const sig = signDual(identity, 'handshake-init', initPayload);
  return Buffer.from(JSON.stringify({
    suiteId: suite.id,
    initiatorPk: kp.pk.toString('base64'),
    identityEd: identity.edPubRaw.toString('base64'),
    identityMl: identity.mlPubRaw.toString('base64'),
    sigEd: sig.edSig.toString('base64'),
    sigMl: sig.mlSig.toString('base64'),
  }));
}

interface PendingHandshake {
  done: Promise<{ status: number; body: string }>;
  finish: () => void;
  abort: () => void;
}

/** Start a handshake but hold the second half of the body back, so the
 *  server handler is parked mid-handshake (past the cap check, before any
 *  session exists) until finish() is called. This makes the race window
 *  deterministic instead of timing-dependent. */
function startHandshake(port: number, payload: Buffer): PendingHandshake {
  const half = Math.floor(payload.length / 2);
  let status = 0;
  let settled = false;
  let resolveDone!: (v: { status: number; body: string }) => void;
  let rejectDone!: (err: Error) => void;
  const done = new Promise<{ status: number; body: string }>((resolve, reject) => {
    resolveDone = resolve; rejectDone = reject;
  });
  const settle = (v: { status: number; body: string }) => {
    if (!settled) { settled = true; resolveDone(v); }
  };
  const req = http.request({
    host: '127.0.0.1', port, path: '/api/v1/handshake', method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': payload.length },
  }, (res) => {
    status = res.statusCode ?? 0;
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => settle({ status, body: Buffer.concat(chunks).toString('utf8') }));
    res.on('error', () => settle({ status, body: Buffer.concat(chunks).toString('utf8') }));
  });
  req.on('error', (err) => {
    // A 429 rejected before the body was read can reset the socket while
    // we are still writing; that is fine once a status was received.
    if (status !== 0) settle({ status, body: '' });
    else if (!settled) { settled = true; rejectDone(err); }
  });
  req.write(payload.subarray(0, half));
  return {
    done,
    finish: () => { if (!req.destroyed && !req.writableEnded) req.end(payload.subarray(half)); },
    abort: () => req.destroy(),
  };
}

async function completeHandshake(port: number, payload: Buffer) {
  const pending = startHandshake(port, payload);
  pending.finish();
  return pending.done;
}

test('parallel handshakes never exceed maxSessions; excess get clean 429s', async () => {
  const cap = 4;
  const attempts = 16;
  const { port, cleanup } = await startServer(cap);
  try {
    const payload = handshakePayload();
    const pending = Array.from({ length: attempts }, () => startHandshake(port, payload));
    // Let every handler reach the cap check and park on the body read.
    await sleep(300);
    for (const p of pending) p.finish();
    const results = await Promise.all(pending.map((p) => p.done));

    const ok = results.filter((r) => r.status === 200);
    const rejected = results.filter((r) => r.status === 429);
    assert.equal(ok.length, cap, `expected exactly ${cap} sessions, got ${ok.length}`);
    assert.equal(rejected.length, attempts - cap);
    for (const r of rejected) {
      if (r.body) assert.equal(JSON.parse(r.body).error.code, 'TOO_MANY_SESSIONS');
    }
    const sessionIds = new Set(ok.map((r) => JSON.parse(r.body).sessionId));
    assert.equal(sessionIds.size, cap, 'each admitted handshake gets its own session');

    // Cap is genuinely full afterwards, not just during the burst.
    const extra = await completeHandshake(port, payload);
    assert.equal(extra.status, 429);
  } finally {
    await cleanup();
  }
});

test('reservation is held during handshake and released on failure/abort', async () => {
  const { port, cleanup } = await startServer(1);
  try {
    const payload = handshakePayload();

    // A failed handshake (bad signature) must release its slot.
    const bad = JSON.parse(payload.toString('utf8')) as Record<string, string>;
    const sig = Buffer.from(bad.sigEd as string, 'base64');
    sig[0] = (sig[0] as number) ^ 0xff;
    bad.sigEd = sig.toString('base64');
    const failed = await completeHandshake(port, Buffer.from(JSON.stringify(bad)));
    assert.equal(failed.status, 401);

    // An in-flight handshake (body still arriving) holds the only slot:
    // a second handshake is rejected instead of racing past the cap.
    const held = startHandshake(port, payload);
    await sleep(300);
    const during = await completeHandshake(port, payload);
    assert.equal(during.status, 429);

    // Aborting the in-flight handshake releases the slot again.
    held.abort();
    await held.done.catch(() => undefined);
    let after: { status: number; body: string } | undefined;
    for (let i = 0; i < 60 && after?.status !== 200; i++) {
      await sleep(50);
      after = await completeHandshake(port, payload);
    }
    assert.equal(after?.status, 200, 'slot was not released after abort');
  } finally {
    await cleanup();
  }
});
