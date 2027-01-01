import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import { ByLaneServer, ByLaneClient } from '../src/index.ts';

async function withServer(
  opts: Record<string, unknown>,
  fn: (server: ByLaneServer, base: string, inbox: string) => Promise<void>,
): Promise<void> {
  const inbox = await fs.mkdtemp(path.join(os.tmpdir(), 'bylane-hard-'));
  const server = new ByLaneServer({ host: '127.0.0.1', port: 0, inboxDir: inbox, ...opts });
  const { port } = await server.start();
  try {
    await fn(server, `http://127.0.0.1:${port}`, inbox);
  } finally {
    await server.stop();
    await fs.rm(inbox, { recursive: true, force: true });
  }
}

async function paired(server: ByLaneServer, base: string): Promise<ByLaneClient> {
  const client = new ByLaneClient(base);
  const hs = await client.handshake();
  await client.authPin(server.pairing.pin);
  client.confirmSas();
  server.confirmSas(hs.sessionId);
  return client;
}

test('handshake rejects bad suite / bad key with 400, not 500', async () => {
  await withServer({}, async (_server, base) => {
    const badSuite = await fetch(`${base}/api/v1/handshake`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ suiteId: 99 }),
    });
    assert.equal(badSuite.status, 400);
    const garbage = await fetch(`${base}/api/v1/handshake`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ suiteId: 1, initiatorPk: 'AAAA' }),
    });
    assert.ok(garbage.status === 400 || garbage.status === 401, String(garbage.status));
  });
});

test('session cap holds under parallel handshakes', async () => {
  await withServer({ maxSessions: 3 }, async (server, base) => {
    const clients = Array.from({ length: 12 }, () => new ByLaneClient(base));
    const results = await Promise.allSettled(clients.map((c) => c.handshake()));
    const ok = results.filter((r) => r.status === 'fulfilled').length;
    assert.ok(ok <= 3, `expected at most 3 sessions, got ${ok}`);
    assert.ok(server.pendingSessions().length <= 3);
  });
});

test('dash-variant UUIDs are rejected (no AEAD context aliasing)', async () => {
  await withServer({ requireSasConfirmation: false }, async (server, base) => {
    const client = await paired(server, base);
    const variant = `${'a'.repeat(4)}-${'b'.repeat(31)}`;
    await assert.rejects(() => client.resumeTransfer(variant), /UUID|404|400/);
    await assert.rejects(() => client.status('------------------------------------'), /UUID|404|400/);
    await client.close();
  });
});

test('manifest null entry and sanitized-path collision are 400s', async () => {
  await withServer({ requireSasConfirmation: false }, async (server, base) => {
    const client = await paired(server, base);
    await assert.rejects(
      () => client.sendFiles([
        { relPath: 'a<b.txt', data: Buffer.from('one') },
        { relPath: 'a>b.txt', data: Buffer.from('two') },
      ]),
      /overlapping|400/,
    );
    await assert.rejects(
      () => client.sendFiles([
        { relPath: 'Report.txt', data: Buffer.from('one') },
        { relPath: 'report.txt', data: Buffer.from('two') },
      ]),
      /overlapping|400/,
    );
    await client.close();
  });
});

test('re-prove is refused; logout works without SAS confirmation', async () => {
  await withServer({}, async (server, base) => {
    const client = new ByLaneClient(base);
    await client.handshake();
    await client.authPin(server.pairing.pin);
    await assert.rejects(() => client.authPin(server.pairing.pin), /409|ALREADY_AUTHED/);
    // SAS never confirmed by host: close() (logout) must still succeed
    // server-side, so a second close is a no-op and session is gone.
    await client.close();
    assert.equal(server.pendingSessions().length, 0);
  });
});

test('server restarts in-process after stop with a fresh PIN', async () => {
  const inbox = await fs.mkdtemp(path.join(os.tmpdir(), 'bylane-restart-'));
  const server = new ByLaneServer({ host: '127.0.0.1', port: 0, inboxDir: inbox });
  try {
    const first = await server.start();
    const client1 = await paired(server, `http://127.0.0.1:${first.port}`);
    await client1.sendText('before restart');
    await client1.close();
    await server.stop();
    const second = await server.start();
    const client2 = await paired(server, `http://127.0.0.1:${second.port}`);
    await client2.sendText('after restart');
    await client2.close();
    assert.deepEqual(server.drainTexts(), ['before restart', 'after restart']);
  } finally {
    await server.stop();
    await fs.rm(inbox, { recursive: true, force: true });
  }
});

test('bind failure releases the audit log for a same-process retry', async () => {
  const inbox = await fs.mkdtemp(path.join(os.tmpdir(), 'bylane-bind-'));
  const blocker = http.createServer();
  await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const taken = (blocker.address() as { port: number }).port;
  const server = new ByLaneServer({ host: '127.0.0.1', port: taken, inboxDir: inbox });
  try {
    await assert.rejects(() => server.start(), /EADDRINUSE/);
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
    const { port } = await server.start();
    assert.equal(port, taken);
  } finally {
    await server.stop();
    blocker.close();
    await fs.rm(inbox, { recursive: true, force: true });
  }
});

test('corrupt restored transfer state is skipped, not trusted', async () => {
  const inbox = await fs.mkdtemp(path.join(os.tmpdir(), 'bylane-restore-'));
  const staging = path.join(inbox, '.bylane-staging');
  const id = crypto.randomUUID();
  await fs.mkdir(path.join(staging, id), { recursive: true });
  await fs.writeFile(path.join(staging, id, 'transfer.json'), JSON.stringify({
    version: 1, id, status: 'active', createdAt: Date.now(),
    files: [{
      relPath: 'x.bin', size: 10, sha256: 'z'.repeat(64), chunkSize: 65536,
      totalChunks: 999999999, bitmap: '', frameHashes: [], done: false,
    }],
  }));
  const server = new ByLaneServer({ host: '127.0.0.1', port: 0, inboxDir: inbox });
  try {
    const { port } = await server.start();
    const client = await paired(server, `http://127.0.0.1:${port}`);
    await assert.rejects(() => client.resumeTransfer(id), /404|NOT_FOUND/);
    await client.close();
  } finally {
    await server.stop();
    await fs.rm(inbox, { recursive: true, force: true });
  }
});

test('client validates inputs before burning pairing attempts or signing paths', async () => {
  assert.throws(() => new ByLaneClient('ftp://127.0.0.1:1'), /http/);
  assert.throws(() => new ByLaneClient('http://127.0.0.1:1/api'), /path/);
  assert.throws(() => new ByLaneClient('not a url'), /invalid base URL/);
  await withServer({ requireSasConfirmation: false }, async (server, base) => {
    const client = new ByLaneClient(base);
    await client.handshake();
    await assert.rejects(() => client.authPin('12345'), /6 digits/);
    await assert.rejects(() => client.authPin('abcdef'), /6 digits/);
    // Format typos did not count as failed attempts: correct PIN works.
    await client.authPin(server.pairing.pin);
    client.confirmSas();
    await assert.rejects(() => client.download('../../etc/passwd', '/tmp/x'), /UUID/);
    await assert.rejects(() => client.status('../shares/abc'), /UUID/);
    await assert.rejects(
      () => client.sendFiles([{ relPath: 'a.txt', data: Buffer.from('x') }], 0),
      /chunkSize/);
    await assert.rejects(() => client.sendFiles([]), /1\.\.100/);
    await assert.rejects(() => client.sendText('x'.repeat(1024 * 1024 + 1)), /1 MiB/);
    await client.close();
  });
});

test('client caps hostile oversized responses while streaming', async () => {
  const evil = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(Buffer.alloc(3 * 1024 * 1024, 0x61));
  });
  await new Promise<void>((resolve) => evil.listen(0, '127.0.0.1', resolve));
  try {
    const port = (evil.address() as { port: number }).port;
    const client = new ByLaneClient(`http://127.0.0.1:${port}`);
    await assert.rejects(() => client.handshake(), /response too large/);
  } finally {
    evil.closeAllConnections?.();
    await new Promise<void>((resolve) => evil.close(() => resolve()));
  }
});

test('handshake flood from one address is rate-limited', async () => {
  await withServer({}, async (_server, base) => {
    let last = 0;
    for (let i = 0; i < 65; i++) {
      const res = await fetch(`${base}/api/v1/handshake`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ suiteId: 99 }),
      });
      last = res.status;
      await res.text();
    }
    assert.equal(last, 429);
  });
});
