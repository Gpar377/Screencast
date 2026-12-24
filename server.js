#!/usr/bin/env node
// Screencast: share your laptop screen, a video file, or a whole movie folder to any
// TV / phone / laptop browser on the same Wi-Fi. Zero dependencies, just `node server.js`.
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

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
    res.writeHead(200, { 'Content-Type': MIME['.vtt'], 'Cache-Control': 'no-store' });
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
        type: 'hello', role, code: c.code, mode: 'lan', codeLength: 4, iceServers: [],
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
