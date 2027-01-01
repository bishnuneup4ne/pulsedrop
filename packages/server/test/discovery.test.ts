import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAnnouncement, buildQuery, parseDnsMessage, peersFromMessages,
  encodeDnsName, decodeDnsName, BYLANE_SERVICE, DnsType, hostName,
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

test('hostName slugifies linearly and resists adversarial aliases (ReDoS regression)', () => {
  assert.equal(hostName('John Laptop'), 'john-laptop.local');
  assert.equal(hostName('--Weird__Name--'), 'weird-name.local');
  assert.equal(hostName('a--b'), 'a--b.local');
  assert.equal(hostName('!!!'), 'bylane.local');
  assert.equal(hostName(''), 'bylane.local');
  // Adversarial: huge invalid/dash runs that made the old chained-regex
  // version polynomial. Linear scan must finish effectively instantly.
  const evil = `${'!'.repeat(200_000)}${'-'.repeat(200_000)}x${'-!'.repeat(100_000)}`;
  const t0 = performance.now();
  assert.equal(hostName(evil), 'x.local');
  assert.ok(performance.now() - t0 < 1000, 'hostName must be linear-time');
});
