# RTSubs — Real-Time Local Browser Subtitles

Real-time, 100% local subtitles for any browser tab's audio output using **Cohere Transcribe 2.0** and local **WeSpeaker CAM++** speaker diarization:

- **macOS (Apple Silicon):** powered by [`BradleyFarquharson/cohere-metal`](https://github.com/BradleyFarquharson/cohere-metal) (native Swift + hand-written Metal GPU kernels, optional Neural Engine encoder).
- **Linux / Windows (WSL2) / other systems:** powered by [`antirez/cohere-asr.c`](https://github.com/antirez/cohere-asr.c) (native C11 with OpenBLAS CPU, CUDA, ROCm, or Metal).
- **Shared C11 Speaker Diarizer:** `server/common/` (`CRtsubsDiarizer`) extracts Kaldi 80-bin Log-Mel features and runs **WeSpeaker CAM++** (`~28 MB`, Apache-2.0 / CC-BY-4.0) via dynamically loaded ONNX Runtime, with an automatic lightweight acoustic-clustering fallback when ONNX Runtime is unavailable.

No cloud API keys, no audio leaves your machine, and the Chrome extension automatically works with whichever local backend is running.

---

## Key Features

- **Two-tier streaming ASR + 10 ms word timestamps:** Fast short-chunk tail passes (~300 ms cadence) deliver instant live edge words, while periodic long-context passes (~1200 ms cadence) refine accuracy with LocalAgreement-2 word locking, word-boundary sliding windows, and 10 ms word-level timestamps.
- **Adaptive noise-floor VAD:** A 50-frame rolling 20th-percentile energy tracker adapts automatically to music, dialogue, and ambient background noise without clipping quiet speech.
- **Broadcast 2-line × 42-char rolling subtitles + `.srt` export:** The fullscreen-safe Shadow DOM overlay formats live and committed speech into broadcast-style 2-line × 42-character cues and exports clean `.srt` (plus plain `.txt`) transcripts from the popup.
- **Video time sync & instant IndexedDB cached replay:** Automatically tracks playback time, speed, pause, and seeks on **Netflix**, **YouTube**, and any **HTML5 `<video>`** element. Committed cues are cached locally in IndexedDB per `(title, language)`; seeking back or rewatching replays cached subtitles at 0 ms latency while muting redundant ASR inference.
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
  - Clones `BradleyFarquharson/cohere-metal` into `vendor/cohere-metal`
  - Builds `server/mac/.build/release/rtsubs-mac`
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
- `./setup.sh --skip-model` — build binary only (skip ASR & diarization model downloads)
- `./setup.sh --backend cuda` / `rocm` / `blas` / `metal` — override auto-detected `cohere-asr.c` backend
- `./setup.sh --model 2b` — download the full 2B model for `cohere-asr.c`

### 2. Start the local ASR server

```bash
./start-server.sh
```

Server options:
- **macOS (`rtsubs-mac`):** `--port 8765`, `--host 127.0.0.1`, `--model-dir PATH`, `--encoder gpu|ane`, `--no-keep-warm`, `--diarizer-model PATH`, `--ort-lib PATH`, `--no-diarization`
- **Other (`rtsubs-server`):** `-d MODEL_DIR`, `--port 8765`, `--host 127.0.0.1`, `-t THREADS`, `--diarizer-model PATH`, `--ort-lib PATH`, `--no-diarization`

### 3. Load the Chrome Extension

1. Open `chrome://extensions` in Chrome (or Chromium / Brave / Edge).
2. Enable **Developer mode** (top right).
3. Click **Load unpacked** and select the `extension/` folder in this repository.
4. Open any tab with audio (Netflix, YouTube, Twitch, Google Meet, podcast, or any HTML5 `<video>`), click the **RTSubs** toolbar icon, confirm the green backend badge, and click **Start Live Subtitles**.

---

## Supported Languages

Both backends support `auto` (automatic language detection) plus all 14 Cohere Transcribe 2.0 languages:
Arabic (`ar`), German (`de`), Greek (`el`), English (`en`), Spanish (`es`), French (`fr`), Italian (`it`), Japanese (`ja`), Korean (`ko`), Dutch (`nl`), Polish (`pl`), Portuguese (`pt`), Vietnamese (`vi`), and Chinese (`zh`).

---

## WebSocket / HTTP Protocol

Both native servers expose the exact same local API on `127.0.0.1:8765`:

- `GET /health` → JSON status `{ ok, backend, platform, engine, model, wordTimestamps, diarization, languages }`
- `WS /ws`:
  - **Client → Server (Binary):** 16 kHz mono signed 16-bit little-endian PCM (`s16le`)
  - **Client → Server (Text JSON):**
    - `{"type":"config","language":"auto","mode":"clean","stepMs":300,"longStepMs":1200,"tailWindowSec":3.5,"silenceCommitMs":650,"maxWindowSec":22,"silenceThreshold":0.008}`
    - `{"type":"mediaSync","currentTime":124.5,"playbackRate":1.0,"paused":false}` — anchor subtitle timestamps to video media time
    - `{"type":"seek","currentTime":42.0}` — reset active audio window on seek while preserving learned speaker centroids
    - `{"type":"muteAsr","muted":true}` — pause/resume ASR inference during cached IndexedDB replay
    - `{"type":"reset"}` — reset timeline, audio buffer, and speaker clusters
    - `{"type":"flush"}` — finalize any buffered speech and reply with `{"type":"flushed"}`
  - **Server → Client (Text JSON):**
    - `{"type":"ready","backend":"...","platform":"...","engine":"...","model":"...","wordTimestamps":true,"diarization":"wespeaker-cam++"}`
    - `{"type":"subtitle","id":1,"confirmedText":"...","liveText":"...","text":"...","tier":"fast"|"long","isFinal":false,"startSec":12.340,"endSec":14.560,"speakerId":0,"latencyMs":16.2,"audioSec":2.22,"words":[{"text":"Hello","start":12.340,"end":12.610,"speakerId":0}]}` (`words` is included on both `tier: "long"` and `isFinal: true` updates)
    - `{"type":"flushed"}`
    - `{"type":"error","message":"..."}`
