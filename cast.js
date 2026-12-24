// Google Cast (Chromecast built-in) sender, zero dependencies.
//
// - discover(): finds Cast devices on the Wi-Fi with mDNS (_googlecast._tcp).
// - CastSession: speaks the public CASTV2 protocol (TLS on port 8009, length-prefixed protobuf
//   CastMessage frames carrying JSON) to launch Google's Default Media Receiver and tell it to
//   play a URL. The TV's own player then streams the file straight from this laptop's server,
//   with hardware decoding and whatever formats the TV supports.
'use strict';

const tls = require('tls');
const dgram = require('dgram');
const { EventEmitter } = require('events');

const NS = {
  connection: 'urn:x-cast:com.google.cast.tp.connection',
  heartbeat: 'urn:x-cast:com.google.cast.tp.heartbeat',
  receiver: 'urn:x-cast:com.google.cast.receiver',
  media: 'urn:x-cast:com.google.cast.media',
};
const DEFAULT_MEDIA_RECEIVER = 'CC1AD845';
const SENDER = 'sender-screencast';

// ---------- CastMessage protobuf (only the fields CASTV2 uses) ----------
function varint(n) {
  const out = [];
  while (n > 127) { out.push((n & 127) | 128); n >>>= 7; }
  out.push(n);
  return Buffer.from(out);
}
function lenField(num, buf) { return Buffer.concat([varint((num << 3) | 2), varint(buf.length), buf]); }
function encodeMessage({ source, dest, ns, data }) {
  const body = Buffer.concat([
    varint((1 << 3) | 0), varint(0), // protocol_version = CASTV2_1_0
    lenField(2, Buffer.from(source)),
    lenField(3, Buffer.from(dest)),
    lenField(4, Buffer.from(ns)),
    varint((5 << 3) | 0), varint(0), // payload_type = STRING
    lenField(6, Buffer.from(typeof data === 'string' ? data : JSON.stringify(data))),
  ]);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(body.length);
  return Buffer.concat([len, body]);
}
function readVarint(buf, pos) {
  let v = 0, shift = 0, b;
  do {
    if (pos >= buf.length) throw new Error('truncated varint');
    b = buf[pos++];
    v += (b & 127) * 2 ** shift;
    shift += 7;
  } while (b & 128);
  return [v, pos];
}
function decodeMessage(buf) {
  const f = {};
  let pos = 0;
  while (pos < buf.length) {
    let key;
    [key, pos] = readVarint(buf, pos);
    const num = Math.floor(key / 8), wire = key & 7;
    if (wire === 0) { let v; [v, pos] = readVarint(buf, pos); f[num] = v; }
    else if (wire === 2) { let n; [n, pos] = readVarint(buf, pos); f[num] = buf.subarray(pos, pos + n); pos += n; }
    else throw new Error(`unsupported wire type ${wire}`);
  }
  const s = (k) => (f[k] ? f[k].toString('utf8') : '');
  let data = null;
  try { data = JSON.parse(s(6)); } catch {}
  return { source: s(2), dest: s(3), ns: s(4), data };
}

// ---------- mDNS ----------
function encodeName(name) {
  return Buffer.concat([...name.split('.').filter(Boolean).map((l) => Buffer.concat([Buffer.from([Buffer.byteLength(l)]), Buffer.from(l)])), Buffer.from([0])]);
}
function mdnsQuery(service = '_googlecast._tcp.local') {
  const header = Buffer.from([0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0]); // 1 question
  // type PTR (12), class IN with the "unicast response please" bit, so replies come straight to us
  return Buffer.concat([header, encodeName(service), Buffer.from([0x00, 0x0c, 0x80, 0x01])]);
}
function readName(buf, pos, depth = 0) {
  const labels = [];
  let end = -1;
  for (let guard = 0; guard < 128; guard++) {
    if (pos >= buf.length) throw new Error('name out of range');
    const len = buf[pos];
    if (len === 0) { pos++; break; }
    if ((len & 0xc0) === 0xc0) { // compression pointer
      if (depth > 10) throw new Error('pointer loop');
      const ptr = ((len & 0x3f) << 8) | buf[pos + 1];
      if (end < 0) end = pos + 2;
      const [rest] = readName(buf, ptr, depth + 1);
      if (rest) labels.push(rest);
      return [labels.join('.'), end];
    }
    labels.push(buf.toString('utf8', pos + 1, pos + 1 + len));
    pos += 1 + len;
  }
  return [labels.join('.'), end < 0 ? pos : end];
}
function parseMdns(buf) {
  const records = [];
  const qd = buf.readUInt16BE(4);
  const total = buf.readUInt16BE(6) + buf.readUInt16BE(8) + buf.readUInt16BE(10);
  let pos = 12;
  for (let i = 0; i < qd; i++) { [, pos] = readName(buf, pos); pos += 4; }
  for (let i = 0; i < total && pos < buf.length; i++) {
    let name;
    [name, pos] = readName(buf, pos);
    const type = buf.readUInt16BE(pos);
    const rdlen = buf.readUInt16BE(pos + 8);
    const rd = pos + 10;
    const rec = { name, type };
    if (type === 12) rec.ptr = readName(buf, rd)[0];
    else if (type === 33) { rec.port = buf.readUInt16BE(rd + 4); rec.target = readName(buf, rd + 6)[0]; }
    else if (type === 1 && rdlen === 4) rec.a = [...buf.subarray(rd, rd + 4)].join('.');
    else if (type === 16) {
      rec.txt = {};
      for (let p = rd; p < rd + rdlen;) {
        const l = buf[p];
        const kv = buf.toString('utf8', p + 1, p + 1 + l);
        const eq = kv.indexOf('=');
        if (eq > 0) rec.txt[kv.slice(0, eq)] = kv.slice(eq + 1);
        p += 1 + l;
      }
    }
    records.push(rec);
    pos = rd + rdlen;
  }
  return records;
}
function devicesFromRecords(records, fromIP) {
  const byName = (t, n) => records.find((r) => r.type === t && r.name.toLowerCase() === n.toLowerCase());
  const out = [];
  for (const ptr of records.filter((r) => r.type === 12 && /_googlecast\._tcp/i.test(r.name))) {
    const srv = byName(33, ptr.ptr);
    const txt = byName(16, ptr.ptr);
    const a = srv && byName(1, srv.target);
    out.push({
      id: (txt && txt.txt && txt.txt.id) || ptr.ptr,
      name: (txt && txt.txt && txt.txt.fn) || ptr.ptr.split('._googlecast')[0],
      model: (txt && txt.txt && txt.txt.md) || '',
      host: (a && a.a) || fromIP,
      port: (srv && srv.port) || 8009,
    });
  }
  return out;
}

// Ask every LAN interface "who is a Chromecast?" and collect answers for `timeoutMs`.
function discover({ interfaces = [], timeoutMs = 2500 } = {}) {
  return new Promise((resolve) => {
    const found = new Map();
    const sockets = [];
    const query = mdnsQuery();
    const binds = interfaces.length ? interfaces : ['0.0.0.0'];
    for (const ip of binds) {
      const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      s.on('error', () => { try { s.close(); } catch {} });
      s.on('message', (msg, rinfo) => {
        try {
          for (const d of devicesFromRecords(parseMdns(msg), rinfo.address)) found.set(d.id, d);
        } catch {}
      });
      s.bind(0, ip === '0.0.0.0' ? undefined : ip, () => {
        try {
          if (ip !== '0.0.0.0') s.setMulticastInterface(ip);
          s.send(query, 5353, '224.0.0.251');
          setTimeout(() => { try { s.send(query, 5353, '224.0.0.251'); } catch {} }, 700);
        } catch {}
      });
      sockets.push(s);
    }
    setTimeout(() => {
      for (const s of sockets) { try { s.close(); } catch {} }
      resolve([...found.values()]);
    }, timeoutMs);
  });
}

// ---------- CASTV2 session ----------
class CastSession extends EventEmitter {
  constructor(host, port = 8009) {
    super();
    this.host = host;
    this.port = port;
    this.reqId = 1;
    this.pending = new Map();
    this.buf = Buffer.alloc(0);
    this.transportId = null;
    this.sessionId = null;
    this.mediaSessionId = null;
    this.closed = false;
  }

  connect(timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { reject(new Error(`No answer from ${this.host}:${this.port}`)); this.close(); }, timeoutMs);
      // Cast devices use self-signed certificates; the protocol itself is the trust boundary on a LAN.
      this.sock = tls.connect({ host: this.host, port: this.port, rejectUnauthorized: false }, () => {
        clearTimeout(timer);
        this.send('receiver-0', NS.connection, { type: 'CONNECT' });
        this.hb = setInterval(() => this.send('receiver-0', NS.heartbeat, { type: 'PING' }), 5000);
        resolve(this);
      });
      this.sock.on('data', (d) => this.onData(d));
      this.sock.on('error', (e) => { clearTimeout(timer); reject(e); this.emit('error', e); this.close(); });
      this.sock.on('close', () => this.close());
    });
  }

  onData(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    while (this.buf.length >= 4) {
      const len = this.buf.readUInt32BE(0);
      if (len > 1 << 20) { this.close(); return; }
      if (this.buf.length < 4 + len) return;
      const frame = this.buf.subarray(4, 4 + len);
      this.buf = this.buf.subarray(4 + len);
      let msg;
      try { msg = decodeMessage(frame); } catch { continue; }
      this.onMessage(msg);
    }
  }

  onMessage({ ns, source, data }) {
    if (!data) return;
    if (ns === NS.heartbeat && data.type === 'PING') return this.send(source, NS.heartbeat, { type: 'PONG' });
    if (ns === NS.connection && data.type === 'CLOSE' && source === this.transportId) {
      this.emit('status', { playerState: 'IDLE', idleReason: 'FINISHED_BY_TV' });
      return;
    }
    if (data.requestId && this.pending.has(data.requestId)) {
      const { resolve, timer } = this.pending.get(data.requestId);
      clearTimeout(timer);
      this.pending.delete(data.requestId);
      resolve(data);
    }
    if (ns === NS.media && data.type === 'MEDIA_STATUS' && data.status && data.status[0]) {
      const st = data.status[0];
      if (st.mediaSessionId) this.mediaSessionId = st.mediaSessionId;
      this.emit('status', st);
    }
  }

  send(dest, ns, data) {
    if (this.closed || !this.sock) return;
    this.sock.write(encodeMessage({ source: SENDER, dest, ns, data }));
  }

  request(dest, ns, data, timeoutMs = 15000) {
    const requestId = this.reqId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(requestId); reject(new Error(`TV did not answer ${data.type}`)); }, timeoutMs);
      this.pending.set(requestId, { resolve, timer });
      this.send(dest, ns, { ...data, requestId });
    });
  }

  async launch(appId = DEFAULT_MEDIA_RECEIVER) {
    const res = await this.request('receiver-0', NS.receiver, { type: 'LAUNCH', appId });
    const app = res.status && (res.status.applications || []).find((a) => a.appId === appId);
    if (!app) throw new Error(res.reason || 'The TV refused to open its media player');
    this.transportId = app.transportId;
    this.sessionId = app.sessionId;
    this.send(this.transportId, NS.connection, { type: 'CONNECT' });
    return app;
  }

  async load(media, { currentTime = 0, activeTrackIds } = {}) {
    const res = await this.request(this.transportId, NS.media, {
      type: 'LOAD', sessionId: this.sessionId, media, autoplay: true, currentTime,
      ...(activeTrackIds ? { activeTrackIds } : {}),
    }, 30000);
    if (res.type !== 'MEDIA_STATUS') throw new Error(res.type === 'LOAD_FAILED' ? 'The TV could not open this file' : `TV said ${res.type}`);
    return res.status && res.status[0];
  }

  async media(type, extra = {}) {
    if (!this.mediaSessionId) throw new Error('Nothing playing');
    const res = await this.request(this.transportId, NS.media, { type, mediaSessionId: this.mediaSessionId, ...extra });
    return res.status && res.status[0];
  }

  setVolume(level) {
    return this.request('receiver-0', NS.receiver, { type: 'SET_VOLUME', volume: { level: Math.max(0, Math.min(1, level)) } });
  }

  async stopApp() {
    try { await this.request('receiver-0', NS.receiver, { type: 'STOP', sessionId: this.sessionId }, 5000); } catch {}
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.hb);
    for (const { timer } of this.pending.values()) clearTimeout(timer);
    this.pending.clear();
    try { this.sock && this.sock.destroy(); } catch {}
    this.emit('close');
  }
}

module.exports = { discover, CastSession, encodeMessage, decodeMessage, parseMdns, devicesFromRecords, mdnsQuery, NS, DEFAULT_MEDIA_RECEIVER };
