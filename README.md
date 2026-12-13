# RTSubs — Real-Time Local Browser Subtitles

Real-time, 100% local subtitles for any browser tab's audio (Netflix, Disney+, Prime Video, YouTube, Twitch, Meet, podcasts, any HTML5 `<video>`), with speaker colors, offline replay and `.srt` export. Speech recognition runs on **Cohere Transcribe 2.0** and speaker diarization on **Pyannote Segmentation 3.0 + WeSpeaker ResNet34-LM**, all on your machine: no cloud API keys, no audio leaves your computer.

- **macOS (Apple Silicon):** [`BradleyFarquharson/cohere-metal`](https://github.com/BradleyFarquharson/cohere-metal) (Swift + Metal GPU kernels, optional Neural Engine encoder).
- **Linux / Windows (WSL2) / other systems:** [`antirez/cohere-asr.c`](https://github.com/antirez/cohere-asr.c) (C11 with OpenBLAS CPU, CUDA, ROCm, or Metal).

---

# How to use

RTSubs has two transcription engines:

- **Browser engine (no install):** Cohere Transcribe 2.0 Nano (ONNX, Apache-2.0) runs inside the extension on WebGPU (CPU/WASM fallback). One-time download of ~376 MB (~547 MB without `shader-f16`), cached by the browser. Slower than native, no speaker colors yet.
- **Native engine (fast, needs the install below):** the local server, with Hybrid/2B modes and speaker diarization.

On first install the extension opens a **welcome page** to download the browser model or follow the native install steps; reopen it any time from the popup (**Setup / engines**). The **Engine** setting picks `Auto` (native when running, otherwise the browser model), `Native` or `Browser`. The **Stats** tab tracks speed per engine and suggests the native engine when the browser one is too slow.

## 1. Install the native engine (optional, one time)

Requirements: macOS 26+ with Xcode 26+ on Apple Silicon, or Linux / WSL2 with a C toolchain (plus CUDA or ROCm if you want GPU acceleration), `git`, `python3`, and a Chromium-based browser (Chrome, Chromium, Brave, Edge).

```bash
chmod +x setup.sh start-server.sh
./setup.sh
```

This builds the local server, downloads the Nano ASR model and the diarization models (~31 MB), and registers the server launcher with your browsers so the extension can start the server by itself.

Optional flags for `./setup.sh`:
- `./setup.sh --with-2b` — also download the ~4.3 GB Cohere Transcribe 2.0 2B model into `models/cohere-transcribe-2.0` to unlock **Hybrid (Nano live + 2B review)** and **Definitive (2B only)** modes
- `./setup.sh --skip-model` — build binary only (skip ASR & diarization model downloads)
- `./setup.sh --backend cuda` / `rocm` / `blas` / `metal` — override auto-detected `cohere-asr.c` backend
- `./setup.sh --model 2b` — download the full 2B model as the primary model for `cohere-asr.c`

## 2. Load the extension

1. Open `chrome://extensions` (or the Chromium / Brave / Edge equivalent).
2. Enable **Developer mode** (top right).
3. Click **Load unpacked** and select the `extension/` folder of this repository.

## 3. Watch with subtitles

1. Open any tab with audio and click the **RTSubs** toolbar icon.
2. With the native engine, the local server **starts automatically** when the popup opens (the status pill shows *Starting server...* for a few seconds while the model loads, then turns green). You never need a terminal; the server stops by itself 5 minutes after subtitles stop, or when the browser quits.
3. Pick the language and quality, then click **Start Live Subtitles**.
4. Hover the subtitles to show the toolbar: drag it to move them, use **A- / A+** for the font size, drag the left/right edge of the subtitle box to make it wider (longer lines), the top/bottom edge to show more lines, or a corner for both at once. An enlarged box also keeps the last ~30 s of subtitles on screen instead of only the current cue; double-click an edge to reset that dimension.
   Windowed and fullscreen sizes (font, width, lines) are remembered separately.

## Popup options

- **Options** (bottom of the main tab): show/hide the secondary buttons (Lookahead, cached playback, transcript export, import/clear, server re-check). By default only Start/Stop and the buttons needed to proceed are shown.
- **Engine:** Auto / Native / Browser (see above).
- **Model quality** (switchable live during a session):
  - **Fast (Nano):** Uses Cohere Transcribe 2.0 Nano for all live and finalized passes for minimum latency and memory footprint.
  - **Hybrid (Nano live + 2B review):** Uses Nano for instant live edge updates while re-transcribing finalized pause and sliding-window commits with Cohere Transcribe 2.0 2B for higher final accuracy and `.srt` quality (lazy-loads 2B on first switch).
  - **Definitive (2B only):** Runs Cohere Transcribe 2.0 2B for all passes (falls back gracefully to Nano if 2B weights are not installed).
- **Filter off-script noise:** Optional toggle (enabled by default) that filters out cross-script hallucination tokens and pure punctuation noise whenever a specific language (other than `auto`) is selected.
- **Verbose server diagnostics (`--verbose` / `-v`):** Logs per-pass timing, `model=nano|2b`, speaker similarity, script-filter drops, and text previews to `stderr`.

## Offline replay and `.srt` files

- **Offline replay:** Whenever cached subtitles exist for the active video and selected language (Netflix, Disney+, Prime Video, YouTube, or any HTML5 `<video>`), the popup surfaces **Play Cached Subtitles (Offline)**. Clicking it injects the overlay directly in cache-only mode with zero audio capture and no local ASR server required.
- **Transcription progress:** in Buffer Transcribe and Studio Lookahead, the first tab shows only the Stop button, a *Transcribed* bar with the percentage of the video already done (*Done* at the end; the transcribed time on a live stream with no known length; *N min behind live* in delayed live, which never ends) and the title of what is playing.
- **Stats tab:** transcription speed for the running session (per-chunk time, average speed as a multiple of real time, chunks under 2× and 1.25×) and a summary of the last 20 sessions. It warns in red when transcription is barely keeping up with the audio (under 1.25×), and in yellow under 2× or when it runs under 30% of this machine's usual speed for that model.
- **`.srt` import & export:** Click **Import .srt** in the Session Transcript card to load an external `.srt` file directly into IndexedDB for the current video and language (supporting multi-speaker `- ` dialogue lines), or **Save .srt** to export your session transcript.

## Studio Lookahead (cleaner subtitles)

For maximum subtitle accuracy with zero live-edge jitter, check **Lookahead delay (~10 s buffer, up to 3× capture) — clean long chunks** in the popup before clicking **Start**. On YouTube and other non-DRM sites this works in a single tab; on DRM sites (Netflix, Disney+, Prime Video) RTSubs runs a muted fast-forward service tab alongside the tab you watch. See [Studio Lookahead internals](#studio-lookahead-internals) for details.

## Supported languages

Both backends support `auto` (automatic language detection) plus all 14 Cohere Transcribe 2.0 languages:
Arabic (`ar`), German (`de`), Greek (`el`), English (`en`), Spanish (`es`), French (`fr`), Italian (`it`), Japanese (`ja`), Korean (`ko`), Dutch (`nl`), Polish (`pl`), Portuguese (`pt`), Vietnamese (`vi`), and Chinese (`zh`).

## Troubleshooting

- **Popup says "Auto-start unavailable":** the launcher is not registered for this extension ID. Run `scripts/install-native-host.sh` and reload the extension. If you moved the repository folder, or installed the extension under a different ID, run `scripts/install-native-host.sh <EXTENSION_ID>` (the ID is shown in `chrome://extensions`).
- **Server pill stays on *Starting server...* or goes red:** check the server log at `$TMPDIR/rtsubs-server.log` (`/tmp/rtsubs-server.log` if `TMPDIR` is unset).
- **Prefer running the server by hand:** run `./start-server.sh` in a terminal; the extension detects and uses it, and never stops a server it did not start.
- **Buffer Transcribe falls back to live on a non-DRM site:** some sites play the video in an embedded player from another domain (e.g. `iene.mediaset.it` embeds `static3.mediasetplay.mediaset.it`). Click **Enable Buffer for this site** in the popup: it asks access for both domains and reloads the tab so the buffer hook can attach inside the player.
- **Windows (native):** auto-start is not supported yet; run the server under WSL2 with `./start-server.sh`.

---

# How it works

## Key features

- **Two-tier streaming ASR + 10 ms word timestamps:** Fast short-chunk tail passes (~300 ms cadence) deliver instant live edge words, while periodic long-context passes (~1200 ms cadence) refine accuracy with LocalAgreement-2 word locking, word-boundary sliding windows, and 10 ms word-level timestamps.
- **Runtime-switchable Model quality (Nano / Hybrid / 2B):** Switch directly in the extension popup between **Fast (Nano)**, **Hybrid (Nano live + 2B review)**, and **Definitive (2B only)**. The optional 2B model (~4.3 GB) is **lazy-loaded** on first switch to Hybrid or 2B, using zero extra RAM when running Nano.
- **Optional off-script noise filtering:** Enable or disable **Filter off-script noise** (`scriptFilter`) in the popup to drop cross-script hallucinations and pure punctuation artifacts when a specific language is selected.
- **Adaptive noise-floor VAD:** A 50-frame rolling 20th-percentile energy tracker adapts automatically to music, dialogue, and ambient background noise without clipping quiet speech.
- **Broadcast 2-line × 42-char rolling subtitles + `.srt` export:** The fullscreen-safe Shadow DOM overlay formats live and committed speech into broadcast-style 2-line × 42-character cues and exports clean `.srt` (plus plain `.txt`) transcripts from the popup.
- **Video time sync & instant cached replay (hardened ephemeral RAM on DRM sites):** Automatically tracks playback time, speed, pause, and seeks on **Netflix**, **Disney+**, **Prime Video**, **YouTube**, and any **HTML5 `<video>`** element. Non-DRM cues are cached locally in IndexedDB per `(title, language)`. On DRM-protected sites, RTSubs never writes subtitles to disk, encrypts buffered cues in `chrome.storage.session` with a volatile non-extractable AES-256-GCM WebCrypto key, wipes them automatically 5 minutes after closing the tab (allowing accidental-close recovery), delivers only a ±15 s sliding window to a closed non-selectable Shadow DOM overlay, suppresses the popup transcript view and all `.srt`/`.txt`/clipboard exports, and redacts transcript text from `--verbose` local server logs.
- **Offline replay:** rewatch any already-transcribed video with **Play Cached Subtitles** — no local ASR server needed during playback. On non-DRM sites you can also import/export `.srt` files.
- **Optional Studio Lookahead mode (single-tab MSE pre-load on YouTube / non-DRM; dual-tab `3×`/`2×` on DRM):** On unencrypted MSE players like **YouTube**, RTSubs intercepts audio segments directly as the player buffers 15–60 s ahead, decodes them in-tab, and transcribes clean long chunks in a **single tab** with zero warm-up wait. On DRM sites where two streams are allowed, dual-play Studio Lookahead runs a muted `3×`/`2×` service tab (`12×12` video behind a white cover, automatically re-attached if the player reloads) feeding a foreground viewer tab.
- **Local speaker diarization (Pyannote Segmentation 3.0 + WeSpeaker ResNet34-LM):** Splits atomic sub-turns using Pyannote speaker switches, sentence boundaries, and dialogue pauses, extracts clean-frame masked speaker embeddings (ignoring overlapping speech), clusters speakers locally per session (preserving learned speaker centroids across seeks), and renders distinct **speaker colors** and `- ` **dialogue dashes** on rapid speaker turns in both the live overlay and `.srt` export.

## Architecture

```
Active Browser Tab Audio + Video Player State
  └─▶ Chrome Extension (MV3)
        ├─ popup/        Start/Stop, language, mode, latency, cache status, .srt/.txt export
        ├─ background/   Stateless service worker + IndexedDB per-(title, language) subtitle cache
        ├─ offscreen/    chrome.tabCapture → speakers passthrough (no muting!)
        │                + AudioWorklet box-filtered 16 kHz mono Int16 PCM
        │                → WebSocket ws://127.0.0.1:8765/ws
        └─ content/      Video sync (Netflix / YouTube / HTML5 <video>)
                         + Shadow DOM broadcast 2×42 overlay (speaker colors & dialogue dashes)
              ▲
              │ live confirmed/live text + 10 ms words + speakerId (JSON)
              │
Local Native ASR & Diarization Server (http://127.0.0.1:8765/health + ws://127.0.0.1:8765/ws)
  ├─ Shared:       server/common/ (CRtsubsDiarizer — Pyannote 3.0 + WeSpeaker ResNet34-LM / CAM++ / acoustic fallback)
  ├─ macOS arm64:  server/mac/    (Swift + CohereMetal GPU/ANE)
  └─ Other OSes:   server/other/  (C11 + libcohere_asr*.a — OpenBLAS / CUDA / ROCm / Metal)
```

### Browser engine

`offscreen/browser-engine.js` is a WebSocket-shaped stand-in for the native server: `offscreen.js` picks it in `connectWebSocket()` (by the Engine setting, or in Auto when `/health` does not answer and the model is downloaded), and it speaks the same JSON protocol below. Its pipeline is simpler than native: adaptive energy VAD, one transcription per utterance (pause commit, ≤ 28 s windows) or per studio chunk in Buffer/Lookahead mode, word timestamps from the model's alignment, no diarization. It uses the vendored `@huggingface/transformers` 4.3.2 with `cohere_asr_v2` ported from the unmerged transformers.js#1995 (marked `RTSUBS PATCH` in the vendored file; see `extension/vendor/README.md`) and ONNX Runtime Web loaded from the extension (MV3 forbids remote code).

### Overlay: engine and renderers

`content/overlay.js` is the engine (state, video sync, cached cue timing, MSE); once per frame it builds a small render model that `content/overlay-renderer.js` draws in a closed Shadow DOM, sending user actions (font size, resize, stop) back. The engine and its renderer live in the top frame. Embedded players that go fullscreen inside a cross-origin iframe get a second renderer in that frame (`content/overlay-frame-host.js`, registered for granted origins): the frame reports `FRAME_RENDERER_FULLSCREEN`, and the service worker relays the engine's models to that frame (`RENDER_MODEL`) and its actions back to the engine (`RENDERER_ACTION`). Without it, the top-frame renderer shows above the fullscreen iframe through the popover top layer.

### Two-tier streaming & diarization pipeline

Cohere Transcribe 2.0 is a bidirectional encoder-decoder ASR model designed for full clips (up to 35 s). Because native GPU inference transcribes multi-second windows in tens of milliseconds, both servers run the same streaming pipeline:
1. **Adaptive noise-floor VAD** estimates background level from a 50-frame rolling 20th percentile so silent sections are skipped cleanly.
2. **Fast tail tier** transcribes the trailing ~3.5 s window every `stepMs` (default 300 ms) and merges new edge words onto the latest long-context hypothesis for instant display.
3. **Long-context refinement tier** re-transcribes the full active buffer every `longStepMs` (default 1200 ms) with 10 ms word timestamps, locks agreed prefix words (`confirmedText` vs `liveText`) via LocalAgreement-2, and slides the window cleanly on sentence/word boundaries during continuous speech.
4. **Natural pause commit** finalizes the active utterance after `silenceCommitMs` (default 650 ms) of silence.
5. **Hybrid sub-turn speaker diarization** runs **Pyannote Segmentation 3.0** (trailing 10 s window in read-only live passes when ≥ 0.45 s / 7200 samples; sliding 10 s windows on finalized commits), partitions words into atomic sub-turns on Pyannote speaker switches, sentence boundaries, and ≥ 80 ms dialogue pauses (merging < 0.25 s fragments), extracts clean-frame masked **WeSpeaker ResNet34-LM** (or `CAM++` / `acoustic-fallback`) embeddings on sub-turns ≥ 0.25 s, updates online speaker clusters only on finalized commits, and stamps `speakerId` on every word (with throttled 400 ms read-only tail prediction for fast words).

## Server auto-start (native messaging)

`scripts/install-native-host.sh` (run by `./setup.sh`) writes a native messaging host manifest named `com.rtsubs.server` for Chrome, Chrome Beta, Chromium, Brave and Edge, pointing at `scripts/native-host.sh` and allowing the unpacked extension ID (derived from the absolute path of `extension/`, or the IDs you pass as arguments).

1. When the popup finds `/health` offline, it sends `ENSURE_SERVER` to the service worker, which calls `chrome.runtime.connectNative('com.rtsubs.server')`.
2. Chrome launches `scripts/native-host.sh`, which runs `./start-server.sh` from the repository root (output in `$TMPDIR/rtsubs-server.log`), unless a server is already answering on `127.0.0.1:8765`.
3. The popup polls `/health` for up to 90 s while the model loads.
4. The open native port keeps the service worker alive. A `rtsubs-server-idle` alarm fires 5 minutes after the popup was last opened or subtitles were last stopped (re-arming while a capture runs); with no capture session running, the service worker disconnects the port.
5. When the port closes (idle timeout, extension reload, browser quit), the host stops the server. If the server dies on its own, the host exits too, so the next popup open relaunches it.

## What `./setup.sh` installs

- **On macOS (Apple Silicon, macOS 26+ / Xcode 26+):**
  - Clones `BradleyFarquharson/cohere-metal` into `vendor/cohere-metal` and `antirez/cohere-asr.c` into `vendor/cohere-asr.c`
  - Builds `vendor/cohere-asr.c/libcohere_asr_metal.a` for built-in optional 2B support, then builds `server/mac/.build/release/rtsubs-mac`
  - Exports Cohere Transcribe 2.0 Nano weights once to `~/.cache/cohere-metal/nano`
  - Installs `onnxruntime` into `vendor/cohere-metal/.venv` (if present) for neural diarization
- **On Linux / WSL2 / other systems:**
  - Clones `antirez/cohere-asr.c` into `vendor/cohere-asr.c`
  - Auto-detects `cuda` (`nvcc`), `rocm` (`hipcc`), or falls back to `blas` (OpenBLAS)
  - Builds `server/other/rtsubs-server*` linked with `CRtsubsDiarizer`
  - Downloads Cohere Transcribe 2.0 Nano weights into `models/cohere-transcribe-2.0-nano`
- **On all platforms (unless `--skip-model` is passed):**
  - Downloads the **Pyannote Segmentation 3.0 + WeSpeaker ResNet34-LM** ONNX models (`~31 MB`) to `~/.cache/rtsubs/pyannote_segmentation_3_0.onnx` and `~/.cache/rtsubs/wespeaker_resnet34_lm.onnx` via `scripts/download_diarization.py` (with `--embedding campp` / `--with-campp` available for legacy `wespeaker_campp.onnx`, or `acoustic-fallback` when ONNX Runtime is unavailable)
- **On all platforms:** registers the native messaging host via `scripts/install-native-host.sh`.

## Running the server manually & server options

```bash
./start-server.sh
```

If `models/cohere-transcribe-2.0/config.json` is present (installed via `./setup.sh --with-2b`), `./start-server.sh` automatically passes `--model-2b models/cohere-transcribe-2.0` on both macOS and other systems. The 2B model is **lazy-loaded** on first switch to Hybrid or 2B, so it consumes zero extra RAM unless selected.

Server options:
- **macOS (`rtsubs-mac`):** `--port 8765`, `--host 127.0.0.1`, `--model-dir PATH`, `--model-2b PATH` (or `COHERE_2B_DIR`), `--nano-only`, `--preload-2b`, `--encoder gpu|ane`, `--no-keep-warm`, `--diarizer-model PATH`, `--diarizer-seg-model PATH`, `--ort-lib PATH`, `--no-segmentation`, `--no-diarization`, `-v` / `--verbose` (or `RTSUBS_VERBOSE=1`)
- **Other (`rtsubs-server`):** `-d MODEL_DIR`, `--model-2b PATH` (or `COHERE_2B_DIR`), `--nano-only`, `--preload-2b`, `--port 8765`, `--host 127.0.0.1`, `-t THREADS`, `--diarizer-model PATH`, `--diarizer-seg-model PATH`, `--ort-lib PATH`, `--no-segmentation`, `--no-diarization`, `-v` / `--verbose` (or `RTSUBS_VERBOSE=1`)

## Studio Lookahead internals

- **Non-DRM MSE sites (YouTube, etc.) — Single-Tab Pre-Loading:** RTSubs registers a lightweight `MAIN`-world `document_start` hook (`content/mse-hook.js`) that taps unencrypted `audio/*` MSE segments (`fMP4` / `WebM`) as the player naturally buffers 15–60 s ahead. Whenever no DRM (`video.mediaKeys`, `pssh`/`enca`/`sinf`, or WebM `ContentEncryption`) is present, RTSubs automatically skips opening a second tab and skips `tabCapture`, decoding buffered audio segments in-tab to 16 kHz PCM and streaming them into the local ASR server in **Studio Long-Chunk Mode** (`studioMode: true`). Subtitles land in IndexedDB ahead of the playhead with **zero warm-up delay** and **no second stream**.

  **Live streams use live transcription at the live edge:** a live stream (ardmediathek.de/live, live sport events, YouTube live) watched at its edge only has a few seconds buffered ahead of the playhead, so there is nothing to pre-load. The hook flags a stream as live when its MediaSource duration is `Infinity`, or keeps growing at about real time (ARD and hls.js keep a finite duration that grows ~2 s per 2 s segment; a VOD declares its duration upfront), with under 30 s buffered ahead or a live edge (seekable end) well past the buffered end (`isLiveStream()` in `content/mse-hook.js`, checked by `node scripts/test_live_stream.mjs`), and reports how far the playhead is behind the edge. The popup then offers **Live Transcribe** with the tip *go back 5–10 min in the player to use Buffer Transcribe*; detection needs ~4–6 s of playback, and Buffer Transcribe requested at the edge of a stream recognised as live meanwhile is refused with an error.

  **Delayed live:** go back 5–10 minutes in the player (anything 60 s or more behind the edge, if the site keeps a rewind window; ardmediathek.de keeps 2 h) and the player buffers ahead again, so the open popup switches to **Buffer Transcribe** (*Delayed live: 5 min behind live*). It runs like Buffer Transcribe on a video, except it never finishes: it keeps transcribing the audio the player appends as the stream goes on, shows *N min behind live* instead of a percentage, and keeps running if you return to the live edge, where subtitles may lag (the popup says so; Live Transcribe keeps up better there). Chunk size is bounded by how far the player buffers ahead: ardmediathek.de, 5 min back, buffered 10–40 s ahead within the first minute and 40–80 s after 1–3 min (network-dependent), so chunks grow from ~8 s to the full 25–28 s once it is ~30 s ahead. While the stream runs more than 34 s ahead of playback, a quiet gap between the player's top-ups does not commit the open window early (see below).

  **Buffer-mode chunking:** contiguous segments stream into one server window (a seek/flush per segment would cut words at every segment boundary), and the extension reports the video position (`mediaSync` with `playheadSec`). The server then sizes each chunk by its lead: it commits once the window holds `clamp(audio received ahead of playback − 3 s, 8 s, 28 s)`, cutting at the latest sentence end that leaves a 1.5–3 s tail (else any sentence end, else a word boundary). Right after a seek (no lead) the first chunk is short (~6 s committed); once the player has buffered well ahead chunks run to ~25 s; a machine that falls behind gets shorter chunks automatically. Only pauses of 2 s or more (scene changes) commit early, instead of the 650 ms live-mode pause. When the player stops appending for a segment's length + 2 s the extension flushes the open window, unless the streamed audio is still more than 34 s ahead of playback (the longest chunk plus margin): then it waits for the next top-up and flushes only once playback gets that close. Segments are decoded in parallel but forwarded in append order, so a replayed buffer (up to 60 segments) stays one contiguous window.
- **DRM sites (Netflix, Disney+, Prime Video) — Muted `3×`/`2×` Service Tab Fallback:**
  1. **Muted `3×` service lead tab (with automatic `2×` fallback):** Your current tab becomes the muted lead tab (`tabCapture` without speaker passthrough). RTSubs shrinks its `<video>` to `12×12` (`opacity: 0.01`, keeping playback active behind a full-page white service tab cover) so ABR players drop to the lowest video bitrate, runs playback at `3×` speed with `preservesPitch = false` (automatically falling back to `2×` if the player clamps speed, stalls/rebuffers, or mutes audio), and resamples the captured audio cleanly back down to `1×` 16 kHz PCM in the AudioWorklet (`48 kHz / 3 = 16 kHz` exact 1:1 ratio!) before streaming into the local ASR server in **Studio Long-Chunk Mode** (`studioMode: true`, `studioChunkSec: 10`).
  2. **Foreground viewer tab:** RTSubs opens the same URL in a foreground viewer tab, holds it paused for ~3.5 s while the `3×` lead tab builds the 10 s cushion (`Buffering studio lookahead at 3.0× (4 / 10 s)...`), and automatically resumes playback once ready — rendering 100% definitive, zero-jitter cached subtitles as studio chunks finalize.
  3. **Sync, seeks & language re-sync:** Pausing or drifting throttles the lead tab automatically (`+4 s` / `+12 s` hysteresis); seeking to an already-cached timestamp plays immediately while seeking ahead re-buffers cleanly. If you change the player's audio language after starting, click **Re-sync lead tab (language)** in the popup to reload and re-align the lead tab.
  4. **Trade-offs & permissions:** On DRM sites, adds a ~3.5–5 s warm-up on start and uncached seeks and uses a second concurrent playback stream. Major streaming sites are pre-authorized; other websites request a one-time site permission on click.

## Tests

- `node scripts/test_*.mjs`: self-checks (overlay layout, browser engine segmenter, MSE stream, media navigation, usual speeds).
- `cd tests/e2e && npm install && npm test`: end-to-end tests in Chrome for Testing (Puppeteer, headless): the popup offers Buffer Transcribe on mock non-DRM MSE pages (top page, cross-origin iframe, click-to-play like ardmediathek.de, not-granted sites), Live Transcribe at the edge of mock live streams (growing or infinite duration) and Buffer Transcribe 5 min behind it, a delayed-live session that keeps subtitling the audio that keeps arriving (fake ASR on the beeps fixture), subtitle timing in Buffer Transcribe and a long cached cue fills a widened subtitle box. No ASR server needed.

## WebSocket / HTTP protocol

Both native servers expose the exact same local API on `127.0.0.1:8765`:

- `GET /health` → JSON status `{ ok, backend, platform, engine, model, wordTimestamps, diarization, models: { nano, 2bAvailable, 2bLoaded }, languages }`
- `WS /ws`:
  - **Client → Server (Binary):** 16 kHz mono signed 16-bit little-endian PCM (`s16le`)
  - **Client → Server (Text JSON):**
    - `{"type":"config","language":"auto","mode":"clean","qualityMode":"nano"|"hybrid"|"2b","scriptFilter":true,"studioMode":false,"studioChunkSec":10,"stepMs":300,"longStepMs":1200,"tailWindowSec":3.5,"silenceCommitMs":650,"maxWindowSec":22,"silenceThreshold":0.008}` (`studioChunkSec` is clamped to 5–30 s and applies when no `playheadSec` was sent)
    - `{"type":"mediaSync","currentTime":124.5,"playbackRate":1.0,"paused":false}` — anchor subtitle timestamps to video media time
    - `{"type":"mediaSync","playheadSec":118.2}` — buffer mode only: the video's playback position, which the streamed audio runs ahead of; studio chunks are then sized by that lead (see Buffer-mode chunking). Cleared by `reset`.
    - `{"type":"seek","currentTime":42.0}` — reset active audio window on seek while preserving learned speaker centroids
    - `{"type":"muteAsr","muted":true}` — pause/resume ASR inference during cached IndexedDB replay
    - `{"type":"reset"}` — reset timeline, audio buffer, and speaker clusters
    - `{"type":"flush"}` — finalize any buffered speech and reply with `{"type":"flushed"}`
  - **Server → Client (Text JSON):**
    - `{"type":"ready","backend":"...","platform":"...","engine":"...","model":"...","wordTimestamps":true,"diarization":"pyannote3+resnet34","qualityMode":"nano","models":{"nano":true,"2bAvailable":true,"2bLoaded":false}}` (sent on connect and updated whenever `qualityMode` changes)
    - `{"type":"subtitle","id":1,"confirmedText":"...","liveText":"...","text":"...","tier":"fast"|"long","modelTier":"nano"|"2b","isFinal":false,"startSec":12.340,"endSec":14.560,"speakerId":0,"latencyMs":16.2,"audioSec":2.22,"words":[{"text":"Hello","start":12.340,"end":12.610,"speakerId":0}]}` (`words` is included on both `tier: "long"` and `isFinal: true` updates)
    - `{"type":"flushed"}`
    - `{"type":"error","message":"..."}`
