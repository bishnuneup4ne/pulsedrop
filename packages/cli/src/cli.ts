#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import {
  ByLaneServer, ByLaneClient, discoverPeers, firstLanAddress,
} from '../../server/src/index.ts';

// ByLane CLI (Phase 5). Thin shell over ByLaneServer/ByLaneClient:
//   bylane serve [--host H] [--port P] [--inbox DIR] [--alias NAME]
//                [--share FILE ...] [--auto-confirm-sas] [--no-announce]
//   bylane send <host:port> [--pin PIN] [--yes] [--resume ID] <file...>
//   bylane text <host:port> [--pin PIN] [--yes] <message...>
//   bylane download <host:port> [--pin PIN] [--yes] <shareId> <dest>
//   bylane peers [--timeout MS]
//
// PIN comes from --pin, $BYLANE_PIN, or an interactive prompt; it is
// proven by HMAC inside the E2EE channel and never sent in plaintext.
// --yes confirms the SAS code non-interactively (you are asserting the
// codes match / the host is trusted); the host must still confirm on
// its side unless it runs with --auto-confirm-sas.

export interface CliIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  env: Record<string, string | undefined>;
  prompt: (question: string) => Promise<string>;
}

const defaultIo: CliIo = {
  stdout: (line) => process.stdout.write(`${line}\n`),
  stderr: (line) => process.stderr.write(`${line}\n`),
  env: process.env,
  prompt: (question) => new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    rl.question(question, (answer) => { rl.close(); resolve(answer.trim()); });
  }),
};

export interface ParsedArgs {
  command: string;
  positional: string[];
  flags: Map<string, string[]>;
}

export function parseArgs(argv: string[]): ParsedArgs {
  const [command = 'help', ...rest] = argv;
  const positional: string[] = [];
  const flags = new Map<string, string[]>();
  const booleanFlags = new Set(['yes', 'auto-confirm-sas', 'no-announce', 'help']);
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] as string;
    if (arg.startsWith('--')) {
      const name = arg.slice(2);
      if (booleanFlags.has(name)) {
        flags.set(name, ['true']);
      } else {
        const value = rest[++i];
        if (value === undefined) throw new Error(`--${name} needs a value`);
        flags.set(name, [...(flags.get(name) ?? []), value]);
      }
    } else positional.push(arg);
  }
  return { command, positional, flags };
}

const flag = (args: ParsedArgs, name: string): string | undefined =>
  args.flags.get(name)?.at(-1);
const hasFlag = (args: ParsedArgs, name: string): boolean => args.flags.has(name);

export function normalizeBase(target: string): string {
  if (/^https?:\/\//.test(target)) return target.replace(/\/$/, '');
  return `http://${target}`;
}

const USAGE = `bylane — post-quantum LAN file sharing

  bylane serve [--host H] [--port P] [--inbox DIR] [--alias NAME]
               [--share FILE ...] [--auto-confirm-sas] [--no-announce]
  bylane send <host:port> [--pin PIN] [--yes] [--resume ID] <file...>
  bylane text <host:port> [--pin PIN] [--yes] <message...>
  bylane download <host:port> [--pin PIN] [--yes] <shareId> <dest>
  bylane peers [--timeout MS]

PIN: --pin, $BYLANE_PIN, or prompt. --yes confirms the SAS code.`;

async function connectClient(
  target: string, args: ParsedArgs, io: CliIo,
): Promise<ByLaneClient> {
  const client = new ByLaneClient(normalizeBase(target));
  const hs = await client.handshake();
  const pin = flag(args, 'pin') ?? io.env.BYLANE_PIN
    ?? await io.prompt('PIN shown on host: ');
  await client.authPin(pin);
  io.stdout(`SAS code: ${hs.sasPhrase} (${hs.sasPin}) — must match the host screen`);
  if (!hasFlag(args, 'yes')) {
    const answer = await io.prompt('Codes match? [y/N] ');
    if (!/^y(es)?$/i.test(answer)) {
      await client.close();
      throw new Error('SAS not confirmed; aborting');
    }
  }
  client.confirmSas();
  return client;
}

/** Retry while the host has not confirmed SAS yet (up to ~2 minutes). */
async function withHostSasWait<T>(io: CliIo, fn: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + 120_000;
  for (;;) {
    try { return await fn(); }
    catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (!msg.includes('SAS_UNCONFIRMED') || Date.now() > deadline) throw err;
      io.stdout('Waiting for host to confirm the SAS code…');
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
}

async function cmdServe(args: ParsedArgs, io: CliIo): Promise<number> {
  const inbox = flag(args, 'inbox') ?? path.join(process.cwd(), 'bylane-inbox');
  const host = flag(args, 'host') ?? '0.0.0.0';
  const server = new ByLaneServer({
    host,
    port: Number(flag(args, 'port') ?? 53321),
    inboxDir: inbox,
    alias: flag(args, 'alias') ?? 'ByLane',
    announce: !hasFlag(args, 'no-announce'),
  });
  const { port } = await server.start();
  const displayHost = host === '0.0.0.0' ? (firstLanAddress() ?? '127.0.0.1') : host;
  io.stdout(`ByLane serving on http://${displayHost}:${port}  inbox: ${inbox}`);
  for (const file of args.flags.get('share') ?? []) {
    const share = await server.shareFile(file);
    io.stdout(`Shared ${share.name} (${share.size} bytes) shareId: ${share.shareId}`);
  }
  let lastPin = '';
  const seenSessions = new Set<string>();
  let seenTexts = 0;
  const timer = setInterval(() => {
    void (async () => {
      const pairing = server.pairing;
      if (pairing.pin !== lastPin) {
        lastPin = pairing.pin;
        io.stdout(`PIN: ${pairing.pin}`);
        io.stdout(`QR URL: http://${displayHost}:${port}/#k=${pairing.qrFragmentToken}`);
      }
      for (const s of server.pendingSessions()) {
        if (s.confirmed || seenSessions.has(s.id)) continue;
        seenSessions.add(s.id);
        io.stdout(`Peer paired. SAS code: ${s.sasPhrase} (${s.sasPin})`);
        if (hasFlag(args, 'auto-confirm-sas')) {
          server.confirmSas(s.id);
          io.stdout('SAS auto-confirmed (--auto-confirm-sas)');
        } else {
          const answer = await io.prompt('Codes match on the peer? [y/N] ');
          if (/^y(es)?$/i.test(answer)) {
            server.confirmSas(s.id);
            io.stdout('SAS confirmed');
          } else io.stdout('SAS rejected; peer cannot transfer');
        }
      }
      while (seenTexts < server.receivedTexts.length) {
        io.stdout(`Text received: ${server.receivedTexts[seenTexts++]}`);
      }
    })();
  }, 500);
  await new Promise<void>((resolve) => {
    const done = () => resolve();
    process.once('SIGINT', done);
    process.once('SIGTERM', done);
  });
  clearInterval(timer);
  await server.stop();
  io.stdout('ByLane stopped');
  return 0;
}

async function cmdSend(args: ParsedArgs, io: CliIo): Promise<number> {
  const [target, ...files] = args.positional;
  if (!target || files.length === 0) throw new Error('usage: bylane send <host:port> <file...>');
  const client = await connectClient(target, args, io);
  try {
    const resumeId = flag(args, 'resume');
    if (resumeId) {
      if (files.length !== 1) throw new Error('--resume takes exactly one file');
      const data = await fs.readFile(files[0] as string);
      const result = await withHostSasWait(io, () => client.sendFiles(
        [{ relPath: path.basename(files[0] as string), data }],
        4 * 1024 * 1024, { resumeTransferId: resumeId }));
      io.stdout(`Resumed and sent ${files[0]} (transfer ${String(result.transferId)})`);
      return 0;
    }
    for (const file of files) {
      const result = await withHostSasWait(io, () => client.sendFile(file));
      io.stdout(`Sent ${file} (transfer ${String(result.transferId)})`);
    }
    return 0;
  } finally { await client.close(); }
}

async function cmdText(args: ParsedArgs, io: CliIo): Promise<number> {
  const [target, ...words] = args.positional;
  if (!target || words.length === 0) throw new Error('usage: bylane text <host:port> <message...>');
  const client = await connectClient(target, args, io);
  try {
    await withHostSasWait(io, () => client.sendText(words.join(' ')));
    io.stdout('Text sent');
    return 0;
  } finally { await client.close(); }
}

async function cmdDownload(args: ParsedArgs, io: CliIo): Promise<number> {
  const [target, shareId, dest] = args.positional;
  if (!target || !shareId || !dest) {
    throw new Error('usage: bylane download <host:port> <shareId> <dest>');
  }
  const client = await connectClient(target, args, io);
  try {
    const got = await withHostSasWait(io, () => client.download(shareId, dest));
    io.stdout(`Downloaded ${got.name} (${got.size} bytes, sha256 ${got.sha256}) -> ${dest}`);
    return 0;
  } finally { await client.close(); }
}

async function cmdPeers(args: ParsedArgs, io: CliIo): Promise<number> {
  const timeout = Number(flag(args, 'timeout') ?? 2000);
  const peers = await discoverPeers(timeout);
  if (peers.length === 0) {
    io.stdout('No ByLane peers found (mDNS may be blocked; use host:port directly)');
    return 0;
  }
  for (const peer of peers) {
    io.stdout(`${peer.alias}  ${peer.address ?? peer.host}:${peer.port}`);
  }
  return 0;
}

export async function runCli(argv: string[], io: CliIo = defaultIo): Promise<number> {
  try {
    const args = parseArgs(argv);
    switch (args.command) {
      case 'serve': return await cmdServe(args, io);
      case 'send': return await cmdSend(args, io);
      case 'text': return await cmdText(args, io);
      case 'download': return await cmdDownload(args, io);
      case 'peers': return await cmdPeers(args, io);
      case 'help': case '--help': case '-h':
        io.stdout(USAGE);
        return 0;
      default:
        io.stderr(`unknown command: ${args.command}\n${USAGE}`);
        return 2;
    }
  } catch (err) {
    io.stderr(`bylane: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

const invokedDirectly = process.argv[1]
  && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (invokedDirectly) {
  process.exitCode = await runCli(process.argv.slice(2));
}
