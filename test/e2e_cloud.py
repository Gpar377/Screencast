"""End-to-end test of the Cloudflare version, running the real Worker + Durable Object locally
with `wrangler dev`. Headless Chrome plays the TV, the laptop, and an intruder.

Needs: npm i -g wrangler (or WRANGLER=/path/to/wrangler), playwright + Chrome, ffmpeg
Run:   python3 test/e2e_cloud.py
"""
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MEDIA = os.path.join(ROOT, "test", "media")
OUT = os.path.join(ROOT, "test", "out")
PORT = 8788
BASE = f"http://localhost:{PORT}"
WRANGLER = os.environ.get("WRANGLER") or shutil.which("wrangler") or "wrangler"
ALPHABET = set("ABCDEFGHJKLMNPQRSTUVWXYZ23456789")
NO_PROXY = urllib.request.build_opener(urllib.request.ProxyHandler({}))

results = []


def check(name, cond, detail=""):
    results.append((name, bool(cond)))
    print(("PASS " if cond else "FAIL ") + name + (f"  [{detail}]" if detail else ""), flush=True)


def wait_for(fn, timeout=15, step=0.25):
    end = time.time() + timeout
    last = None
    while time.time() < end:
        try:
            last = fn()
        except Exception:
            last = None
        if last:
            return last
        time.sleep(step)
    return last


def healthy():
    try:
        with NO_PROXY.open(BASE + "/api/health", timeout=3) as r:
            return json.loads(r.read()).get("mode") == "cloud"
    except Exception:
        return False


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
    return mp4


class Backend:
    def __init__(self, state_dir):
        self.state_dir = state_dir
        self.proc = None

    def start(self):
        env = dict(os.environ, WRANGLER_SEND_METRICS="false", CI="1")
        self.proc = subprocess.Popen(
            [WRANGLER, "dev", "--port", str(PORT), "--persist-to", self.state_dir, "--log-level", "warn"],
            cwd=ROOT, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, start_new_session=True)
        if not wait_for(healthy, 60, 0.5):
            self.stop()
            raise RuntimeError("wrangler dev did not start:\n" + (self.proc.stdout.read() if self.proc.stdout else ""))

    def stop(self):
        if self.proc and self.proc.poll() is None:
            os.killpg(self.proc.pid, signal.SIGTERM)
            try:
                self.proc.wait(10)
            except subprocess.TimeoutExpired:
                os.killpg(self.proc.pid, signal.SIGKILL)
        wait_for(lambda: not healthy(), 10)


def main():
    mp4 = make_media()
    os.makedirs(OUT, exist_ok=True)
    state = tempfile.mkdtemp(prefix="screencast-do-")
    backend = Backend(state)
    backend.start()
    try:
        with sync_playwright() as p:
            launch = dict(headless=True, args=[
                "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream",
                "--autoplay-policy=no-user-gesture-required",
            ])
            try:
                browser = p.chromium.launch(channel="chrome", **launch)
            except Exception:
                browser = p.chromium.launch(**launch)
            tv = browser.new_context(viewport={"width": 1280, "height": 720}).new_page()
            tx = browser.new_context(viewport={"width": 900, "height": 1100}).new_page()
            intruder = browser.new_context().new_page()
            logs = []
            for name, pg in (("tv", tv), ("tx", tx), ("intruder", intruder)):
                pg.on("console", lambda m, n=name: logs.append(f"{n}: {m.text}"))
                pg.on("pageerror", lambda e, n=name: logs.append(f"{n}: Uncaught {e}"))

            # --- landing + TV code ---
            tv.goto(BASE + "/")
            check("landing page loads", "Cast your screen" in tv.inner_text("h1"))
            tv.click("#tvLink")
            code = wait_for(lambda: (lambda c: c if len(c) == 6 else None)(tv.inner_text("#code").strip()), 15)
            check("TV shows a 6-character code", code and set(code) <= ALPHABET, code)
            check("TV hint shows this site's address", "localhost" in tv.inner_text("#laptopUrl"), tv.inner_text("#laptopUrl"))
            tv.screenshot(path=os.path.join(OUT, "cloud-tv-idle.png"))

            # --- wrong code ---
            tx.goto(BASE + "/send")
            wait_for(lambda: tx.get_attribute("#codeInput", "maxlength") == "6", 10)
            tx.fill("#codeInput", "ZZZZZZ" if code != "ZZZZZZ" else "YYYYYY")
            err = wait_for(lambda: tx.inner_text("#pairErr"), 8)
            check("wrong code rejected", "No TV" in (err or ""), err)

            # --- approval: allow ---
            tx.fill("#codeInput", code.lower())  # lower-case typing still works
            info = wait_for(lambda: tx.inner_text("#pairInfo"), 8)
            check("laptop waits for the TV to allow", "Asking the TV" in (info or ""), info)
            check("TV asks 'Allow ...?'", wait_for(lambda: tv.is_visible("#ask"), 8), tv.inner_text("#askWho") if tv.is_visible("#ask") else "")
            tv.screenshot(path=os.path.join(OUT, "cloud-tv-ask.png"))
            tv.keyboard.press("Enter")  # OK on the remote, Allow is focused
            check("paired after TV allows", wait_for(lambda: "Paired" in tx.inner_text("#status"), 8), tx.inner_text("#status"))

            # --- approval: deny ---
            intruder.goto(BASE + "/send")
            wait_for(lambda: intruder.get_attribute("#codeInput", "maxlength") == "6", 10)
            intruder.fill("#codeInput", code)
            wait_for(lambda: tv.is_visible("#ask"), 8)
            tv.keyboard.press("ArrowRight")
            tv.keyboard.press("Enter")
            denied = wait_for(lambda: intruder.inner_text("#pairErr"), 8)
            check("TV can deny a device", "declined" in (denied or ""), denied)
            check("intruder is not paired", "Not paired" in intruder.inner_text("#status"))
            check("original laptop still paired", "Paired" in tx.inner_text("#status"))

            # --- stream a file ---
            def rtc():
                return tv.evaluate("""() => { const v = document.getElementById('rtc'); const s = v.srcObject;
                    return { w: v.videoWidth, h: v.videoHeight, t: v.currentTime,
                             kinds: s ? s.getTracks().map(t => t.kind).sort() : [] }; }""")
            tx.set_input_files("#fileInput", mp4)
            tx.wait_for_function("document.querySelector('#fileVideo').readyState >= 1")
            tx.click("#sendFileBtn")
            st = wait_for(lambda: (lambda s: s if s["h"] >= 720 else None)(rtc()), 25)
            check("file streams to TV via cloud signaling at 720p", st, json.dumps(rtc()))
            check("audio + video tracks", st and st["kinds"] == ["audio", "video"])
            tv.screenshot(path=os.path.join(OUT, "cloud-tv-file.png"))

            # --- backend dies mid-movie ---
            backend.stop()
            t1 = rtc()["t"]
            time.sleep(3)
            t2 = rtc()["t"]
            check("movie keeps playing while the backend is down (peer-to-peer)", t2 - t1 > 2, f"{t1:.1f}->{t2:.1f}")
            backend.start()
            check("laptop reconnects and is still paired after restart",
                  wait_for(lambda: "Paired" in tx.inner_text("#status") or "Live" in tx.inner_text("#status"), 25),
                  tx.inner_text("#status"))
            check("TV keeps the same code after restart", wait_for(lambda: tv.inner_text("#code").strip() == code, 10))
            tx.click("#stopBtn")
            check("signaling works after restart (stop reaches TV)", wait_for(lambda: tv.is_visible("#idle"), 10))
            tx.click("#sendFileBtn")
            st2 = wait_for(lambda: (lambda s: s if s["w"] > 0 else None)(rtc()), 25)
            check("can stream again after restart without re-approval", st2, json.dumps(rtc()))

            # --- remembered approval ---
            tx.click("#unpairBtn")
            check("unpair works", wait_for(lambda: "Not paired" in tx.inner_text("#status"), 8))
            tx.fill("#codeInput", code)
            ok = wait_for(lambda: "Paired" in tx.inner_text("#status"), 8)
            check("re-pairing a known device skips the TV prompt", ok and not tv.is_visible("#ask"))

            # --- TV goes straight to /tv next time ---
            tv.goto(BASE + "/")
            check("TV skips the landing page next time", wait_for(lambda: tv.url.endswith("/tv"), 8), tv.url)

            # --- endpoints that only exist locally ---
            try:
                NO_PROXY.open(BASE + "/media/x.mp4", timeout=5)
                code_media = 200
            except urllib.error.HTTPError as e:
                code_media = e.code
            check("no file serving in the cloud", code_media == 404)

            bad = [l for l in logs if "Uncaught" in l or "TypeError" in l or "ReferenceError" in l]
            check("no JS errors", not bad, "; ".join(bad[:3]))
            browser.close()
    finally:
        backend.stop()
        shutil.rmtree(state, ignore_errors=True)

    failed = [n for n, ok in results if not ok]
    print(f"\n{len(results) - len(failed)}/{len(results)} passed")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
