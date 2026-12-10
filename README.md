# RTSubs — Real-Time Local Browser Subtitles

Real-time, 100% local subtitles for any browser tab's audio output using **Cohere Transcribe 2.0** and local **WeSpeaker CAM++** speaker diarization:

- **macOS (Apple Silicon):** powered by [`BradleyFarquharson/cohere-metal`](https://github.com/BradleyFarquharson/cohere-metal) (native Swift + hand-written Metal GPU kernels, optional Neural Engine encoder).
- **Linux / Windows (WSL2) / other systems:** powered by [`antirez/cohere-asr.c`](https://github.com/antirez/cohere-asr.c) (native C11 with OpenBLAS CPU, CUDA, ROCm, or Metal).
- **Shared C11 Speaker Diarizer:** `server/common/` (`CRtsubsDiarizer`) extracts Kaldi 80-bin Log-Mel features and runs **WeSpeaker CAM++** (`~28 MB`, Apache-2.0 / CC-BY-4.0) via dynamically loaded ONNX Runtime, with an automatic lightweight acoustic-clustering fallback when ONNX Runtime is unavailable.

No cloud API keys, no audio leaves your machine, and the Chrome extension automatically works with whichever local backend is running.

---

## Key Features

- **Two-tier streaming ASR + 10 ms word timestamps:** Fast short-chunk tail passes (~300 ms cadence) deliver instant live edge words, while periodic long-context passes (~1200 ms cadence) refine accuracy with LocalAgreement-2 word locking, word-boundary sliding windows, and 10 ms word-level timestamps.
- **Runtime-switchable Model quality (Nano / Hybrid / 2B):** Switch directly in the extension popup between **Fast (Nano)**, **Hybrid (Nano live + 2B review)**, and **Definitive (2B only)**. The optional 2B model (~4.3 GB) is **lazy-loaded** on first switch to Hybrid or 2B, using zero extra RAM when running Nano.
- **Optional off-script noise filtering:** Enable or disable **Filter off-script noise** (`scriptFilter`) in the popup to drop cross-script hallucinations and pure punctuation artifacts when a specific language is selected.
- **Adaptive noise-floor VAD:** A 50-frame rolling 20th-percentile energy tracker adapts automatically to music, dialogue, and ambient background noise without clipping quiet speech.
- **Broadcast 2-line × 42-char rolling subtitles + `.srt` export:** The fullscreen-safe Shadow DOM overlay formats live and committed speech into broadcast-style 2-line × 42-character cues and exports clean `.srt` (plus plain `.txt`) transcripts from the popup.
- **Video time sync & instant cached replay (hardened ephemeral RAM on DRM sites):** Automatically tracks playback time, speed, pause, and seeks on **Netflix**, **Disney+**, **Prime Video**, **YouTube**, and any **HTML5 `<video>`** element. Non-DRM cues are cached locally in IndexedDB per `(title, language)`. On DRM-protected sites, RTSubs never writes subtitles to disk, encrypts buffered cues in `chrome.storage.session` with a volatile non-extractable AES-256-GCM WebCrypto key, wipes them automatically 5 minutes after closing the tab (allowing accidental-close recovery), delivers only a ±15 s sliding window to a closed non-selectable Shadow DOM overlay, suppresses the popup transcript view and all `.srt`/`.txt`/clipboard exports, and redacts transcript text from `--verbose` local server logs.
- **Single-tab Buffer Subs (`3×` pre-transcribe) & offline replay:** Click **Buffer Subs (3× · 1 tab)** to pre-transcribe an entire video in a single muted tab (auto-falls back to `2×` if clamped, restores automatically at the end) without triggering concurrent-stream limits, then rewatch natively with **Play Cached Subtitles** — no local ASR server needed during playback. On non-DRM sites you can also import/export `.srt` files.
- **Optional Studio Lookahead mode (single-tab MSE pre-load on YouTube / non-DRM; dual-tab `3×`/`2×` on DRM):** On unencrypted MSE players like **YouTube**, RTSubs intercepts audio segments directly as the player buffers 15–60 s ahead, decodes them in-tab, and transcribes clean long chunks in a **single tab** with zero warm-up wait. On DRM sites where two streams are allowed, dual-play Studio Lookahead runs a muted `3×`/`2×` service tab (`12×12` video behind a white cover, automatically re-attached if the player reloads) feeding a foreground viewer tab.
- **Local speaker diarization (WeSpeaker CAM++):** Partitions turns on pauses and sentence boundaries, clusters speakers locally per session (preserving learned speaker centroids across seeks), and renders distinct **speaker colors** and `- ` **dialogue dashes** on rapid speaker turns in both the live overlay and `.srt` export.

---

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
  ├─ Shared:       server/common/ (CRtsubsDiarizer — WeSpeaker CAM++ ONNX / acoustic fallback)
  ├─ macOS arm64:  server/mac/    (Swift + CohereMetal GPU/ANE)
  └─ Other OSes:   server/other/  (C11 + libcohere_asr*.a — OpenBLAS / CUDA / ROCm / Metal)
```

### Two-Tier Streaming & Diarization Pipeline
Cohere Transcribe 2.0 is a bidirectional encoder-decoder ASR model designed for full clips (up to 35 s). Because native GPU inference transcribes multi-second windows in tens of milliseconds, both servers run the same streaming pipeline:
1. **Adaptive noise-floor VAD** estimates background level from a 50-frame rolling 20th percentile so silent sections are skipped cleanly.
2. **Fast tail tier** transcribes the trailing ~3.5 s window every `stepMs` (default 300 ms) and merges new edge words onto the latest long-context hypothesis for instant display.
3. **Long-context refinement tier** re-transcribes the full active buffer every `longStepMs` (default 1200 ms) with 10 ms word timestamps, locks agreed prefix words (`confirmedText` vs `liveText`) via LocalAgreement-2, and slides the window cleanly on sentence/word boundaries during continuous speech.
4. **Natural pause commit** finalizes the active utterance after `silenceCommitMs` (default 650 ms) of silence.
5. **Turn-level speaker diarization** slices each acoustic turn (pause gap ≥ 0.30 s or sentence-ending punctuation after ≥ 0.55 s) from the 16 kHz buffer, extracts WeSpeaker CAM++ embeddings when ≥ 0.45 s (7200 samples), updates online speaker centroids, and stamps `speakerId` on every word (propagating the last speaker to fast tail words).

---

## Quick Start

### 1. Build the backend & download/export the models

```bash
chmod +x setup.sh start-server.sh
./setup.sh
```

What `./setup.sh` does automatically:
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
  - Downloads the WeSpeaker CAM++ ONNX model (`~28 MB`, Apache-2.0 / CC-BY-4.0) to `~/.cache/rtsubs/wespeaker_campp.onnx` via `scripts/download_diarization.py`

Optional flags for `./setup.sh`:
- `./setup.sh --with-2b` — also download the ~4.3 GB Cohere Transcribe 2.0 2B model into `models/cohere-transcribe-2.0` to unlock **Hybrid (Nano live + 2B review)** and **Definitive (2B only)** modes
- `./setup.sh --skip-model` — build binary only (skip ASR & diarization model downloads)
- `./setup.sh --backend cuda` / `rocm` / `blas` / `metal` — override auto-detected `cohere-asr.c` backend
- `./setup.sh --model 2b` — download the full 2B model as the primary model for `cohere-asr.c`

### 2. Start the local ASR server

```bash
./start-server.sh
```

If `models/cohere-transcribe-2.0/config.json` is present (installed via `./setup.sh --with-2b`), `./start-server.sh` automatically passes `--model-2b models/cohere-transcribe-2.0` on both macOS and other systems. The 2B model is **lazy-loaded** on first switch to Hybrid or 2B, so it consumes zero extra RAM unless selected.

Server options:
- **macOS (`rtsubs-mac`):** `--port 8765`, `--host 127.0.0.1`, `--model-dir PATH`, `--model-2b PATH` (or `COHERE_2B_DIR`), `--nano-only`, `--preload-2b`, `--encoder gpu|ane`, `--no-keep-warm`, `--diarizer-model PATH`, `--ort-lib PATH`, `--no-diarization`, `-v` / `--verbose` (or `RTSUBS_VERBOSE=1`)
- **Other (`rtsubs-server`):** `-d MODEL_DIR`, `--model-2b PATH` (or `COHERE_2B_DIR`), `--nano-only`, `--preload-2b`, `--port 8765`, `--host 127.0.0.1`, `-t THREADS`, `--diarizer-model PATH`, `--ort-lib PATH`, `--no-diarization`, `-v` / `--verbose` (or `RTSUBS_VERBOSE=1`)

### 3. Load the Chrome Extension

1. Open `chrome://extensions` in Chrome (or Chromium / Brave / Edge).
2. Enable **Developer mode** (top right).
3. Click **Load unpacked** and select the `extension/` folder in this repository.
4. Open any tab with audio (Netflix, YouTube, Twitch, Google Meet, podcast, or any HTML5 `<video>`), click the **RTSubs** toolbar icon, confirm the green backend badge, and click **Start Live Subtitles**.

### Popup Quality & Filtering Options

- **Model quality** (switchable live during a session):
  - **Fast (Nano):** Uses Cohere Transcribe 2.0 Nano for all live and finalized passes for minimum latency and memory footprint.
  - **Hybrid (Nano live + 2B review):** Uses Nano for instant live edge updates while re-transcribing finalized pause and sliding-window commits with Cohere Transcribe 2.0 2B for higher final accuracy and `.srt` quality (lazy-loads 2B on first switch).
  - **Definitive (2B only):** Runs Cohere Transcribe 2.0 2B for all passes (falls back gracefully to Nano if 2B weights are not installed).
- **Filter off-script noise:** Optional toggle (enabled by default) that filters out cross-script hallucination tokens and pure punctuation noise whenever a specific language (other than `auto`) is selected.
- **Verbose server diagnostics (`--verbose` / `-v`):** Logs per-pass timing, `model=nano|2b`, speaker similarity, script-filter drops, and text previews to `stderr`.

### Offline Cached Playback & `.srt` Import

- **Offline replay:** Whenever cached subtitles exist for the active video and selected language (Netflix, Disney+, Prime Video, YouTube, or any HTML5 `<video>`), the popup surfaces **Play Cached Subtitles (Offline)**. Clicking it injects the overlay directly in cache-only mode with zero audio capture and no local ASR server required.
- **`.srt` import & export:** Click **Import .srt** in the Session Transcript card to load an external `.srt` file directly into IndexedDB for the current video and language (supporting multi-speaker `- ` dialogue lines), or **Save .srt** to export your session transcript.

### Optional Studio Lookahead Mode (Single-Tab MSE Pre-Load & DRM `3×`/`2×` Fallback)

For maximum subtitle accuracy with zero live-edge jitter, check **Lookahead delay (~10 s buffer, up to 3× capture) — clean long chunks** in the popup before clicking **Start**:

- **Non-DRM MSE sites (YouTube, etc.) — Single-Tab Pre-Loading:** RTSubs registers a lightweight `MAIN`-world `document_start` hook (`content/mse-hook.js`) that taps unencrypted `audio/*` MSE segments (`fMP4` / `WebM`) as the player naturally buffers 15–60 s ahead. Whenever no DRM (`video.mediaKeys`, `pssh`/`enca`/`sinf`, or WebM `ContentEncryption`) is present, RTSubs automatically skips opening a second tab and skips `tabCapture`, decoding buffered audio segments in-tab to 16 kHz PCM and streaming them into the local ASR server in **Studio Long-Chunk Mode** (`studioMode: true`). Subtitles land in IndexedDB ahead of the playhead with **zero warm-up delay** and **no second stream**.
- **DRM sites (Netflix, Disney+, Prime Video) — Muted `3×`/`2×` Service Tab Fallback:**
  1. **Muted `3×` service lead tab (with automatic `2×` fallback):** Your current tab becomes the muted lead tab (`tabCapture` without speaker passthrough). RTSubs shrinks its `<video>` to `12×12` (`opacity: 0.01`, keeping playback active behind a full-page white service tab cover) so ABR players drop to the lowest video bitrate, runs playback at `3×` speed with `preservesPitch = false` (automatically falling back to `2×` if the player clamps speed, stalls/rebuffers, or mutes audio), and resamples the captured audio cleanly back down to `1×` 16 kHz PCM in the AudioWorklet (`48 kHz / 3 = 16 kHz` exact 1:1 ratio!) before streaming into the local ASR server in **Studio Long-Chunk Mode** (`studioMode: true`, `studioChunkSec: 10`).
  2. **Foreground viewer tab:** RTSubs opens the same URL in a foreground viewer tab, holds it paused for ~3.5 s while the `3×` lead tab builds the 10 s cushion (`Buffering studio lookahead at 3.0× (4 / 10 s)...`), and automatically resumes playback once ready — rendering 100% definitive, zero-jitter cached subtitles as studio chunks finalize.
  3. **Sync, seeks & language re-sync:** Pausing or drifting throttles the lead tab automatically (`+4 s` / `+12 s` hysteresis); seeking to an already-cached timestamp plays immediately while seeking ahead re-buffers cleanly. If you change the player's audio language after starting, click **Re-sync lead tab (language)** in the popup to reload and re-align the lead tab.
  4. **Trade-offs & permissions:** On DRM sites, adds a ~3.5–5 s warm-up on start and uncached seeks and uses a second concurrent playback stream. Major streaming sites are pre-authorized; other websites request a one-time site permission on click.

---

## Supported Languages

Both backends support `auto` (automatic language detection) plus all 14 Cohere Transcribe 2.0 languages:
Arabic (`ar`), German (`de`), Greek (`el`), English (`en`), Spanish (`es`), French (`fr`), Italian (`it`), Japanese (`ja`), Korean (`ko`), Dutch (`nl`), Polish (`pl`), Portuguese (`pt`), Vietnamese (`vi`), and Chinese (`zh`).

---

## WebSocket / HTTP Protocol

Both native servers expose the exact same local API on `127.0.0.1:8765`:

- `GET /health` → JSON status `{ ok, backend, platform, engine, model, wordTimestamps, diarization, models: { nano, 2bAvailable, 2bLoaded }, languages }`
- `WS /ws`:
  - **Client → Server (Binary):** 16 kHz mono signed 16-bit little-endian PCM (`s16le`)
  - **Client → Server (Text JSON):**
    - `{"type":"config","language":"auto","mode":"clean","qualityMode":"nano"|"hybrid"|"2b","scriptFilter":true,"studioMode":false,"studioChunkSec":10,"stepMs":300,"longStepMs":1200,"tailWindowSec":3.5,"silenceCommitMs":650,"maxWindowSec":22,"silenceThreshold":0.008}`
    - `{"type":"mediaSync","currentTime":124.5,"playbackRate":1.0,"paused":false}` — anchor subtitle timestamps to video media time
    - `{"type":"seek","currentTime":42.0}` — reset active audio window on seek while preserving learned speaker centroids
    - `{"type":"muteAsr","muted":true}` — pause/resume ASR inference during cached IndexedDB replay
    - `{"type":"reset"}` — reset timeline, audio buffer, and speaker clusters
    - `{"type":"flush"}` — finalize any buffered speech and reply with `{"type":"flushed"}`
  - **Server → Client (Text JSON):**
    - `{"type":"ready","backend":"...","platform":"...","engine":"...","model":"...","wordTimestamps":true,"diarization":"wespeaker-cam++","qualityMode":"nano","models":{"nano":true,"2bAvailable":true,"2bLoaded":false}}` (sent on connect and updated whenever `qualityMode` changes)
    - `{"type":"subtitle","id":1,"confirmedText":"...","liveText":"...","text":"...","tier":"fast"|"long","modelTier":"nano"|"2b","isFinal":false,"startSec":12.340,"endSec":14.560,"speakerId":0,"latencyMs":16.2,"audioSec":2.22,"words":[{"text":"Hello","start":12.340,"end":12.610,"speakerId":0}]}` (`words` is included on both `tier: "long"` and `isFinal: true` updates)
    - `{"type":"flushed"}`
    - `{"type":"error","message":"..."}`
