// Sender: pairs with a TV, then streams a video file or the screen over WebRTC,
// or tells the TV to play a file from the server folder directly (Direct play).
'use strict';

const API = String(window.SCREENCAST_API || '').replace(/\/+$/, '');
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];

const QUALITY = {
  saver: { width: 1280, height: 720, fps: 30, bitrate: 4_000_000 },
  hd: { width: 1920, height: 1080, fps: 30, bitrate: 10_000_000 },
  max: { width: 1920, height: 1080, fps: 60, bitrate: 20_000_000 },
};
const AUDIO_BITRATE = 256_000;
// Steps the live stream walks down when the TV can't keep up (and back up when it can).
const LEVELS = [
  { h: 1080, bitrate: 10_000_000 },
  { h: 720, bitrate: 4_000_000 },
  { h: 540, bitrate: 2_500_000 },
  { h: 360, bitrate: 1_200_000 },
];
const MIME_BY_EXT = { mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/mp4', webm: 'video/webm', mkv: 'video/x-matroska', ts: 'video/mp2t', avi: 'video/x-msvideo' };
const DC_FRAME = 64 * 1024 - 5; // data-channel message payload (5-byte header: rid + last flag)

const state = {
  id: loadId(),
  paired: false,
  tvOnline: false,
  token: null,
  pc: null,
  stream: null, // what we are currently sending over WebRTC
  kind: null, // 'file' | 'screen' | 'direct'
  pendingCandidates: [],
  statsTimer: null,
  last: null,
  direct: { name: null, duration: 0, subs: true, dragging: false },
  files: [],
  codeLength: 4,
  iceServers: [],
  mode: 'lan',
  file: null, // the File picked in "Video file"
  tvfile: null, // { file, sid, start } while the TV plays it natively
  serveChain: Promise.resolve(),
  sentFps: 0,
  adapt: { start: 0, level: 0, bad: 0, good: 0, changed: 0, tv: null, prevDropped: null, note: '' },
};

function loadId() {
  let v = null;
  try { v = sessionStorage.getItem('screencast_sender_id'); } catch {}
  if (!v || !/^[A-Za-z0-9_-]{8,64}$/.test(v)) {
    v = 'tx_' + crypto.getRandomValues(new Uint32Array(3)).join('').slice(0, 24);
    try { sessionStorage.setItem('screencast_sender_id', v); } catch {}
  }
  return v;
}

const TRANSPORT = window.SCREENCAST_TRANSPORT === 'ws' ? 'ws' : 'sse';

// One connection API over two transports:
//   'ws'  = Cloudflare Worker + Durable Object (WebSocket, hibernates when idle)
//   'sse' = local Node server (Server-Sent Events down, POST up)
function createLink(role, onMessage, onState) {
  let ws = null, es = null, retry = 0, pingTimer = null;
  const open = () => {
    if (TRANSPORT === 'ws') {
      const base = API || location.origin;
      ws = new WebSocket(`${base.replace(/^http/, 'ws')}/ws?role=${role}&id=${encodeURIComponent(state.id)}`);
      ws.onopen = () => {
        retry = 0;
        onState('open');
        clearInterval(pingTimer);
        pingTimer = setInterval(() => ws.readyState === 1 && ws.send('ping'), 50000);
      };
      ws.onmessage = (e) => {
        if (e.data === 'pong') return;
        try { onMessage(JSON.parse(e.data)); } catch {}
      };
      ws.onclose = (e) => {
        clearInterval(pingTimer);
        onState('closed');
        if (e.code !== 4000) setTimeout(open, Math.min(10000, 500 * 2 ** retry++));
      };
    } else {
      es = new EventSource(`${API}/events?role=${role}&id=${encodeURIComponent(state.id)}`);
      es.onopen = () => onState('open');
      es.onmessage = (e) => { try { onMessage(JSON.parse(e.data)); } catch {} };
      es.onerror = () => onState('closed');
    }
  };
  const send = async (msg) => {
    if (TRANSPORT === 'ws') {
      if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
      else if (msg.type === 'pair') onMessage({ type: 'pair-result', ok: false, error: 'Not connected to the server yet. Try again in a second.' });
      return;
    }
    const routes = {
      signal: ['/api/signal', { id: state.id, data: msg.data }],
      pair: ['/api/pair', { id: state.id, code: msg.code }],
      unpair: ['/api/unpair', { id: state.id, forget: !!msg.forget }],
    };
    const [path, body] = routes[msg.type] || [];
    if (!path) return;
    try {
      const r = await fetch(API + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const data = await r.json().catch(() => ({}));
      if (msg.type === 'pair' && !data.ok) onMessage({ type: 'pair-result', ok: false, pending: !!data.pending, error: data.error });
    } catch {
      if (msg.type === 'pair') onMessage({ type: 'pair-result', ok: false, error: 'Server unreachable.' });
    }
  };
  open();
  return { send };
}
let link = null;
// Once laptop and TV are connected, chatty messages (remote buttons, playback progress, TV
// health) go over a direct WebRTC data channel, not through the backend. The backend only
// sees the one-time handshake: during a 2-hour movie it gets nothing but rare keep-alives.
const P2P_KINDS = new Set(['ctl', 'status', 'rx']);
const counts = { serverOut: 0, serverIn: 0, p2pOut: 0, p2pIn: 0 };
const signal = async (data) => {
  if (data && P2P_KINDS.has(data.kind) && state.ctl && state.ctl.readyState === 'open') {
    state.ctl.send(JSON.stringify(data));
    counts.p2pOut++;
    return;
  }
  counts.serverOut++;
  if (link) await link.send({ type: 'signal', data });
};
function attachCtl(pc) {
  const ch = pc.createDataChannel('ctl', { ordered: true });
  ch.onmessage = (e) => {
    let d;
    try { d = JSON.parse(e.data); } catch { return; }
    counts.p2pIn++;
    onSignal(d);
  };
  ch.onclose = () => { if (state.ctl === ch) state.ctl = null; };
  state.ctl = ch;
}

// ---------- status ----------
function setStatus() {
  const el = $('#status');
  el.className = 'pill';
  if (state.kind === 'cast') { el.textContent = `Casting to ${state.direct.device || 'TV'}`; el.classList.add('good'); return; }
  if (!state.paired) { el.textContent = 'Not paired'; return; }
  if (!state.tvOnline) { el.textContent = 'TV offline'; el.classList.add('bad'); return; }
  const live = (state.kind === 'file' || state.kind === 'screen') && state.pc && state.pc.connectionState === 'connected';
  el.textContent = live ? `Live on TV · ${state.kind}`
    : state.kind === 'direct' ? 'Direct play on TV'
      : state.kind === 'tvfile' ? 'Playing on TV · original file'
        : state.kind === 'cast' ? `Casting to ${state.direct.device || 'TV'}` : 'Paired with TV';
  el.classList.add('good');
}
function refreshButtons() {
  $('#sendFileBtn').disabled = !state.paired || !$('#fileVideo').src;
  $('#playOnTvBtn').disabled = !state.paired || !state.file;
  $('#shareScreenBtn').disabled = !state.paired || !navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia;
  $('#stopBtn').disabled = !state.kind;
  $('#unpairBtn').classList.toggle('hidden', !state.paired);
  $('#forgetBtn').classList.toggle('hidden', !state.paired);
  $$('#fileList button').forEach((b) => (b.disabled = !state.paired && !castTarget()));
}

// ---------- signaling ----------
function onMessage(msg) {
  if (msg.type === 'hello') {
    state.codeLength = msg.codeLength || 4;
    state.iceServers = msg.iceServers || [];
    state.mode = msg.mode || 'lan';
    const input = $('#codeInput');
    input.maxLength = state.codeLength;
    input.placeholder = state.codeLength === 4 ? '0000' : 'ABC123';
    input.inputMode = state.codeLength === 4 ? 'numeric' : 'text';
    input.classList.toggle('wide', state.codeLength > 4);
    $('#directNone').classList.toggle('hidden', !!msg.hasDir);
    if (msg.hasDir) loadFiles();
    $('#castBar').classList.toggle('hidden', !msg.cast);
    if (msg.cast) loadCastDevices(false);
    // "Play on TV" needs a service worker on the TV page, which needs HTTPS: cloud version only.
    const native = state.mode === 'cloud';
    $('#playOnTvBtn').classList.toggle('hidden', !native);
    $('#sendFileBtn').textContent = native ? 'Stream instead' : 'Send to TV';
    $('#sendFileBtn').classList.toggle('primary', !native);
    $('#fileNote').innerHTML = native ? $('#fileNote').innerHTML
      : 'Plays the file here and streams it live to the TV. Audio goes to the TV only. For the smoothest playback on weak TVs use <b>Direct play</b> or the cloud version.';
  } else if (msg.type === 'pair-result') {
    if (msg.ok) {
      $('#pairErr').textContent = '';
      $('#pairInfo').textContent = '';
      $('#codeInput').value = '';
    } else if (msg.pending) {
      $('#pairErr').textContent = '';
      $('#pairInfo').textContent = 'Asking the TV… press OK on the TV remote to allow this device.';
    } else {
      $('#pairInfo').textContent = '';
      $('#pairErr').textContent = msg.error || 'Pairing failed.';
    }
  } else if (msg.type === 'paired') {
    const wasLive = state.stream && state.kind !== 'direct';
    state.paired = true;
    state.tvOnline = true;
    state.token = msg.token;
    $('#pairErr').textContent = '';
    $('#pairInfo').textContent = '';
    loadFiles();
    // TV reloaded or reconnected while we were streaming: renegotiate automatically.
    if (wasLive) negotiate(state.stream, state.kind);
    else if (state.kind === 'tvfile' && state.tvfile) playOnTv(state.direct.t || 0);
  } else if (msg.type === 'unpaired') {
    state.paired = false;
    teardown(false);
  } else if (msg.type === 'peer-offline') {
    state.tvOnline = false;
  } else if (msg.type === 'cast-status') {
    onCastStatus(msg);
  } else if (msg.type === 'signal') {
    counts.serverIn++;
    onSignal(msg.data);
  }
  setStatus();
  refreshButtons();
}
function onState(s) {
  if (s === 'closed') { $('#status').textContent = 'Reconnecting to server…'; $('#status').className = 'pill bad'; }
  else { setStatus(); }
}

async function onSignal(d) {
  if (!d) return;
  if (d.kind === 'status') return onDirectStatus(d);
  if (d.kind === 'rx') return onRx(d);
  const pc = state.pc;
  if (!pc) return;
  if (d.sdp && d.sdp.type === 'answer') {
    await pc.setRemoteDescription({ type: 'answer', sdp: fastStart(d.sdp.sdp) });
    for (const c of state.pendingCandidates.splice(0)) pc.addIceCandidate(c).catch(() => {});
    await applyEncoding();
  } else if (d.candidate) {
    if (pc.remoteDescription) pc.addIceCandidate(d.candidate).catch(() => {});
    else state.pendingCandidates.push(d.candidate);
  }
}

// ---------- pairing ----------
$('#codeInput').addEventListener('input', (e) => {
  const n = state.codeLength || 4;
  const clean = n === 4 ? e.target.value.replace(/\D/g, '') : e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
  e.target.value = clean.slice(0, n);
  if (e.target.value.length === n) $('#pairForm').requestSubmit();
});
$('#pairForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const n = state.codeLength || 4;
  const code = $('#codeInput').value.trim().toUpperCase();
  if (code.length !== n) { $('#pairErr').textContent = `Enter the ${n}-character code shown on the TV.`; return; }
  $('#pairErr').textContent = '';
  await link.send({ type: 'pair', code });
});
async function unpair(forget) {
  await stop();
  await link.send({ type: 'unpair', forget });
  state.paired = false;
  $('#pairInfo').textContent = forget ? 'Unpaired. The TV will ask again before this device can cast.' : '';
  setStatus();
  refreshButtons();
}
$('#unpairBtn').addEventListener('click', () => unpair(false));
$('#forgetBtn').addEventListener('click', () => unpair(true));

// ---------- tabs ----------
$$('.tabs button').forEach((b) =>
  b.addEventListener('click', () => {
    $$('.tabs button').forEach((x) => x.classList.toggle('active', x === b));
    $$('[data-panel]').forEach((p) => p.classList.toggle('hidden', p.dataset.panel !== b.dataset.tab));
  }),
);

// ---------- WebRTC ----------
// WebRTC normally starts around 300 kbps and ramps up over many seconds, so a movie opens
// blurry. On a home LAN we can tell Chrome to start (and stay) high from the first frame.
function fastStart(sdp) {
  const q = QUALITY[$('#quality').value];
  const kbps = Math.round(q.bitrate / 1000);
  const start = Math.round(kbps * 0.7);
  const min = Math.min(2500, Math.round(kbps * 0.3));
  const pts = [...sdp.matchAll(/a=rtpmap:(\d+) (H264|VP8|VP9|AV1)\/90000/gi)].map((m) => m[1]);
  for (const pt of pts) {
    const re = new RegExp(`a=fmtp:${pt} ([^\\r\\n]*)`);
    const extra = `x-google-start-bitrate=${start};x-google-min-bitrate=${min};x-google-max-bitrate=${kbps}`;
    if (re.test(sdp)) sdp = sdp.replace(re, (line, params) => (params.includes('x-google-start') ? line : `a=fmtp:${pt} ${params};${extra}`));
    else sdp = sdp.replace(new RegExp(`(a=rtpmap:${pt} [^\\r\\n]*)`), `$1\r\na=fmtp:${pt} ${extra}`);
  }
  return sdp;
}

function preferCodec(transceiver, choice) {
  if (choice === 'auto' || !transceiver.setCodecPreferences || !RTCRtpSender.getCapabilities) return;
  const caps = RTCRtpSender.getCapabilities('video');
  if (!caps) return;
  const mime = { h264: 'video/H264', vp9: 'video/VP9', vp8: 'video/VP8' }[choice];
  let first = caps.codecs.filter((c) => c.mimeType === mime);
  if (!first.length) return;
  if (mime === 'video/H264') {
    // packetization-mode=1 is what hardware decoders like best.
    first.sort((a, b) => (/packetization-mode=1/.test(b.sdpFmtpLine || '') ? 1 : 0) - (/packetization-mode=1/.test(a.sdpFmtpLine || '') ? 1 : 0));
  }
  const rest = caps.codecs.filter((c) => c.mimeType !== mime);
  try { transceiver.setCodecPreferences([...first, ...rest]); } catch (e) { console.warn('codec pref failed', e); }
}

// RED = every audio packet also carries a copy of the previous one, so a lost Wi-Fi packet
// is recovered instead of turning into a click or robot noise. Costs a little bandwidth.
function preferRedAudio(transceiver) {
  if (!transceiver.setCodecPreferences || !RTCRtpSender.getCapabilities) return;
  const caps = RTCRtpSender.getCapabilities('audio');
  if (!caps) return;
  const red = caps.codecs.filter((c) => /audio\/red/i.test(c.mimeType));
  const opus = caps.codecs.filter((c) => /audio\/opus/i.test(c.mimeType));
  if (!red.length || !opus.length) return;
  const rest = caps.codecs.filter((c) => !/audio\/(red|opus)/i.test(c.mimeType));
  try { transceiver.setCodecPreferences([...red, ...opus, ...rest]); } catch (e) { console.warn('RED pref failed', e); }
}

async function negotiate(stream, kind) {
  if (state.pc) { state.pc.close(); state.pc = null; }
  state.pendingCandidates = [];
  const movie = $('#latency').value === 'movie';
  await signal({ kind: 'hint', bufferMs: movie ? 400 : 0 });
  const startLevel = Math.max(0, LEVELS.findIndex((l) => l.h <= QUALITY[$('#quality').value].height));
  state.adapt = { start: startLevel, level: startLevel, bad: 0, good: 0, changed: Date.now(), tv: null, prevDropped: null, note: '' };
  state.streamStart = Date.now();

  const pc = new RTCPeerConnection({ iceServers: state.iceServers || [] });
  state.pc = pc;
  attachCtl(pc);
  for (const track of stream.getTracks()) {
    if (track.kind === 'video') track.contentHint = kind === 'file' || movie ? 'motion' : 'detail';
    if (track.kind === 'audio') track.contentHint = 'music';
    const t = pc.addTransceiver(track, { direction: 'sendonly', streams: [stream] });
    if (track.kind === 'video') preferCodec(t, $('#codec').value);
    if (track.kind === 'audio') preferRedAudio(t);
  }
  pc.onicecandidate = (e) => { if (e.candidate) signal({ candidate: e.candidate.toJSON() }); };
  pc.onconnectionstatechange = () => {
    if (pc !== state.pc) return;
    if (pc.connectionState === 'failed') $('#pairErr').textContent = 'Connection to the TV failed. Same Wi-Fi? Windows firewall allowed Node on Private networks?';
    setStatus();
  };
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  await signal({ sdp: { type: pc.localDescription.type, sdp: pc.localDescription.sdp } });
  startStats();
}

async function applyEncoding() {
  const pc = state.pc;
  if (!pc) return;
  const q = QUALITY[$('#quality').value];
  for (const sender of pc.getSenders()) {
    if (!sender.track) continue;
    const p = sender.getParameters();
    if (!p.encodings || !p.encodings.length) p.encodings = [{}];
    if (sender.track.kind === 'video') {
      const lvl = LEVELS[state.adapt.level] || LEVELS[0];
      const targetH = Math.min(q.height, lvl.h);
      p.encodings[0].maxBitrate = Math.min(q.bitrate, lvl.bitrate);
      p.encodings[0].maxFramerate = q.fps;
      const s = sender.track.getSettings();
      const scale = s.height && s.height > targetH ? s.height / targetH : 1;
      p.encodings[0].scaleResolutionDownBy = scale;
      p.degradationPreference = state.kind === 'screen' && $('#latency').value === 'live' ? 'maintain-resolution' : 'balanced';
    } else {
      p.encodings[0].maxBitrate = AUDIO_BITRATE;
    }
    try { await sender.setParameters(p); } catch (e) { console.warn('setParameters', e); }
  }
}

async function startSending(stream, kind) {
  if (!state.paired) { $('#pairErr').textContent = 'Pair with the TV first.'; return; }
  await stop(false);
  state.stream = stream;
  state.kind = kind;
  await negotiate(stream, kind);
  setStatus();
  refreshButtons();
}

async function stop(notify = true) {
  if (state.kind === 'cast') await castApi('/api/cast/control', { action: 'stop' }).catch(() => {});
  else if (state.kind && notify) await signal({ kind: 'stop' }).catch(() => {});
  teardown(true);
}
function teardown(keepPaired) {
  if (state.pc) { state.pc.close(); state.pc = null; }
  state.ctl = null;
  if (state.stream && state.kind === 'screen') state.stream.getTracks().forEach((t) => t.stop());
  state.stream = null;
  state.kind = null;
  state.direct.name = null;
  state.tvfile = null;
  $('#remote').classList.add('hidden');
  clearInterval(state.statsTimer);
  state.last = null;
  $('#stats').textContent = 'Not streaming.';
  if (!keepPaired) state.paired = false;
  setStatus();
  refreshButtons();
}
$('#stopBtn').addEventListener('click', () => stop());

// ---------- video file mode ----------
const fileVideo = $('#fileVideo');
let audio = null; // { ctx, dest, monitor }

$('#fileInput').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  if (state.kind === 'file' || state.kind === 'tvfile') await stop();
  state.file = file;
  if (fileVideo.src) URL.revokeObjectURL(fileVideo.src);
  fileVideo.src = URL.createObjectURL(file);
  fileVideo.classList.remove('hidden');
  refreshButtons();
});

function audioGraph() {
  if (audio) return audio;
  // Route the file's audio through Web Audio so it goes to the TV, not the laptop speakers.
  const ctx = new AudioContext({ latencyHint: 'playback', sampleRate: 48000 });
  const src = ctx.createMediaElementSource(fileVideo);
  const dest = ctx.createMediaStreamDestination();
  dest.channelCount = 2;
  const monitor = ctx.createGain();
  monitor.gain.value = $('#localAudio').checked ? 1 : 0;
  src.connect(dest);
  src.connect(monitor).connect(ctx.destination);
  audio = { ctx, dest, monitor };
  return audio;
}
$('#localAudio').addEventListener('change', (e) => { if (audio) audio.monitor.gain.value = e.target.checked ? 1 : 0; });

$('#sendFileBtn').addEventListener('click', () => streamFile());
async function streamFile() {
  try {
    const a = audioGraph();
    await a.ctx.resume();
    await fileVideo.play();
    const cap = fileVideo.captureStream ? fileVideo.captureStream() : fileVideo.mozCaptureStream();
    const vt = cap.getVideoTracks()[0];
    if (!vt) throw new Error('No video track. Chrome may not be able to decode this file.');
    const stream = new MediaStream([vt, ...a.dest.stream.getAudioTracks()]);
    await startSending(stream, 'file');
  } catch (e) {
    const prefix = state.direct.fellBack && state.direct.fallbackMsg ? state.direct.fallbackMsg + ' ' : '';
    $('#pairErr').textContent = /supported|decode/i.test(e.message)
      ? prefix + "Chrome can't play this file either. Open it in VLC and use the Screen tab."
      : prefix + 'Could not send file: ' + e.message;
  }
}

// ---------- "Play on TV": the TV plays the original file with its own player ----------
// The TV's service worker asks for byte ranges; we read them from the File and send them
// over a WebRTC data channel. Nothing is re-encoded, so weak TVs decode it in hardware.
$('#playOnTvBtn').addEventListener('click', () => playOnTv(0));

async function playOnTv(startAt) {
  const file = state.file;
  if (!file || !state.paired) return;
  if (state.kind) await stop(state.kind !== 'tvfile');
  fileVideo.pause();
  const ext = (file.name.split('.').pop() || '').toLowerCase();
  const mime = MIME_BY_EXT[ext] || file.type || 'video/mp4';
  const sid = [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, '0')).join('');
  state.kind = 'tvfile';
  state.tvfile = { file, sid };
  state.direct.name = file.name;
  state.direct.fellBack = false;
  state.direct.fallbackMsg = '';
  state.serveChain = Promise.resolve();

  const pc = new RTCPeerConnection({ iceServers: state.iceServers || [] });
  state.pc = pc;
  state.pendingCandidates = [];
  attachCtl(pc);
  const dc = pc.createDataChannel('file', { ordered: true });
  dc.binaryType = 'arraybuffer';
  dc.bufferedAmountLowThreshold = 1 << 20;
  const cancelled = new Set(); // rids the TV no longer needs (it seeked away)
  dc.onopen = () => signal({ kind: 'file-play', name: file.name, size: file.size, mime, sid, start: startAt || 0 });
  dc.onmessage = (e) => {
    if (typeof e.data !== 'string') return;
    let req;
    try { req = JSON.parse(e.data); } catch { return; }
    if (req.t === 'cancel') { cancelled.add(req.rid); return; }
    if (req.t !== 'get') return;
    state.serveChain = state.serveChain.then(() => serveRange(dc, file, req, cancelled)).catch((err) => console.warn('serve', err));
  };
  pc.onicecandidate = (e) => { if (e.candidate) signal({ candidate: e.candidate.toJSON() }); };
  pc.onconnectionstatechange = () => {
    if (pc !== state.pc) return;
    if (pc.connectionState === 'failed') $('#directErr').textContent = 'Lost the connection to the TV. Press Play on TV again.';
    setStatus();
  };
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  await signal({ sdp: { type: pc.localDescription.type, sdp: pc.localDescription.sdp } });

  $('#nowPlaying').textContent = 'Starting on TV… ' + file.name;
  $('#directErr').textContent = '';
  $('#remote').classList.remove('hidden');
  $('#stats').textContent = 'TV is playing the original file with its own player.';
  setStatus();
  refreshButtons();
}

async function serveRange(dc, file, req, cancelled) {
  if (cancelled && cancelled.delete(req.rid)) return; // TV seeked away before we got to it
  const start = Math.max(0, Number(req.start) || 0);
  const end = Math.min(file.size, start + Math.max(0, Number(req.len) || 0));
  const buf = new Uint8Array(end > start ? await file.slice(start, end).arrayBuffer() : new ArrayBuffer(0));
  let off = 0;
  do {
    const n = Math.min(DC_FRAME, buf.length - off);
    const msg = new Uint8Array(5 + n);
    new DataView(msg.buffer).setUint32(0, req.rid >>> 0);
    msg[4] = off + n >= buf.length ? 1 : 0;
    msg.set(buf.subarray(off, off + n), 5);
    if (dc.readyState !== 'open') return;
    if (dc.bufferedAmount > 4 << 20) await new Promise((r) => dc.addEventListener('bufferedamountlow', r, { once: true }));
    if (cancelled && cancelled.delete(req.rid)) return;
    dc.send(msg);
    off += n;
  } while (off < buf.length);
}

// ---------- auto quality for live streams ----------
// The TV reports its decoded fps / dropped frames / buffer every second. If it falls behind
// what we send for 3 seconds, drop one step (1080p -> 720p -> 540p -> 360p) without restarting.
// After 45 good seconds, try one step up again (never above the chosen quality).
function onRx(d) {
  const a = state.adapt;
  if (state.kind !== 'file' && state.kind !== 'screen') return;
  const dropped = a.prevDropped === null ? 0 : Math.max(0, d.dropped - a.prevDropped);
  a.prevDropped = d.dropped;
  a.tv = d;
  const behind = state.sentFps > 5 && d.fps < state.sentFps * 0.75;
  // The first ~6 s the TV stretches audio on purpose to fill its 400 ms safety buffer: not a glitch.
  const settled = Date.now() - (state.streamStart || 0) > 6000;
  if (!settled) d.audioGlitch = null;
  const bad = behind || dropped > 3 || (d.bufferMs || 0) > 1500 || (settled && (d.audioGlitch || 0) > 5);
  if (bad) { a.bad++; a.good = 0; } else { a.good++; a.bad = 0; }
  const now = Date.now();
  if (a.bad >= 3 && now - a.changed > 5000 && a.level < LEVELS.length - 1) {
    a.level++;
    a.bad = 0;
    a.changed = now;
    a.note = `TV was struggling, lowered to ${LEVELS[a.level].h}p`;
    applyEncoding();
  } else if (a.good >= 45 && a.level > a.start && now - a.changed > 45000) {
    a.level--;
    a.good = 0;
    a.changed = now;
    a.note = `TV keeping up, raised to ${LEVELS[a.level].h}p`;
    applyEncoding();
  }
}

// ---------- screen mode ----------
$('#shareScreenBtn').addEventListener('click', async () => {
  const q = QUALITY[$('#quality').value];
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: { width: { ideal: q.width }, height: { ideal: q.height }, frameRate: { ideal: q.fps, max: q.fps } },
      // suppressLocalAudioPlayback: when you share a TAB, its sound plays only on the TV
      // (no echo from the laptop). For "Entire screen" Windows still plays it locally.
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, sampleRate: 48000, channelCount: 2, suppressLocalAudioPlayback: true },
      systemAudio: 'include',
      selfBrowserSurface: 'exclude',
      surfaceSwitching: 'include',
    });
  } catch (e) {
    if (e.name !== 'NotAllowedError') $('#pairErr').textContent = 'Screen share failed: ' + e.message;
    return;
  }
  const vt = stream.getVideoTracks()[0];
  vt.addEventListener('ended', () => { if (state.kind === 'screen') stop(); });
  if (!stream.getAudioTracks().length) $('#pairErr').textContent = 'Sharing without sound. To get sound, share again and tick "Share system audio".';
  else $('#pairErr').textContent = '';
  await startSending(stream, 'screen');
});

// ---------- direct play ----------
async function loadFiles() {
  const r = await fetch(`${API}/api/files?id=${encodeURIComponent(state.id)}`).catch(() => null);
  if (!r || !r.ok) return;
  const { dir, files } = await r.json();
  state.files = files;
  $('#directNone').classList.toggle('hidden', !!dir);
  const list = $('#fileList');
  list.innerHTML = '';
  if (dir && !files.length) list.innerHTML = `<p class="note">No video files in ${escapeHtml(dir)}</p>`;
  for (const f of files) {
    const b = document.createElement('button');
    b.innerHTML = `<span>${escapeHtml(f.name)}${f.subtitles ? ' · CC' : ''}</span><span>${fmtSize(f.size)}</span>`;
    b.disabled = !state.paired && !castTarget();
    b.addEventListener('click', () => (castTarget() ? castPlay(f) : playDirect(f)));
    list.appendChild(b);
  }
}

async function playDirect(f) {
  if (!state.paired) return;
  if (state.kind && state.kind !== 'direct') await stop();
  state.kind = 'direct';
  state.direct.name = f.name;
  state.direct.subs = true;
  $('#nowPlaying').textContent = f.name;
  $('#directErr').textContent = '';
  $('#remote').classList.remove('hidden');
  await signal({ kind: 'direct', name: f.name, subtitles: f.subtitles || null });
  setStatus();
  refreshButtons();
}
function onDirectStatus(s) {
  if (state.kind !== 'direct' && state.kind !== 'tvfile' && state.kind !== 'cast') return;
  if (state.kind === 'tvfile' && (s.errorCode === 3 || s.errorCode === 4 || s.errorCode === 'nosw') && !state.direct.fellBack) {
    // TV can't open this format natively: fall back to live streaming at 720p.
    state.direct.fellBack = true;
    $('#quality').value = 'saver';
    state.direct.fallbackMsg = (s.error || 'The TV cannot play this file.').replace(/ Switching to streaming\.$/, '');
    $('#pairErr').textContent = state.direct.fallbackMsg + ' Streaming at 720p instead.';
    stop().then(() => streamFile());
    return;
  }
  state.direct.duration = s.d;
  state.direct.t = s.t;
  if (s.w) {
    $('#stats').textContent = `TV playing the original file: ${s.w}x${s.h}`
      + (s.ahead != null ? ` · ${s.ahead}s buffered ahead` : '')
      + (s.rate != null ? ` · ${s.rate} MB/s from laptop` : '')
      + (s.dropped != null ? ` · dropped ${s.dropped} of ${s.frames} frames` : '');
  }
  $('#nowPlaying').textContent = (s.paused ? '⏸ ' : '▶ ') + (s.name || state.direct.name || '') + (s.waiting && !s.paused ? '  (buffering…)' : '');
  $('#tCur').textContent = fmtTime(s.t);
  $('#tDur').textContent = fmtTime(s.d);
  const seek = $('#seek');
  seek.max = Math.floor(s.d || 0);
  if (!state.direct.dragging) seek.value = Math.floor(s.t || 0);
  $('#directErr').textContent = s.error || '';
}
const ctl = (action, value) => (state.kind === 'cast'
  ? castApi('/api/cast/control', { action, value }).catch((e) => { $('#directErr').textContent = e.message; })
  : signal({ kind: 'ctl', action, value }));

// ---------- Cast: the TV's built-in Chromecast plays the file (local version) ----------
const castTarget = () => { try { return JSON.parse($('#castTarget').value || 'null'); } catch { return null; } };
async function castApi(path, body) {
  const r = await fetch(API + path, {
    method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify({ id: state.id, ...body }) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `Cast request failed (${r.status})`);
  return data;
}
async function loadCastDevices(refresh) {
  $('#castScan').disabled = true;
  $('#castNote').dataset.orig = $('#castNote').dataset.orig || $('#castNote').innerHTML;
  if (refresh) $('#castNote').textContent = 'Looking for TVs with Chromecast built-in…';
  try {
    const { devices, status } = await castApi(`/api/cast/devices?id=${encodeURIComponent(state.id)}${refresh ? '&refresh=1' : ''}`);
    const sel = $('#castTarget');
    const keep = sel.value;
    sel.innerHTML = '<option value="">TV browser page (paired)</option>';
    for (const d of devices) {
      const o = document.createElement('option');
      o.value = JSON.stringify({ host: d.host, port: d.port, name: d.name });
      o.textContent = `📺 ${d.name}${d.model ? ` (${d.model})` : ''} · Chromecast built-in`;
      sel.appendChild(o);
    }
    if ([...sel.options].some((o) => o.value === keep)) sel.value = keep;
    else if (devices.length === 1 && !state.paired) sel.value = sel.options[1].value;
    $('#castNote').innerHTML = devices.length ? $('#castNote').dataset.orig
      : 'No Chromecast TV found. Same Wi-Fi? Windows may block discovery until you allow Node in the firewall. You can also type the TV\'s IP above (TV → Settings → Network → Status).';
    if (status && status.active) onCastStatus(status);
  } catch (e) {
    $('#castNote').textContent = e.message;
  }
  $('#castScan').disabled = false;
  refreshButtons();
}
$('#castScan').addEventListener('click', () => loadCastDevices(true));
$('#castTarget').addEventListener('change', refreshButtons);
$('#castAdd').addEventListener('click', async () => {
  const host = $('#castIp').value.trim();
  try {
    await castApi('/api/cast/add', { host });
    $('#castIp').value = '';
    await loadCastDevices(false);
    const sel = $('#castTarget');
    const o = [...sel.options].find((x) => x.value.includes(`"host":"${host}"`));
    if (o) sel.value = o.value;
    refreshButtons();
  } catch (e) { $('#castNote').textContent = e.message; }
});
async function castPlay(f) {
  const device = castTarget();
  if (!device) return;
  if (state.kind && state.kind !== 'cast') await stop();
  state.kind = 'cast';
  state.direct.name = f.name;
  state.direct.device = device.name;
  state.direct.subs = true;
  $('#nowPlaying').textContent = `Starting on ${device.name}… ${f.name}`;
  $('#directErr').textContent = '';
  $('#remote').classList.remove('hidden');
  $('#stats').textContent = `Casting to ${device.name}: the TV's own player is streaming the file from this laptop.`;
  setStatus();
  refreshButtons();
  try {
    await castApi('/api/cast/play', { device, name: f.name });
  } catch (e) {
    $('#directErr').textContent = e.message;
  }
}
function onCastStatus(s) {
  if (!s.active) {
    if (state.kind === 'cast') {
      const err = s.error;
      teardown(true);
      if (err) $('#pairErr').textContent = err;
    }
    return;
  }
  if (state.kind !== 'cast') { // e.g. the phone remote joins a cast started on the laptop
    if (state.kind) return;
    state.kind = 'cast';
    $('#remote').classList.remove('hidden');
  }
  state.direct.device = s.device;
  state.direct.name = s.name;
  onDirectStatus({ ...s, name: s.name });
  $('#stats').textContent = `Casting to ${s.device}: ${s.state.toLowerCase()} · the TV's own player is streaming the file from this laptop`;
  setStatus();
  refreshButtons();
}
$('#playPause').addEventListener('click', () => ctl('toggle'));
$$('[data-skip]').forEach((b) => b.addEventListener('click', () => ctl('skip', Number(b.dataset.skip))));
$('#subsBtn').addEventListener('click', () => { state.direct.subs = !state.direct.subs; ctl('subs', state.direct.subs); });
$('#seek').addEventListener('input', (e) => { state.direct.dragging = true; $('#tCur').textContent = fmtTime(Number(e.target.value)); });
$('#seek').addEventListener('change', (e) => { state.direct.dragging = false; ctl('seek', Number(e.target.value)); });

// ---------- stats ----------
function startStats() {
  clearInterval(state.statsTimer);
  state.last = null;
  state.statsTimer = setInterval(async () => {
    const pc = state.pc;
    if (!pc) return;
    const report = await pc.getStats();
    let out = null, remote = null, pair = null;
    const codecs = {};
    report.forEach((s) => {
      if (s.type === 'codec') codecs[s.id] = s.mimeType;
      if (s.type === 'outbound-rtp' && s.kind === 'video') out = s;
      if (s.type === 'remote-inbound-rtp' && s.kind === 'video') remote = s;
      if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') pair = s;
    });
    if (!out) { $('#stats').textContent = `Connecting… (${pc.connectionState})`; return; }
    let mbps = 0;
    if (state.last) mbps = ((out.bytesSent - state.last.bytes) * 8) / ((out.timestamp - state.last.ts) * 1000);
    state.last = { bytes: out.bytesSent, ts: out.timestamp };
    const parts = [
      `${(codecs[out.codecId] || '').replace('video/', '') || 'video'} ${out.frameWidth || '?'}x${out.frameHeight || '?'} @ ${Math.round(out.framesPerSecond || 0)}fps`,
      `${mbps.toFixed(1)} Mbps`,
    ];
    if (pair && pair.currentRoundTripTime !== undefined) parts.push(`rtt ${Math.round(pair.currentRoundTripTime * 1000)}ms`);
    if (remote && remote.fractionLost) parts.push(`loss ${(remote.fractionLost * 100).toFixed(1)}%`);
    if (out.qualityLimitationReason && out.qualityLimitationReason !== 'none') parts.push(`limited by ${out.qualityLimitationReason}`);
    state.sentFps = out.framesPerSecond || 0;
    const tv = state.adapt.tv;
    let line = parts.join('  ·  ');
    if (tv) line += `\nTV: ${tv.w}x${tv.h} @ ${Math.round(tv.fps)}fps · dropped ${tv.dropped}` + (tv.decodeMs != null ? ` · decode ${tv.decodeMs}ms` : '') + (tv.bufferMs != null ? ` · buffer ${tv.bufferMs}ms` : '')
      + (tv.audioGlitch != null ? ` · audio glitches ${tv.audioGlitch}%` : ' · audio settling…');
    const audioSender = state.pc.getSenders().find((x) => x.track && x.track.kind === 'audio');
    const ac = audioSender && audioSender.getParameters().codecs && audioSender.getParameters().codecs[0];
    if (ac) line += /red/i.test(ac.mimeType) ? ' · audio: Opus + RED (loss-proof)' : ` · audio: ${ac.mimeType.replace('audio/', '')}`;
    if (state.adapt.note) line += `\n${state.adapt.note}`;
    $('#stats').textContent = line;
  }, 1000);
}

// ---------- utils ----------
function fmtTime(s) {
  if (!isFinite(s) || s < 0) return '0:00';
  s = Math.floor(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return (h ? `${h}:${String(m).padStart(2, '0')}` : `${m}`) + ':' + String(x).padStart(2, '0');
}
function fmtSize(b) {
  if (b > 1e9) return (b / 1e9).toFixed(1) + ' GB';
  if (b > 1e6) return (b / 1e6).toFixed(0) + ' MB';
  return (b / 1e3).toFixed(0) + ' KB';
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

if (!window.isSecureContext) {
  $('[data-panel="screen"] .note').insertAdjacentHTML('beforeend',
    '<br><b>This page is not on localhost, so screen sharing is off here.</b> Use Direct play as a remote, or open localhost:8080/send on the laptop.');
}
setStatus();
refreshButtons();
link = createLink('sender', onMessage, onState);
