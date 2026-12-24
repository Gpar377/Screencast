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

async function post(path, body) {
  const r = await fetch(API + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  let data = {};
  try { data = await r.json(); } catch {}
  return { ok: r.ok, status: r.status, data };
}
const signal = (data) => post('/api/signal', { id: state.id, data });

// ---------- status ----------
function setStatus() {
  const el = $('#status');
  el.className = 'pill';
  if (!state.paired) { el.textContent = 'Not paired'; return; }
  if (!state.tvOnline) { el.textContent = 'TV offline'; el.classList.add('bad'); return; }
  const live = state.kind && state.kind !== 'direct' && state.pc && state.pc.connectionState === 'connected';
  el.textContent = live ? `Live on TV · ${state.kind}` : state.kind === 'direct' ? 'Direct play on TV' : 'Paired with TV';
  el.classList.add('good');
}
function refreshButtons() {
  $('#sendFileBtn').disabled = !state.paired || !$('#fileVideo').src;
  $('#shareScreenBtn').disabled = !state.paired || !navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia;
  $('#stopBtn').disabled = !state.kind;
  $('#unpairBtn').classList.toggle('hidden', !state.paired);
  $$('#fileList button').forEach((b) => (b.disabled = !state.paired));
}

// ---------- signaling ----------
function connect() {
  const es = new EventSource(`${API}/events?role=sender&id=${encodeURIComponent(state.id)}`);
  es.onmessage = (e) => {
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }
    if (msg.type === 'hello') {
      $('#directNone').classList.toggle('hidden', !!msg.hasDir);
      if (msg.hasDir) loadFiles();
    } else if (msg.type === 'paired') {
      const wasLive = state.stream && state.kind !== 'direct';
      state.paired = true;
      state.tvOnline = true;
      state.token = msg.token;
      $('#pairErr').textContent = '';
      loadFiles();
      // TV reloaded or reconnected while we were streaming: renegotiate automatically.
      if (wasLive) negotiate(state.stream, state.kind);
    } else if (msg.type === 'unpaired') {
      state.paired = false;
      teardown(false);
    } else if (msg.type === 'peer-offline') {
      state.tvOnline = false;
    } else if (msg.type === 'signal') {
      onSignal(msg.data);
    }
    setStatus();
    refreshButtons();
  };
  es.onerror = () => { $('#status').textContent = 'Server unreachable…'; $('#status').className = 'pill bad'; };
}

async function onSignal(d) {
  if (!d) return;
  if (d.kind === 'status') return onDirectStatus(d);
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
  e.target.value = e.target.value.replace(/\D/g, '').slice(0, 4);
  if (e.target.value.length === 4) $('#pairForm').requestSubmit();
});
$('#pairForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const code = $('#codeInput').value.trim();
  if (code.length !== 4) { $('#pairErr').textContent = 'Enter the 4-digit code shown on the TV.'; return; }
  const r = await post('/api/pair', { id: state.id, code });
  if (!r.ok) { $('#pairErr').textContent = r.data.error || 'Pairing failed.'; return; }
  $('#codeInput').value = '';
});
$('#unpairBtn').addEventListener('click', async () => {
  await stop();
  await post('/api/unpair', { id: state.id });
  state.paired = false;
  setStatus();
  refreshButtons();
});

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

async function negotiate(stream, kind) {
  if (state.pc) { state.pc.close(); state.pc = null; }
  state.pendingCandidates = [];
  const movie = $('#latency').value === 'movie';
  await signal({ kind: 'hint', bufferMs: movie ? 400 : 0 });

  const pc = new RTCPeerConnection({ iceServers: [] });
  state.pc = pc;
  for (const track of stream.getTracks()) {
    if (track.kind === 'video') track.contentHint = kind === 'file' || movie ? 'motion' : 'detail';
    if (track.kind === 'audio') track.contentHint = 'music';
    const t = pc.addTransceiver(track, { direction: 'sendonly', streams: [stream] });
    if (track.kind === 'video') preferCodec(t, $('#codec').value);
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
      p.encodings[0].maxBitrate = q.bitrate;
      p.encodings[0].maxFramerate = q.fps;
      const s = sender.track.getSettings();
      const scale = s.height && s.height > q.height ? s.height / q.height : 1;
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
  if (state.kind && notify) await signal({ kind: 'stop' }).catch(() => {});
  teardown(true);
}
function teardown(keepPaired) {
  if (state.pc) { state.pc.close(); state.pc = null; }
  if (state.stream && state.kind === 'screen') state.stream.getTracks().forEach((t) => t.stop());
  state.stream = null;
  state.kind = null;
  state.direct.name = null;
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
  if (state.kind === 'file') await stop();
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

$('#sendFileBtn').addEventListener('click', async () => {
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
    $('#pairErr').textContent = 'Could not send file: ' + e.message;
  }
});

// ---------- screen mode ----------
$('#shareScreenBtn').addEventListener('click', async () => {
  const q = QUALITY[$('#quality').value];
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: { width: { ideal: q.width }, height: { ideal: q.height }, frameRate: { ideal: q.fps, max: q.fps } },
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, sampleRate: 48000, channelCount: 2 },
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
    b.disabled = !state.paired;
    b.addEventListener('click', () => playDirect(f));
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
  if (state.kind !== 'direct') return;
  state.direct.duration = s.d;
  $('#nowPlaying').textContent = (s.paused ? '⏸ ' : '▶ ') + (s.name || state.direct.name || '') + (s.waiting && !s.paused ? '  (buffering…)' : '');
  $('#tCur').textContent = fmtTime(s.t);
  $('#tDur').textContent = fmtTime(s.d);
  const seek = $('#seek');
  seek.max = Math.floor(s.d || 0);
  if (!state.direct.dragging) seek.value = Math.floor(s.t || 0);
  $('#directErr').textContent = s.error || '';
}
const ctl = (action, value) => signal({ kind: 'ctl', action, value });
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
    $('#stats').textContent = parts.join('  ·  ');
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
connect();
