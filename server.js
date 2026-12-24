#!/usr/bin/env node
// Screencast: share your laptop screen, a video file, or a whole movie folder to any
// TV / phone / laptop browser on the same Wi-Fi. Zero dependencies, just `node server.js`.
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { discover, CastSession } = require('./cast');

// ---------- args ----------
const args = process.argv.slice(2);
function arg(names, fallback) {
  for (let i = 0; i < args.length; i++) {
    if (names.includes(args[i])) return args[i + 1];
    for (const n of names) if (args[i].startsWith(n + '=')) return args[i].slice(n.length + 1);
  }
  return fallback;
}
if (args.includes('-h') || args.includes('--help')) {
  console.log(`Usage: node server.js [--port 8080] [--dir "D:\\Movies"]

  --port, -p   Port to listen on (default 8080)
  --dir,  -d   Folder of video files for Direct Play (TV streams the file itself, best quality)
  --approve    Ask on the TV before a new laptop/phone can connect (always on in the cloud version)
               A bare folder path also works: node server.js "D:\\Movies"`);
  process.exit(0);
}
const PORT = parseInt(arg(['--port', '-p'], process.env.PORT || '8080'), 10);
const positional = args.filter((a, i) => !a.startsWith('-') && !(i > 0 && /^(--port|-p|--dir|-d)$/.test(args[i - 1])));
const MEDIA_DIR_RAW = arg(['--dir', '-d'], positional[0] || '');
const MEDIA_DIR = MEDIA_DIR_RAW ? path.resolve(MEDIA_DIR_RAW) : '';
if (MEDIA_DIR && !(fs.existsSync(MEDIA_DIR) && fs.statSync(MEDIA_DIR).isDirectory())) {
  console.error(`Folder not found: ${MEDIA_DIR}`);
  process.exit(1);
}

const APPROVE = args.includes('--approve') || process.env.APPROVE === '1';
const PUBLIC = path.join(__dirname, 'public');
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '*').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
const TOKEN = crypto.randomBytes(16).toString('hex'); // media access, only given to paired devices
const VIDEO_EXT = new Set(['.mp4', '.m4v', '.mkv', '.webm', '.mov', '.ts', '.avi']);
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mkv': 'video/x-matroska', '.webm': 'video/webm',
  '.mov': 'video/quicktime', '.ts': 'video/mp2t', '.avi': 'video/x-msvideo',
  '.vtt': 'text/vtt; charset=utf-8',
};

// ---------- network helpers ----------
function lanIPs() {
  const virt = /vEthernet|VirtualBox|VMware|WSL|Hyper-V|docker|vbox|br-|veth|utun|tailscale|zerotier/i;
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' && a.family !== 4) continue;
      if (a.internal) continue;
      out.push({ ip: a.address, virtual: virt.test(name) });
    }
  }
  const rank = (x) => (x.virtual ? 10 : 0) + (x.ip.startsWith('192.168.') ? 0 : x.ip.startsWith('10.') ? 1 : 2);
  return out.sort((a, b) => rank(a) - rank(b)).map((x) => x.ip);
}
function cleanIP(ip) {
  if (!ip) return '';
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip;
}
function isLoopback(ip) {
  return ip === '127.0.0.1' || ip === '::1' || ip.startsWith('127.');
}

// ---------- clients & pairing ----------
// id -> { id, role: 'tv'|'sender', res, ip, code, peer }
const clients = new Map();
const codes = new Map(); // 4-digit code -> tv id
const failedPairs = new Map(); // ip -> [timestamps]
const pending = new Map(); // reqId -> { tv, tx, ts }
const approved = new Set(); // "tvId|senderId" pairs the TV already allowed

function newCode() {
  for (let i = 0; i < 1000; i++) {
    const c = String(crypto.randomInt(1000, 10000));
    if (!codes.has(c)) return c;
  }
  throw new Error('out of codes');
}
function push(id, msg) {
  const c = clients.get(id);
  if (c && c.res) c.res.write(`data: ${JSON.stringify(msg)}\n\n`);
  return !!(c && c.res);
}
function online(id) {
  const c = clients.get(id);
  return !!(c && c.res);
}
function announcePair(a, b) {
  if (online(a) && online(b)) {
    push(a, { type: 'paired', token: TOKEN });
    push(b, { type: 'paired', token: TOKEN });
  }
}
function unlink(id) {
  const c = clients.get(id);
  if (!c || !c.peer) return;
  const p = clients.get(c.peer);
  c.peer = null;
  if (p && p.peer === id) {
    p.peer = null;
    push(p.id, { type: 'unpaired' });
  }
}
setInterval(() => {
  for (const c of clients.values()) if (c.res) c.res.write(': ping\n\n');
}, 15000).unref();

function deviceLabel(ua = '') {
  const os = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iPhone'
    : /CrOS/.test(ua) ? 'Chromebook' : /Mac OS X/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : 'device';
  const br = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox'
    : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  return `${br} on ${os}`;
}
function link(txId, tvId) {
  unlink(txId);
  unlink(tvId);
  clients.get(txId).peer = tvId;
  clients.get(tvId).peer = txId;
  announcePair(txId, tvId);
  push(txId, { type: 'pair-result', ok: true });
}

// ---------- http helpers ----------
function json(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function readBody(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (d) => {
      size += d.length;
      if (size > limit) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(d);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}
function serveStatic(res, file) {
  const full = path.join(PUBLIC, file);
  if (!full.startsWith(PUBLIC + path.sep)) return json(res, 404, { error: 'not found' });
  fs.readFile(full, (err, data) => {
    if (err) return json(res, 404, { error: 'not found' });
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(data);
  });
}
function listVideos() {
  if (!MEDIA_DIR) return [];
  let names = [];
  try { names = fs.readdirSync(MEDIA_DIR); } catch { return []; }
  return names
    .filter((n) => VIDEO_EXT.has(path.extname(n).toLowerCase()))
    .map((n) => {
      try {
        const st = fs.statSync(path.join(MEDIA_DIR, n));
        if (!st.isFile()) return null;
        const base = n.slice(0, -path.extname(n).length);
        const sub = names.find((s) => s === base + '.vtt') || names.find((s) => s === base + '.srt');
        return { name: n, size: st.size, subtitles: sub || null };
      } catch { return null; }
    })
    .filter(Boolean)
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
}
function serveMedia(req, res, name) {
  // Only files that are actually listed in MEDIA_DIR (no path tricks).
  if (!MEDIA_DIR || name.includes('/') || name.includes('\\') || name.startsWith('.')) return json(res, 404, { error: 'not found' });
  const ext = path.extname(name).toLowerCase();
  if (!VIDEO_EXT.has(ext) && ext !== '.vtt' && ext !== '.srt') return json(res, 404, { error: 'not found' });
  let entries;
  try { entries = fs.readdirSync(MEDIA_DIR); } catch { return json(res, 404, { error: 'not found' }); }
  if (!entries.includes(name)) return json(res, 404, { error: 'not found' });
  const file = path.join(MEDIA_DIR, name);
  let st;
  try { st = fs.statSync(file); } catch { return json(res, 404, { error: 'not found' }); }
  if (ext === '.vtt' || ext === '.srt') {
    // Subtitles: browsers only understand WebVTT, so convert .srt on the fly.
    let text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    if (ext === '.srt') text = 'WEBVTT\n\n' + text.replace(/\r/g, '').replace(/(\d\d:\d\d:\d\d),(\d\d\d)/g, '$1.$2');
    // CORS: Cast receivers fetch subtitles with XHR from their own origin.
    res.writeHead(200, { 'Content-Type': MIME['.vtt'], 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
    return res.end(text);
  }
  const size = st.size;
  const type = MIME[ext] || 'application/octet-stream';
  const range = req.headers.range;
  let start = 0, end = size - 1, status = 200;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)/.exec(range);
    if (!m || (m[1] === '' && m[2] === '')) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` });
      return res.end();
    }
    if (m[1] === '') { start = Math.max(0, size - parseInt(m[2], 10)); }
    else { start = parseInt(m[1], 10); if (m[2] !== '') end = Math.min(parseInt(m[2], 10), size - 1); }
    if (start >= size || start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` });
      return res.end();
    }
    status = 206;
  }
  const headers = {
    'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1,
    'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*',
  };
  if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  res.writeHead(status, headers);
  if (req.method === 'HEAD') return res.end();
  const stream = fs.createReadStream(file, { start, end, highWaterMark: 1 << 20 });
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

// Chrome hides local IPs in ICE candidates behind random "<uuid>.local" names. Some TV
// browsers can't resolve those, so we also send a copy with the real IP we already know.
function expandCandidate(data, fromIP) {
  const out = [data];
  const cand = data && data.candidate && data.candidate.candidate;
  if (typeof cand !== 'string') return out;
  const m = /([0-9a-f-]{36}\.local)/i.exec(cand);
  if (!m) return out;
  const ips = isLoopback(fromIP) ? lanIPs() : [fromIP];
  for (const ip of ips) {
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip)) continue;
    out.push({ ...data, candidate: { ...data.candidate, candidate: cand.replace(m[1], ip) } });
  }
  return out;
}

// ---------- Cast: play on the TV's built-in Chromecast ----------
// The TV's own player streams /media/<file> from this server: hardware decoding, and often
// MKV / x265 / AC3 that browsers can't play. Only devices on the LAN, only listed files.
function parseCastEnv(s) {
  return String(s || '').split(',').map((x) => x.trim()).filter(Boolean).map((x) => {
    const [label, addr] = x.includes('=') ? x.split('=') : [x, x];
    const [host, port] = addr.split(':');
    return { id: `env:${host}:${port || 8009}`, name: label.trim(), model: '', host: host.trim(), port: parseInt(port, 10) || 8009 };
  });
}
const castManual = parseCastEnv(process.env.SCREENCAST_CAST_DEVICES);
const castAdded = [];
let castFound = [];
let castScanAt = 0;
const cast = { session: null, device: null, name: null, status: null, statusAt: 0, duration: 0, error: null, poll: null };

function isPrivateIPv4(ip) {
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(ip || '');
  if (!m || m.slice(1).some((x) => +x > 255)) return false;
  const [a, b] = [+m[1], +m[2]];
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}
function castDevices() {
  const all = new Map();
  for (const d of [...castManual, ...castAdded, ...castFound]) all.set(`${d.host}:${d.port}`, d);
  return [...all.values()];
}
async function scanCast(force) {
  if (force || Date.now() - castScanAt > 30000) {
    castFound = await discover({ interfaces: lanIPs().filter((ip) => !ip.startsWith('169.254.')), timeoutMs: 2500 });
    castScanAt = Date.now();
  }
  return castDevices();
}
function ipToward(host) {
  if (isLoopback(host)) return '127.0.0.1';
  const prefix = host.split('.').slice(0, 3).join('.') + '.';
  const ips = lanIPs();
  return ips.find((ip) => ip.startsWith(prefix)) || ips[0] || '127.0.0.1';
}
function castSnapshot() {
  const s = cast.status || {};
  let t = s.currentTime || 0;
  if (s.playerState === 'PLAYING' && cast.statusAt) t += (Date.now() - cast.statusAt) / 1000;
  return {
    active: !!cast.session, device: cast.device ? cast.device.name : null, name: cast.name,
    t, d: (s.media && s.media.duration) || cast.duration || 0,
    paused: s.playerState === 'PAUSED', waiting: s.playerState === 'BUFFERING' || s.playerState === 'LOADING',
    state: s.playerState || 'IDLE', error: cast.error,
  };
}
function castBroadcast() {
  const msg = { type: 'cast-status', ...castSnapshot() };
  for (const c of clients.values()) if (c.role === 'sender') push(c.id, msg);
}
function castUpdate(st) {
  if (!st) return;
  cast.status = { ...(cast.status || {}), ...st };
  cast.statusAt = Date.now();
  if (st.media && st.media.duration) cast.duration = st.media.duration;
  if (st.playerState === 'IDLE' && st.idleReason === 'ERROR') cast.error = "The TV's Cast player couldn't play this file.";
  if (st.playerState === 'IDLE' && st.idleReason === 'FINISHED') cast.error = null;
}
async function castStop() {
  const s = cast.session;
  clearInterval(cast.poll);
  cast.session = null;
  if (s) { await s.stopApp(); s.close(); }
  castBroadcast();
}
async function castPlay(device, name, start) {
  const file = listVideos().find((f) => f.name === name);
  if (!file) throw new Error('File not found in the Direct play folder');
  await castStop();
  const sess = new CastSession(device.host, device.port || 8009);
  Object.assign(cast, { session: sess, device, name, status: null, statusAt: 0, duration: 0, error: null });
  sess.on('status', (st) => { if (cast.session === sess) { castUpdate(st); castBroadcast(); } });
  sess.on('close', () => { if (cast.session === sess) { cast.session = null; clearInterval(cast.poll); castBroadcast(); } });
  sess.on('error', () => {});
  try {
    await sess.connect();
    await sess.launch();
    const base = `http://${ipToward(device.host)}:${server.address().port}/media/`;
    const ext = path.extname(name).toLowerCase();
    // MKV has no single agreed MIME type; try the ones Cast players accept.
    const types = ext === '.mkv' ? ['video/x-matroska', 'video/mp4', 'video/webm'] : [MIME[ext] || 'video/mp4'];
    const media = {
      contentId: base + encodeURIComponent(name) + '?t=' + TOKEN,
      streamType: 'BUFFERED',
      metadata: { metadataType: 0, title: name.replace(/\.[^.]+$/, '') },
    };
    let activeTrackIds;
    if (file.subtitles) {
      media.tracks = [{ trackId: 1, type: 'TEXT', subtype: 'SUBTITLES', name: 'Subtitles', language: 'en',
        trackContentId: base + encodeURIComponent(file.subtitles) + '?t=' + TOKEN, trackContentType: 'text/vtt' }];
      activeTrackIds = [1];
    }
    let lastErr = null;
    for (const contentType of types) {
      try {
        castUpdate(await sess.load({ ...media, contentType }, { currentTime: start || 0, activeTrackIds }));
        lastErr = null;
        break;
      } catch (e) { lastErr = e; }
    }
    if (lastErr) throw lastErr;
    cast.poll = setInterval(() => {
      if (cast.session !== sess) return;
      sess.media('GET_STATUS').then((st) => { castUpdate(st); castBroadcast(); }).catch(() => {});
    }, 1000);
    castBroadcast();
  } catch (e) {
    cast.error = e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT' || /No answer/.test(e.message)
      ? `Could not reach ${device.name} (${device.host}). Is it on and on the same Wi-Fi?` : e.message;
    castBroadcast();
    await castStop();
    throw new Error(cast.error);
  }
}
async function castControl(action, value) {
  const s = cast.session;
  if (!s) throw new Error('Not casting');
  const now = castSnapshot();
  let st;
  if (action === 'toggle') st = await s.media(now.paused ? 'PLAY' : 'PAUSE');
  else if (action === 'play') st = await s.media('PLAY');
  else if (action === 'pause') st = await s.media('PAUSE');
  else if (action === 'seek') st = await s.media('SEEK', { currentTime: Math.max(0, Number(value) || 0) });
  else if (action === 'skip') st = await s.media('SEEK', { currentTime: Math.max(0, now.t + (Number(value) || 0)) });
  else if (action === 'subs') st = await s.media('EDIT_TRACKS_INFO', { activeTrackIds: value ? [1] : [] });
  else if (action === 'volume') await s.setVolume(Number(value));
  else if (action === 'stop') return castStop();
  else throw new Error('unknown action');
  castUpdate(st);
  castBroadcast();
}
function castAllowed(ip, id) {
  const c = clients.get(id);
  return isLoopback(ip) || !!(c && c.role === 'sender' && c.peer);
}

// ---------- routes ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const ip = cleanIP(req.socket.remoteAddress);

  // CORS, so the pages can be hosted elsewhere (e.g. Vercel) and talk to this backend.
  const origin = req.headers.origin;
  if (origin && (ALLOWED_ORIGINS.includes('*') || ALLOWED_ORIGINS.includes(origin))) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, HEAD, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range');
    res.setHeader('Access-Control-Max-Age', '600');
  }
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  try {
    if (req.method === 'GET' && p === '/') {
      res.writeHead(302, { Location: isLoopback(ip) ? '/send' : '/tv' });
      return res.end();
    }
    if (req.method === 'GET' && (p === '/tv' || p === '/send')) return serveStatic(res, p.slice(1) + '.html');
    if (req.method === 'GET' && /^\/[a-z0-9-]+\.(js|css|svg|ico)$/.test(p)) return serveStatic(res, p.slice(1));

    if ((req.method === 'GET' || req.method === 'HEAD') && p === '/api/health') {
      return json(res, 200, { ok: true, uptime: Math.round(process.uptime()) });
    }

    if (req.method === 'GET' && p === '/events') {
      const id = url.searchParams.get('id') || '';
      const role = url.searchParams.get('role');
      if (!/^[A-Za-z0-9_-]{8,64}$/.test(id) || (role !== 'tv' && role !== 'sender')) return json(res, 400, { error: 'bad id/role' });
      let c = clients.get(id);
      if (c && c.role !== role) return json(res, 409, { error: 'id in use' });
      if (!c) { c = { id, role, res: null, ip, code: null, peer: null }; clients.set(id, c); }
      if (c.res) c.res.end();
      c.res = res;
      c.ip = ip;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store',
        Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
      });
      res.write('retry: 2000\n\n');
      if (role === 'tv' && !c.code) { c.code = newCode(); codes.set(c.code, id); }
      const port = server.address().port;
      push(id, {
        type: 'hello', role, code: c.code, mode: 'lan', codeLength: 4, iceServers: [], cast: !!MEDIA_DIR,
        urls: lanIPs().map((x) => `http://${x}:${port}`), hasDir: !!MEDIA_DIR,
      });
      if (c.peer) {
        if (online(c.peer)) announcePair(id, c.peer);
        else push(id, { type: 'peer-offline' });
      }
      req.on('close', () => {
        if (c.res !== res) return;
        c.res = null;
        if (c.peer) push(c.peer, { type: 'peer-offline' });
      });
      return;
    }

    if (req.method === 'POST' && p === '/api/pair') {
      const now = Date.now();
      const recent = (failedPairs.get(ip) || []).filter((t) => now - t < 60000);
      if (recent.length >= 10) return json(res, 429, { error: 'Too many wrong codes. Wait a minute.' });
      const body = await readBody(req);
      const s = clients.get(body.id);
      if (!s || s.role !== 'sender') return json(res, 400, { error: 'Not connected to the server yet. Reload the page.' });
      const tvId = codes.get(String(body.code || '').trim());
      if (!tvId) {
        recent.push(now);
        failedPairs.set(ip, recent);
        return json(res, 404, { error: 'No TV with that code. Check the number on the TV screen.' });
      }
      if (!APPROVE || approved.has(`${tvId}|${s.id}`)) {
        link(s.id, tvId);
        return json(res, 200, { ok: true, tvOnline: online(tvId) });
      }
      if (!online(tvId)) return json(res, 409, { error: 'The TV is offline. Open the TV page first.' });
      const reqId = crypto.randomBytes(8).toString('hex');
      pending.set(reqId, { tv: tvId, tx: s.id, ts: Date.now() });
      push(tvId, { type: 'pair-request', reqId, label: deviceLabel(req.headers['user-agent']) });
      return json(res, 202, { ok: false, pending: true });
    }

    if (req.method === 'POST' && p === '/api/approve') {
      const body = await readBody(req);
      const r = pending.get(body.reqId);
      if (!r || r.tv !== body.id || Date.now() - r.ts > 120000) return json(res, 404, { error: 'request expired' });
      pending.delete(body.reqId);
      if (!clients.has(r.tx)) return json(res, 404, { error: 'device left' });
      if (body.allow) {
        approved.add(`${r.tv}|${r.tx}`);
        link(r.tx, r.tv);
      } else {
        push(r.tx, { type: 'pair-result', ok: false, error: 'The TV declined the connection.' });
      }
      return json(res, 200, { ok: true });
    }

    if (req.method === 'POST' && p === '/api/unpair') {
      const body = await readBody(req);
      const c = clients.get(body.id);
      if (c && body.forget && c.peer) {
        approved.delete(`${c.peer}|${c.id}`);
        approved.delete(`${c.id}|${c.peer}`);
      }
      if (c) unlink(body.id);
      return json(res, 200, { ok: true });
    }

    if (req.method === 'POST' && p === '/api/signal') {
      const body = await readBody(req);
      const c = clients.get(body.id);
      if (!c || !c.peer) return json(res, 409, { error: 'not paired' });
      if (!online(c.peer)) return json(res, 409, { error: 'peer offline' });
      for (const d of expandCandidate(body.data, ip)) push(c.peer, { type: 'signal', data: d });
      return json(res, 200, { ok: true });
    }

    if (req.method === 'GET' && p === '/api/files') {
      const c = clients.get(url.searchParams.get('id'));
      if (!isLoopback(ip) && !(c && c.role === 'sender' && c.peer)) return json(res, 403, { error: 'pair first' });
      return json(res, 200, { dir: MEDIA_DIR || null, files: listVideos() });
    }

    if (p.startsWith('/api/cast/')) {
      const body = req.method === 'POST' ? await readBody(req) : {};
      const cid = body.id || url.searchParams.get('id');
      if (!castAllowed(ip, cid)) return json(res, 403, { error: 'Pair first, or use this from the laptop running the server.' });
      if (req.method === 'GET' && p === '/api/cast/devices') {
        return json(res, 200, { devices: await scanCast(url.searchParams.get('refresh') === '1'), status: castSnapshot() });
      }
      if (req.method === 'POST' && p === '/api/cast/add') {
        const host = String(body.host || '').trim();
        if (!isPrivateIPv4(host)) return json(res, 400, { error: 'Enter the TV\'s local IP, like 192.168.0.2' });
        if (!castDevices().some((d) => d.host === host)) castAdded.push({ id: `ip:${host}`, name: `TV at ${host}`, model: '', host, port: 8009 });
        return json(res, 200, { devices: castDevices() });
      }
      if (req.method === 'POST' && p === '/api/cast/play') {
        const d = body.device || {};
        const device = castDevices().find((x) => x.host === d.host && x.port === (Number(d.port) || 8009));
        if (!device) return json(res, 404, { error: 'Unknown TV. Press "Find TVs" again.' });
        try { await castPlay(device, String(body.name || ''), Number(body.start) || 0); }
        catch (e) { return json(res, 502, { error: e.message }); }
        return json(res, 200, { ok: true, status: castSnapshot() });
      }
      if (req.method === 'POST' && p === '/api/cast/control') {
        try { await castControl(String(body.action || ''), body.value); }
        catch (e) { return json(res, 409, { error: e.message }); }
        return json(res, 200, { ok: true, status: castSnapshot() });
      }
      return json(res, 404, { error: 'not found' });
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && p.startsWith('/media/')) {
      if (url.searchParams.get('t') !== TOKEN) return json(res, 403, { error: 'forbidden' });
      return serveMedia(req, res, decodeURIComponent(p.slice('/media/'.length)));
    }

    json(res, 404, { error: 'not found' });
  } catch (e) {
    if (!res.headersSent) json(res, 400, { error: String(e.message || e) });
    else res.destroy();
  }
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') console.error(`Port ${PORT} is busy. Try: node server.js --port 8090`);
  else console.error(e);
  process.exit(1);
});

server.listen(PORT, '0.0.0.0', () => {
  const ips = lanIPs();
  const port = server.address().port;
  const line = '-'.repeat(60);
  console.log(`\n${line}\n  Screencast is running\n${line}`);
  console.log(`  On this laptop open:   http://localhost:${port}/send`);
  if (ips.length) {
    console.log(`  On the TV open:        http://${ips[0]}:${port}`);
    if (ips.length > 1) console.log(`    (other addresses:    ${ips.slice(1).map((x) => `http://${x}:${port}`).join('  ')})`);
    console.log(`  Phone as remote:       http://${ips[0]}:${port}/send`);
  } else {
    console.log('  No Wi-Fi/LAN address found. Connect to the same Wi-Fi as the TV.');
  }
  console.log(`  Direct Play folder:    ${MEDIA_DIR || '(none, start with --dir "path\\to\\movies")'}`);
  console.log(`${line}\n  Ctrl+C to stop\n`);
});
