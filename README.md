# RTSubs — Real-Time Local Browser Subtitles

Real-time, 100% local subtitles for any browser tab's audio output using **Cohere Transcribe 2.0**:

- **macOS (Apple Silicon):** powered by [`BradleyFarquharson/cohere-metal`](https://github.com/BradleyFarquharson/cohere-metal) (native Swift + hand-written Metal GPU kernels, optional Neural Engine encoder).
- **Linux / Windows (WSL2) / other systems:** powered by [`antirez/cohere-asr.c`](https://github.com/antirez/cohere-asr.c) (native C11 with OpenBLAS CPU, CUDA, or ROCm).

No cloud API keys, no audio leaves your machine, and the Chrome extension automatically works with whichever local backend is running.

---

## Architecture

```
Active Browser Tab Audio
  └─▶ Chrome Extension (MV3)
        ├─ popup/        Start/Stop, language, mode, latency, transcript export
        ├─ background/   Stateless service worker (chrome.storage.session)
        ├─ offscreen/    chrome.tabCapture → speakers passthrough (no muting!)
        │                + AudioWorklet box-filtered 16 kHz mono Int16 PCM
        │                → WebSocket ws://127.0.0.1:8765/ws
        └─ content/      Shadow DOM floating subtitle overlay (fullscreen-safe Popover)
              ▲
              │ live partial + committed utterances (JSON)
              │
Local Native ASR Server (http://127.0.0.1:8765/health + ws://127.0.0.1:8765/ws)
  ├─ macOS arm64:  server/mac/   (Swift + CohereMetal GPU/ANE)
  └─ Other OSes:   server/other/ (C11 + libcohere_asr*.a — OpenBLAS / CUDA / ROCm)
```

### Real-Time Streaming Strategy
Cohere Transcribe 2.0 is a bidirectional encoder-decoder ASR model designed for full clips (up to 35 s). Because `cohere-metal` transcribes a 6-second clip in ~15 ms (and `cohere-asr.c` GPU builds are similarly fast), both servers run an identical rolling-window pipeline:
1. **Energy VAD** skips digital/ambient silence when idle.
2. **Live partials** re-transcribe the active utterance every `stepMs` (default 400 ms) so text appears in real time and punctuation/homophones refine smoothly in place.
3. **Natural pause commit** finalizes the utterance after ~650 ms of silence and advances to a new cue.
4. **Max-window split** finds the quietest 100 ms frame in the final 2.5 s when continuous speech reaches 12 s, committing cleanly without cutting mid-word.

---

## Quick Start

### 1. Build the backend & download/export the model

```bash
chmod +x setup.sh start-server.sh
./setup.sh
```

What `./setup.sh` does automatically:
- **On macOS (Apple Silicon, macOS 26+ / Xcode 26+):**
  - Clones `BradleyFarquharson/cohere-metal` into `vendor/cohere-metal`
  - Builds `server/mac/.build/release/rtsubs-mac`
  - Exports Cohere Transcribe 2.0 Nano weights once to `~/.cache/cohere-metal/nano`
- **On Linux / WSL2 / other systems:**
  - Clones `antirez/cohere-asr.c` into `vendor/cohere-asr.c`
  - Auto-detects `cuda` (`nvcc`), `rocm` (`hipcc`), or falls back to `blas` (OpenBLAS)
  - Builds `server/other/rtsubs-server*`
  - Downloads Cohere Transcribe 2.0 Nano weights into `models/cohere-transcribe-2.0-nano`

Optional flags for `./setup.sh`:
- `./setup.sh --skip-model` — build binary only (if you already have weights)
- `./setup.sh --backend cuda` / `rocm` / `blas` — override auto-detected `cohere-asr.c` backend
- `./setup.sh --model 2b` — download the full 2B model for `cohere-asr.c`

### 2. Start the local ASR server

```bash
./start-server.sh
```

Server options:
- **macOS (`rtsubs-mac`):** `--port 8765`, `--host 127.0.0.1`, `--model-dir PATH`, `--encoder gpu|ane`, `--no-keep-warm`
- **Other (`rtsubs-server`):** `-d MODEL_DIR`, `--port 8765`, `--host 127.0.0.1`, `-t THREADS`

### 3. Load the Chrome Extension

1. Open `chrome://extensions` in Chrome (or Chromium / Brave / Edge).
2. Enable **Developer mode** (top right).
3. Click **Load unpacked** and select the `extension/` folder in this repository.
4. Open any tab with audio (YouTube, Twitch, Google Meet, podcast, etc.), click the **RTSubs** toolbar icon, confirm the green backend badge, and click **Start Live Subtitles**.

---

## Supported Languages

Both backends support `auto` (automatic language detection) plus all 14 Cohere Transcribe 2.0 languages:
Arabic (`ar`), German (`de`), Greek (`el`), English (`en`), Spanish (`es`), French (`fr`), Italian (`it`), Japanese (`ja`), Korean (`ko`), Dutch (`nl`), Polish (`pl`), Portuguese (`pt`), Vietnamese (`vi`), and Chinese (`zh`).

---

## WebSocket / HTTP Protocol

Both native servers expose the exact same local API on `127.0.0.1:8765`:

- `GET /health` → JSON status `{ ok, backend, platform, engine, model, languages }`
- `WS /ws`:
  - **Client → Server (Binary):** 16 kHz mono signed 16-bit little-endian PCM (`s16le`)
  - **Client → Server (Text JSON):**
    - `{"type":"config","language":"auto","mode":"clean","stepMs":400,"silenceCommitMs":650,"maxWindowSec":12,"silenceThreshold":0.008}`
    - `{"type":"reset"}` / `{"type":"flush"}`
  - **Server → Client (Text JSON):**
    - `{"type":"ready","backend":"...","engine":"...","model":"..."}`
    - `{"type":"subtitle","id":1,"text":"...","isFinal":false,"latencyMs":16.2,"audioSec":2.4}`
    - `{"type":"error","message":"..."}`
