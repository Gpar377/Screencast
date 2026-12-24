"""End-to-end test: one headless Chrome plays the TV, another plays the laptop.

Needs: python3 -m pip install playwright && playwright install chrome   (or Google Chrome installed)
       ffmpeg on PATH
Run:   python3 test/e2e.py [lan-ip]
The TV page must be opened from a non-loopback address, so pass this machine's LAN IP.
"""
import json
import os
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request

from playwright.sync_api import sync_playwright

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from fake_cast import FakeCast  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MEDIA = os.path.join(ROOT, "test", "media")
OUT = os.path.join(ROOT, "test", "out")
PORT = 8099


def lan_ip():
    if len(sys.argv) > 1:
        return sys.argv[1]
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("10.255.255.255", 1))
        return s.getsockname()[0]
    finally:
        s.close()


def make_media():
    os.makedirs(MEDIA, exist_ok=True)
    mp4 = os.path.join(MEDIA, "Test Movie.mp4")
    if not os.path.exists(mp4):
        subprocess.run([
            "ffmpeg", "-loglevel", "error", "-y",
            "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30",
            "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
            "-t", "40", "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-ac", "2", "-movflags", "+faststart", mp4,
        ], check=True)
    with open(os.path.join(MEDIA, "Test Movie.srt"), "w") as f:
        f.write("1\n00:00:00,500 --> 00:00:30,000\nHello from Screencast\n")
    return mp4


NO_PROXY = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def http(url, headers=None):
    try:
        with NO_PROXY.open(urllib.request.Request(url, headers=headers or {}), timeout=10) as r:
            return r.status, r.headers, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.headers, e.read()
    except urllib.error.URLError:
        return 0, {}, b""


results = []


def http_post(url, body):
    req = urllib.request.Request(url, data=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
    try:
        with NO_PROXY.open(req, timeout=10) as r:
            return r.status
    except urllib.error.HTTPError as e:
        return e.code


def check(name, cond, detail=""):
    results.append((name, bool(cond), detail))
    print(("PASS " if cond else "FAIL ") + name + (f"  [{detail}]" if detail else ""), flush=True)


def wait_for(fn, timeout=15, step=0.25):
    end = time.time() + timeout
    last = None
    while time.time() < end:
        last = fn()
        if last:
            return last
        time.sleep(step)
    return last


def main():
    ip = lan_ip()
    mp4 = make_media()
    os.makedirs(OUT, exist_ok=True)
    tvcast = FakeCast(duration=40)
    env = dict(os.environ, SCREENCAST_CAST_DEVICES=f"Fake Mi TV=127.0.0.1:{tvcast.port}")
    server = subprocess.Popen(["node", os.path.join(ROOT, "server.js"), "--port", str(PORT), "--dir", MEDIA],
                              stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, env=env)
    try:
        wait_for(lambda: http(f"http://localhost:{PORT}/send")[0] == 200, 10)
        tv_base = f"http://{ip}:{PORT}"

        # --- security checks ---
        check("media needs token", http(f"{tv_base}/media/Test%20Movie.mp4")[0] == 403)
        check("file list needs pairing (from LAN)", http(f"{tv_base}/api/files")[0] == 403)
        check("path traversal blocked", http(f"{tv_base}/media/..%2Fserver.js?t=x")[0] == 403)

        with sync_playwright() as p:
            launch = dict(headless=True, args=[
                "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream",
                "--auto-select-desktop-capture-source=Entire screen", "--autoplay-policy=no-user-gesture-required",
            ])
            try:
                browser = p.chromium.launch(channel="chrome", **launch)
            except Exception:
                browser = p.chromium.launch(**launch)
            tv_ctx = browser.new_context(viewport={"width": 1280, "height": 720})
            tx_ctx = browser.new_context(viewport={"width": 900, "height": 1100})
            tv = tv_ctx.new_page()
            tx = tx_ctx.new_page()
            logs = []
            tv.on("console", lambda m: logs.append("tv: " + m.text))
            tx.on("console", lambda m: logs.append("tx: " + m.text))

            tv.goto(tv_base + "/")
            check("LAN visitor lands on /tv", tv.url.endswith("/tv"))
            code = wait_for(lambda: (lambda c: c if c.isdigit() else None)(tv.inner_text("#code")), 10)
            check("TV shows 4-digit code", code and len(code) == 4, code)
            tv.screenshot(path=os.path.join(OUT, "tv-idle.png"))

            tx.goto(f"http://localhost:{PORT}/")
            check("localhost lands on /send", tx.url.endswith("/send"))
            wrong = "1234" if code != "1234" else "4321"
            tx.fill("#codeInput", wrong)
            err = wait_for(lambda: tx.inner_text("#pairErr"), 5)
            check("wrong code rejected", "No TV" in (err or ""), err)
            tx.fill("#codeInput", code)
            check("paired", wait_for(lambda: "Paired" in tx.inner_text("#status"), 5), tx.inner_text("#status"))
            check("TV knows it is paired", wait_for(lambda: "Paired" in tv.inner_text("#msg"), 5))

            # --- video file mode ---
            tx.set_input_files("#fileInput", mp4)
            tx.wait_for_function("document.querySelector('#fileVideo').readyState >= 1")
            tx.click("#sendFileBtn")

            def rtc_state():
                return tv.evaluate("""() => { const v = document.getElementById('rtc');
                    const s = v.srcObject; return { w: v.videoWidth, h: v.videoHeight, t: v.currentTime,
                    kinds: s ? s.getTracks().map(t => t.kind).sort() : [], on: v.classList.contains('on') }; }""")
            st = wait_for(lambda: (lambda s: s if s["w"] > 0 else None)(rtc_state()), 20)
            check("file mode: TV receives video", st and st["w"] > 0, json.dumps(st))
            check("file mode: TV receives audio track too", st and st["kinds"] == ["audio", "video"], str(st and st["kinds"]))
            t1 = rtc_state()["t"]; time.sleep(2); t2 = rtc_state()["t"]
            check("file mode: playback advancing on TV", t2 - t1 > 1.0, f"{t1:.2f}->{t2:.2f}")
            stats = wait_for(lambda: (lambda s: s if "Mbps" in s and "H264" in s else None)(tx.inner_text("#stats")), 8)
            check("file mode: H.264 negotiated", stats and "H264" in stats, stats or tx.inner_text("#stats"))
            full = wait_for(lambda: (lambda s: s if s["h"] >= 720 else None)(rtc_state()), 10)
            check("file mode: reaches full 720p quickly", full, json.dumps(rtc_state()) + " | " + tx.inner_text("#stats"))
            tv.screenshot(path=os.path.join(OUT, "tv-file.png"))
            tx.screenshot(path=os.path.join(OUT, "sender-file.png"), full_page=True)

            # --- screen mode ---
            tx.click("[data-tab=screen]")
            tx.click("#shareScreenBtn")
            time.sleep(1)
            st2 = wait_for(lambda: (lambda s: s if s["w"] > 0 and "screen" in tx.inner_text("#status") else None)(rtc_state()), 20)
            check("screen mode: TV receives frames", st2 and st2["w"] > 0, json.dumps(st2) + " | " + tx.inner_text("#status"))
            tv.screenshot(path=os.path.join(OUT, "tv-screen.png"))

            # --- direct play ---
            tx.click("[data-tab=direct]")
            tx.wait_for_selector("#fileList button")
            tx.click("#fileList button:has-text('Test Movie.mp4')")

            def direct_state():
                return tv.evaluate("""() => { const v = document.getElementById('direct');
                    return { t: v.currentTime, w: v.videoWidth, on: v.classList.contains('on'), err: v.error && v.error.code,
                             tracks: v.textTracks.length }; }""")
            ds = wait_for(lambda: (lambda s: s if s["t"] > 1 else None)(direct_state()), 20)
            check("direct play: TV plays file from server", ds and ds["t"] > 1 and ds["w"] == 1280, json.dumps(ds))
            check("direct play: subtitles attached", ds and ds["tracks"] == 1)
            check("direct play: rtc video hidden", not rtc_state()["on"])
            remote_t = wait_for(lambda: (lambda s: s if s not in ("0:00", "") else None)(tx.inner_text("#tCur")), 8)
            check("direct play: remote shows TV time", remote_t, remote_t)
            before = direct_state()["t"]
            tx.click("[data-skip='10']")
            jumped = wait_for(lambda: direct_state()["t"] > before + 8, 5)
            check("direct play: +10s from remote", jumped, f"{before:.1f}->{direct_state()['t']:.1f}")
            tx.click("#playPause")
            paused = wait_for(lambda: tv.evaluate("document.getElementById('direct').paused"), 5)
            check("direct play: pause from remote", paused)
            # range request with token
            token = tv.evaluate("(() => document.getElementById('direct').getAttribute('src').split('t=')[1])()")
            rs, rh, rb = http(f"{tv_base}/media/Test%20Movie.mp4?t={token}", {"Range": "bytes=0-99"})
            check("range request returns 206 + 100 bytes", rs == 206 and len(rb) == 100, rh.get("Content-Range"))
            sub = http(f"{tv_base}/media/Test%20Movie.srt?t={token}")
            check(".srt converted to WebVTT", sub[0] == 200 and sub[2].startswith(b"WEBVTT") and b"00:00:00.500" in sub[2])
            tv.screenshot(path=os.path.join(OUT, "tv-direct.png"))
            tx.screenshot(path=os.path.join(OUT, "sender-direct.png"), full_page=True)

            # --- Cast: the TV's built-in Chromecast plays the file ---
            tx.click("#castScan")
            opt = wait_for(lambda: tx.evaluate("() => [...document.querySelectorAll('#castTarget option')].map(o => o.textContent).join('|')").find("Fake Mi TV") >= 0, 10)
            check("Cast: TV with Chromecast built-in listed", opt, tx.evaluate("() => [...document.querySelectorAll('#castTarget option')].map(o => o.textContent)"))
            tx.select_option("#castTarget", index=1)
            tx.click("#fileList button:has-text('Test Movie.mp4')")
            loaded = wait_for(lambda: tvcast.media, 15)
            check("Cast: TV got LOAD for the file", loaded and "/media/Test%20Movie.mp4?t=" in loaded["contentId"], loaded and loaded["contentId"])
            vid = wait_for(lambda: next((f for f in tvcast.fetches if "Test%20Movie.mp4" in f["url"]), None), 10)
            check("Cast: TV can stream the file from the laptop (206 range)", vid and vid["status"] == 206 and vid["head"][4:8] == b"ftyp", vid and vid["status"])
            sub = next((f for f in tvcast.fetches if f["url"].split("?")[0].endswith(".srt")), None)
            check("Cast: subtitles fetched as WebVTT with CORS", sub and sub["status"] == 200 and sub["head"].startswith(b"WEBVTT") and sub["headers"].get("Access-Control-Allow-Origin") == "*", sub and sub["headers"].get("Access-Control-Allow-Origin"))
            check("Cast: remote shows casting status", wait_for(lambda: "Casting to Fake Mi TV" in tx.inner_text("#status") and tx.is_visible("#remote"), 8), tx.inner_text("#status"))
            check("Cast: remote time follows the TV", wait_for(lambda: tx.inner_text("#tCur") not in ("0:00", ""), 8), tx.inner_text("#tCur"))
            before = tvcast.now()
            tx.click("[data-skip='10']")
            seek = wait_for(lambda: next((d for (n, t, d) in tvcast.log if t == "SEEK"), None), 5)
            check("Cast: +10s sends SEEK to the TV", seek and abs(seek["currentTime"] - (before + 10)) < 2.5, seek and f"{before:.1f} -> {seek['currentTime']:.1f}")
            tx.click("#playPause")
            check("Cast: pause on the TV", wait_for(lambda: tvcast.state == "PAUSED", 5), tvcast.state)
            tx.click("#subsBtn")
            check("Cast: CC toggles subtitle track", wait_for(lambda: "EDIT_TRACKS_INFO" in tvcast.types("media") and tvcast.tracks == [], 5), tvcast.tracks)
            tx.screenshot(path=os.path.join(OUT, "sender-cast.png"), full_page=True)
            tx.click("#stopBtn")
            check("Cast: Stop closes the TV's player", wait_for(lambda: "STOP" in tvcast.types("receiver") and not tx.is_visible("#remote"), 8), tvcast.types("receiver"))
            bad_add = http_post(f"http://localhost:{PORT}/api/cast/add", {"host": "8.8.8.8"})
            check("Cast: only LAN addresses can be added", bad_add == 400, bad_add)
            check("Cast: LAN phone can't control casting without pairing", http(f"{tv_base}/api/cast/devices")[0] == 403)
            tx.select_option("#castTarget", index=0)
            tx.click("#fileList button:has-text('Test Movie.mp4')")  # back to the TV browser page
            check("switching back to the TV page plays there again", wait_for(lambda: direct_state()["t"] > 0.5, 15), json.dumps(direct_state()))

            # --- stop ---
            tx.click("#stopBtn")
            check("stop returns TV to idle", wait_for(lambda: tv.is_visible("#idle"), 5))

            # --- TV reload keeps code + pairing ---
            tv.reload()
            code2 = wait_for(lambda: (lambda c: c if c.isdigit() else None)(tv.inner_text("#code")), 10)
            check("TV keeps same code after reload", code2 == code, f"{code}->{code2}")
            check("pairing survives TV reload", wait_for(lambda: "Paired" in tv.inner_text("#msg"), 6), tv.inner_text("#msg"))

            # --- live re-negotiation after TV reload while streaming ---
            tx.click("[data-tab=file]")
            tx.click("#sendFileBtn")
            wait_for(lambda: rtc_state()["w"] > 0, 15)
            tv.reload()
            st3 = wait_for(lambda: (lambda s: s if s["w"] > 0 else None)(rtc_state()), 20)
            check("stream resumes automatically after TV reload", st3 and st3["w"] > 0, json.dumps(st3))

            bad = [l for l in logs if "Uncaught" in l or "TypeError" in l or "ReferenceError" in l]
            check("no JS errors in console", not bad, "; ".join(bad[:3]))
            browser.close()
    finally:
        server.terminate()
        out = server.communicate(timeout=5)[0]
        if any(not ok for _, ok, _ in results):
            print("---- server output ----\n" + out)

    failed = [n for n, ok, _ in results if not ok]
    print(f"\n{len(results) - len(failed)}/{len(results)} passed")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
