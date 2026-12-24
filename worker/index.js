// Screencast cloud backend: a Cloudflare Worker that serves the pages (static assets) and a
// Durable Object ("Hub") that pairs TVs with laptops/phones and relays WebRTC signaling.
//
// - The video never touches Cloudflare: it goes laptop -> TV directly (or through Cloudflare
//   TURN only when a direct path is impossible, e.g. a TV in another city).
// - Pairings live in the Durable Object's SQLite storage, so deploys and restarts don't
//   unpair anyone.
// - WebSocket Hibernation: idle connections cost nothing, and "ping" keep-alives are answered
//   by the runtime without waking the object.
import { DurableObject } from 'cloudflare:workers';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I, easy to type with a TV remote
const CODE_LENGTH = 6;
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const REQUEST_TTL_MS = 2 * 60 * 1000;
const STALE_MS = 60 * 24 * 60 * 60 * 1000; // forget TVs/devices not seen for 60 days
const MAX_WRONG_CODES_PER_MIN = 10;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/ws') {
      if (request.headers.get('Upgrade') !== 'websocket') return new Response('Expected a WebSocket', { status: 426 });
      const id = url.searchParams.get('id') || '';
      const role = url.searchParams.get('role');
      if (!ID_RE.test(id) || (role !== 'tv' && role !== 'sender')) return new Response('bad id/role', { status: 400 });
      return env.HUB.get(env.HUB.idFromName('global')).fetch(request);
    }

    if (url.pathname === '/config.js') {
      return new Response("window.SCREENCAST_API = '';\nwindow.SCREENCAST_TRANSPORT = 'ws';\n", {
        headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }

    if (url.pathname === '/api/health') return Response.json({ ok: true, mode: 'cloud' });
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/media/') || url.pathname === '/events') {
      return Response.json({ error: 'Not available in the cloud version. Run the local server for Direct play.' }, { status: 404 });
    }

    return env.ASSETS.fetch(request);
  },
};

function deviceLabel(ua = '') {
  const os = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iPhone'
    : /CrOS/.test(ua) ? 'Chromebook' : /Mac OS X/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : 'device';
  const br = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox'
    : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  return `${br} on ${os}`;
}

function randomCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(CODE_LENGTH));
  let s = '';
  for (const b of bytes) s += ALPHABET[b % ALPHABET.length]; // 256 % 32 === 0, so no bias
  return s;
}

function randomId(n = 12) {
  return [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export class Hub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.env = env;
    this.peerCache = new Map();
    this.ice = null;
    this.iceExpires = 0;
    // Answered by the runtime itself: keep-alives never wake the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  // ---------- connections ----------
  async fetch(request) {
    const url = new URL(request.url);
    const id = url.searchParams.get('id');
    const role = url.searchParams.get('role');

    // Same TV opened in a second tab: the newest one wins, the old one is told not to reconnect.
    for (const old of this.ctx.getWebSockets(id)) {
      try { old.close(4000, 'Opened somewhere else'); } catch {}
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, [id]);
    server.serializeAttachment({
      id,
      role,
      ip: request.headers.get('CF-Connecting-IP') || '',
      label: deviceLabel(request.headers.get('User-Agent') || ''),
    });
    await this.onOpen(server, id, role);
    return new Response(null, { status: 101, webSocket: client });
  }

  async onOpen(ws, id, role) {
    const now = Date.now();
    let code = null;
    if (role === 'tv') {
      const rec = (await this.ctx.storage.get(`tv:${id}`)) || {};
      code = rec.code;
      if (!code) {
        for (let i = 0; i < 20 && !code; i++) {
          const c = randomCode();
          if (!(await this.ctx.storage.get(`code:${c}`))) code = c;
        }
        await this.ctx.storage.put(`code:${code}`, id);
      }
      await this.ctx.storage.put(`tv:${id}`, { code, seen: now });
    } else {
      await this.ctx.storage.put(`tx:${id}`, { seen: now });
    }
    await this.ensureAlarm();

    this.sendWs(ws, {
      type: 'hello', role, code, mode: 'cloud', codeLength: CODE_LENGTH, hasDir: false,
      iceServers: await this.iceServers(), urls: [],
    });

    const peer = await this.peerOf(id);
    if (peer) {
      if (this.online(peer)) {
        this.send(id, { type: 'paired', token: null });
        this.send(peer, { type: 'paired', token: null });
      } else {
        this.send(id, { type: 'peer-offline' });
      }
    }
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== 'string') return;
    let msg;
    try { msg = JSON.parse(message); } catch { return; }
    const me = ws.deserializeAttachment();
    if (!me) return;

    switch (msg.type) {
      case 'signal': {
        const peer = await this.peerOf(me.id);
        if (!peer || !this.online(peer)) return this.sendWs(ws, { type: 'peer-offline' });
        return this.send(peer, { type: 'signal', data: msg.data });
      }
      case 'pair':
        if (me.role === 'sender') return this.pair(ws, me, String(msg.code || ''));
        return;
      case 'approve':
        if (me.role === 'tv') return this.approve(me, String(msg.reqId || ''), !!msg.allow);
        return;
      case 'unpair':
        if (msg.forget) await this.forget(me.id);
        return this.unlink(me.id);
    }
  }

  async webSocketClose(ws, code, reason) {
    try { ws.close(code === 1005 ? 1000 : code, reason); } catch {}
    await this.onGone(ws);
  }

  async webSocketError(ws) {
    await this.onGone(ws);
  }

  async onGone(ws) {
    const me = ws.deserializeAttachment();
    if (!me || this.online(me.id, ws)) return;
    const peer = await this.peerOf(me.id);
    if (peer) this.send(peer, { type: 'peer-offline' });
  }

  // ---------- pairing ----------
  async pair(ws, me, rawCode) {
    const code = rawCode.toUpperCase().replace(/[^A-Z0-9]/g, '');
    const rlKey = `rl:${me.ip || me.id}`;
    const now = Date.now();
    const recent = ((await this.ctx.storage.get(rlKey)) || []).filter((t) => now - t < 60000);
    if (recent.length >= MAX_WRONG_CODES_PER_MIN) {
      return this.sendWs(ws, { type: 'pair-result', ok: false, error: 'Too many wrong codes. Wait a minute.' });
    }

    const tvId = code.length === CODE_LENGTH ? await this.ctx.storage.get(`code:${code}`) : null;
    if (!tvId) {
      recent.push(now);
      await this.ctx.storage.put(rlKey, recent);
      return this.sendWs(ws, { type: 'pair-result', ok: false, error: 'No TV with that code. Check the code on the TV screen.' });
    }

    // Allowed before? Reconnect without bothering the TV again.
    if (await this.ctx.storage.get(`ok:${tvId}:${me.id}`)) return this.link(me.id, tvId);

    if (!this.online(tvId)) {
      return this.sendWs(ws, { type: 'pair-result', ok: false, error: 'The TV is offline. Open the TV page first.' });
    }
    const reqId = randomId(8);
    await this.ctx.storage.put(`req:${reqId}`, { tv: tvId, tx: me.id, ts: now });
    this.send(tvId, { type: 'pair-request', reqId, label: me.label });
    this.sendWs(ws, { type: 'pair-result', ok: false, pending: true });
  }

  async approve(me, reqId, allow) {
    const key = `req:${reqId}`;
    const req = await this.ctx.storage.get(key);
    if (!req || req.tv !== me.id) return;
    await this.ctx.storage.delete(key);
    if (Date.now() - req.ts > REQUEST_TTL_MS) return;
    if (!allow) {
      return this.send(req.tx, { type: 'pair-result', ok: false, error: 'The TV declined the connection.' });
    }
    await this.ctx.storage.put(`ok:${req.tv}:${req.tx}`, Date.now());
    await this.link(req.tx, req.tv);
  }

  async link(txId, tvId) {
    await this.unlink(txId, tvId);
    await this.unlink(tvId, txId);
    await this.ctx.storage.put({ [`peer:${txId}`]: tvId, [`peer:${tvId}`]: txId });
    this.peerCache.set(txId, tvId);
    this.peerCache.set(tvId, txId);
    this.send(txId, { type: 'pair-result', ok: true });
    if (this.online(tvId)) {
      this.send(txId, { type: 'paired', token: null });
      this.send(tvId, { type: 'paired', token: null });
    } else {
      this.send(txId, { type: 'paired', token: null });
      this.send(txId, { type: 'peer-offline' });
    }
  }

  async unlink(id, keepPeer) {
    const peer = await this.peerOf(id);
    if (!peer || peer === keepPeer) return;
    await this.ctx.storage.delete(`peer:${id}`);
    this.peerCache.delete(id);
    if ((await this.peerOf(peer)) === id) {
      await this.ctx.storage.delete(`peer:${peer}`);
      this.peerCache.delete(peer);
    }
    this.send(peer, { type: 'unpaired' });
    this.send(id, { type: 'unpaired' });
  }

  // "Unpair & forget": drop the TV's approval so it asks again next time.
  async forget(id) {
    const peer = await this.peerOf(id);
    if (!peer) return;
    await this.ctx.storage.delete([`ok:${peer}:${id}`, `ok:${id}:${peer}`]);
  }

  async peerOf(id) {
    if (this.peerCache.has(id)) return this.peerCache.get(id);
    const p = (await this.ctx.storage.get(`peer:${id}`)) || null;
    this.peerCache.set(id, p);
    return p;
  }

  // ---------- sockets ----------
  online(id, except) {
    return this.ctx.getWebSockets(id).some((w) => w !== except && w.readyState === 1);
  }
  send(id, msg) {
    const data = JSON.stringify(msg);
    for (const w of this.ctx.getWebSockets(id)) {
      try { w.send(data); } catch {}
    }
  }
  sendWs(ws, msg) {
    try { ws.send(JSON.stringify(msg)); } catch {}
  }

  // ---------- STUN / TURN ----------
  // STUN from Cloudflare is free. If TURN_KEY_ID + TURN_KEY_API_TOKEN secrets are set, add
  // short-lived Cloudflare TURN credentials so casting works across cities / strict NATs.
  async iceServers() {
    const fallback = [{ urls: ['stun:stun.cloudflare.com:3478'] }];
    if (!this.env.TURN_KEY_ID || !this.env.TURN_KEY_API_TOKEN) return fallback;
    if (this.ice && Date.now() < this.iceExpires) return this.ice;
    try {
      const r = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${this.env.TURN_KEY_ID}/credentials/generate-ice-servers`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.env.TURN_KEY_API_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ttl: 86400 }),
      });
      if (!r.ok) throw new Error(`TURN ${r.status}`);
      const body = await r.json();
      // Browsers block port 53; drop those URLs to avoid noisy ICE errors.
      this.ice = (body.iceServers || []).map((s) => ({
        ...s,
        urls: [].concat(s.urls).filter((u) => !/:53(\?|$)/.test(u)),
      })).filter((s) => s.urls.length);
      this.iceExpires = Date.now() + 12 * 60 * 60 * 1000;
      return this.ice;
    } catch (e) {
      console.warn('TURN credentials failed, using STUN only', e);
      return fallback;
    }
  }

  // ---------- housekeeping ----------
  async ensureAlarm() {
    if (!(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(Date.now() + 24 * 60 * 60 * 1000);
  }

  async alarm() {
    const now = Date.now();
    for (const [key, rec] of await this.ctx.storage.list({ prefix: 'tv:' })) {
      const id = key.slice(3);
      if (now - (rec.seen || 0) > STALE_MS && !this.online(id)) {
        await this.unlink(id);
        await this.ctx.storage.delete([key, `code:${rec.code}`]);
      }
    }
    for (const [key, rec] of await this.ctx.storage.list({ prefix: 'tx:' })) {
      const id = key.slice(3);
      if (now - (rec.seen || 0) > STALE_MS && !this.online(id)) {
        await this.unlink(id);
        await this.ctx.storage.delete(key);
      }
    }
    for (const [key, req] of await this.ctx.storage.list({ prefix: 'req:' })) {
      if (now - req.ts > REQUEST_TTL_MS) await this.ctx.storage.delete(key);
    }
    for (const [key, times] of await this.ctx.storage.list({ prefix: 'rl:' })) {
      if (!times.some((t) => now - t < 60000)) await this.ctx.storage.delete(key);
    }
    await this.ctx.storage.setAlarm(now + 24 * 60 * 60 * 1000);
  }
}
