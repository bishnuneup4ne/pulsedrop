import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { ByLaneServer, ByLaneClient } from '../src/index.ts';

async function paired(server: ByLaneServer, base: string): Promise<ByLaneClient> {
  const client = new ByLaneClient(base);
  const hs = await client.handshake();
  await client.authPin(server.pairing.pin);
  client.confirmSas();
  assert.ok(server.confirmSas(hs.sessionId));
  return client;
}

test('resume across server restart completes byte-identical', async () => {
  const inbox = await fs.mkdtemp(path.join(os.tmpdir(), 'bylane-resume-'));
  const data = crypto.randomBytes(300_000);
  let transferId = '';
  {
    const server = new ByLaneServer({ host: '127.0.0.1', port: 0, inboxDir: inbox });
    const { port } = await server.start();
    const client = await paired(server, `http://127.0.0.1:${port}`);
    const partial = await client.uploadFiles(
      [{ relPath: 'big.bin', data }], 64 * 1024,
      { chunkLimit: 2, complete: false });
    transferId = String(partial.transferId);
    assert.match(transferId, /^[0-9a-f-]{36}$/);
    const files = partial.files as Record<string, unknown>[];
    assert.equal(files[0]?.chunksDone, 2);
    await client.close();
    await server.stop();
  }
  {
    // Fresh process-equivalent: new server, same inbox/staging.
    const server = new ByLaneServer({ host: '127.0.0.1', port: 0, inboxDir: inbox });
    const { port } = await server.start();
    const client = await paired(server, `http://127.0.0.1:${port}`);
    const result = await client.sendFiles(
      [{ relPath: 'big.bin', data }], 64 * 1024,
      { resumeTransferId: transferId });
    assert.equal(result.status, 'done');
    assert.ok((await fs.readFile(path.join(inbox, 'big.bin'))).equals(data));
    await client.close();
    await server.stop();
  }
  await fs.rm(inbox, { recursive: true, force: true });
});

test('download: sealed manifest + AEAD chunks, byte-identical', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bylane-dl-'));
  const inbox = path.join(dir, 'inbox');
  const source = path.join(dir, 'movie.bin');
  const data = crypto.randomBytes(250_000);
  await fs.writeFile(source, data);
  const server = new ByLaneServer({ host: '127.0.0.1', port: 0, inboxDir: inbox });
  const { port } = await server.start();
  const base = `http://127.0.0.1:${port}`;
  const share = await server.shareFile(source, 64 * 1024);
  assert.equal(share.size, data.length);
  assert.equal(share.totalChunks, 4);

  // Unauthenticated: refused at the HTTP layer.
  const unauthed = await fetch(`${base}/api/v1/shares/${share.shareId}`);
  assert.equal(unauthed.status, 401);
  const unauthedChunk = await fetch(`${base}/api/v1/shares/${share.shareId}/chunks/0`);
  assert.equal(unauthedChunk.status, 401);

  const client = await paired(server, base);
  const dest = path.join(dir, 'out', 'movie.bin');
  const got = await client.download(share.shareId, dest);
  assert.equal(got.name, 'movie.bin');
  assert.ok((await fs.readFile(dest)).equals(data));
  // Never overwrites.
  await assert.rejects(() => client.download(share.shareId, dest), /already exists/);
  // Unknown share is 404, not a leak.
  await assert.rejects(
    () => client.download(crypto.randomUUID(), path.join(dir, 'x.bin')), /404/);
  await client.close();
  await server.stop();
  await fs.rm(dir, { recursive: true, force: true });
});

test('empty shared file downloads as zero bytes', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bylane-dl0-'));
  const source = path.join(dir, 'empty.txt');
  await fs.writeFile(source, '');
  const server = new ByLaneServer({
    host: '127.0.0.1', port: 0, inboxDir: path.join(dir, 'inbox'),
  });
  const { port } = await server.start();
  const share = await server.shareFile(source);
  assert.equal(share.totalChunks, 0);
  const client = await paired(server, `http://127.0.0.1:${port}`);
  const dest = path.join(dir, 'empty-copy.txt');
  await client.download(share.shareId, dest);
  assert.equal((await fs.readFile(dest)).length, 0);
  await client.close();
  await server.stop();
  await fs.rm(dir, { recursive: true, force: true });
});
