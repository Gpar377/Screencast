# Screencast

Stream your laptop's screen, a movie file, or a whole movie folder to **any TV with a browser**.
No app on the TV, no account. Two ways to run it:

- **Cloud**: one Cloudflare Worker at your own domain (e.g. `cast.parthivgopa.xyz`). Open the site on the TV and the laptop, that's it. Free tier, no cold starts.
- **Local**: `node server.js` on your laptop, zero dependencies. Adds **Direct play** (the TV streams files straight off your disk).

Built because my Mi TV has no Netflix, no casting that works for me, and I had a movie on my laptop. 🍿

| Mode | How it works | Best for |
|---|---|---|
| **Cast** (local) | Your TV's **built-in Chromecast** plays the file with its own player, streaming it from the laptop. No browser on the TV. | TVs where YouTube can cast: often plays MKV / x265 / AC3 that browsers can't |
| **Play on TV** (cloud) | The TV plays the **original file** with its own hardware player. Its service worker pulls the bytes from your laptop's browser over a WebRTC data channel. | Movies on weak TVs: no re-encoding, no lag, full quality, real seeking |
| **Video file** | The laptop plays the file and streams it over WebRTC. Audio goes only to the TV. | A movie on your laptop (any format Chrome plays) |
| **Screen** | Shares the whole screen or a window, with system audio | VLC, slides, games, anything |
| **Direct play** | The TV downloads the file straight from your laptop over HTTP (with seeking). Your laptop/phone becomes a remote. | Highest quality: TV hardware decodes the original file, zero re-encoding |

## Cloud version (Cloudflare Workers)

```bash
git clone https://github.com/Gpar377/Screencast && cd Screencast
npx wrangler login
npx wrangler deploy
```

That creates the Worker, the Durable Object and the `cast.parthivgopa.xyz` DNS record (the domain must be on your
Cloudflare account; edit `routes` in `wrangler.toml` for another domain, or delete it to use `*.workers.dev`).

Then open **cast.parthivgopa.xyz** on the TV → *This is the TV* → it shows a 6-character code. Open the same site on the
laptop → *Cast from this device* → type the code → press **OK** on the TV remote to allow → share.

**Cast to a TV in another city** (optional): create a TURN key in the Cloudflare dashboard (Realtime → TURN), then

```bash
npx wrangler secret put TURN_KEY_ID
npx wrangler secret put TURN_KEY_API_TOKEN
```

Cloudflare TURN is only used when a direct connection is impossible; the first 1,000 GB a month are free.

| | Cloud | Local |
|---|---|---|
| Address | your domain, same every time | `http://<laptop-ip>:8080` |
| Pairing | 6-character code + **Allow** on the TV, remembered per device | 4-digit code (`--approve` to also ask on the TV) |
| Video file / Screen | ✅ | ✅ |
| Direct play from a folder | ❌ (Cloudflare can't see your disk) | ✅ |
| Different networks / cities | ✅ with TURN secrets | ❌ |
| Survives backend restart | ✅ pairings stored in the Durable Object | re-pair after restarting |

## Local version: quick start

```bash
git clone https://github.com/Gpar377/Screencast && cd Screencast
node server.js                      # screen + file modes
node server.js --dir "D:\Movies"    # + Direct play for that folder
```

Windows: double-click `start.bat`, or drag your movie folder onto it.

The terminal prints the addresses:

```
  On this laptop open:   http://localhost:8080/send
  On the TV open:        http://192.168.0.5:8080
  Phone as remote:       http://192.168.0.5:8080/send
```

1. Open the TV address in the TV's browser. It shows a 4-digit code.
2. Open `localhost:8080/send` on the laptop and type the code.
3. Pick **Video file**, **Screen** or **Direct play**.

The first time, Windows asks whether Node can use the network. Allow **Private networks**.

## Setting up the TV (Android TV / Mi TV)

The TV just needs a web browser:

- Install a TV browser from the Play Store (for example *TV Bro*), **or**
- sideload one with ADB: `adb connect <tv-ip>:5555` then `adb install browser.apk`.

Then open the TV address. Remote keys:

| Key | Action |
|---|---|
| OK | Turn on sound (first time only) · Play/pause in Direct play |
| ← / → | −10s / +10s in Direct play |
| ↑ | Stats overlay (resolution, fps, bitrate, codec) |

## Cast to a TV with Chromecast built-in

If YouTube on your phone can cast to the TV, the TV has a Google Cast receiver. Start the local version with a
movie folder, open **Direct play**, pick the TV under **Play on** (or press **Find TVs**, or type the TV's IP from
TV → Settings → Network → Status), and click a movie. The TV opens its own player and streams the file from the
laptop: pause, seek, ±10 s and subtitles work from the laptop or a paired phone.

How: `cast.js` is a zero-dependency Cast sender. It finds TVs with an mDNS query (`_googlecast._tcp`, asking for
unicast replies so it coexists with Windows' own mDNS service), then speaks CASTV2 over TLS on port 8009 (length-
prefixed protobuf frames carrying JSON) to launch Google's Default Media Receiver and LOAD
`http://<laptop>:8080/media/<file>?t=<token>`. Subtitles are served as WebVTT with CORS so the receiver can load them.
Only private-LAN addresses can be added, and only files in the chosen folder are served.

## Phone as remote

Open the phone address on your phone and pair with the same code. Direct play works fully from the phone
(browse the folder, play, pause, seek, subtitles). Browsers don't let phones share their screen from a web page,
so Screen and Video file modes are laptop-only.

## Subtitles

Put `Movie Name.srt` or `Movie Name.vtt` next to `Movie Name.mkv` in the Direct play folder.
`.srt` is converted to WebVTT on the fly. Toggle with **CC**.

## Quality notes

- Video file / Screen use **H.264 by default**, because TVs decode it in hardware. Switch to VP9 in Quality if you see artifacts.
- Streams start at the target bitrate (an SDP `x-google-start-bitrate` hint), so a movie looks sharp from the first frame instead of ramping up over 20 seconds.
- **Movie** mode adds a 400 ms jitter buffer on the TV for smooth playback on busy Wi-Fi. **Live** mode removes it for the lowest delay.
- Audio is stereo Opus at 256 kbps, not the default mono voice-call quality.
- On weak Wi-Fi pick **720p · 4 Mbps**. Use 5 GHz Wi-Fi if you can.
- Direct play depends on what the TV browser can decode. MP4/H.264 always works; MKV, HEVC, AC3/DTS audio depend on the TV.
  If it fails the remote tells you, so switch to **Video file** mode.

## How it works

**Cloud**

```
 Laptop ──WebSocket──▶ Worker ──▶ Durable Object "Hub" (SQLite: codes, pairings, approvals) ◀──WebSocket── TV
    └──────────────────── WebRTC video + audio, direct (or via Cloudflare TURN) ─────────────────────────▶ TV
```

- The Worker serves the pages from `public/` and routes `/ws` to one Durable Object.
- **WebSocket Hibernation**: an idle TV costs nothing, and keep-alive pings are answered by the runtime without waking the object.
- Codes use a 32-letter alphabet without 0/O/1/I, so they're easy to type and read on a TV.
- **After connecting, the backend is out of the loop**: remote buttons, playback progress and TV health go over a direct WebRTC data channel. A 2-hour movie costs Cloudflare a handful of handshake messages plus a keep-alive every 50 s (tested: 0 backend messages during playback).
- New devices need **Allow** on the TV; allowed devices are remembered until you press **Unpair & forget**. Wrong codes are rate-limited per IP. Unused TVs and devices are cleaned up after 60 days by a daily alarm.
- The video never passes through the Worker. If the backend restarts mid-movie, the movie keeps playing and both sides re-link automatically (tested).

**Play on TV: a file server inside the TV's browser**

```
 TV <video src="/stream/…">  ──Range: bytes=…──▶  service worker (sw.js)
                                                     │ postMessage
                                                     ▼
                                                  TV page ──data channel "get"──▶ laptop page
                                                                                   File.slice(start, end)
                                                  TV page ◀── 64 KB frames ────── laptop page
```

Live streaming makes the TV decode a WebRTC stream in its browser, which many budget TVs (Mi TV included) do in
software: a few fps and seconds of lag. Play on TV avoids that entirely: the TV's normal media player makes normal
range requests, so it decodes the original file in hardware, buffers ahead and seeks like a local file. If the TV
can't open the format, the laptop notices and switches to a 720p live stream by itself.

**Audio for live streams**: Opus + RED (each packet carries a copy of the previous one, so a lost Wi-Fi packet is
recovered instead of crackling), stereo at 256 kbps. Sharing a *tab* keeps its sound on the TV only; with *Entire
screen* Windows still plays it on the laptop too, so turn the laptop volume down. The TV reports how much audio it
had to patch or stretch, and the laptop shows it.

**Auto quality for live streams**: the TV reports decoded fps, dropped frames and buffer size every second. If it
falls behind for 3 seconds the laptop drops 1080p → 720p → 540p → 360p on the fly (no restart), and tries one step
up after 45 good seconds. Both sides' numbers show on the laptop.

**Local**

```
 Laptop (Chrome)                       server.js (Node, no deps)                   TV (browser)
 ───────────────                       ─────────────────────────                   ────────────
 getDisplayMedia / video.captureStream  ── SSE + POST signaling, pairing codes ──   RTCPeerConnection
 Web Audio → MediaStreamDestination     ── /media/<file> with HTTP Range ────────▶  <video src>
            └──────────────── WebRTC (H.264 + Opus), straight over the LAN ──────▶  <video srcObject>
```

- **Pairing**: every TV gets its own 4-digit code. Only the device that types it can stream to that TV, so someone else
  on the Wi-Fi opening the TV page sees nothing. Wrong codes are rate-limited.
- **Media access**: `/media/` needs a random per-run token that only paired devices receive. Only files directly inside the
  chosen folder can be served (no path traversal).
- **mDNS fix**: Chrome hides LAN IPs behind random `*.local` names in ICE candidates, and many TV browsers can't resolve those.
  The server already knows each device's real IP, so it forwards a second candidate with the real address. This is why it
  connects on TVs where other web-based casters hang on "connecting…".
- **Resilience**: the TV keeps its code across reloads, pairing survives disconnects, and if the TV page reloads mid-stream
  the laptop renegotiates automatically.
- The TV script is plain ES2017 (checked in CI with `acorn --ecma2017`) so older Android TV WebViews run it.

## What it can't do

DRM video (Netflix, Prime, Hotstar…) shows up **black**. Browsers and Android block capturing protected content on purpose.
For those, use an HDMI cable or a certified streaming stick.

## Tests

```bash
pip install playwright && playwright install chrome
node test/cast_unit.js                # Cast protocol + mDNS parsing
python3 test/e2e.py <your-lan-ip>     # local version incl. a fake Chromecast, 41 checks
npm i -g wrangler && python3 test/e2e_cloud.py   # Cloudflare version via wrangler dev, 46 checks
```

The cloud test runs the real Worker and Durable Object locally, with headless Chrome as the TV, the laptop and an
intruder. It checks codes, allow/deny on the TV, streaming at full resolution, **killing the backend mid-movie** (the
movie keeps playing and everything re-links after restart), remembered devices, and that no file serving exists in the cloud.

Starts the server, launches two headless Chrome instances (one as the TV, one as the laptop), and checks pairing,
wrong-code rejection, file streaming (video + audio, H.264, full resolution), screen sharing, Direct play
(seek, pause, subtitles, Range requests), token protection, path traversal, and reconnects after a TV reload.

## License

MIT
