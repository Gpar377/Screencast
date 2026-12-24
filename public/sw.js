// Service worker on the TV page: a tiny "HTTP server" for the TV's own video player.
//
// The TV's <video src="/stream/..."> makes normal byte-range requests (play, seek, skip).
// Service workers can't use WebRTC, so for every chunk we ask the TV page, which pulls the
// bytes from the laptop's browser over a WebRTC data channel. The original file is never
// re-encoded: the TV decodes it with its hardware player, exactly like a local file.
// Plain ES2017, same as tv.js.
'use strict';

var CHUNK = 1024 * 1024;
var WINDOW = 6;            // chunks requested ahead in parallel, so the pipe never sits idle
var CHUNK_TIMEOUT_MS = 30000;

self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (e) { e.waitUntil(self.clients.claim()); });

self.addEventListener('fetch', function (e) {
  var url = new URL(e.request.url);
  if (url.origin !== self.location.origin || url.pathname.indexOf('/stream/') !== 0) return;
  e.respondWith(serve(e, url));
});

function findClient(e) {
  return self.clients.get(e.clientId).then(function (c) {
    if (c) return c;
    return self.clients.matchAll({ type: 'window' }).then(function (list) {
      for (var i = 0; i < list.length; i++) if (new URL(list[i].url).pathname.indexOf('/tv') === 0) return list[i];
      return list[0] || null;
    });
  });
}

// Returns { promise, cancel }. cancel() tells the laptop to stop sending this chunk, so after a
// seek the bytes for the NEW position aren't stuck behind leftovers from the old one.
function ask(client, sid, start, len) {
  var ch = new MessageChannel();
  var promise = new Promise(function (resolve) {
    var timer = setTimeout(function () { resolve(null); }, CHUNK_TIMEOUT_MS);
    ch.port1.onmessage = function (ev) {
      clearTimeout(timer);
      resolve(ev.data && ev.data.buf ? ev.data.buf : null);
    };
  });
  client.postMessage({ t: 'get', sid: sid, start: start, len: len }, [ch.port2]);
  return { promise: promise, cancel: function () { try { ch.port1.postMessage('cancel'); } catch (e) {} } };
}

function serve(e, url) {
  var sid = url.pathname.split('/')[2] || '';
  var size = parseInt(url.searchParams.get('size'), 10);
  var type = url.searchParams.get('type') || 'video/mp4';
  if (!sid || !(size > 0)) return Promise.resolve(new Response('bad stream url', { status: 400 }));

  var range = e.request.headers.get('range');
  var start = 0, end = size - 1;
  if (range) {
    var m = /^bytes=(\d*)-(\d*)/.exec(range);
    if (!m || (m[1] === '' && m[2] === '')) return Promise.resolve(rangeError(size));
    if (m[1] === '') { start = Math.max(0, size - parseInt(m[2], 10)); }
    else { start = parseInt(m[1], 10); if (m[2] !== '') end = Math.min(parseInt(m[2], 10), size - 1); }
    if (start >= size || start > end) return Promise.resolve(rangeError(size));
  }

  return findClient(e).then(function (client) {
    if (!client) return new Response('TV page not open', { status: 503 });
    // Pipelined: keep WINDOW chunk requests in flight and hand them to the player in order.
    // One-at-a-time requests wasted a full round trip per chunk and stalled on 1080p BluRays.
    var next = start;
    var inflight = [];
    function fill() {
      while (inflight.length < WINDOW && next <= end) {
        var len = Math.min(CHUNK, end - next + 1);
        inflight.push(ask(client, sid, next, len));
        next += len;
      }
    }
    var body = new ReadableStream({
      start: function () { fill(); },
      pull: function (ctrl) {
        if (!inflight.length) { ctrl.close(); return; }
        return inflight.shift().promise.then(function (buf) {
          if (!buf || !buf.byteLength) { ctrl.error(new Error('laptop did not send data')); return; }
          ctrl.enqueue(new Uint8Array(buf));
          fill();
          if (!inflight.length && next > end) ctrl.close();
        });
      },
      cancel: function () { // player seeked away: drop everything still queued for the old position
        for (var i = 0; i < inflight.length; i++) inflight[i].cancel();
        inflight = [];
        next = end + 1;
      }
    }, { highWaterMark: 2 });

    var headers = {
      'Content-Type': type,
      'Content-Length': String(end - start + 1),
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store'
    };
    if (range) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size;
    return new Response(body, { status: range ? 206 : 200, headers: headers });
  });
}

function rangeError(size) {
  return new Response('', { status: 416, headers: { 'Content-Range': 'bytes */' + size } });
}
