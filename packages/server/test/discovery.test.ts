import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAnnouncement, buildQuery, parseDnsMessage, peersFromMessages,
  encodeDnsName, decodeDnsName, BYLANE_SERVICE, DnsType,
} from '../src/discovery.ts';

test('announcement round-trips PTR/SRV/TXT/A into a peer', () => {
  const packet = buildAnnouncement({
    alias: 'John Laptop', port: 53321, address: '192.168.1.24',
    txt: { proto: '3', app: 'bylane' },
  });
  const msg = parseDnsMessage(packet);
  assert.equal(msg.flags & 0x8000, 0x8000); // response bit
  const types = msg.answers.map((r) => r.type).sort();
  assert.deepEqual(types, [DnsType.A, DnsType.PTR, DnsType.TXT, DnsType.SRV].sort());
  const peers = peersFromMessages([msg]);
  assert.equal(peers.length, 1);
  assert.equal(peers[0]?.alias, 'John Laptop');
  assert.equal(peers[0]?.port, 53321);
  assert.equal(peers[0]?.address, '192.168.1.24');
  assert.equal(peers[0]?.txt.proto, '3');
});

test('query asks PTR for the service with QU bit', () => {
  const msg = parseDnsMessage(buildQuery());
  assert.equal(msg.questions.length, 1);
  assert.equal(msg.questions[0]?.name, BYLANE_SERVICE);
  assert.equal(msg.questions[0]?.type, DnsType.PTR);
  assert.equal(msg.questions[0]?.qclass & 0x8000, 0x8000);
});

test('compression pointers are followed (crafted packet)', () => {
  // Header: 1 answer. Answer name is a pointer to offset 12, where a
  // question name lives in real responses; craft name there manually.
  const name = encodeDnsName(BYLANE_SERVICE);
  const head = Buffer.alloc(12);
  head.writeUInt16BE(0x8400, 2);
  head.writeUInt16BE(1, 4); // qd
  head.writeUInt16BE(1, 6); // an
  const questionTail = Buffer.from([0, 12, 0, 1]);
  const answerHead = Buffer.alloc(12);
  answerHead[0] = 0xc0; answerHead[1] = 12; // pointer to question name
  answerHead.writeUInt16BE(DnsType.PTR, 2);
  answerHead.writeUInt16BE(1, 4);
  answerHead.writeUInt32BE(120, 6);
  const target = encodeDnsName(`Box.${BYLANE_SERVICE}`);
  answerHead.writeUInt16BE(target.length, 10);
  const packet = Buffer.concat([head, name, questionTail, answerHead, target]);
  const msg = parseDnsMessage(packet);
  assert.equal(msg.answers[0]?.name, BYLANE_SERVICE);
  assert.equal(msg.answers[0]?.ptr, `Box.${BYLANE_SERVICE}`);
});

test('malformed packets throw instead of looping/crashing', () => {
  assert.throws(() => parseDnsMessage(Buffer.alloc(5)), /truncated/);
  // Pointer pointing at itself.
  const loop = Buffer.alloc(14);
  loop.writeUInt16BE(1, 6);
  loop[12] = 0xc0; loop[13] = 12;
  assert.throws(() => parseDnsMessage(loop), /loop|truncated/);
  assert.throws(() => decodeDnsName(Buffer.from([10, 65]), 0), /truncated/);
});

test('name codec rejects oversized labels', () => {
  assert.throws(() => encodeDnsName(`${'a'.repeat(64)}.local`), /label/);
  const { name } = decodeDnsName(encodeDnsName('a.b.local'), 0);
  assert.equal(name, 'a.b.local');
});

test('hostName is linear-time on dash runs (CodeQL polynomial regex)', async () => {
  const { hostName, instanceName } = await import('../src/discovery.ts');
  const start = Date.now();
  const host = hostName('a' + '-'.repeat(120_000) + 'b');
  assert.ok(Date.now() - start < 1000, 'hostName must not backtrack quadratically');
  assert.equal(host, 'a-b.local');
  assert.equal(hostName('---John Laptop!!---'), 'john-laptop.local');
  assert.equal(hostName('!!!'), 'bylane.local');
  // Long aliases truncate to a valid label instead of killing announce.
  const long = buildAnnouncement({ alias: 'x'.repeat(200), port: 53321, address: '127.0.0.1' });
  const peers = peersFromMessages([parseDnsMessage(long)]);
  assert.equal(peers.length, 1);
  assert.ok((peers[0]?.alias.length ?? 99) <= 63);
  assert.ok(instanceName('y'.repeat(200)).length < 100);
  assert.throws(() => buildAnnouncement({ alias: 'Box', port: 70000 }), RangeError);
});

test('peers aggregate case-insensitively (DNS names are case-insensitive)', () => {
  const packet = buildAnnouncement({ alias: 'Box', port: 53321, address: '10.0.0.5' });
  const msg = parseDnsMessage(packet);
  for (const rec of msg.answers) {
    rec.name = rec.name.toUpperCase();
    if (rec.ptr) rec.ptr = rec.ptr.toUpperCase();
    if (rec.srv) rec.srv.target = rec.srv.target.toUpperCase();
  }
  const peers = peersFromMessages([msg]);
  assert.equal(peers.length, 1);
  assert.equal(peers[0]?.port, 53321);
  assert.equal(peers[0]?.address, '10.0.0.5');
});

test('decodeDnsName caps total name length via compression jumps', () => {
  // Two 63-byte labels then a pointer back to the start, repeated: the
  // stitched name would exceed 255 bytes and must be rejected.
  const label = Buffer.concat([Buffer.from([63]), Buffer.alloc(63, 0x61)]);
  const buf = Buffer.concat([label, label, Buffer.from([0xc0, 0x00])]);
  assert.throws(() => decodeDnsName(buf, 0), /too long|loop/);
});
