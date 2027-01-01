#!/usr/bin/env node
import fs from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import {
  ByLaneServer, ByLaneClient, discoverPeers, firstLanAddress,
  SyncHost, SyncJoiner, loadOrCreateIdentity, stateDirFor,
  controlRequest, readStatusSnapshot,
  type ActivityEvent, type ClaimInfo, type PresenceInfo,
} from '../../server/src/index.ts';
import type { DualIdentityKeys } from '../../core-security/src/index.ts';
import { runMcpServer } from './mcp.ts';

// ByLane CLI (Phase 5). Thin shell over ByLaneServer/ByLaneClient:
//   bylane serve [--host H] [--port P] [--inbox DIR] [--alias NAME]
//                [--share FILE ...] [--auto-confirm-sas] [--no-announce]
//   bylane send <host:port> [--pin PIN] [--yes] [--resume ID] <file...>
//   bylane text <host:port> [--pin PIN] [--yes] <message...>
//   bylane download <host:port> [--pin PIN] [--yes] <shareId> <dest>
//   bylane peers [--timeout MS]
//   bylane host <dir> [--port P] [--alias NAME] [--agent NAME]
//               [--dev-url URL] [--trust] [--auto-confirm-sas] [--no-announce]
//   bylane join <host:port> <dir> [--pin PIN] [--yes] [--alias NAME] [--agent NAME]
//   bylane status [--dir DIR]        bylane log [--dir DIR] [--limit N]
//   bylane claim <file> [--dir DIR] [--agent NAME] [--ttl SECONDS] [--force]
//   bylane release <file> [--dir DIR] [--agent NAME] [--force]
//   bylane mcp [--dir DIR] [--agent NAME]   (MCP server on stdio)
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

const BOOLEAN_FLAGS = new Set([
  'yes', 'auto-confirm-sas', 'no-announce', 'help', 'trust', 'force',
]);
const VALUE_FLAGS = new Set([
  'host', 'port', 'inbox', 'alias', 'share', 'pin', 'resume', 'timeout',
  'dev-url', 'agent', 'dir', 'ttl', 'interval', 'limit', 'room',
]);
const COMMAND_FLAGS: Record<string, Set<string>> = {
  serve: new Set(['host', 'port', 'inbox', 'alias', 'share', 'auto-confirm-sas', 'no-announce']),
  send: new Set(['pin', 'yes', 'resume']),
  text: new Set(['pin', 'yes']),
  download: new Set(['pin', 'yes']),
  peers: new Set(['timeout']),
  host: new Set([
    'host', 'port', 'alias', 'agent', 'dev-url', 'room', 'interval',
    'trust', 'auto-confirm-sas', 'no-announce',
  ]),
  join: new Set(['pin', 'yes', 'alias', 'agent', 'interval']),
  status: new Set(['dir']),
  claim: new Set(['dir', 'agent', 'ttl', 'force']),
  release: new Set(['dir', 'agent', 'force']),
  log: new Set(['dir', 'limit']),
  mcp: new Set(['dir', 'agent']),
  help: new Set(['help']),
};

export function parseArgs(argv: string[]): ParsedArgs {
  const [command = 'help', ...rest] = argv;
  const positional: string[] = [];
  const flags = new Map<string, string[]>();
  let positionalOnly = false;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] as string;
    if (positionalOnly || !arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    if (arg === '--') { positionalOnly = true; continue; }
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    const inlineValue = eq === -1 ? undefined : arg.slice(eq + 1);
    if (!name) throw new Error(`malformed flag: ${arg}`);
    if (BOOLEAN_FLAGS.has(name)) {
      if (inlineValue !== undefined) throw new Error(`--${name} does not take a value`);
      flags.set(name, ['true']);
    } else if (VALUE_FLAGS.has(name)) {
      let value = inlineValue;
      if (value === undefined) {
        value = rest[++i];
        // '--pin --yes' previously consumed '--yes' as the PIN. Values
        // that really start with '--' can use the --flag=value form.
        if (value === undefined || value.startsWith('--')) {
          throw new Error(`--${name} needs a value`);
        }
      }
      flags.set(name, [...(flags.get(name) ?? []), value]);
    } else {
      // A typo'd flag must fail loudly: '--prot 9999' previously served
      // on the default port with no indication anything was wrong.
      throw new Error(`unknown flag: --${name}`);
    }
  }
  const allowed = COMMAND_FLAGS[command];
  if (allowed) {
    for (const name of flags.keys()) {
      // --yes/--help are accepted everywhere (harmless, historically so).
      if (name !== 'yes' && name !== 'help' && !allowed.has(name)) {
        throw new Error(`--${name} is not valid for '${command}'`);
      }
    }
  }
  return { command, positional, flags };
}

const flag = (args: ParsedArgs, name: string): string | undefined =>
  args.flags.get(name)?.at(-1);
const hasFlag = (args: ParsedArgs, name: string): boolean => args.flags.has(name);

export function normalizeBase(target: string): string {
  // Linear trailing-slash trim: a /\/+$/ regex backtracks polynomially on
  // adversarial input with many '/' (CodeQL js/polynomial-redos).
  let end = target.length;
  while (end > 0 && target[end - 1] === '/') end--;
  const trimmed = target.slice(0, end);
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  let url: URL;
  try { url = new URL(withScheme); }
  catch { throw new Error(`invalid target: ${target} (expected host:port)`); }
  if (url.username || url.password) throw new Error('target must not contain credentials');
  if (url.pathname !== '/' && url.pathname !== '') {
    throw new Error('target must be host:port without a path');
  }
  if (url.search || url.hash) throw new Error('target must be host:port without query/fragment');
  return url.origin;
}

const USAGE = `bylane — post-quantum LAN file sharing + project sync

  bylane serve [--host H] [--port P] [--inbox DIR] [--alias NAME]
               [--share FILE ...] [--auto-confirm-sas] [--no-announce]
  bylane send <host:port> [--pin PIN] [--yes] [--resume ID] <file...>
  bylane text <host:port> [--pin PIN] [--yes] <message...>
  bylane download <host:port> [--pin PIN] [--yes] <shareId> <dest>
  bylane peers [--timeout MS]

Project sync (host/normal peer, bidirectional, agent-aware):
  bylane host <dir> [--port P] [--alias NAME] [--agent NAME]
               [--dev-url URL] [--trust] [--auto-confirm-sas] [--no-announce]
  bylane join <host:port> <dir> [--pin PIN] [--yes] [--alias NAME] [--agent NAME]
  bylane status [--dir DIR]
  bylane claim <file> [--dir DIR] [--agent NAME] [--ttl SECONDS] [--force]
  bylane release <file> [--dir DIR] [--agent NAME] [--force]
  bylane log [--dir DIR] [--limit N]
  bylane mcp [--dir DIR] [--agent NAME]

PIN: --pin, $BYLANE_PIN, or prompt. --yes confirms the SAS code.
--trust auto-confirms SAS for previously paired peers (PIN still required).`;

async function connectClient(
  target: string, args: ParsedArgs, io: CliIo, identity?: DualIdentityKeys,
): Promise<ByLaneClient> {
  const client = new ByLaneClient(normalizeBase(target), identity);
  const hs = await client.handshake();
  const pin = flag(args, 'pin') ?? io.env.BYLANE_PIN
    ?? await io.prompt('PIN shown on host: ');
  try {
    await client.authPin(pin);
  } catch (err) {
    await client.close();
    throw err;
  }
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
  const portFlag = flag(args, 'port');
  const port = portFlag === undefined ? 53321 : Number(portFlag);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`invalid --port: ${portFlag}`);
  }
  const server = new ByLaneServer({
    host,
    port,
    inboxDir: inbox,
    alias: flag(args, 'alias') ?? 'ByLane',
    announce: !hasFlag(args, 'no-announce'),
  });
  const started = await server.start();
  const boundPort = started.port;
  const rawDisplayHost = host === '0.0.0.0' ? (firstLanAddress() ?? '127.0.0.1') : host;
  const displayHost = rawDisplayHost.includes(':') && !rawDisplayHost.startsWith('[')
    ? `[${rawDisplayHost}]` : rawDisplayHost;
  io.stdout(`ByLane serving on http://${displayHost}:${boundPort}  inbox: ${inbox}`);
  try {
    for (const file of args.flags.get('share') ?? []) {
      const share = await server.shareFile(file);
      io.stdout(`Shared ${share.name} (${share.size} bytes) shareId: ${share.shareId}`);
    }
  } catch (err) {
    // A bad --share path must not leave a listening server behind while
    // the CLI reports failure (the process would hang forever).
    await server.stop();
    throw err;
  }
  let lastPin = '';
  const seenSessions = new Set<string>();
  let ticking = false;
  const timer = setInterval(() => {
    if (ticking) return; // prompts must not overlap across ticks
    ticking = true;
    void (async () => {
      if (Date.now() > server.pairing.expiresAt) await server.rotatePairing();
      const pairing = server.pairing;
      if (pairing.pin !== lastPin) {
        lastPin = pairing.pin;
        io.stdout(`PIN: ${pairing.pin}`);
        io.stdout(`QR URL: http://${displayHost}:${boundPort}/#k=${pairing.qrFragmentToken}`);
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
      const pendingIds = new Set(server.pendingSessions().map((s) => s.id));
      for (const id of seenSessions) {
        if (!pendingIds.has(id)) seenSessions.delete(id);
      }
      for (const text of server.drainTexts()) {
        io.stdout(`Text received: ${text}`);
      }
    })().catch((err) => {
      io.stderr(`bylane serve poll error: ${err instanceof Error ? err.message : String(err)}`);
    }).finally(() => { ticking = false; });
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
  // Validate before pairing so a typo does not burn a PIN attempt + SAS
  // prompt only to fail on a missing file.
  for (const file of files) {
    const stat = await fs.stat(file).catch(() => undefined);
    if (!stat) throw new Error(`no such file: ${file}`);
    if (!stat.isFile()) throw new Error(`not a file: ${file}`);
  }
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
  if (Buffer.byteLength(words.join(' '), 'utf8') > 1024 * 1024) {
    throw new Error('text snippet over 1 MiB');
  }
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
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(shareId)) {
    throw new Error('shareId must be a UUID');
  }
  if (await fs.lstat(dest).catch(() => undefined)) {
    throw new Error(`destination already exists: ${dest}`);
  }
  const client = await connectClient(target, args, io);
  try {
    const got = await withHostSasWait(io, () => client.download(shareId, dest));
    io.stdout(`Downloaded ${got.name} (${got.size} bytes, sha256 ${got.sha256}) -> ${dest}`);
    return 0;
  } finally { await client.close(); }
}

async function cmdPeers(args: ParsedArgs, io: CliIo): Promise<number> {
  const timeoutFlag = flag(args, 'timeout');
  const timeout = timeoutFlag === undefined ? 2000 : Number(timeoutFlag);
  if (!Number.isFinite(timeout) || timeout < 100 || timeout > 60_000) {
    throw new Error(`invalid --timeout: ${timeoutFlag} (expected 100..60000 ms)`);
  }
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


// ------------------------------------------------------- project sync CLI

function formatEvent(event: ActivityEvent): string {
  const time = new Date(event.ts).toISOString().slice(11, 19);
  const who = event.agent && event.agent !== event.alias
    ? `${event.alias}/${event.agent}` : event.alias;
  return `[${time}] ${event.kind} ${who}`
    + `${event.path ? ` ${event.path}` : ''}`
    + `${event.detail ? ` — ${event.detail}` : ''}`;
}

function devUrlNote(devUrl: string): string | undefined {
  try {
    const host = new URL(devUrl).hostname;
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1') {
      return 'note: that dev URL points at the host\'s localhost; it is not '
        + 'reachable from this PC unless the dev server binds the LAN '
        + 'interface (e.g. --host 0.0.0.0) or you forward/tunnel the port.';
    }
  } catch { /* validated earlier */ }
  return undefined;
}

function parsePort(args: ParsedArgs, fallback: number): number {
  const portFlag = flag(args, 'port');
  const port = portFlag === undefined ? fallback : Number(portFlag);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`invalid --port: ${portFlag}`);
  }
  return port;
}

async function cmdHost(args: ParsedArgs, io: CliIo): Promise<number> {
  const [dir] = args.positional;
  if (!dir) throw new Error('usage: bylane host <dir>');
  const absDir = path.resolve(dir);
  const stat = await fs.stat(absDir).catch(() => undefined);
  if (!stat?.isDirectory()) throw new Error(`not a directory: ${dir}`);
  const hostFlag = flag(args, 'host') ?? '0.0.0.0';
  const intervalFlag = flag(args, 'interval');
  const intervalMs = intervalFlag === undefined ? 5_000 : Number(intervalFlag);
  if (!Number.isFinite(intervalMs) || intervalMs < 250) {
    throw new Error(`invalid --interval: ${intervalFlag}`);
  }
  const identity = await loadOrCreateIdentity(stateDirFor(absDir));
  const syncHost = new SyncHost({
    dir: absDir,
    alias: flag(args, 'alias'),
    agent: flag(args, 'agent') ?? io.env.BYLANE_AGENT,
    host: hostFlag,
    port: parsePort(args, 53321),
    announce: !hasFlag(args, 'no-announce'),
    devUrl: flag(args, 'dev-url'),
    roomName: flag(args, 'room'),
    trustKnownPeers: hasFlag(args, 'trust'),
    autoConfirmSas: hasFlag(args, 'auto-confirm-sas'),
    onEvent: (event) => io.stdout(formatEvent(event)),
  }, identity);
  const started = await syncHost.start();
  const rawDisplayHost = hostFlag === '0.0.0.0'
    ? (firstLanAddress() ?? '127.0.0.1') : hostFlag;
  const displayHost = rawDisplayHost.includes(':') && !rawDisplayHost.startsWith('[')
    ? `[${rawDisplayHost}]` : rawDisplayHost;
  io.stdout(`ByLane room "${syncHost.room.name}" hosting ${absDir}`);
  io.stdout(`Join with: bylane join ${displayHost}:${started.port} <dir>`);
  if (syncHost.room.devUrl) {
    io.stdout(`Dev server URL shared with joiners: ${syncHost.room.devUrl}`);
    const note = devUrlNote(syncHost.room.devUrl);
    if (note) io.stdout(note);
  }
  if (hasFlag(args, 'trust')) {
    io.stdout(`Trust list: ${syncHost.trust.list().length} known peer(s) auto-confirm SAS (--trust)`);
  }
  let lastPin = '';
  const seenSessions = new Set<string>();
  let ticking = false;
  const timer = setInterval(() => {
    if (ticking) return;
    ticking = true;
    void (async () => {
      await syncHost.tick();
      if (Date.now() > syncHost.server.pairing.expiresAt) {
        await syncHost.server.rotatePairing();
      }
      const pairing = syncHost.server.pairing;
      if (pairing.pin !== lastPin) {
        lastPin = pairing.pin;
        io.stdout(`PIN: ${pairing.pin}`);
        io.stdout(`QR URL: http://${displayHost}:${started.port}/#k=${pairing.qrFragmentToken}`);
      }
      for (const s of syncHost.server.pendingSessions()) {
        if (seenSessions.has(s.id)) continue;
        seenSessions.add(s.id);
        io.stdout(`Peer paired (device ${s.peerId.slice(0, 12)}). SAS code: ${s.sasPhrase} (${s.sasPin})`);
        if (s.confirmed) {
          io.stdout('SAS auto-confirmed (trusted peer or --auto-confirm-sas)');
        } else {
          const answer = await io.prompt('Codes match on the peer? [y/N] ');
          if (/^y(es)?$/i.test(answer)) {
            syncHost.server.confirmSas(s.id);
            io.stdout('SAS confirmed; peer remembered in trust list');
          } else io.stdout('SAS rejected; peer cannot sync');
        }
      }
      const pendingIds = new Set(
        syncHost.server.pendingSessions().map((s) => s.id));
      for (const id of seenSessions) {
        if (!pendingIds.has(id)) seenSessions.delete(id);
      }
    })().catch((err) => {
      io.stderr(`bylane host poll error: ${err instanceof Error ? err.message : String(err)}`);
    }).finally(() => { ticking = false; });
  }, Math.min(intervalMs, 1_000));
  await new Promise<void>((resolve) => {
    const done = () => resolve();
    process.once('SIGINT', done);
    process.once('SIGTERM', done);
  });
  clearInterval(timer);
  await syncHost.stop();
  io.stdout('ByLane host stopped');
  return 0;
}

async function cmdJoin(args: ParsedArgs, io: CliIo): Promise<number> {
  const [target, dir] = args.positional;
  if (!target || !dir) throw new Error('usage: bylane join <host:port> <dir>');
  const absDir = path.resolve(dir);
  await fs.mkdir(absDir, { recursive: true });
  const identity = await loadOrCreateIdentity(stateDirFor(absDir));
  const client = await connectClient(target, args, io, identity);
  const joiner = new SyncJoiner({
    dir: absDir,
    client,
    alias: flag(args, 'alias'),
    agent: flag(args, 'agent') ?? io.env.BYLANE_AGENT,
    onEvent: (event) => {
      // The feed includes our own pulls; surface what matters live.
      if (['conflict', 'claim', 'release', 'claim-force', 'claim-warning',
        'join', 'host-edit', 'delete'].includes(event.kind)) {
        io.stdout(formatEvent(event));
      }
    },
  });
  try {
    await joiner.init();
    const room = await withHostSasWait(io, () => joiner.hello());
    io.stdout(`Joined room "${room.name}" hosted by ${room.hostAlias}`);
    if (room.devUrl) {
      io.stdout(`Host dev server: ${room.devUrl}`);
      const note = devUrlNote(room.devUrl);
      if (note) io.stdout(note);
    }
    const intervalFlag = flag(args, 'interval');
    const intervalMs = intervalFlag === undefined ? 5_000 : Number(intervalFlag);
    if (!Number.isFinite(intervalMs) || intervalMs < 250) {
      throw new Error(`invalid --interval: ${intervalFlag}`);
    }
    const first = await joiner.start({ intervalMs });
    io.stdout(
      `Initial sync: pulled ${first.pulled.length}, pushed ${first.pushed.length}, `
      + `deleted ${first.deleted.length}, conflicts ${first.conflicts.length}`);
    for (const conflict of first.conflicts) {
      io.stdout(`CONFLICT ${conflict.path}: ${conflict.detail}`);
    }
    for (const warning of first.warnings) io.stdout(`WARNING ${warning}`);
    io.stdout(`Syncing ${absDir} (Ctrl-C to stop)`);
    await new Promise<void>((resolve) => {
      const done = () => resolve();
      process.once('SIGINT', done);
      process.once('SIGTERM', done);
    });
    await joiner.stop();
    io.stdout('ByLane join stopped');
    return 0;
  } catch (err) {
    await joiner.stop().catch(() => undefined);
    throw err;
  }
}

function syncDirArg(args: ParsedArgs): string {
  return path.resolve(flag(args, 'dir') ?? args.positional[1] ?? process.cwd());
}

function formatStatus(status: Record<string, unknown>): string[] {
  const lines: string[] = [];
  const room = status.room as { name?: string; devUrl?: string } | undefined;
  lines.push(`Room: ${room?.name ?? '?'} (${String(status.role ?? '?')}, ${String(status.dir ?? '')})`);
  if (room?.devUrl) {
    lines.push(`Dev server: ${room.devUrl}`);
    const note = devUrlNote(room.devUrl);
    if (note) lines.push(note);
  }
  const peers = (status.peers ?? []) as PresenceInfo[];
  lines.push(`Peers (${peers.length}):`);
  for (const peer of peers) {
    const lastSync = peer.lastSyncAt
      ? new Date(peer.lastSyncAt).toISOString() : 'never';
    lines.push(
      `  ${peer.online ? 'online ' : 'offline'} ${peer.alias}/${peer.agent} `
      + `[${peer.role} ${peer.deviceId}] last sync ${lastSync}`
      + `${peer.touching.length ? ` touching: ${peer.touching.join(', ')}` : ''}`);
  }
  const claims = (status.claims ?? []) as ClaimInfo[];
  lines.push(`Claims (${claims.length}):`);
  for (const claim of claims) {
    lines.push(
      `  ${claim.path} — ${claim.alias}/${claim.agent} until `
      + new Date(claim.expiresAt).toISOString());
  }
  return lines;
}

async function cmdStatus(args: ParsedArgs, io: CliIo): Promise<number> {
  const dir = path.resolve(flag(args, 'dir') ?? args.positional[0] ?? process.cwd());
  try {
    const status = await controlRequest(dir, 'status') as Record<string, unknown>;
    for (const line of formatStatus(status)) io.stdout(line);
    return 0;
  } catch (err) {
    const snapshot = await readStatusSnapshot(dir);
    if (!snapshot) throw err;
    io.stdout(`(daemon not running; last snapshot ${new Date(Number(snapshot.updatedAt)).toISOString()})`);
    for (const line of formatStatus(snapshot)) io.stdout(line);
    return 0;
  }
}

async function cmdClaim(args: ParsedArgs, io: CliIo): Promise<number> {
  const [file] = args.positional;
  if (!file) throw new Error('usage: bylane claim <file> [--dir DIR]');
  const ttlFlag = flag(args, 'ttl');
  const ttlMs = ttlFlag === undefined ? undefined : Number(ttlFlag) * 1000;
  if (ttlMs !== undefined && (!Number.isFinite(ttlMs) || ttlMs <= 0)) {
    throw new Error(`invalid --ttl: ${ttlFlag}`);
  }
  const result = await controlRequest(syncDirArg(args), 'claim', {
    path: file, ttlMs, force: hasFlag(args, 'force'),
    agent: flag(args, 'agent') ?? io.env.BYLANE_AGENT,
  }) as { ok: boolean; claim?: ClaimInfo; heldBy?: ClaimInfo };
  if (!result.ok && result.heldBy) {
    io.stdout(
      `WARNING ${file} is claimed by ${result.heldBy.alias}/${result.heldBy.agent} `
      + `until ${new Date(result.heldBy.expiresAt).toISOString()} — coordinate or use --force`);
    return 1;
  }
  io.stdout(`Claimed ${file} until ${new Date(result.claim?.expiresAt ?? 0).toISOString()}`);
  return 0;
}

async function cmdRelease(args: ParsedArgs, io: CliIo): Promise<number> {
  const [file] = args.positional;
  if (!file) throw new Error('usage: bylane release <file> [--dir DIR]');
  const result = await controlRequest(syncDirArg(args), 'release', {
    path: file, force: hasFlag(args, 'force'),
    agent: flag(args, 'agent') ?? io.env.BYLANE_AGENT,
  }) as { ok: boolean; heldBy?: ClaimInfo };
  if (!result.ok && result.heldBy) {
    io.stdout(
      `WARNING ${file} is held by ${result.heldBy.alias}/${result.heldBy.agent}; `
      + 'not released (use --force to override)');
    return 1;
  }
  io.stdout(`Released ${file}`);
  return 0;
}

async function cmdLog(args: ParsedArgs, io: CliIo): Promise<number> {
  const dir = path.resolve(flag(args, 'dir') ?? args.positional[0] ?? process.cwd());
  const limitFlag = flag(args, 'limit');
  const limit = limitFlag === undefined ? 50 : Number(limitFlag);
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
    throw new Error(`invalid --limit: ${limitFlag}`);
  }
  let events: ActivityEvent[];
  try {
    events = await controlRequest(dir, 'log', { limit }) as ActivityEvent[];
  } catch (err) {
    const snapshot = await readStatusSnapshot(dir);
    if (!snapshot) throw err;
    io.stdout('(daemon not running; showing last snapshot)');
    events = ((snapshot.activity ?? []) as ActivityEvent[]).slice(-limit);
  }
  if (events.length === 0) io.stdout('No activity yet');
  for (const event of events) io.stdout(formatEvent(event));
  return 0;
}

async function cmdMcp(args: ParsedArgs, io: CliIo): Promise<number> {
  const dir = path.resolve(flag(args, 'dir') ?? process.cwd());
  await runMcpServer({ dir, agent: flag(args, 'agent') ?? io.env.BYLANE_AGENT });
  return 0;
}

export async function runCli(argv: string[], io: CliIo = defaultIo): Promise<number> {
  let args: ParsedArgs;
  try {
    args = parseArgs(argv);
  } catch (err) {
    io.stderr(`bylane: ${err instanceof Error ? err.message : String(err)}\n${USAGE}`);
    return 2;
  }
  try {
    switch (args.command) {
      case 'serve': return await cmdServe(args, io);
      case 'send': return await cmdSend(args, io);
      case 'text': return await cmdText(args, io);
      case 'download': return await cmdDownload(args, io);
      case 'peers': return await cmdPeers(args, io);
      case 'host': return await cmdHost(args, io);
      case 'join': return await cmdJoin(args, io);
      case 'status': return await cmdStatus(args, io);
      case 'claim': return await cmdClaim(args, io);
      case 'release': return await cmdRelease(args, io);
      case 'log': return await cmdLog(args, io);
      case 'mcp': return await cmdMcp(args, io);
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

// Compare real paths: invoked through a symlink (npm bin) or from a
// directory with spaces, argv[1] does not textually match import.meta.url
// and the CLI previously exited 0 having done nothing.
const invokedDirectly = (() => {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch { return false; }
})();
if (invokedDirectly) {
  process.exitCode = await runCli(process.argv.slice(2));
}
