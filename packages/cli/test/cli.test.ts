import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseArgs, normalizeBase, runCli, type CliIo } from '../src/cli.ts';

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

test('parseArgs: flags, repeatable share, positionals', () => {
  const args = parseArgs(['serve', '--port', '0', '--share', 'a.txt', '--share', 'b.txt', '--yes']);
  assert.equal(args.command, 'serve');
  assert.deepEqual(args.flags.get('share'), ['a.txt', 'b.txt']);
  assert.equal(args.flags.get('port')?.[0], '0');
  assert.ok(args.flags.has('yes'));
  const send = parseArgs(['send', '192.168.1.2:53321', '--pin', '123456', 'f.bin']);
  assert.deepEqual(send.positional, ['192.168.1.2:53321', 'f.bin']);
  assert.throws(() => parseArgs(['send', '--pin']), /needs a value/);
});

test('normalizeBase adds scheme only when missing', () => {
  assert.equal(normalizeBase('192.168.1.2:53321'), 'http://192.168.1.2:53321');
  assert.equal(normalizeBase('http://x:1/'), 'http://x:1');
});

function collectIo(env: Record<string, string> = {}): { io: CliIo; out: string[] } {
  const out: string[] = [];
  return {
    out,
    io: {
      stdout: (l) => out.push(l),
      stderr: (l) => out.push(`ERR ${l}`),
      env,
      prompt: async () => 'y',
    },
  };
}

test('help and unknown command exit codes', async () => {
  const { io, out } = collectIo();
  assert.equal(await runCli(['help'], io), 0);
  assert.ok(out.join('\n').includes('bylane serve'));
  assert.equal(await runCli(['frobnicate'], io), 2);
});

async function killAndWait(proc: ChildProcess): Promise<void> {
  // A process that already exited will never emit 'exit' again; awaiting
  // it unconditionally hangs the suite forever (CI 15m timeout).
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  const exited = new Promise((r) => proc.once('exit', r));
  proc.kill('SIGTERM');
  const grace = new Promise((r) => setTimeout(r, 5_000));
  if (await Promise.race([exited.then(() => true), grace.then(() => false)])) return;
  proc.kill('SIGKILL');
  await exited;
}

async function waitForOutput(
  proc: ChildProcess, pattern: RegExp, timeoutMs = 15_000,
): Promise<{ match: RegExpMatchArray; output: () => string }> {
  let buf = '';
  proc.stdout?.on('data', (d) => { buf += d.toString(); });
  proc.stderr?.on('data', (d) => { buf += d.toString(); });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const match = buf.match(pattern);
    if (match) return { match, output: () => buf };
    if (proc.exitCode !== null || proc.signalCode !== null) {
      throw new Error(`process exited (${proc.exitCode ?? proc.signalCode}) waiting for ${pattern}; got:\n${buf}`);
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${pattern}; got:\n${buf}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

test('serve + send + text + download end to end via subprocesses', { timeout: 90_000 }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bylane-cli-'));
  const inbox = path.join(dir, 'inbox');
  const payload = crypto.randomBytes(150_000);
  const srcFile = path.join(dir, 'payload.bin');
  await fs.writeFile(srcFile, payload);
  const sharedFile = path.join(dir, 'shared.txt');
  await fs.writeFile(sharedFile, 'shared from host');

  const serve = spawn(process.execPath, [
    CLI, 'serve', '--host', '127.0.0.1', '--port', '0',
    '--inbox', inbox, '--alias', 'TestBox',
    '--share', sharedFile, '--auto-confirm-sas', '--no-announce',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    const { match, output } = await waitForOutput(serve, /PIN: (\d{6})/);
    const pin = match[1] as string;
    const portMatch = output().match(/127\.0\.0\.1:(\d+)/);
    assert.ok(portMatch, output());
    const target = `127.0.0.1:${portMatch[1]}`;
    assert.match(output(), /QR URL: http:\/\/127\.0\.0\.1:\d+\/#k=/);
    const shareMatch = output().match(/shareId: ([0-9a-f-]{36})/);
    assert.ok(shareMatch, output());

    const run = async (argv: string[]) => {
      const { io, out } = collectIo({ BYLANE_PIN: pin });
      const code = await runCli(argv, io);
      assert.equal(code, 0, out.join('\n'));
      return out.join('\n');
    };

    const sendOut = await run(['send', target, '--yes', srcFile]);
    assert.match(sendOut, /SAS code: [a-z]+-[a-z]+-[a-z]+/);
    assert.ok((await fs.readFile(path.join(inbox, 'payload.bin'))).equals(payload));

    await run(['text', target, '--yes', 'hello', 'cli']);
    await waitForOutput(serve, /Text received: hello cli/);

    const dest = path.join(dir, 'dl', 'shared.txt');
    const dlOut = await run(['download', target, '--yes', shareMatch[1] as string, dest]);
    assert.match(dlOut, /Downloaded shared\.txt/);
    assert.equal(await fs.readFile(dest, 'utf8'), 'shared from host');
  } finally {
    await killAndWait(serve);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('peers command completes (multicast may find nothing)', { timeout: 30_000 }, async () => {
  const { io, out } = collectIo();
  assert.equal(await runCli(['peers', '--timeout', '300'], io), 0);
  assert.ok(out.length >= 1);
});

test('parseArgs: --flag=value, -- terminator, unknown flags fail loudly', async () => {
  const eq = parseArgs(['send', 'h:1', '--pin=123456', 'f.bin']);
  assert.equal(eq.flags.get('pin')?.[0], '123456');
  assert.deepEqual(eq.positional, ['h:1', 'f.bin']);
  const term = parseArgs(['send', 'h:1', '--', '--weird.txt']);
  assert.deepEqual(term.positional, ['h:1', '--weird.txt']);
  assert.throws(() => parseArgs(['serve', '--prot', '9999']), /unknown flag/);
  assert.throws(() => parseArgs(['serve', '--pin', '123456']), /not valid for 'serve'/);
  assert.throws(() => parseArgs(['send', 'h:1', '--pin', '--yes', 'f']), /needs a value/);
  assert.throws(() => parseArgs(['send', 'h:1', '--yes=true', 'f']), /does not take a value/);
  const { io } = collectIo();
  assert.equal(await runCli(['serve', '--prot', '9999'], io), 2);
  assert.equal(await runCli(['peers', '--timeout', 'abc'], io), 1);
  assert.equal(await runCli(['serve', '--port', '99999'], io), 1);
});

test('normalizeBase validates scheme, path and credentials', () => {
  assert.equal(normalizeBase('HTTP://x:1//'), 'http://x:1');
  assert.equal(normalizeBase('[::1]:53321'), 'http://[::1]:53321');
  assert.throws(() => normalizeBase('http://x:1/api'), /path/);
  assert.throws(() => normalizeBase('http://user:pass@x:1'), /credentials/);
  assert.throws(() => normalizeBase('http://x:1/?q=1'), /query/);
});

test('normalizeBase trims many trailing slashes in linear time', () => {
  const adversarial = `http://x:1${'/'.repeat(600_000)}a`;
  const started = Date.now();
  assert.throws(() => normalizeBase(adversarial), /path/);
  assert.ok(Date.now() - started < 1000, 'trailing-slash trim must not backtrack');
  assert.equal(normalizeBase(`http://x:1${'/'.repeat(600_000)}`), 'http://x:1');
});

test('send validates files before pairing; download validates shareId/dest', async () => {
  const { io, out } = collectIo({ BYLANE_PIN: '123456' });
  assert.equal(await runCli(['send', '127.0.0.1:1', '--yes', '/nonexistent/nope.bin'], io), 1);
  assert.match(out.join('\n'), /no such file/);
  assert.equal(await runCli(['download', '127.0.0.1:1', '--yes', 'not-a-uuid', '/tmp/x'], io), 1);
  assert.match(out.join('\n'), /shareId must be a UUID/);
});

test('CLI runs when invoked through a symlink (npm bin layout)', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bylane-link-'));
  try {
    const link = path.join(dir, 'bylane');
    await fs.symlink(CLI, link);
    const { spawnSync } = await import('node:child_process');
    const res = spawnSync(process.execPath, [link, '--help'], { encoding: 'utf8' });
    assert.equal(res.status, 0);
    assert.match(res.stdout, /bylane serve/);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('parseArgs: host/join/status/claim/mcp flags', () => {
  const host = parseArgs(['host', '/tmp/proj', '--trust', '--dev-url',
    'http://localhost:3000', '--agent', 'alice-agent', '--port', '0']);
  assert.equal(host.command, 'host');
  assert.deepEqual(host.positional, ['/tmp/proj']);
  assert.ok(host.flags.has('trust'));
  const join = parseArgs(['join', '1.2.3.4:53321', '/tmp/proj2', '--yes']);
  assert.deepEqual(join.positional, ['1.2.3.4:53321', '/tmp/proj2']);
  const claim = parseArgs(['claim', 'src/a.ts', '--dir', '/tmp/proj', '--ttl', '60']);
  assert.equal(claim.flags.get('ttl')?.[0], '60');
  assert.throws(() => parseArgs(['host', '/tmp/x', '--pin', '123456']),
    /not valid for 'host'/);
  assert.throws(() => parseArgs(['status', '--force']), /not valid for 'status'/);
});

test('MCP handler: initialize, tools/list, errors without daemon', async () => {
  const { handleMcpMessage } = await import('../src/mcp.ts');
  const opts = { dir: '/tmp/bylane-no-daemon-here', agent: 'test-agent' };
  const init = await handleMcpMessage(opts, {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } },
  }) as { result: { serverInfo: { name: string }; capabilities: unknown } };
  assert.equal(init.result.serverInfo.name, 'bylane');
  assert.equal(await handleMcpMessage(opts, {
    jsonrpc: '2.0', method: 'notifications/initialized',
  }), null);
  const list = await handleMcpMessage(opts, {
    jsonrpc: '2.0', id: 2, method: 'tools/list',
  }) as { result: { tools: { name: string }[] } };
  assert.deepEqual(list.result.tools.map((tool) => tool.name), [
    'bylane_status', 'bylane_peers', 'bylane_claims',
    'bylane_recent_changes', 'bylane_claim', 'bylane_release',
  ]);
  const unknown = await handleMcpMessage(opts, {
    jsonrpc: '2.0', id: 3, method: 'nope/nope',
  }) as { error: { code: number } };
  assert.equal(unknown.error.code, -32601);
  const noDaemon = await handleMcpMessage(opts, {
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'bylane_status', arguments: {} },
  }) as { result: { isError: boolean; content: { text: string }[] } };
  assert.equal(noDaemon.result.isError, true);
  assert.match(noDaemon.result.content[0]?.text ?? '', /no running bylane/);
});

test('host + join + status/claim/log + MCP end to end via subprocesses', { timeout: 90_000 }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bylane-hostjoin-'));
  const dirA = path.join(dir, 'alice');
  const dirB = path.join(dir, 'bob');
  await fs.mkdir(path.join(dirA, 'src'), { recursive: true });
  await fs.mkdir(dirB, { recursive: true });
  await fs.writeFile(path.join(dirA, 'src/main.ts'), 'alice code\n');
  await fs.writeFile(path.join(dirA, '.gitignore'), '*.log\n');
  await fs.mkdir(path.join(dirA, '.git'), { recursive: true });
  await fs.writeFile(path.join(dirA, '.git/HEAD'), 'ref: refs/heads/main\n');

  const host = spawn(process.execPath, [
    CLI, 'host', dirA, '--host', '127.0.0.1', '--port', '0',
    '--alias', 'alice-pc', '--agent', 'alice-agent',
    '--dev-url', 'http://localhost:3000',
    '--auto-confirm-sas', '--no-announce',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  let join: ChildProcess | undefined;
  try {
    const { match, output } = await waitForOutput(host, /PIN: (\d{6})/);
    const pin = match[1] as string;
    const joinMatch = output().match(/bylane join 127\.0\.0\.1:(\d+)/);
    assert.ok(joinMatch, output());
    assert.match(output(), /Dev server URL shared/);

    join = spawn(process.execPath, [
      CLI, 'join', `127.0.0.1:${joinMatch[1]}`, dirB,
      '--alias', 'bob-pc', '--agent', 'bob-agent', '--yes', '--interval', '500',
    ], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, BYLANE_PIN: pin },
    });
    const joined = await waitForOutput(join, /Initial sync: pulled (\d+)/);
    assert.ok(Number(joined.match[1]) >= 1, joined.output());
    assert.match(joined.output(), /Host dev server: http:\/\/localhost:3000/);
    assert.match(joined.output(), /not\s+reachable from this PC/);
    assert.equal(
      await fs.readFile(path.join(dirB, 'src/main.ts'), 'utf8'), 'alice code\n');
    // .git never syncs.
    await assert.rejects(fs.stat(path.join(dirB, '.git/HEAD')));

    // Live edit bob -> alice through the running daemons.
    await fs.writeFile(path.join(dirB, 'src/main.ts'), 'bob edit\n');
    const deadline = Date.now() + 10_000;
    let aliceContent = '';
    while (Date.now() < deadline) {
      aliceContent = await fs.readFile(path.join(dirA, 'src/main.ts'), 'utf8');
      if (aliceContent === 'bob edit\n') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(aliceContent, 'bob edit\n');

    // status / claim / blocked claim / log / release via CLI in-process.
    const run = async (argv: string[]) => {
      const { io, out } = collectIo();
      const code = await runCli(argv, io);
      return { code, text: out.join('\n') };
    };
    const status = await run(['status', '--dir', dirB]);
    assert.equal(status.code, 0, status.text);
    assert.match(status.text, /alice-pc\/alice-agent/);
    assert.match(status.text, /bob-pc\/bob-agent/);
    assert.match(status.text, /Dev server: http:\/\/localhost:3000/);

    const claimed = await run(['claim', 'src/main.ts', '--dir', dirB]);
    assert.equal(claimed.code, 0, claimed.text);
    assert.match(claimed.text, /Claimed src\/main\.ts/);
    const blocked = await run(
      ['claim', 'src/main.ts', '--dir', dirA, '--agent', 'alice-agent']);
    assert.equal(blocked.code, 1);
    assert.match(blocked.text, /WARNING .* claimed by bob-pc\/bob-agent/);

    const log = await run(['log', '--dir', dirA, '--limit', '20']);
    assert.equal(log.code, 0, log.text);
    assert.match(log.text, /claim bob-pc\/bob-agent src\/main\.ts/);

    // MCP over stdio with raw JSON-RPC frames against bob's daemon.
    const mcp = spawn(process.execPath, [
      CLI, 'mcp', '--dir', dirB, '--agent', 'mcp-agent',
    ], { stdio: ['pipe', 'pipe', 'pipe'] });
    try {
      const frames: Record<string, unknown>[] = [];
      let buf = '';
      mcp.stdout?.on('data', (d) => {
        buf += d.toString();
        let idx = buf.indexOf('\n');
        while (idx !== -1) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          if (line.trim()) frames.push(JSON.parse(line) as Record<string, unknown>);
          idx = buf.indexOf('\n');
        }
      });
      const send = (msg: unknown) => mcp.stdin?.write(`${JSON.stringify(msg)}\n`);
      const waitFrames = async (count: number) => {
        const until = Date.now() + 10_000;
        while (frames.length < count && Date.now() < until) {
          await new Promise((r) => setTimeout(r, 50));
        }
        assert.equal(frames.length, count, JSON.stringify(frames));
      };
      send({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } },
      });
      await waitFrames(1);
      assert.equal(
        (frames[0]?.result as { serverInfo: { name: string } }).serverInfo.name,
        'bylane');
      send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
      await waitFrames(2);
      const tools = (frames[1]?.result as { tools: { name: string }[] }).tools;
      assert.ok(tools.some((tool) => tool.name === 'bylane_claim'));
      send({
        jsonrpc: '2.0', id: 3, method: 'tools/call',
        params: { name: 'bylane_claims', arguments: {} },
      });
      await waitFrames(3);
      const claimsText = (frames[2]?.result as {
        content: { text: string }[];
      }).content[0]?.text ?? '';
      assert.match(claimsText, /src\/main\.ts/);
      assert.match(claimsText, /bob-agent/);
      send({
        jsonrpc: '2.0', id: 4, method: 'tools/call',
        params: { name: 'bylane_claim', arguments: { path: 'src/other.ts' } },
      });
      await waitFrames(4);
      const claimResult = frames[3]?.result as {
        isError: boolean; content: { text: string }[];
      };
      assert.equal(claimResult.isError, false);
      assert.match(claimResult.content[0]?.text ?? '', /mcp-agent/);
      send({
        jsonrpc: '2.0', id: 5, method: 'tools/call',
        params: { name: 'bylane_recent_changes', arguments: { limit: 10 } },
      });
      await waitFrames(5);
      assert.match(
        (frames[4]?.result as { content: { text: string }[] })
          .content[0]?.text ?? '', /claim/);
    } finally {
      mcp.stdin?.end();
      await killAndWait(mcp);
    }

    const released = await run(['release', 'src/main.ts', '--dir', dirB]);
    assert.equal(released.code, 0, released.text);
  } finally {
    // Attach exit listeners before killing: awaiting one process first
    // can miss the other's exit event and hang forever.
    await Promise.all([
      ...(join ? [killAndWait(join)] : []),
      killAndWait(host),
    ]);
    await fs.rm(dir, { recursive: true, force: true });
  }
});
