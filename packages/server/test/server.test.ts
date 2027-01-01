import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import { ByLaneServer, ByLaneClient } from '../src/index.ts';

let server: ByLaneServer;
let inbox: string;
let base: string;

before(async () => {
  inbox = await fs.mkdtemp(path.join(os.tmpdir(), 'bylane-inbox-'));
  server = new ByLaneServer({ host: '127.0.0.1', port: 0, inboxDir: inbox });
  const { port } = await server.start();
  base = `http://127.0.0.1:${port}`;
});

after(async () => {
  await server.stop();
  await fs.rm(inbox, { recursive: true, force: true });
});

async function pairedClient(): Promise<ByLaneClient> {
  const client = new ByLaneClient(base);
  const hs = await client.handshake();
  await client.authPin(server.pairing.pin);
  assert.match(hs.sasPhrase, /^[a-z]+-[a-z]+-[a-z]+$/);
  assert.match(hs.sasPin, /^\d{6}$/);
  client.confirmSas();
  assert.ok(server.confirmSas(hs.sessionId));
  return client;
}

test('health + capabilities are public but host-guarded', async () => {
  const ok = await fetch(`${base}/api/v1/health`);
  assert.equal(ok.status, 200);
  const caps = await (await fetch(`${base}/api/v1/capabilities`)).json() as Record<string, unknown>;
  assert.equal(caps.pqc, 'X-Wing ML-KEM-768+X25519');
  // DNS rebinding: foreign Host header is refused. (fetch forbids setting
  // Host, so use a raw request.)
  const evilStatus = await new Promise<number>((resolve, reject) => {
    const req = http.request(`${base}/api/v1/health`,
      { headers: { host: 'evil.example' } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
    req.on('error', reject); req.end();
  });
  assert.equal(evilStatus, 421);
});

test('unauthenticated transfer is refused; wrong PIN is refused', async () => {
  const res = await fetch(`${base}/api/v1/transfers`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ files: [] }),
  });
  assert.equal(res.status, 401);
  const client = new ByLaneClient(base);
  await client.handshake();
  const wrong = server.pairing.pin === '000000' ? '111111' : '000000';
  await assert.rejects(() => client.authPin(wrong), /401/);
  await await client.close();
});

test('end-to-end encrypted multi-chunk file transfer', async () => {
  const client = await pairedClient();
  const data = crypto.randomBytes(300_000);
  const result = await client.sendBuffer('photos/cat.bin', data, 64 * 1024);
  assert.equal(result.status, 'done');
  const saved = await fs.readFile(path.join(inbox, 'photos', 'cat.bin'));
  assert.ok(saved.equals(data));
  await client.close();
});

test('empty file and conflict auto-rename', async () => {
  const client = await pairedClient();
  await client.sendBuffer('note.txt', Buffer.alloc(0));
  assert.equal((await fs.readFile(path.join(inbox, 'note.txt'))).length, 0);
  await client.sendBuffer('note.txt', Buffer.from('second'));
  assert.equal(await fs.readFile(path.join(inbox, 'note (1).txt'), 'utf8'), 'second');
  await client.close();
});

test('SAS gate: transfer refused until host confirms', async () => {
  const client = new ByLaneClient(base);
  await client.handshake();
  await client.authPin(server.pairing.pin);
  client.confirmSas(); // client side only; host has not confirmed
  await assert.rejects(() => client.sendBuffer('x.bin', Buffer.from('hi')), /SAS_UNCONFIRMED/);
  await client.close();
});

test('path traversal manifest is rejected before upload', async () => {
  const client = await pairedClient();
  await assert.rejects(
    () => client.sendBuffer('../../etc/passwd', Buffer.from('x')),
    /PATH_TRAVERSAL|400/,
  );
  await assert.rejects(
    () => client.sendBuffer('.ssh/authorized_keys', Buffer.from('x')),
    /PATH_TRAVERSAL|400/,
  );
  await client.close();
});

test('disguised executable is flagged', async () => {
  const client = await pairedClient();
  const elf = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), crypto.randomBytes(1000)]);
  const result = await client.sendBuffer('report.pdf', elf, 64 * 1024);
  const files = result.files as Record<string, unknown>[];
  assert.equal(files[0]?.warning, 'Disguised File Warning');
  await client.close();
});

test('text drop is E2EE and arrives', async () => {
  const client = await pairedClient();
  await client.sendText('hello from the LAN');
  assert.ok(server.receivedTexts.includes('hello from the LAN'));
  await client.close();
});

test('QR ticket auth works', async () => {
  const client = new ByLaneClient(base);
  const hs = await client.handshake();
  await client.authTicket(server.pairing.qrFragmentToken);
  client.confirmSas();
  server.confirmSas(hs.sessionId);
  const result = await client.sendBuffer('ticket.bin', Buffer.from('via qr'));
  assert.equal(result.status, 'done');
  await client.close();
});

test('multi-file transfer: each file bound to its own AEAD key space', async () => {
  const client = await pairedClient();
  const a = crypto.randomBytes(200_000);
  const b = crypto.randomBytes(200_000);
  const result = await client.sendFiles([
    { relPath: 'multi/a.bin', data: a },
    { relPath: 'multi/b.bin', data: b },
  ], 64 * 1024);
  assert.equal(result.status, 'done');
  assert.ok((await fs.readFile(path.join(inbox, 'multi', 'a.bin'))).equals(a));
  assert.ok((await fs.readFile(path.join(inbox, 'multi', 'b.bin'))).equals(b));
  await client.close();
});

test('overlapping manifest paths are rejected', async () => {
  const client = await pairedClient();
  await assert.rejects(() => client.sendFiles([
    { relPath: 'overlap', data: Buffer.from('x') },
    { relPath: 'overlap/inner.txt', data: Buffer.from('y') },
  ]), /overlapping/);
  await client.close();
});

test('handshake without PIN proof cannot transfer', async () => {
  const client = new ByLaneClient(base);
  await client.handshake();
  client.confirmSas();
  await assert.rejects(() => client.sendBuffer('x.bin', Buffer.from('hi')), /prove the PIN/);
  await client.close();
});
