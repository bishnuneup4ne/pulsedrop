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
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${pattern}; got:\n${buf}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

test('serve + send + text + download end to end via subprocesses', async () => {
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
    serve.kill('SIGTERM');
    await new Promise((r) => serve.once('exit', r));
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('peers command completes (multicast may find nothing)', async () => {
  const { io, out } = collectIo();
  assert.equal(await runCli(['peers', '--timeout', '300'], io), 0);
  assert.ok(out.length >= 1);
});
