import dgram from 'node:dgram';
import os from 'node:os';

// Minimal mDNS / DNS-SD for `_bylane._tcp.local` (Phase 6).
//
// The codec is deliberately small but real: it encodes/decodes PTR, SRV,
// TXT and A records, follows name-compression pointers (with loop and
// bounds checks), and is unit-tested with crafted packets because
// multicast may be unavailable in sandboxes/CI. Live announce/query are
// best-effort: callers must tolerate failure (firewalls, no multicast
// route, port 5353 taken) and fall back to manual host:port entry.

export const BYLANE_SERVICE = '_bylane._tcp.local';
const MDNS_ADDR = '224.0.0.251';
const MDNS_PORT = 5353;

export const DnsType = { A: 1, PTR: 12, TXT: 16, AAAA: 28, SRV: 33 } as const;

export interface DnsQuestion { name: string; type: number; qclass: number }
export interface DnsRecord {
  name: string;
  type: number;
  rclass: number;
  ttl: number;
  /** PTR target, when type is PTR. */
  ptr?: string;
  /** SRV fields, when type is SRV. */
  srv?: { priority: number; weight: number; port: number; target: string };
  /** TXT strings, when type is TXT. */
  txt?: string[];
  /** Dotted IPv4, when type is A. */
  address?: string;
  rdata: Buffer;
}
export interface DnsMessage {
  id: number;
  flags: number;
  questions: DnsQuestion[];
  answers: DnsRecord[];
  additionals: DnsRecord[];
}

export interface PeerInfo {
  instance: string;
  alias: string;
  host: string;
  port: number;
  address?: string;
  txt: Record<string, string>;
}

export function encodeDnsName(name: string): Buffer {
  const clean = name.replace(/\.$/, '');
  if (!clean) return Buffer.from([0]);
  const parts: Buffer[] = [];
  for (const label of clean.split('.')) {
    const bytes = Buffer.from(label, 'utf8');
    if (bytes.length === 0 || bytes.length > 63) {
      throw new RangeError(`invalid DNS label: ${label}`);
    }
    parts.push(Buffer.from([bytes.length]), bytes);
  }
  parts.push(Buffer.from([0]));
  const out = Buffer.concat(parts);
  if (out.length > 255) throw new RangeError('DNS name too long');
  return out;
}

export function decodeDnsName(buf: Buffer, offset: number): { name: string; next: number } {
  const labels: string[] = [];
  let pos = offset;
  let next = -1;
  let jumps = 0;
  let totalLen = 1; // root terminator
  for (;;) {
    if (pos >= buf.length) throw new Error('truncated DNS name');
    const len = buf[pos] as number;
    if (len === 0) {
      if (next === -1) next = pos + 1;
      break;
    }
    if ((len & 0xc0) === 0xc0) {
      if (pos + 1 >= buf.length) throw new Error('truncated compression pointer');
      const target = ((len & 0x3f) << 8) | (buf[pos + 1] as number);
      if (next === -1) next = pos + 2;
      if (++jumps > 16) throw new Error('compression pointer loop');
      pos = target;
      continue;
    }
    if ((len & 0xc0) !== 0) throw new Error('invalid DNS label type');
    if (pos + 1 + len > buf.length) throw new Error('truncated DNS label');
    // Bound total name size: compression jumps could otherwise stitch
    // many labels out of one packet into an unbounded string.
    totalLen += len + 1;
    if (totalLen > 255) throw new Error('DNS name too long');
    labels.push(buf.subarray(pos + 1, pos + 1 + len).toString('utf8'));
    pos += 1 + len;
  }
  return { name: labels.join('.'), next };
}

function encodeRecord(name: string, type: number, ttl: number, rdata: Buffer, flush = true): Buffer {
  const head = Buffer.alloc(10);
  head.writeUInt16BE(type, 0);
  head.writeUInt16BE(flush ? 0x8001 : 0x0001, 2); // cache-flush + IN
  head.writeUInt32BE(ttl, 4);
  head.writeUInt16BE(rdata.length, 8);
  return Buffer.concat([encodeDnsName(name), head, rdata]);
}

export interface AnnounceOptions {
  alias: string;
  port: number;
  /** IPv4 address to advertise; defaults to first non-internal IPv4. */
  address?: string;
  txt?: Record<string, string>;
  ttl?: number;
}

/** Truncate to at most `maxBytes` UTF-8 bytes without splitting a code point. */
function truncateLabel(label: string, maxBytes = 63): string {
  if (Buffer.byteLength(label, 'utf8') <= maxBytes) return label;
  let out = '';
  for (const ch of label) {
    if (Buffer.byteLength(out + ch, 'utf8') > maxBytes) break;
    out += ch;
  }
  return out;
}

export function instanceName(alias: string): string {
  // A label over 63 bytes makes encodeDnsName throw and kills the whole
  // announcement; a long alias must degrade to a truncated label instead.
  const label = truncateLabel(alias.replace(/\./g, ' ').trim()) || 'ByLane';
  return `${label}.${BYLANE_SERVICE}`;
}

export function hostName(alias: string): string {
  // Linear scan. The previous /^-+|-+$/ strip is polynomial on inputs
  // like 'a' + '-'.repeat(60000) + 'b' (CodeQL js/polynomial-redos,
  // measured ~5s at 60k dashes); alias length is caller-controlled.
  let label = '';
  let pendingDash = false;
  for (const ch of alias.toLowerCase()) {
    if ((ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9')) {
      if (pendingDash && label) label += '-';
      pendingDash = false;
      label += ch;
    } else {
      pendingDash = true;
    }
  }
  return `${truncateLabel(label) || 'bylane'}.local`;
}

export function firstLanAddress(): string | undefined {
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family === 'IPv4' && !a.internal) return a.address;
    }
  }
  return undefined;
}

/** Build an mDNS response announcing this peer (PTR+SRV+TXT+A). */
export function buildAnnouncement(opts: AnnounceOptions): Buffer {
  if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) {
    throw new RangeError('port must be 1..65535');
  }
  const ttl = opts.ttl ?? 120;
  const instance = instanceName(opts.alias);
  const host = hostName(opts.alias);
  const address = opts.address ?? firstLanAddress();
  const records: Buffer[] = [];
  records.push(encodeRecord(BYLANE_SERVICE, DnsType.PTR, ttl, encodeDnsName(instance), false));
  const srv = Buffer.alloc(6);
  srv.writeUInt16BE(0, 0); srv.writeUInt16BE(0, 2); srv.writeUInt16BE(opts.port, 4);
  records.push(encodeRecord(instance, DnsType.SRV, ttl,
    Buffer.concat([srv, encodeDnsName(host)])));
  const txtEntries = Object.entries(opts.txt ?? { proto: '3', app: 'bylane' })
    .map(([k, v]) => `${k}=${v}`);
  const txt = Buffer.concat(txtEntries.map((entry) => {
    const bytes = Buffer.from(entry, 'utf8');
    if (bytes.length > 255) throw new RangeError('TXT entry too long');
    return Buffer.concat([Buffer.from([bytes.length]), bytes]);
  }));
  records.push(encodeRecord(instance, DnsType.TXT, ttl, txt.length ? txt : Buffer.from([0])));
  if (address) {
    const octets = address.split('.').map(Number);
    if (octets.length === 4 && octets.every((o) => Number.isInteger(o) && o >= 0 && o <= 255)) {
      records.push(encodeRecord(host, DnsType.A, ttl, Buffer.from(octets)));
    }
  }
  const head = Buffer.alloc(12);
  head.writeUInt16BE(0, 0);
  head.writeUInt16BE(0x8400, 2); // response + authoritative
  head.writeUInt16BE(0, 4);
  head.writeUInt16BE(records.length, 6);
  head.writeUInt16BE(0, 8);
  head.writeUInt16BE(0, 10);
  return Buffer.concat([head, ...records]);
}

/** Build an mDNS query for the ByLane service (QU bit: unicast reply ok). */
export function buildQuery(): Buffer {
  const head = Buffer.alloc(12);
  head.writeUInt16BE(0, 0);
  head.writeUInt16BE(0, 2);
  head.writeUInt16BE(1, 4);
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(DnsType.PTR, 0);
  tail.writeUInt16BE(0x8001, 2); // QU + IN
  return Buffer.concat([head, encodeDnsName(BYLANE_SERVICE), tail]);
}

function parseRecord(buf: Buffer, offset: number): { record: DnsRecord; next: number } {
  const { name, next } = decodeDnsName(buf, offset);
  if (next + 10 > buf.length) throw new Error('truncated DNS record');
  const type = buf.readUInt16BE(next);
  const rclass = buf.readUInt16BE(next + 2);
  const ttl = buf.readUInt32BE(next + 4);
  const rdlen = buf.readUInt16BE(next + 8);
  const rdataStart = next + 10;
  if (rdataStart + rdlen > buf.length) throw new Error('truncated DNS rdata');
  const rdata = Buffer.from(buf.subarray(rdataStart, rdataStart + rdlen));
  const record: DnsRecord = { name, type, rclass, ttl, rdata };
  try {
    if (type === DnsType.PTR) record.ptr = decodeDnsName(buf, rdataStart).name;
    else if (type === DnsType.SRV && rdlen >= 7) {
      record.srv = {
        priority: buf.readUInt16BE(rdataStart),
        weight: buf.readUInt16BE(rdataStart + 2),
        port: buf.readUInt16BE(rdataStart + 4),
        target: decodeDnsName(buf, rdataStart + 6).name,
      };
    } else if (type === DnsType.TXT) {
      const strings: string[] = [];
      let p = 0;
      while (p < rdata.length) {
        const len = rdata[p] as number;
        if (p + 1 + len > rdata.length) break;
        if (len > 0) strings.push(rdata.subarray(p + 1, p + 1 + len).toString('utf8'));
        p += 1 + len;
      }
      record.txt = strings;
    } else if (type === DnsType.A && rdlen === 4) {
      record.address = [...rdata].join('.');
    }
  } catch { /* keep raw rdata; a malformed optional field must not kill parsing */ }
  return { record, next: rdataStart + rdlen };
}

export function parseDnsMessage(buf: Buffer): DnsMessage {
  if (buf.length < 12) throw new Error('truncated DNS message');
  const id = buf.readUInt16BE(0);
  const flags = buf.readUInt16BE(2);
  const qd = buf.readUInt16BE(4);
  const an = buf.readUInt16BE(6);
  const ns = buf.readUInt16BE(8);
  const ar = buf.readUInt16BE(10);
  let pos = 12;
  const questions: DnsQuestion[] = [];
  for (let i = 0; i < qd; i++) {
    const { name, next } = decodeDnsName(buf, pos);
    if (next + 4 > buf.length) throw new Error('truncated DNS question');
    questions.push({
      name,
      type: buf.readUInt16BE(next),
      qclass: buf.readUInt16BE(next + 2),
    });
    pos = next + 4;
  }
  const readRecords = (count: number): DnsRecord[] => {
    const out: DnsRecord[] = [];
    for (let i = 0; i < count; i++) {
      const { record, next } = parseRecord(buf, pos);
      out.push(record);
      pos = next;
    }
    return out;
  };
  const answers = readRecords(an);
  readRecords(ns); // authority: parsed for offset correctness, not used
  const additionals = readRecords(ar);
  return { id, flags, questions, answers, additionals };
}

/** Aggregate PTR/SRV/TXT/A records from parsed messages into peers. */
export function peersFromMessages(messages: DnsMessage[]): PeerInfo[] {
  const instances = new Set<string>();
  const srv = new Map<string, NonNullable<DnsRecord['srv']>>();
  const txt = new Map<string, Record<string, string>>();
  const addrs = new Map<string, string>();
  // DNS names are case-insensitive: a peer announcing
  // '_ByLane._TCP.local' or with differently-cased SRV/TXT/A owners must
  // still aggregate. Keys are lower-cased; display names keep their case.
  const display = new Map<string, string>();
  for (const msg of messages) {
    for (const rec of [...msg.answers, ...msg.additionals]) {
      const nameKey = rec.name.toLowerCase();
      if (rec.type === DnsType.PTR && nameKey === BYLANE_SERVICE && rec.ptr) {
        instances.add(rec.ptr.toLowerCase());
        display.set(rec.ptr.toLowerCase(), rec.ptr);
      } else if (rec.type === DnsType.SRV && rec.srv) {
        srv.set(nameKey, rec.srv);
        if (nameKey.endsWith(`.${BYLANE_SERVICE}`)) {
          instances.add(nameKey);
          if (!display.has(nameKey)) display.set(nameKey, rec.name);
        }
      } else if (rec.type === DnsType.TXT && rec.txt) {
        const map: Record<string, string> = Object.create(null) as Record<string, string>;
        for (const entry of rec.txt) {
          const eq = entry.indexOf('=');
          if (eq > 0) map[entry.slice(0, eq)] = entry.slice(eq + 1);
          else map[entry] = '';
        }
        txt.set(nameKey, map);
      } else if (rec.type === DnsType.A && rec.address) {
        addrs.set(nameKey, rec.address);
      }
    }
  }
  const peers: PeerInfo[] = [];
  for (const key of instances) {
    const s = srv.get(key);
    if (!s) continue;
    const instance = display.get(key) ?? key;
    peers.push({
      instance,
      alias: instance.slice(0, instance.length - BYLANE_SERVICE.length - 1),
      host: s.target,
      port: s.port,
      address: addrs.get(s.target.toLowerCase()),
      txt: txt.get(key) ?? {},
    });
  }
  return peers.sort((a, b) => a.alias.localeCompare(b.alias));
}

export interface Announcer { close(): Promise<void> }

/**
 * Announce this peer via mDNS and answer queries. Best-effort: rejects if
 * the socket cannot be set up (caller logs and continues without it).
 */
export async function announcePeer(opts: AnnounceOptions): Promise<Announcer> {
  const packet = buildAnnouncement(opts);
  const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(MDNS_PORT, () => {
      try {
        socket.addMembership(MDNS_ADDR);
        socket.setMulticastTTL(255);
      } catch { /* multicast may be unavailable; unicast replies still work */ }
      resolve();
    });
  });
  const send = (target: string, port: number) => {
    socket.send(packet, port, target, () => undefined);
  };
  send(MDNS_ADDR, MDNS_PORT);
  socket.on('message', (msg, rinfo) => {
    try {
      const parsed = parseDnsMessage(msg);
      // Never answer a response packet: a crafted QR=1 packet carrying a
      // question would otherwise turn announcers into reflectors.
      if (parsed.flags & 0x8000) return;
      const wants = parsed.questions.some(
        (q) => q.name === BYLANE_SERVICE && (q.type === DnsType.PTR || q.type === 255));
      if (wants) send(rinfo.address, rinfo.port);
    } catch { /* ignore malformed packets */ }
  });
  socket.on('error', () => undefined);
  return {
    close: () => new Promise<void>((resolve) => {
      try { socket.close(() => resolve()); } catch { resolve(); }
    }),
  };
}

/** Query the LAN for ByLane peers for `timeoutMs`. Never throws. */
export async function discoverPeers(timeoutMs = 2000): Promise<PeerInfo[]> {
  const waitMs = Number.isFinite(timeoutMs)
    ? Math.min(Math.max(timeoutMs, 0), 60_000) : 2000;
  const messages: DnsMessage[] = [];
  const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject);
      socket.bind(0, () => resolve());
    });
    socket.on('message', (msg) => {
      // Cap retained packets: a UDP flood during the listen window must
      // not grow memory without bound. Real LANs have few peers.
      if (messages.length >= 512 || msg.length > 16384) return;
      try { messages.push(parseDnsMessage(msg)); } catch { /* ignore */ }
    });
    socket.on('error', () => undefined);
    const query = buildQuery();
    await new Promise<void>((resolve) => {
      socket.send(query, MDNS_PORT, MDNS_ADDR, () => resolve());
    });
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  } catch {
    return [];
  } finally {
    try { socket.close(); } catch { /* already closed */ }
  }
  return peersFromMessages(messages);
}
