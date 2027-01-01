import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  ByLaneClient, SyncHost, SyncJoiner, loadOrCreateIdentity, stateDirFor,
  parseIgnoreFile, defaultIgnorePatterns, isIgnored, validateSyncPath,
  controlRequest, type ClaimInfo, type PresenceInfo,
} from '../src/index.ts';

// Two-node project sync over loopback. Host = alice, joiner = bob.

interface Pair {
  root: string;
  dirA: string;
  dirB: string;
  host: SyncHost;
  joiner: SyncJoiner;
  client: ByLaneClient;
}

async function write(dir: string, rel: string, content: string | Buffer): Promise<void> {
  const abs = path.join(dir, ...rel.split('/'));
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content);
}

async function read(dir: string, rel: string): Promise<string> {
  return fs.readFile(path.join(dir, ...rel.split('/')), 'utf8');
}

async function exists(dir: string, rel: string): Promise<boolean> {
  return fs.stat(path.join(dir, ...rel.split('/')))
    .then(() => true, () => false);
}

/** rel -> content for every synced file (excludes .bylane state). */
async function snapshot(dir: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const walk = async (rel: string): Promise<void> => {
    const abs = rel ? path.join(dir, ...rel.split('/')) : dir;
    for (const e of await fs.readdir(abs, { withFileTypes: true })) {
      if (e.name === '.bylane') continue;
      const child = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(child);
      else if (e.isFile()) out.set(child, await read(dir, child));
    }
  };
  await walk('');
  return out;
}

async function connectJoiner(
  host: SyncHost, dir: string, alias: string, agent: string,
  opts: { confirmHostSas?: boolean; chunkSize?: number } = {},
): Promise<{ client: ByLaneClient; joiner: SyncJoiner; sessionId: string }> {
  await fs.mkdir(dir, { recursive: true });
  const identity = await loadOrCreateIdentity(stateDirFor(dir));
  const client = new ByLaneClient(`http://127.0.0.1:${host.port}`, identity);
  const hs = await client.handshake();
  await client.authPin(host.pairing.pin);
  if (opts.confirmHostSas !== false) host.server.confirmSas(hs.sessionId);
  client.confirmSas();
  const joiner = new SyncJoiner({
    dir, client, alias, agent, chunkSize: opts.chunkSize,
  });
  await joiner.init();
  return { client, joiner, sessionId: hs.sessionId };
}

async function makePair(
  t: { after: (fn: () => Promise<void>) => void },
  opts: { trustKnownPeers?: boolean; devUrl?: string; chunkSize?: number } = {},
): Promise<Pair> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bylane-sync-'));
  const dirA = path.join(root, 'alice');
  const dirB = path.join(root, 'bob');
  await fs.mkdir(dirA, { recursive: true });
  await fs.mkdir(dirB, { recursive: true });
  const host = new SyncHost({
    dir: dirA, alias: 'alice-pc', agent: 'alice-agent',
    host: '127.0.0.1', port: 0, announce: false,
    trustKnownPeers: opts.trustKnownPeers, devUrl: opts.devUrl,
  }, await loadOrCreateIdentity(stateDirFor(dirA)));
  await host.start();
  const { client, joiner } = await connectJoiner(
    host, dirB, 'bob-pc', 'bob-agent', { chunkSize: opts.chunkSize });
  t.after(async () => {
    await joiner.stop().catch(() => undefined);
    await host.stop().catch(() => undefined);
    await fs.rm(root, { recursive: true, force: true });
  });
  return { root, dirA, dirB, host, joiner, client };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('ignore matcher: defaults, anchored, dir-only, negation, **', () => {
  const defaults = defaultIgnorePatterns();
  assert.equal(isIgnored(defaults, '.git/config', false), true);
  assert.equal(isIgnored(defaults, 'node_modules/pkg/index.js', false), true);
  assert.equal(isIgnored(defaults, 'src/dist/bundle.js', false), true);
  assert.equal(isIgnored(defaults, '.bylane/state.json', false), true);
  assert.equal(isIgnored(defaults, 'src/main.ts', false), false);
  assert.equal(isIgnored(defaults, 'distfile.txt', false), false);

  const patterns = [
    ...defaults,
    ...parseIgnoreFile('*.log\n!important.log\n/root-only.txt\ndocs/**/*.tmp\nbuild/\n', ''),
  ];
  assert.equal(isIgnored(patterns, 'a/b/debug.log', false), true);
  assert.equal(isIgnored(patterns, 'important.log', false), false);
  assert.equal(isIgnored(patterns, 'root-only.txt', false), true);
  assert.equal(isIgnored(patterns, 'sub/root-only.txt', false), false);
  assert.equal(isIgnored(patterns, 'docs/x/y.tmp', false), true);
  assert.equal(isIgnored(patterns, 'docs/y.tmp', false), true);
  assert.equal(isIgnored(patterns, 'src/build', true), true);
  assert.equal(isIgnored(patterns, 'src/build/output.js', false), true);

  // Nested ignore file patterns are relative to their directory.
  const nested = parseIgnoreFile('generated/\n', 'packages/app');
  assert.equal(isIgnored(nested, 'packages/app/generated/x.js', false), true);
  assert.equal(isIgnored(nested, 'packages/other/generated/x.js', false), false);

  assert.throws(() => validateSyncPath('../evil.txt'), /unsafe/);
  assert.throws(() => validateSyncPath('.git/config'), /unsafe/);
  assert.throws(() => validateSyncPath('/etc/passwd'), /unsafe/);
  assert.equal(validateSyncPath('.github/workflows/ci.yml'), '.github/workflows/ci.yml');
  assert.equal(validateSyncPath('.gitignore'), '.gitignore');
});

test('initial sync A->B: nested, binary, empty, exec bit, room/dev-url', async (t) => {
  const { dirA, dirB, joiner } = await makePair(t, {
    devUrl: 'http://localhost:3000',
  });
  await write(dirA, 'src/main.ts', 'console.log("hi")\n');
  await write(dirA, 'assets/logo.bin', crypto.randomBytes(5000));
  await write(dirA, 'empty.txt', '');
  await write(dirA, 'run.sh', '#!/bin/sh\necho run\n');
  await fs.chmod(path.join(dirA, 'run.sh'), 0o755);

  const room = await joiner.hello();
  assert.equal(room.devUrl, 'http://localhost:3000');
  assert.equal(room.hostAlias, 'alice-pc');

  const result = await joiner.syncOnce();
  assert.deepEqual(result.pulled.sort(),
    ['assets/logo.bin', 'empty.txt', 'run.sh', 'src/main.ts']);
  assert.equal(await read(dirB, 'src/main.ts'), 'console.log("hi")\n');
  assert.equal((await fs.stat(path.join(dirB, 'assets/logo.bin'))).size, 5000);
  assert.equal((await fs.stat(path.join(dirB, 'empty.txt'))).size, 0);
  assert.ok(((await fs.stat(path.join(dirB, 'run.sh'))).mode & 0o111) !== 0);
  assert.deepEqual(await snapshot(dirA), await snapshot(dirB));
});

test('edit A appears on B, edit B appears on A', async (t) => {
  const { dirA, dirB, joiner } = await makePair(t);
  await write(dirA, 'shared.txt', 'v1\n');
  await joiner.syncOnce();

  await write(dirA, 'shared.txt', 'v2 from alice\n');
  await write(dirA, 'alice-new.txt', 'new\n');
  let result = await joiner.syncOnce();
  assert.ok(result.pulled.includes('shared.txt'));
  assert.equal(await read(dirB, 'shared.txt'), 'v2 from alice\n');
  assert.equal(await read(dirB, 'alice-new.txt'), 'new\n');

  await write(dirB, 'shared.txt', 'v3 from bob\n');
  await write(dirB, 'bob-new.txt', 'bob\n');
  result = await joiner.syncOnce();
  assert.ok(result.pushed.includes('shared.txt'));
  assert.equal(await read(dirA, 'shared.txt'), 'v3 from bob\n');
  assert.equal(await read(dirA, 'bob-new.txt'), 'bob\n');
  assert.deepEqual(await snapshot(dirA), await snapshot(dirB));
});

test('simultaneous edit: conflict copy, both contents preserved, trees identical', async (t) => {
  const { dirA, dirB, joiner } = await makePair(t);
  await write(dirA, 'src/main.txt', 'base\n');
  await joiner.syncOnce();

  await write(dirA, 'src/main.txt', 'alice simultaneous\n');
  const older = new Date(Date.now() - 60_000);
  await fs.utimes(path.join(dirA, 'src/main.txt'), older, older);
  await write(dirB, 'src/main.txt', 'bob simultaneous\n');
  const newer = new Date();
  await fs.utimes(path.join(dirB, 'src/main.txt'), newer, newer);

  const result = await joiner.syncOnce();
  assert.equal(result.conflicts.length, 1);
  const conflict = result.conflicts[0] as { conflictPath: string; winner: string };
  assert.equal(conflict.winner, 'local'); // bob's edit is newer
  assert.match(conflict.conflictPath,
    /^src\/main\.conflict-alice-pc-\d{8}-\d{9}\.txt$/);
  for (const dir of [dirA, dirB]) {
    assert.equal(await read(dir, 'src/main.txt'), 'bob simultaneous\n');
    assert.equal(await read(dir, conflict.conflictPath), 'alice simultaneous\n');
  }
  assert.deepEqual(await snapshot(dirA), await snapshot(dirB));

  // And the reverse winner: alice newer, bob's version becomes the copy.
  await write(dirB, 'src/main.txt', 'bob round two\n');
  await fs.utimes(path.join(dirB, 'src/main.txt'), older, older);
  await write(dirA, 'src/main.txt', 'alice round two\n');
  await fs.utimes(path.join(dirA, 'src/main.txt'), new Date(), new Date());
  const second = await joiner.syncOnce();
  assert.equal(second.conflicts.length, 1);
  assert.equal(second.conflicts[0]?.winner, 'remote');
  for (const dir of [dirA, dirB]) {
    assert.equal(await read(dir, 'src/main.txt'), 'alice round two\n');
    assert.equal(
      await read(dir, second.conflicts[0]?.conflictPath as string),
      'bob round two\n');
  }
  assert.deepEqual(await snapshot(dirA), await snapshot(dirB));
});

test('delete propagates both directions with tombstones', async (t) => {
  const { dirA, dirB, joiner } = await makePair(t);
  await write(dirA, 'gone-a.txt', 'a\n');
  await write(dirA, 'gone-b.txt', 'b\n');
  await joiner.syncOnce();

  await fs.unlink(path.join(dirA, 'gone-a.txt'));
  let result = await joiner.syncOnce();
  assert.ok(result.deleted.includes('gone-a.txt'));
  assert.equal(await exists(dirB, 'gone-a.txt'), false);

  await fs.unlink(path.join(dirB, 'gone-b.txt'));
  result = await joiner.syncOnce();
  assert.ok(result.deleted.includes('gone-b.txt'));
  assert.equal(await exists(dirA, 'gone-b.txt'), false);

  // Deleted files do not resurrect on later syncs.
  result = await joiner.syncOnce();
  assert.deepEqual(result.pulled, []);
  assert.equal(await exists(dirA, 'gone-a.txt'), false);
  assert.equal(await exists(dirB, 'gone-b.txt'), false);
});

test('delete vs edit: edit wins, nothing lost, conflict reported', async (t) => {
  const { dirA, dirB, joiner } = await makePair(t);
  await write(dirA, 'keep.txt', 'base\n');
  await write(dirA, 'keep2.txt', 'base2\n');
  await joiner.syncOnce();

  // Bob deletes, alice edits -> file restored on bob with alice content.
  await fs.unlink(path.join(dirB, 'keep.txt'));
  await write(dirA, 'keep.txt', 'alice edit\n');
  let result = await joiner.syncOnce();
  assert.equal(result.conflicts.length, 1);
  assert.equal(await read(dirB, 'keep.txt'), 'alice edit\n');
  assert.equal(await read(dirA, 'keep.txt'), 'alice edit\n');

  // Alice deletes, bob edits -> resurrected on alice with bob content.
  await fs.unlink(path.join(dirA, 'keep2.txt'));
  await write(dirB, 'keep2.txt', 'bob edit\n');
  result = await joiner.syncOnce();
  assert.equal(result.conflicts.length, 1);
  assert.equal(await read(dirA, 'keep2.txt'), 'bob edit\n');
  assert.equal(await read(dirB, 'keep2.txt'), 'bob edit\n');
});

test('ignore rules respected: .git, node_modules, build, .gitignore, .bylaneignore, nested', async (t) => {
  const { dirA, dirB, joiner } = await makePair(t);
  await write(dirA, '.git/config', '[core]\n');
  await write(dirA, '.git/HEAD', 'ref: refs/heads/main\n');
  await write(dirA, 'node_modules/pkg/index.js', 'x');
  await write(dirA, 'dist/bundle.js', 'x');
  await write(dirA, '.gitignore', '*.log\n!keep.log\n');
  await write(dirA, 'debug.log', 'noise');
  await write(dirA, 'keep.log', 'signal');
  await write(dirA, '.bylaneignore', 'secret.txt\n');
  await write(dirA, 'secret.txt', 'shh');
  await write(dirA, 'sub/.gitignore', 'generated.txt\n');
  await write(dirA, 'sub/generated.txt', 'gen');
  await write(dirA, 'sub/real.txt', 'real');
  await write(dirA, 'src/main.ts', 'code');

  await joiner.syncOnce();
  for (const rel of [
    '.git/config', 'node_modules/pkg/index.js', 'dist/bundle.js',
    'debug.log', 'secret.txt', 'sub/generated.txt',
  ]) {
    assert.equal(await exists(dirB, rel), false, `${rel} must not sync`);
  }
  for (const rel of ['keep.log', 'sub/real.txt', 'src/main.ts', '.gitignore']) {
    assert.equal(await exists(dirB, rel), true, `${rel} must sync`);
  }
  // Host .git untouched by sync state; bob has no .git at all.
  assert.equal(await read(dirA, '.git/HEAD'), 'ref: refs/heads/main\n');
  assert.equal(await exists(dirB, '.git/HEAD'), false);
});

test('unauthed / SAS-unconfirmed peer cannot sync', async (t) => {
  const { dirA, dirB, host, root } = await makePair(t);
  await write(dirA, 'private.txt', 'secret project\n');

  // No handshake at all.
  const anon = new ByLaneClient(`http://127.0.0.1:${host.port}`);
  await assert.rejects(() => anon.syncRpc({ op: 'manifest' }), /handshake first/);

  // Handshake + wrong PIN.
  const wrongPin = new ByLaneClient(`http://127.0.0.1:${host.port}`);
  await wrongPin.handshake();
  const badPin = host.pairing.pin === '000000' ? '111111' : '000000';
  await assert.rejects(() => wrongPin.authPin(badPin), /AUTH_FAILED|Incorrect PIN/);
  await wrongPin.close();

  // Correct PIN but host has not confirmed SAS: server gate refuses.
  const dirC = path.join(root, 'mallory');
  const { client } = await connectJoiner(host, dirC, 'mallory', 'mallory-agent', {
    confirmHostSas: false,
  });
  await assert.rejects(
    () => client.syncRpc({ op: 'manifest', alias: 'mallory', agent: 'm' }),
    /SAS_UNCONFIRMED/);
  assert.equal(await exists(dirC, 'private.txt'), false);
  await client.close();
  assert.equal(await exists(dirB, 'private.txt'), false); // bob never synced it either
});

test('loop prevention: converged sync is a no-op, no echo activity', async (t) => {
  const { dirA, dirB, host, joiner } = await makePair(t);
  await write(dirA, 'a.txt', 'a\n');
  await joiner.syncOnce();
  await write(dirB, 'b.txt', 'b\n');
  await joiner.syncOnce();
  const activityBefore = host.activity(500).length;
  const mtimeBefore = (await fs.stat(path.join(dirB, 'a.txt'))).mtimeMs;

  const result = await joiner.syncOnce();
  assert.deepEqual(result.pushed, []);
  assert.deepEqual(result.pulled, []);
  assert.deepEqual(result.deleted, []);
  assert.deepEqual(result.conflicts, []);
  assert.equal(host.activity(500).length, activityBefore);
  assert.equal((await fs.stat(path.join(dirB, 'a.txt'))).mtimeMs, mtimeBefore);
});

test('multi-chunk file both directions with small chunks', async (t) => {
  const { dirA, dirB, joiner } = await makePair(t, { chunkSize: 64 * 1024 });
  const payload = crypto.randomBytes(200_000);
  await write(dirA, 'big.bin', payload);
  await joiner.syncOnce();
  assert.ok((await fs.readFile(path.join(dirB, 'big.bin'))).equals(payload));

  const payload2 = crypto.randomBytes(150_000);
  await write(dirB, 'big.bin', payload2);
  const result = await joiner.syncOnce();
  assert.ok(result.pushed.includes('big.bin'));
  assert.ok((await fs.readFile(path.join(dirA, 'big.bin'))).equals(payload2));
});

test('claims: second agent blocked/warned, different file ok, release, force', async (t) => {
  const { dirA, host, joiner, root } = await makePair(t);
  await write(dirA, 'src/a.ts', 'a');
  await write(dirA, 'src/b.ts', 'b');
  await joiner.syncOnce();
  const carol = await connectJoiner(
    host, path.join(root, 'carol'), 'carol-pc', 'carol-agent');
  t.after(async () => { await carol.joiner.stop().catch(() => undefined); });

  const first = await joiner.claim('src/a.ts');
  assert.equal(first.ok, true);
  assert.equal(first.claim?.agent, 'bob-agent');

  const blocked = await carol.joiner.claim('src/a.ts');
  assert.equal(blocked.ok, false);
  assert.equal(blocked.heldBy?.agent, 'bob-agent');

  const otherFile = await carol.joiner.claim('src/b.ts');
  assert.equal(otherFile.ok, true);

  // Renewing own claim works; releasing someone else's does not.
  assert.equal((await joiner.claim('src/a.ts')).ok, true);
  assert.equal((await carol.joiner.release('src/a.ts')).ok, false);
  assert.equal((await joiner.release('src/a.ts')).ok, true);
  assert.equal((await carol.joiner.claim('src/a.ts')).ok, true);

  // Force takeover is possible and logged.
  const forced = await joiner.claim('src/a.ts', 60_000, true);
  assert.equal(forced.ok, true);
  assert.ok(host.activity(50).some((e) => e.kind === 'claim-force'
    && e.path === 'src/a.ts'));

  // Pushing a file claimed by another agent warns but still syncs.
  await carol.joiner.claim('src/b.ts'); // carol already holds b.ts
  await write(path.join(root, 'bob'), 'src/b.ts', 'bob edit despite claim');
  const result = await joiner.syncOnce();
  assert.ok(result.warnings.some((w) => w.includes('src/b.ts')));
  assert.equal(await read(dirA, 'src/b.ts'), 'bob edit despite claim');
  assert.ok(host.activity(50).some((e) => e.kind === 'claim-warning'));
});

test('claim expiry frees the file', async (t) => {
  const { host, joiner, root } = await makePair(t);
  assert.equal((await joiner.claim('src/x.ts', 300)).ok, true);
  const carol = await connectJoiner(
    host, path.join(root, 'carol'), 'carol-pc', 'carol-agent');
  t.after(async () => { await carol.joiner.stop().catch(() => undefined); });
  assert.equal((await carol.joiner.claim('src/x.ts')).ok, false);
  await sleep(400);
  assert.equal((await carol.joiner.claim('src/x.ts')).ok, true);
  assert.ok(host.activity(50).some((e) => e.kind === 'claim-expired'));
});

test('presence + activity feed: peers, agents, touching, last sync', async (t) => {
  const { dirA, dirB, host, joiner } = await makePair(t);
  await write(dirA, 'main.ts', 'code');
  await joiner.hello();
  await joiner.syncOnce();
  await joiner.claim('main.ts');
  await write(dirB, 'bob.txt', 'bob');
  const result = await joiner.syncOnce();

  const peers = result.peers;
  const alice = peers.find((p) => p.role === 'host') as PresenceInfo;
  const bob = peers.find((p) => p.alias === 'bob-pc') as PresenceInfo;
  assert.equal(alice.agent, 'alice-agent');
  assert.equal(alice.online, true);
  assert.equal(bob.agent, 'bob-agent');
  assert.equal(bob.online, true);
  assert.ok(bob.lastSyncAt > 0);
  assert.ok(bob.touching.includes('main.ts')); // via claim

  const kinds = host.activity(50).map((e) => e.kind);
  assert.ok(kinds.includes('join'));
  assert.ok(kinds.includes('pull'));
  assert.ok(kinds.includes('push'));
  assert.ok(kinds.includes('claim'));
});

test('trust list: known peer auto-confirms SAS with --trust, unknown still gated', async (t) => {
  const { dirA, dirB, host, joiner, root } = await makePair(t, {
    trustKnownPeers: true,
  });
  await write(dirA, 'shared.txt', 'v1');
  await joiner.syncOnce();
  assert.equal(host.trust.list().length, 1);
  await joiner.stop();

  // Same identity (persisted in dirB/.bylane) rejoins: PIN still
  // required, but no manual SAS confirm on the host.
  const rejoined = await connectJoiner(host, dirB, 'bob-pc', 'bob-agent', {
    confirmHostSas: false,
  });
  t.after(async () => { await rejoined.joiner.stop().catch(() => undefined); });
  const result = await rejoined.joiner.syncOnce();
  assert.deepEqual(result.conflicts, []);
  assert.equal(await read(dirB, 'shared.txt'), 'v1');

  // A brand-new identity is still SAS-gated despite --trust.
  const stranger = await connectJoiner(
    host, path.join(root, 'stranger'), 'stranger', 'stranger-agent', {
      confirmHostSas: false,
    });
  t.after(async () => { await stranger.joiner.stop().catch(() => undefined); });
  await assert.rejects(
    () => stranger.client.syncRpc({ op: 'manifest', alias: 's', agent: 's' }),
    /SAS_UNCONFIRMED/);
});

test('rapid agent edits converge via watch; no work lost', async (t) => {
  const { dirA, dirB, joiner } = await makePair(t);
  await write(dirA, 'rapid.txt', 'start\n');
  await joiner.start({ intervalMs: 250, debounceMs: 50 });
  assert.equal(await read(dirB, 'rapid.txt'), 'start\n');

  for (let i = 0; i < 10; i++) {
    await write(dirA, 'rapid.txt', `alice ${i}\n`);
    await sleep(20);
  }
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    if (await read(dirB, 'rapid.txt').catch(() => '') === 'alice 9\n') break;
    await sleep(100);
  }
  assert.equal(await read(dirB, 'rapid.txt'), 'alice 9\n');

  for (let i = 0; i < 10; i++) {
    // Atomic-write style edits, as agents/editors do.
    const tmp = path.join(dirB, `.rapid.txt.tmp-${i}`);
    await fs.writeFile(tmp, `bob ${i}\n`);
    await fs.rename(tmp, path.join(dirB, 'rapid.txt'));
    await sleep(20);
  }
  while (Date.now() < deadline + 8_000) {
    if (await read(dirA, 'rapid.txt').catch(() => '') === 'bob 9\n') break;
    await sleep(100);
  }
  assert.equal(await read(dirA, 'rapid.txt'), 'bob 9\n');
  const snap = await snapshot(dirA);
  assert.deepEqual(snap, await snapshot(dirB));
  assert.equal([...snap.keys()].filter((k) => k.includes('conflict')).length, 0);
});

test('control socket: status/claim/release/log against running daemons', async (t) => {
  const { dirA, dirB, host, joiner } = await makePair(t);
  await write(dirA, 'main.ts', 'code');
  await joiner.start({ intervalMs: 60_000 });

  const status = await controlRequest(dirB, 'status') as {
    peers: PresenceInfo[]; claims: ClaimInfo[];
  };
  assert.equal(status.peers.length, 2);

  const claimed = await controlRequest(dirB, 'claim', {
    path: 'main.ts', agent: 'bob-agent',
  }) as { ok: boolean };
  assert.equal(claimed.ok, true);

  // Host-side agent sees the claim and is blocked.
  const blocked = await controlRequest(dirA, 'claim', {
    path: 'main.ts', agent: 'alice-agent',
  }) as { ok: boolean; heldBy?: ClaimInfo };
  assert.equal(blocked.ok, false);
  assert.equal(blocked.heldBy?.agent, 'bob-agent');

  const log = await controlRequest(dirA, 'log', { limit: 20 }) as { kind: string }[];
  assert.ok(log.some((e) => e.kind === 'claim'));

  const released = await controlRequest(dirB, 'release', {
    path: 'main.ts', agent: 'bob-agent',
  }) as { ok: boolean };
  assert.equal(released.ok, true);
  assert.equal(host.claims().length, 0);
});

test('host rejects unsafe/ignored upload paths over RPC', async (t) => {
  const { client, joiner } = await makePair(t);
  await joiner.hello();
  const entry = {
    hash: 'a'.repeat(64), size: 3, mtimeMs: Date.now(),
    origin: '', originAlias: 'bob-pc', mode: 0o644,
  };
  await assert.rejects(() => client.syncRpc({
    op: 'beginUpload', entry: { ...entry, path: '../evil.txt' },
    baseHash: null, alias: 'bob-pc', agent: 'bob-agent',
  }), /unsafe sync path/);
  await assert.rejects(() => client.syncRpc({
    op: 'beginUpload', entry: { ...entry, path: '.git/config' },
    baseHash: null, alias: 'bob-pc', agent: 'bob-agent',
  }), /unsafe sync path/);
  await assert.rejects(() => client.syncRpc({
    op: 'beginUpload', entry: { ...entry, path: 'node_modules/x.js' },
    baseHash: null, alias: 'bob-pc', agent: 'bob-agent',
  }), /IGNORED/);
});
