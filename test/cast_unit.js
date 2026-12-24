// Unit tests for the Cast protocol pieces: node test/cast_unit.js
'use strict';
const assert = require('assert');
const { encodeMessage, decodeMessage, parseMdns, devicesFromRecords, mdnsQuery } = require('../cast');

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('PASS ' + name); }
  catch (e) { console.log('FAIL ' + name + '\n  ' + e.message); process.exitCode = 1; }
}

test('CastMessage round-trips, including a payload over 127 bytes (multi-byte varint)', () => {
  const data = { type: 'LOAD', requestId: 300, media: { contentId: 'http://192.168.0.5:8080/media/' + 'x'.repeat(200) } };
  const frame = encodeMessage({ source: 'sender-0', dest: 'web-7', ns: 'urn:x-cast:com.google.cast.media', data });
  assert.strictEqual(frame.readUInt32BE(0), frame.length - 4);
  const msg = decodeMessage(frame.subarray(4));
  assert.deepStrictEqual(msg, { source: 'sender-0', dest: 'web-7', ns: 'urn:x-cast:com.google.cast.media', data });
});

test('mDNS query asks for _googlecast._tcp.local PTR with the unicast-response bit', () => {
  const q = mdnsQuery();
  assert.strictEqual(q.readUInt16BE(4), 1);
  assert.ok(q.includes(Buffer.from('_googlecast')));
  assert.strictEqual(q.readUInt16BE(q.length - 4), 12);
  assert.strictEqual(q.readUInt16BE(q.length - 2), 0x8001);
});

// Build a realistic Chromecast answer, with name compression like real devices send.
function name(labels) {
  return Buffer.concat([...labels.map((l) => Buffer.concat([Buffer.from([l.length]), Buffer.from(l)])), Buffer.from([0])]);
}
function rr(nameBuf, type, rdata) {
  const h = Buffer.alloc(10);
  h.writeUInt16BE(type, 0); h.writeUInt16BE(0x8001, 2); h.writeUInt32BE(120, 4); h.writeUInt16BE(rdata.length, 8);
  return Buffer.concat([nameBuf, h, rdata]);
}
function chromecastAnswer() {
  const header = Buffer.from([0, 0, 0x84, 0, 0, 0, 0, 1, 0, 0, 0, 3]);
  const svc = name(['_googlecast', '_tcp', 'local']); // starts at offset 12
  const ptrToSvc = Buffer.from([0xc0, 12]);
  const instLabel = 'MiTV-4A-abc123';
  // PTR rdata: "MiTV-4A-abc123" + pointer to _googlecast._tcp.local
  const ptrData = Buffer.concat([Buffer.from([instLabel.length]), Buffer.from(instLabel), ptrToSvc]);
  const ptr = rr(svc, 12, ptrData);
  const instOffset = 12 + svc.length + 10; // where the PTR rdata (instance name) starts
  const inst = Buffer.from([0xc0, instOffset]);
  const srvData = Buffer.concat([Buffer.from([0, 0, 0, 0, 0x1f, 0x49]), name(['abc123', 'local'])]); // port 8009
  const txtItems = ['id=abc123', 'md=MiTV-4A', 'fn=Mi TV Bedroom'].map((t) => Buffer.concat([Buffer.from([t.length]), Buffer.from(t)]));
  const srv = rr(inst, 33, srvData);
  const txt = rr(inst, 16, Buffer.concat(txtItems));
  const a = rr(name(['abc123', 'local']), 1, Buffer.from([192, 168, 0, 2]));
  return Buffer.concat([header, ptr, srv, txt, a]);
}

test('mDNS answer with compression pointers parses into a device', () => {
  const devices = devicesFromRecords(parseMdns(chromecastAnswer()), '192.168.0.99');
  assert.deepStrictEqual(devices, [{ id: 'abc123', name: 'Mi TV Bedroom', model: 'MiTV-4A', host: '192.168.0.2', port: 8009 }]);
});

test('missing A record falls back to the address the answer came from', () => {
  const buf = chromecastAnswer();
  const cut = buf.subarray(0, buf.length - (2 + 6 + 1 + 6 + 10 + 4)); // drop the A record
  cut.writeUInt16BE(2, 10); // now only SRV + TXT in additional
  const devices = devicesFromRecords(parseMdns(cut), '192.168.0.42');
  assert.strictEqual(devices[0].host, '192.168.0.42');
});

test('garbage packets do not crash the parser', () => {
  for (let i = 0; i < 200; i++) {
    const junk = Buffer.from(Array.from({ length: 12 + (i % 60) }, () => Math.floor(Math.random() * 256)));
    try { parseMdns(junk); } catch (e) { assert.ok(e instanceof Error); }
  }
});

console.log(`\n${passed} passed`);
