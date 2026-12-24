"""A fake Chromecast (Google Cast receiver) for tests.

Speaks CASTV2 over TLS like a real TV: CONNECT, PING/PONG, LAUNCH the Default Media Receiver,
LOAD/PLAY/PAUSE/SEEK/EDIT_TRACKS_INFO/GET_STATUS/STOP. Like a real TV it actually fetches the
media URL (with a Range request) and the subtitle track, so tests prove those URLs work.
"""
import json
import os
import socket
import ssl
import struct
import subprocess
import tempfile
import threading
import time
import urllib.request

NO_PROXY = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _varint(n):
    out = bytearray()
    while n > 127:
        out.append((n & 127) | 128)
        n >>= 7
    out.append(n)
    return bytes(out)


def _read_varint(b, i):
    v = shift = 0
    while True:
        c = b[i]
        i += 1
        v |= (c & 127) << shift
        shift += 7
        if not c & 128:
            return v, i


def encode(source, dest, ns, data):
    def s(num, val):
        raw = val.encode()
        return _varint((num << 3) | 2) + _varint(len(raw)) + raw
    body = _varint(8) + _varint(0) + s(2, source) + s(3, dest) + s(4, ns) + _varint(40) + _varint(0) + s(6, json.dumps(data))
    return struct.pack(">I", len(body)) + body


def decode(body):
    f, i = {}, 0
    while i < len(body):
        key, i = _read_varint(body, i)
        num, wire = key >> 3, key & 7
        if wire == 0:
            f[num], i = _read_varint(body, i)
        else:
            n, i = _read_varint(body, i)
            f[num] = body[i:i + n]
            i += n
    return f.get(2, b"").decode(), f.get(3, b"").decode(), f.get(4, b"").decode(), json.loads(f.get(6, b"null") or b"null")


class FakeCast:
    def __init__(self, duration=40.0, reject_types=()):
        self.duration = duration
        self.reject_types = set(reject_types)
        self.log = []          # (namespace, type, data) received
        self.fetches = []      # what the "TV" downloaded: dicts with url/status/headers/first bytes
        self.media = None
        self.state = "IDLE"
        self.pos = 0.0
        self.since = None
        self.tracks = []
        self.app = False
        d = tempfile.mkdtemp()
        self.cert, self.key = os.path.join(d, "c.pem"), os.path.join(d, "k.pem")
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=fake-cast",
                        "-keyout", self.key, "-out", self.cert], check=True, capture_output=True)
        self.sock = socket.socket()
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(4)
        self.port = self.sock.getsockname()[1]
        threading.Thread(target=self._accept, daemon=True).start()

    # ---- helpers ----
    def now(self):
        if self.state == "PLAYING" and self.since is not None:
            return min(self.duration, self.pos + time.time() - self.since)
        return self.pos

    def types(self, ns=None):
        return [t for (n, t, _) in self.log if ns is None or n.endswith(ns)]

    def status(self, request_id=0):
        st = {"mediaSessionId": 1, "playerState": self.state, "currentTime": self.now(), "activeTrackIds": self.tracks}
        if self.media:
            st["media"] = {"contentId": self.media["contentId"], "duration": self.duration}
        return {"type": "MEDIA_STATUS", "requestId": request_id, "status": [st]}

    def _fetch(self, url, rng=None):
        try:
            req = urllib.request.Request(url, headers={"Range": rng} if rng else {})
            with NO_PROXY.open(req, timeout=10) as r:
                self.fetches.append({"url": url, "status": r.status, "headers": dict(r.headers), "head": r.read(64)})
        except Exception as e:  # noqa: BLE001
            self.fetches.append({"url": url, "status": getattr(e, "code", 0), "headers": {}, "head": b""})

    # ---- server ----
    def _accept(self):
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(self.cert, self.key)
        while True:
            try:
                conn, _ = self.sock.accept()
                threading.Thread(target=self._serve, args=(ctx.wrap_socket(conn, server_side=True),), daemon=True).start()
            except Exception:  # noqa: BLE001
                return

    def _serve(self, c):
        buf = b""
        try:
            while True:
                chunk = c.recv(65536)
                if not chunk:
                    return
                buf += chunk
                while len(buf) >= 4:
                    n = struct.unpack(">I", buf[:4])[0]
                    if len(buf) < 4 + n:
                        break
                    src, dst, ns, data = decode(buf[4:4 + n])
                    buf = buf[4 + n:]
                    for reply in self._handle(src, dst, ns, data or {}):
                        c.sendall(reply)
        except Exception:  # noqa: BLE001
            return

    def _handle(self, src, dst, ns, d):
        t, rid = d.get("type"), d.get("requestId", 0)
        self.log.append((ns, t, d))
        out = lambda ns_, data: encode(dst or "receiver-0", src, ns_, data)  # noqa: E731
        if ns.endswith("heartbeat") and t == "PING":
            return [out(ns, {"type": "PONG"})]
        if ns.endswith("receiver"):
            if t == "LAUNCH":
                self.app = True
                return [out(ns, {"type": "RECEIVER_STATUS", "requestId": rid, "status": {
                    "applications": [{"appId": d["appId"], "transportId": "web-1", "sessionId": "sess-1", "displayName": "Default Media Receiver"}],
                    "volume": {"level": 0.5}}})]
            if t == "STOP":
                self.app, self.state = False, "IDLE"
                return [out(ns, {"type": "RECEIVER_STATUS", "requestId": rid, "status": {"applications": []}})]
            if t == "SET_VOLUME":
                return [out(ns, {"type": "RECEIVER_STATUS", "requestId": rid, "status": {"volume": d.get("volume")}})]
        if ns.endswith("media"):
            if t == "LOAD":
                m = d["media"]
                if m.get("contentType") in self.reject_types:
                    return [out(ns, {"type": "LOAD_FAILED", "requestId": rid})]
                self.media = m
                self._fetch(m["contentId"], "bytes=0-1023")
                for tr in m.get("tracks", []):
                    self._fetch(tr["trackContentId"])
                self.tracks = d.get("activeTrackIds", [])
                self.pos, self.since, self.state = float(d.get("currentTime", 0)), time.time(), "PLAYING"
                return [out(ns, self.status(rid))]
            if t == "PAUSE":
                self.pos, self.state = self.now(), "PAUSED"
            elif t == "PLAY":
                self.since, self.state = time.time(), "PLAYING"
            elif t == "SEEK":
                self.pos, self.since = float(d.get("currentTime", 0)), time.time()
            elif t == "EDIT_TRACKS_INFO":
                self.tracks = d.get("activeTrackIds", [])
            elif t == "STOP":
                self.state, self.media = "IDLE", None
            return [out(ns, self.status(rid))]
        return []
