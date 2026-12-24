// TV receiver. Written in plain ES2017 (no ?. or ??, no modules) so older
// Android TV WebView browsers can run it.
(function () {
  'use strict';

  var API = String(window.SCREENCAST_API || '').replace(/\/+$/, '');
  var $ = function (id) { return document.getElementById(id); };
  var rtcVideo = $('rtc');
  var directVideo = $('direct');
  var idleBox = $('idle');

  var TRANSPORT = window.SCREENCAST_TRANSPORT === 'ws' ? 'ws' : 'sse';
  var id = loadId();
  var link = null;
  var iceServers = [];
  var askReq = null;
  var fileChannel = null;   // WebRTC data channel the laptop serves the movie file over
  var fileReqs = {};        // rid -> { parts, size, resolve }
  var fileRid = 0;
  var currentName = '';
  var currentKind = '';     // 'server' | 'file'
  var rxTimer = null;
  var rxLast = null;
  var fileBytes = 0, fileRateLast = { t: 0, bytes: 0 }, fileRate = 0; // MB/s from the laptop
  var pc = null;
  var pendingCandidates = [];
  var token = null;
  var paired = false;
  var mode = 'idle'; // idle | rtc | direct
  var bufferMs = 400;
  var statusTimer = null;
  var statsTimer = null;
  var lastBytes = 0, lastTs = 0;
  var toastTimer = null;

  function loadId() {
    var v = null;
    try { v = localStorage.getItem('screencast_tv_id'); } catch (e) {}
    if (!v || !/^[A-Za-z0-9_-]{8,64}$/.test(v)) {
      v = 'tv_' + randomToken();
      try { localStorage.setItem('screencast_tv_id', v); } catch (e) {}
    }
    return v;
  }

  function randomToken() {
    var out = '';
    if (window.crypto && crypto.getRandomValues) {
      var a = new Uint32Array(4);
      crypto.getRandomValues(a);
      for (var i = 0; i < a.length; i++) out += a[i].toString(36);
      return out;
    }
    return Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
  }

  function setMsg(t) { $('msg').textContent = t; }
  function toast(t, ms) {
    var el = $('toast');
    el.textContent = t;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.add('hidden'); }, ms || 2500);
  }

  // ---------- connection to the backend ----------
  // 'ws'  = Cloudflare Worker (WebSocket, hibernates when idle)
  // 'sse' = local Node server (Server-Sent Events + POST)
  function Link(role, onMessage, onState) {
    var ws = null, es = null, retry = 0, pingTimer = null, stopped = false;
    function open() {
      if (TRANSPORT === 'ws') {
        var base = API || location.origin;
        ws = new WebSocket(base.replace(/^http/, 'ws') + '/ws?role=' + role + '&id=' + encodeURIComponent(id));
        ws.onopen = function () {
          retry = 0;
          onState('open');
          clearInterval(pingTimer);
          pingTimer = setInterval(function () { if (ws && ws.readyState === 1) ws.send('ping'); }, 50000);
        };
        ws.onmessage = function (e) {
          if (e.data === 'pong') return;
          var m;
          try { m = JSON.parse(e.data); } catch (err) { return; }
          onMessage(m);
        };
        ws.onclose = function (e) {
          clearInterval(pingTimer);
          onState('closed');
          if (stopped || e.code === 4000) return; // 4000 = this TV opened in another tab
          setTimeout(open, Math.min(10000, 500 * Math.pow(2, retry++)));
        };
      } else {
        es = new EventSource(API + '/events?role=' + role + '&id=' + encodeURIComponent(id));
        es.onopen = function () { onState('open'); };
        es.onmessage = function (e) {
          var m;
          try { m = JSON.parse(e.data); } catch (err) { return; }
          onMessage(m);
        };
        es.onerror = function () { onState('closed'); };
      }
    }
    function send(msg) {
      if (TRANSPORT === 'ws') {
        if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
        return;
      }
      var routes = {
        signal: ['/api/signal', { id: id, data: msg.data }],
        approve: ['/api/approve', { id: id, reqId: msg.reqId, allow: msg.allow }],
        unpair: ['/api/unpair', { id: id }]
      };
      var r = routes[msg.type];
      if (!r) return;
      fetch(API + r[0], { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(r[1]) })
        .catch(function () {});
    }
    open();
    return { send: send };
  }
  // After connecting, progress / health / remote buttons travel over a direct data channel
  // ('ctl'), so the backend only handles the one-time handshake.
  var ctlChannel = null;
  function signal(data) {
    if (data && (data.kind === 'status' || data.kind === 'rx') && ctlChannel && ctlChannel.readyState === 'open') {
      ctlChannel.send(JSON.stringify(data));
      return;
    }
    if (link) link.send({ type: 'signal', data: data });
  }

  // ---------- views ----------
  function show(newMode) {
    mode = newMode;
    idleBox.classList.toggle('hidden', newMode !== 'idle');
    rtcVideo.classList.toggle('on', newMode === 'rtc');
    directVideo.classList.toggle('on', newMode === 'direct');
    if (newMode !== 'direct') {
      clearInterval(statusTimer);
      statusTimer = null;
      if (directVideo.getAttribute('src')) {
        directVideo.pause();
        directVideo.removeAttribute('src');
        while (directVideo.firstChild) directVideo.removeChild(directVideo.firstChild);
        directVideo.load();
      }
    }
    if (newMode !== 'rtc') {
      rtcVideo.srcObject = null;
    }
    if (newMode === 'idle') $('tap').classList.add('hidden');
  }

  function tryPlay(v) {
    v.muted = false;
    var p = v.play();
    if (p && p.catch) {
      p.catch(function () {
        // Browser blocked autoplay with sound. Start muted, ask for one OK press.
        v.muted = true;
        var q = v.play();
        if (q && q.catch) q.catch(function () {});
        $('tap').classList.remove('hidden');
      });
    }
  }
  function unmuteFromGesture() {
    var v = mode === 'direct' ? directVideo : rtcVideo;
    v.muted = false;
    var p = v.play();
    if (p && p.catch) p.catch(function () {});
    $('tap').classList.add('hidden');
  }

  // ---------- WebRTC ----------
  function closePc() {
    if (pc) { try { pc.close(); } catch (e) {} }
    pc = null;
    pendingCandidates = [];
    fileChannel = null;
    ctlChannel = null;
    for (var k in fileReqs) { if (fileReqs.hasOwnProperty(k)) fileReqs[k].resolve(null); }
    fileReqs = {};
    clearInterval(rxTimer);
    rxTimer = null;
    rxLast = null;
  }

  function newPc() {
    closePc();
    var conn = new RTCPeerConnection({ iceServers: iceServers });
    pc = conn;
    conn.onicecandidate = function (e) {
      if (e.candidate) signal({ candidate: e.candidate.toJSON ? e.candidate.toJSON() : e.candidate });
    };
    conn.ontrack = function (e) {
      var r = e.receiver;
      try {
        if ('jitterBufferTarget' in r) r.jitterBufferTarget = bufferMs;
        else r.playoutDelayHint = bufferMs / 1000;
      } catch (err) {}
      var stream = (e.streams && e.streams[0]) || null;
      if (!stream) {
        stream = rtcVideo.srcObject || new MediaStream();
        stream.addTrack(e.track);
      }
      if (rtcVideo.srcObject !== stream) rtcVideo.srcObject = stream;
      show('rtc');
      tryPlay(rtcVideo);
      startRxStats();
    };
    conn.ondatachannel = function (e) {
      if (e.channel.label === 'file') setupFileChannel(e.channel);
      if (e.channel.label === 'ctl') {
        var ch = e.channel;
        ctlChannel = ch;
        ch.onmessage = function (m) {
          var d;
          try { d = JSON.parse(m.data); } catch (err) { return; }
          handleSignal(d);
        };
        ch.onclose = function () { if (ctlChannel === ch) ctlChannel = null; };
      }
    };
    conn.onconnectionstatechange = function () {
      var s = conn.connectionState;
      if (conn !== pc) return;
      if (s === 'connected') toast('Connected');
      if (s === 'failed') { toast('Connection failed. Try sharing again.', 5000); show('idle'); setMsg('Paired. Connection failed, share again from the laptop.'); }
    };
    return conn;
  }

  // Ask for stereo, high-bitrate Opus so movie audio doesn't sound like a phone call.
  function tuneOpus(sdp) {
    var m = /a=rtpmap:(\d+) opus\/48000\/2/i.exec(sdp);
    if (!m) return sdp;
    var pt = m[1];
    var re = new RegExp('a=fmtp:' + pt + ' ([^\\r\\n]*)');
    var extra = 'stereo=1;sprop-stereo=1;maxaveragebitrate=256000';
    if (re.test(sdp)) {
      return sdp.replace(re, function (line, params) {
        if (params.indexOf('stereo=1') !== -1) return line;
        return 'a=fmtp:' + pt + ' ' + params + ';' + extra;
      });
    }
    return sdp.replace(m[0], m[0] + '\r\na=fmtp:' + pt + ' ' + extra);
  }

  function onOffer(desc) {
    var conn = newPc();
    return conn.setRemoteDescription(desc)
      .then(function () {
        var q = pendingCandidates; pendingCandidates = [];
        q.forEach(function (c) { conn.addIceCandidate(c).catch(function () {}); });
        return conn.createAnswer();
      })
      .then(function (ans) {
        return conn.setLocalDescription({ type: 'answer', sdp: tuneOpus(ans.sdp) });
      })
      .then(function () {
        signal({ sdp: { type: conn.localDescription.type, sdp: conn.localDescription.sdp } });
      })
      .catch(function (e) { toast('Could not start stream: ' + e.message, 6000); });
  }

  // ---------- playing a real file with the TV's own player ----------
  // 'server': Direct play from the local Node server (/media/...)
  // 'file'  : cloud "Play on TV": a service worker serves /stream/... with bytes pulled from
  //           the laptop over a WebRTC data channel. No re-encoding, hardware decoding.
  function playDirect(d) {
    closePc();
    startPlayer('server', d.name, API + '/media/' + encodeURIComponent(d.name) + '?t=' + token, d);
  }

  function playFile(d) {
    if (!swReady) {
      signal({ kind: 'status', name: d.name, t: 0, d: 0, paused: true, error: 'This TV browser cannot play files directly (no service worker). Streaming instead.', errorCode: 'nosw' });
      return;
    }
    var url = '/stream/' + encodeURIComponent(d.sid) + '?size=' + d.size + '&type=' + encodeURIComponent(d.mime || 'video/mp4');
    startPlayer('file', d.name, url, d);
  }

  function startPlayer(kind, name, src, d) {
    show('direct');
    currentKind = kind;
    currentName = name;
    while (directVideo.firstChild) directVideo.removeChild(directVideo.firstChild);
    directVideo.src = src;
    if (d.subtitles) {
      var tr = document.createElement('track');
      tr.kind = 'subtitles';
      tr.label = 'Subtitles';
      tr.srclang = 'en';
      tr.src = API + '/media/' + encodeURIComponent(d.subtitles) + '?t=' + token;
      tr.default = true;
      directVideo.appendChild(tr);
    }
    if (d.start) {
      directVideo.addEventListener('loadedmetadata', function once() {
        directVideo.removeEventListener('loadedmetadata', once);
        directVideo.currentTime = d.start;
      });
    }
    tryPlay(directVideo);
    toast(name, 4000);
    clearInterval(statusTimer);
    statusTimer = setInterval(sendStatus, 1000);
    sendStatus();
  }
  function sendStatus() {
    if (mode !== 'direct') return;
    var e = directVideo.error;
    var q = directVideo.getVideoPlaybackQuality ? directVideo.getVideoPlaybackQuality() : null;
    var now = Date.now();
    if (fileRateLast.t && now > fileRateLast.t) fileRate = (fileBytes - fileRateLast.bytes) / ((now - fileRateLast.t) * 1000);
    fileRateLast = { t: now, bytes: fileBytes };
    var ahead = 0, b = directVideo.buffered, ct = directVideo.currentTime;
    for (var i = 0; i < b.length; i++) if (b.start(i) <= ct + 0.5 && b.end(i) >= ct) ahead = b.end(i) - ct;
    signal({
      kind: 'status',
      name: currentName,
      t: directVideo.currentTime || 0,
      d: isFinite(directVideo.duration) ? directVideo.duration : 0,
      paused: directVideo.paused,
      waiting: directVideo.readyState < 3,
      w: directVideo.videoWidth, h: directVideo.videoHeight,
      dropped: q ? q.droppedVideoFrames : null,
      ahead: Math.round(ahead),
      rate: currentKind === 'file' ? Math.round(fileRate * 10) / 10 : null,
      frames: q ? q.totalVideoFrames : null,
      error: e ? describeError(e) : null,
      errorCode: e ? e.code : null
    });
  }
  function describeError(e) {
    var alt = currentKind === 'file' ? 'Switching to streaming.' : 'Use "Video file" on the laptop instead.';
    if (e.code === 4) return 'The TV cannot play this file format. ' + alt;
    if (e.code === 3) return 'The TV failed to decode this video. ' + alt;
    if (e.code === 2) return 'Lost the connection to the laptop while loading the file.';
    return 'Playback error (' + e.code + ')';
  }

  // ---------- data channel: fetch byte ranges of the movie from the laptop ----------
  function setupFileChannel(ch) {
    fileChannel = ch;
    ch.binaryType = 'arraybuffer';
    ch.onmessage = function (e) {
      if (typeof e.data === 'string') return;
      var view = new DataView(e.data);
      var rid = view.getUint32(0);
      var last = view.getUint8(4) === 1;
      var req = fileReqs[rid];
      if (!req) return;
      if (e.data.byteLength > 5) { req.parts.push(new Uint8Array(e.data, 5)); req.size += e.data.byteLength - 5; fileBytes += e.data.byteLength - 5; }
      if (last) {
        delete fileReqs[rid];
        var out = new Uint8Array(req.size), off = 0;
        for (var i = 0; i < req.parts.length; i++) { out.set(req.parts[i], off); off += req.parts[i].length; }
        req.resolve(out.buffer);
      }
    };
    ch.onclose = function () { if (fileChannel === ch) fileChannel = null; };
  }
  function getRange(start, len, onRid) {
    return new Promise(function (resolve) {
      if (!fileChannel || fileChannel.readyState !== 'open') { resolve(null); return; }
      var rid = ++fileRid;
      fileReqs[rid] = { parts: [], size: 0, resolve: resolve };
      if (onRid) onRid(rid);
      fileChannel.send(JSON.stringify({ t: 'get', rid: rid, start: start, len: len }));
    });
  }
  function cancelRange(rid) {
    var req = fileReqs[rid];
    if (!req) return;
    delete fileReqs[rid];
    req.resolve(null);
    if (fileChannel && fileChannel.readyState === 'open') fileChannel.send(JSON.stringify({ t: 'cancel', rid: rid }));
  }

  var swReady = false;
  function setupServiceWorker() {
    if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).then(function () {
      return navigator.serviceWorker.ready;
    }).then(function () {
      if (navigator.serviceWorker.controller) { swReady = true; return; }
      navigator.serviceWorker.addEventListener('controllerchange', function () { swReady = true; });
    }).catch(function () {});
    navigator.serviceWorker.addEventListener('message', function (e) {
      var m = e.data;
      if (!m || m.t !== 'get' || !e.ports || !e.ports[0]) return;
      var port = e.ports[0];
      var rid = 0, cancelled = false;
      port.onmessage = function (ev) { if (ev.data === 'cancel') { cancelled = true; if (rid) cancelRange(rid); } };
      getRange(m.start, m.len, function (r) { rid = r; if (cancelled) cancelRange(r); }).then(function (buf) {
        if (buf) port.postMessage({ buf: buf }, [buf]);
        else port.postMessage({ buf: null });
      });
    });
  }

  // ---------- live-stream health, reported to the laptop every second ----------
  function startRxStats() {
    if (rxTimer) return;
    rxTimer = setInterval(function () {
      if (!pc || mode !== 'rtc') return;
      pc.getStats().then(function (report) {
        var v = null, a = null, codecs = {};
        report.forEach(function (s) {
          if (s.type === 'codec') codecs[s.id] = s.mimeType;
          if (s.type === 'inbound-rtp' && (s.kind || s.mediaType) === 'video') v = s;
          if (s.type === 'inbound-rtp' && (s.kind || s.mediaType) === 'audio') a = s;
        });
        if (!v) return;
        var out = {
          kind: 'rx', fps: v.framesPerSecond || 0, w: v.frameWidth || 0, h: v.frameHeight || 0,
          dropped: v.framesDropped || 0, decoded: v.framesDecoded || 0, lost: v.packetsLost || 0,
          decodeMs: v.framesDecoded ? Math.round(1000 * (v.totalDecodeTime || 0) / v.framesDecoded) : null,
          bufferMs: v.jitterBufferEmittedCount ? Math.round(1000 * v.jitterBufferDelay / v.jitterBufferEmittedCount) : null
        };
        if (rxLast && v.timestamp > rxLast.ts) out.mbps = ((v.bytesReceived - rxLast.bytes) * 8) / ((v.timestamp - rxLast.ts) * 1000);
        // Audio health: share of the last second that was patched over (lost packets) or
        // stretched/squeezed (TV falling behind). This is what you hear as crackles/robot voice.
        if (a && a.totalSamplesReceived) {
          out.audioCodec = codecs[a.codecId] || '';
          if (rxLast && rxLast.aSamples !== undefined && a.totalSamplesReceived > rxLast.aSamples) {
            var ds = a.totalSamplesReceived - rxLast.aSamples;
            var bad = (a.concealedSamples - rxLast.aConcealed) + (a.insertedSamplesForDeceleration || 0) - (rxLast.aInserted || 0) +
              (a.removedSamplesForAcceleration || 0) - (rxLast.aRemoved || 0);
            out.audioGlitch = Math.max(0, Math.round(1000 * bad / ds) / 10); // percent
          }
        }
        rxLast = {
          ts: v.timestamp, bytes: v.bytesReceived,
          aSamples: a ? a.totalSamplesReceived : undefined, aConcealed: a ? a.concealedSamples : 0,
          aInserted: a ? (a.insertedSamplesForDeceleration || 0) : 0, aRemoved: a ? (a.removedSamplesForAcceleration || 0) : 0
        };
        signal(out);
      });
    }, 1000);
  }

  function control(c) {
    var v = directVideo;
    if (mode !== 'direct') return;
    if (c.action === 'toggle') { if (v.paused) v.play(); else v.pause(); }
    else if (c.action === 'play') v.play();
    else if (c.action === 'pause') v.pause();
    else if (c.action === 'seek') v.currentTime = Math.max(0, Number(c.value) || 0);
    else if (c.action === 'skip') v.currentTime = Math.max(0, v.currentTime + (Number(c.value) || 0));
    else if (c.action === 'volume') v.volume = Math.min(1, Math.max(0, Number(c.value)));
    else if (c.action === 'subs') {
      for (var i = 0; i < v.textTracks.length; i++) v.textTracks[i].mode = c.value ? 'showing' : 'hidden';
    }
    sendStatus();
  }

  // ---------- signaling ----------
  function handleSignal(d) {
    if (!d) return;
    if (d.kind === 'hint') { bufferMs = Math.max(0, Math.min(2000, Number(d.bufferMs) || 0)); return; }
    if (d.kind === 'stop') { closePc(); show('idle'); setMsg('Paired. Waiting for the laptop to share…'); return; }
    if (d.kind === 'direct') { playDirect(d); return; }
    if (d.kind === 'file-play') { playFile(d); return; }
    if (d.kind === 'ctl') { control(d); return; }
    if (d.sdp && d.sdp.type === 'offer') { onOffer(d.sdp); return; }
    if (d.candidate) {
      if (pc && pc.remoteDescription) pc.addIceCandidate(d.candidate).catch(function () {});
      else pendingCandidates.push(d.candidate);
    }
  }

  function onMessage(msg) {
    if (msg.type === 'hello') {
      $('code').textContent = msg.code;
      if (msg.iceServers) iceServers = msg.iceServers;
      if (msg.mode === 'cloud') {
        $('laptopUrl').textContent = location.host;
        $('phoneUrl').textContent = location.host;
      } else if (msg.urls && msg.urls.length) {
        $('phoneUrl').textContent = msg.urls[0].replace('http://', '') + '/send';
        $('laptopUrl').textContent = 'localhost:' + msg.urls[0].split(':').pop() + '/send';
      }
      if (!paired) setMsg('Waiting for a laptop or phone…');
    } else if (msg.type === 'paired') {
      paired = true;
      token = msg.token;
      hideAsk();
      if (mode === 'idle') setMsg('Paired. Waiting for the laptop to share…');
      toast('Paired');
    } else if (msg.type === 'unpaired') {
      paired = false;
      closePc();
      show('idle');
      setMsg('Waiting for a laptop or phone…');
    } else if (msg.type === 'peer-offline') {
      if (mode === 'rtc') toast('Laptop disconnected, waiting…', 4000);
      if (mode === 'idle' && paired) setMsg('Paired device went offline. Waiting…');
    } else if (msg.type === 'pair-request') {
      showAsk(msg.reqId, msg.label);
    } else if (msg.type === 'signal') {
      handleSignal(msg.data);
    }
  }
  function onState(s) {
    if (s === 'closed' && mode === 'idle') setMsg('Reconnecting…');
  }

  // ---------- "Allow this device?" ----------
  function showAsk(reqId, label) {
    askReq = reqId;
    $('askWho').textContent = label || 'A device';
    $('ask').classList.remove('hidden');
    $('askYes').focus();
  }
  function hideAsk() {
    askReq = null;
    $('ask').classList.add('hidden');
  }
  function answerAsk(allow) {
    if (!askReq) return;
    if (link) link.send({ type: 'approve', reqId: askReq, allow: allow });
    hideAsk();
    toast(allow ? 'Allowed' : 'Declined');
  }
  $('askYes').addEventListener('click', function () { answerAsk(true); });
  $('askNo').addEventListener('click', function () { answerAsk(false); });

  // ---------- stats (press Up / Info) ----------
  function toggleStats() {
    var el = $('stats');
    var on = el.classList.toggle('hidden') === false;
    clearInterval(statsTimer);
    if (on) { updateStats(); statsTimer = setInterval(updateStats, 1000); }
  }
  function updateStats() {
    var el = $('stats');
    if (mode === 'direct') {
      var v = directVideo;
      el.textContent = 'Direct play\n' + v.videoWidth + 'x' + v.videoHeight +
        '\n' + fmt(v.currentTime) + ' / ' + fmt(v.duration);
      return;
    }
    if (!pc) { el.textContent = 'No stream'; return; }
    pc.getStats().then(function (report) {
      var codecs = {}, inV = null, inA = null, pair = null;
      report.forEach(function (s) {
        if (s.type === 'codec') codecs[s.id] = s.mimeType;
        if (s.type === 'inbound-rtp' && (s.kind || s.mediaType) === 'video') inV = s;
        if (s.type === 'inbound-rtp' && (s.kind || s.mediaType) === 'audio') inA = s;
        if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') pair = s;
      });
      var lines = [];
      if (inV) {
        var mbps = 0;
        if (lastTs) mbps = ((inV.bytesReceived - lastBytes) * 8) / ((inV.timestamp - lastTs) * 1000);
        lastBytes = inV.bytesReceived; lastTs = inV.timestamp;
        lines.push((codecs[inV.codecId] || 'video') + '  ' + (inV.frameWidth || '?') + 'x' + (inV.frameHeight || '?') +
          ' @ ' + Math.round(inV.framesPerSecond || 0) + 'fps');
        lines.push(mbps.toFixed(1) + ' Mbps   lost ' + (inV.packetsLost || 0) + '   dropped ' + (inV.framesDropped || 0));
        if (inV.jitterBufferEmittedCount) lines.push('buffer ' + Math.round(1000 * inV.jitterBufferDelay / inV.jitterBufferEmittedCount) + ' ms');
      }
      if (inA) lines.push((codecs[inA.codecId] || 'audio'));
      if (pair && pair.currentRoundTripTime !== undefined) lines.push('rtt ' + Math.round(pair.currentRoundTripTime * 1000) + ' ms');
      el.textContent = lines.join('\n') || 'Waiting for frames…';
    });
  }
  function fmt(s) {
    if (!isFinite(s)) return '--:--';
    s = Math.floor(s);
    var h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
    return (h ? h + ':' + (m < 10 ? '0' : '') : '') + m + ':' + (x < 10 ? '0' : '') + x;
  }

  // ---------- full screen (hides the TV browser's own toolbars) ----------
  function goFullscreen() {
    var el = document.documentElement;
    if (document.fullscreenElement || document.webkitFullscreenElement) return;
    var fn = el.requestFullscreen || el.webkitRequestFullscreen;
    if (!fn) return;
    try {
      var p = fn.call(el);
      if (p && p.catch) p.catch(function () {});
    } catch (e) {}
  }

  // ---------- remote control keys ----------
  document.addEventListener('keydown', function (e) {
    var k = e.key, c = e.keyCode;
    var ok = k === 'Enter' || c === 13 || c === 23;
    if (ok) goFullscreen();
    if (askReq) {
      if (k === 'ArrowLeft' || k === 'ArrowRight' || c === 37 || c === 39) {
        (document.activeElement === $('askYes') ? $('askNo') : $('askYes')).focus();
      } else if (ok) {
        answerAsk(document.activeElement !== $('askNo'));
      } else if (k === 'Escape' || k === 'Backspace' || k === 'GoBack' || c === 27 || c === 8) {
        answerAsk(false);
      }
      e.preventDefault();
      return;
    }
    if (!$('tap').classList.contains('hidden') && (ok || k === ' ')) { unmuteFromGesture(); e.preventDefault(); return; }
    if (k === 'ArrowUp' || k === 'Info' || c === 38 || c === 165) { toggleStats(); e.preventDefault(); return; }
    if (mode === 'direct') {
      if (ok || k === ' ' || k === 'MediaPlayPause' || c === 85 || c === 179) { control({ action: 'toggle' }); toast(directVideo.paused ? 'Paused' : 'Playing'); e.preventDefault(); }
      else if (k === 'ArrowLeft' || c === 37 || k === 'MediaRewind' || c === 89) { control({ action: 'skip', value: -10 }); toast('-10s'); e.preventDefault(); }
      else if (k === 'ArrowRight' || c === 39 || k === 'MediaFastForward' || c === 90) { control({ action: 'skip', value: 10 }); toast('+10s'); e.preventDefault(); }
    }
  });
  document.addEventListener('click', function () {
    goFullscreen();
    if (!$('tap').classList.contains('hidden')) unmuteFromGesture();
  });
  directVideo.addEventListener('ended', sendStatus);
  directVideo.addEventListener('error', sendStatus);

  setupServiceWorker();
  link = Link('tv', onMessage, onState);
})();
