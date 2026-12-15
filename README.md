# SubDat: subtitles for anything in your browser

**Subtitles for any video or audio in a browser tab, made on your own computer. Free, local, and built for language learners and for people who have trouble hearing.**

Watch a film in a language you're learning, a stream with no captions, a lecture with a thick accent. Transcribe podcasts and radio programs.

SubDat listens to the tab and puts subtitles over the video. Then you can double-click any word to see what it means.

It works on Netflix, Disney+, Prime Video, YouTube, Twitch, free streaming sites like Tubi, the on-demand and live players of national TV channels (ARD Mediathek, Mediaset and similar), podcast and radio sites, and most other sites that play video or audio in the browser.

## Why SubDat

- **Free.** No account, no subscription, no API key needed.
- **Local.** Speech recognition runs on your machine. Your audio never leaves it.
- **Works where captions don't.** Live streams, old uploads, regional TV, anything that has sound.
- **Literal transcription.** Most subtitles are not word for word, even when the audio isn't a dub, which frustrates serious learners. SubDat transcribes everything that is said. Like any AI model it can make mistakes, but accuracy is high.
- **A dictionary on every word.** Double-click a word in the subtitles to get its meaning, base form and grammar. Save it and export your list to Anki or Markdown.
- **Optional AI help.** Connect a local model (Ollama, LM Studio, llama.cpp) or a Gemini API key (free for basic usage) and words also get explanations that fit the sentence you heard. Skip it and everything else still works. Chrome's built-in model works with no setup, but it is weaker.
- **Subtitles ahead of the audio.** When possible, SubDat transcribes what the player has already buffered, so the text appears before the words are spoken. Otherwise, Live Transcribe is fast.
- **Built for vocabulary.** Build Anki decks or Markdown notes from the words and example sentences of the series you watch.
- **Lookup anywhere.** Option (Alt) + double-click a word on any web page, or right-click a selection, to look it up.

## Who it's for

**Language learners.** Read and hear at the same time, in the original language, on the shows you actually want to watch. Look up a word without pausing for a search tab, and build a vocabulary list from what you watch.

**Anyone who struggles to hear.** Get readable subtitles on videos that have none or bad auto-captions. You choose the size, position and background of the text.

## What you get

- Subtitles on any tab with audio, also in fullscreen. Move and resize the box, change the font size, line count and background.
- 14 languages plus automatic detection.
- Speaker colors, and `- ` dashes when people talk in turns (native engine).
- Cached replay: a video you already transcribed shows its subtitles instantly, with no transcription running.
- Delayed live: on a live stream, go back a few minutes and subtitles keep up with the broadcast.
- Export to `.srt` or `.txt`, import your own `.srt` (not on DRM sites, where subtitles are never written to disk).

## Requirements

Everything runs on your own computer, so it needs a reasonably capable one. These are rough estimates, not measured limits:

- **Minimum:** 8 GB of RAM and a recent computer with a GPU (an Apple Silicon Mac, or a PC with a dedicated or modern integrated GPU). The Nano model alone needs about 1 GB on disk.
- **Larger 2B model (optional):** 16 GB of RAM or more, and about 4.3 GB of disk.
- **Without a usable GPU** the browser engine falls back to the CPU, which is much slower. Subtitles may lag behind the audio. The Stats tab tells you when your machine can't keep up.

## Two engines

- **Browser engine (no install).** The Cohere Transcribe 2.0 Nano model runs inside the extension, on your GPU through WebGPU. It downloads once (about 376 MB, 547 MB on GPUs without `shader-f16`). Slower than native, and no speaker colors yet.
- **Native engine (faster, one-time install).** A small local server. Much faster, adds speaker colors and an optional larger 2B model. The extension starts and stops it for you.

The **Engine** setting is `Auto` (native if it's running, otherwise the browser model), `Native` or `Browser`.

## Install

1. Open `chrome://extensions` (or the Brave / Edge / Chromium equivalent), turn on **Developer mode**, click **Load unpacked** and pick the `extension/` folder of this repository.
2. A welcome page opens. Download the browser model there, or follow the steps for the native engine. You can reopen it from the popup (**Settings → Setup / engines**).
3. Optional, for the native engine:

   ```bash
   chmod +x setup.sh start-server.sh
   ./setup.sh
   ```

   You need macOS 26+ with Xcode 26+ on Apple Silicon, or Linux / WSL2 with a C toolchain (CUDA or ROCm optional), plus `git`, `python3` and a Chromium-based browser. The script builds the server, downloads the Nano model and the speaker models (~31 MB) and registers the server with your browsers. Flags:
   - `--with-2b`: also download the ~4.3 GB Cohere Transcribe 2.0 2B model (`models/cohere-transcribe-2.0`) for the **Balanced** and **Max Live** qualities
   - `--skip-model`: build only, skip the model downloads
   - `--backend cuda|rocm|blas|metal`: force a `cohere-asr.c` backend (non-macOS)
   - `--model 2b`: use the 2B model as the primary model for `cohere-asr.c`

## Using it

1. Open a tab with a video and click the **SubDat** toolbar icon. With the native engine the server starts by itself (the status pill goes green after a few seconds) and stops 5 minutes after the subtitles stop.
2. Pick the language and press the big button on the **Transcribe** tab:
   - **Buffer Transcribe** is offered on non-DRM sites. It transcribes ahead of the playhead from the player's own buffer: best quality, no lag. The tab shows a progress bar and the title of what's playing.
   - **Live Transcribe** transcribes the tab audio as you hear it, with a short delay. It's used on DRM sites, at the live edge of a stream, and wherever Buffer isn't available.
3. Hover the subtitles for their toolbar. Drag to move, **A- / A+** for font size, drag an edge for longer lines or more lines (2 to 5), double-click an edge to reset.
4. Double-click a word to look it up. Press Save to keep it. Your saved words live on the **Words** page, opened from the bar at the bottom of the popup.

### Words, dictionary and AI

Word lookups use the Wiktionary data published by [kaikki.org](https://kaikki.org/), so looking up a word sends that word (not your audio) to that site. The saved list shows each word with its context and a video frame, and you can export it as Anki (TSV) or Markdown.

To add AI notes, open **Settings** and choose a provider:

- **Local server:** Ollama, or any OpenAI-compatible server such as llama.cpp or LM Studio. It can run on another computer in your network.
- **Google Gemini:** cloud, with a free API key.

With a local model, nothing leaves your computer except the dictionary lookups above.

### Live streams

At the live edge only Live Transcribe is offered. Go back 5 to 10 minutes in the player (60 s or more, if the site lets you rewind) and the popup switches to Buffer Transcribe in *delayed live*, showing *N min behind live*. If you return to the live edge it keeps running, but subtitles may lag there.

### DRM sites (Netflix, Disney+, Prime Video)

Live Transcribe works everywhere. On DRM sites other than Netflix, **Buffer Transcribe (2nd tab)** gives cleaner subtitles: SubDat plays the video muted and fast in your current tab and opens a second tab where you watch, after a 3.5 to 5 s warm-up. Netflix doesn't allow this, so use Live Transcribe there.

Hide the button under **Settings → Extra buttons**. If you change the player's audio language afterwards, click **Re-sync lead tab (language)**.

### Embedded players

Some sites play video from another domain and need one more permission: click **Enable Buffer for this site** in the popup.

## Popup tabs

- **Transcribe:** start and stop, language, transcript mode (**Clean** drops fillers, **Verbatim** keeps them), a filter for stray characters from other scripts, progress and status.
- **Transcript:** the session text with Copy, Import .srt, Save .srt, Save .txt and cache clearing.
- **Settings:**
  - *Subtitle appearance:* caption lines, size, background opacity.
  - *Model & timing:* **Engine**, and **Model quality**, switchable mid-session: **Fast** (Nano everywhere), **Balanced** (Nano live, 2B for buffered and final text), **Max Live** (2B everywhere). The 2B qualities need `./setup.sh --with-2b` and fall back to Nano without it. **Live update cadence** is 250, 400 or 750 ms.
  - *Local ASR Server:* URL and a **Check** button.
  - *Extra buttons:* lead-tab re-sync (DRM sites), play cached subtitles.
- **Stats:** speed of the running session and the last 20 sessions. It turns red when transcription barely keeps up and suggests the native engine if the browser one is too slow.

## Supported languages

`auto` (automatic detection) plus the 14 Cohere Transcribe 2.0 languages: Arabic (`ar`), German (`de`), Greek (`el`), English (`en`), Spanish (`es`), French (`fr`), Italian (`it`), Japanese (`ja`), Korean (`ko`), Dutch (`nl`), Polish (`pl`), Portuguese (`pt`), Vietnamese (`vi`), Chinese (`zh`). Both engines support all of them.

**Interface language:** English, German, French, Italian and Spanish (Settings → Languages; by default the browser's). Every visible text lives in `extension/_locales/<lang>/messages.json` (Chrome's format, `$1` substitutions, `_one`/`_other` plural keys); `extension/i18n.js` serves them to every page and the video overlay. To add a language, translate `en/messages.json` into a new folder, add the code to `UI_LANGS` in `i18n.js` and to the popup's interface-language menu, then run `node scripts/test_locales.mjs` (same keys and placeholders as English, every key the code uses exists).

## Troubleshooting

- **Popup says "Auto-start unavailable":** the server launcher is not registered for this extension ID. Run `scripts/install-native-host.sh` and reload the extension. If you moved the repository folder or the extension has a different ID, run `scripts/install-native-host.sh <EXTENSION_ID>` (the ID is shown in `chrome://extensions`).
- **Server pill stays on *Starting server...* or turns red:** see the server log at `$TMPDIR/subdat-server.log` (`/tmp/subdat-server.log` if `TMPDIR` is unset).
- **Prefer starting the server yourself:** run `./start-server.sh` in a terminal; the extension uses it and never stops a server it did not start.
- **Buffer Transcribe falls back to Live on a non-DRM site:** the site probably plays the video in a player from another domain (e.g. `iene.mediaset.it` embeds `static3.mediasetplay.mediaset.it`). Click **Enable Buffer for this site**: it asks access for both domains and reloads the tab.
- **Buffer Transcribe is refused on a live stream:** you are at the live edge; go back 5–10 minutes in the player.
- **Windows (native engine):** auto-start is not supported yet; run the server under WSL2 with `./start-server.sh`.

---

# Technical details

## Architecture

```
Active Browser Tab Audio + Video Player State
  └─▶ Chrome Extension (MV3)
        ├─ popup/        Start/Stop, language, mode, latency, cache status, .srt/.txt export
        ├─ welcome/      First-run page: browser model download, native install steps, Engine setting
        ├─ background/   Stateless service worker + IndexedDB per-(title, language) subtitle cache
        ├─ offscreen/    chrome.tabCapture → speakers passthrough (no muting!)
        │                + AudioWorklet box-filtered 16 kHz mono Int16 PCM
        │                → WebSocket ws://127.0.0.1:8765/ws (or the in-browser engine)
        └─ content/      Video sync (Netflix / YouTube / HTML5 <video>), MSE hook
                         + Shadow DOM broadcast 2×42 overlay (speaker colors & dialogue dashes)
              ▲
              │ live confirmed/live text + 10 ms words + speakerId (JSON)
              │
Local Native ASR & Diarization Server (http://127.0.0.1:8765/health + ws://127.0.0.1:8765/ws)
  ├─ Shared:       server/common/ (CSubdatDiarizer — Pyannote 3.0 + WeSpeaker ResNet34-LM / CAM++ / acoustic fallback)
  ├─ macOS arm64:  server/mac/    (subdat-mac: Swift + CohereMetal GPU/ANE)
  └─ Other OSes:   server/other/  (subdat-server: C11 + libcohere_asr*.a — OpenBLAS / CUDA / ROCm / Metal)
```

ASR backends:
- **macOS (Apple Silicon):** [`BradleyFarquharson/cohere-metal`](https://github.com/BradleyFarquharson/cohere-metal) (Swift + Metal GPU kernels, optional Neural Engine encoder), plus `cohere-asr.c`'s Metal library for the optional 2B model.
- **Linux / Windows (WSL2) / other systems:** [`antirez/cohere-asr.c`](https://github.com/antirez/cohere-asr.c) (C11 with OpenBLAS CPU, CUDA, ROCm, or Metal).

At a glance:
- **Two-tier streaming ASR with 10 ms word timestamps:** fast short-chunk tail passes (~300 ms cadence) for the live edge, long-context passes (~1200 ms) with LocalAgreement-2 word locking and word-boundary sliding windows (see [below](#two-tier-streaming--diarization-pipeline)).
- **Runtime-switchable quality** (`qualityMode`: `nano` = Fast, `hybrid` = Balanced, `2b` = Max Live): Hybrid re-transcribes finalized pause and sliding-window commits with 2B for better final and `.srt` text. The 2B model (~4.3 GB) is **lazy-loaded** on first switch, so it costs no RAM while running Nano; without 2B weights both 2B modes fall back to Nano.
- **Optional off-script filtering** (`scriptFilter`): drops cross-script hallucination tokens and pure punctuation when a specific language is selected.
- **Adaptive noise-floor VAD:** a 50-frame rolling 20th-percentile energy tracker adapts to music, dialogue and ambient noise without clipping quiet speech.
- **Broadcast 2-line × 42-char rolling subtitles** in a fullscreen-safe Shadow DOM overlay, exported as clean `.srt` (and `.txt`). Buffered and cached subtitles, known whole in advance, are shown centered in even lines, each sentence on its own line while the box has room, a page at a time that stays up long enough to read.
- **Video time sync and cached replay:** tracks playback time, speed, pause and seeks on Netflix, Disney+, Prime Video, YouTube and any HTML5 `<video>`. Non-DRM cues are cached in IndexedDB per `(title, language)`; cached replay injects the overlay in cache-only mode (no capture, no server).

### Browser engine

`offscreen/browser-engine.js` is a WebSocket-shaped stand-in for the native server: `offscreen.js` picks it in `connectWebSocket()` (by the Engine setting, or in Auto when `/health` does not answer and the model is downloaded), and it speaks the same JSON protocol below. Its pipeline is simpler than native: adaptive energy VAD, one transcription per utterance (pause commit, ≤ 28 s windows) or per studio chunk in Buffer/Lookahead mode, word timestamps from the model's alignment, no diarization. It runs `onnx-community/cohere-transcribe-2.0-nano-ONNX` with the vendored `@huggingface/transformers` 4.3.2, with `cohere_asr_v2` ported from the unmerged transformers.js#1995 (marked `RTSUBS PATCH` in the vendored file; see `extension/vendor/README.md`), and ONNX Runtime Web loaded from the extension (MV3 forbids remote code).

### Overlay: engine and renderers

`content/overlay.js` is the engine (state, video sync, cached cue timing, MSE); once per frame it builds a small render model that `content/overlay-renderer.js` draws in a closed Shadow DOM, sending user actions (font size, resize, stop) back. The engine and its renderer live in the top frame. Embedded players that go fullscreen inside a cross-origin iframe get a second renderer in that frame (`content/overlay-frame-host.js`, registered for granted origins): the frame reports `FRAME_RENDERER_FULLSCREEN`, and the service worker relays the engine's models to that frame (`RENDER_MODEL`) and its actions back to the engine (`RENDERER_ACTION`). Without it, the top-frame renderer shows above the fullscreen iframe through the popover top layer.

## Buffer Transcribe (single-tab MSE pre-loading, non-DRM)

SubDat registers a lightweight `MAIN`-world `document_start` hook (`content/mse-hook.js`) that taps unencrypted `audio/*` MSE segments (`fMP4` / `WebM`) as the player buffers 15–60 s ahead. When no DRM is present (`video.mediaKeys`, `pssh`/`enca`/`sinf`, or WebM `ContentEncryption`), SubDat skips `tabCapture` and any second tab, decodes the buffered segments in-tab to 16 kHz PCM and streams them to the ASR engine in **Studio Long-Chunk Mode** (`studioMode: true`). Subtitles land in IndexedDB ahead of the playhead with **zero warm-up delay** and **no second stream**.

### Live streams

A live stream (ardmediathek.de/live, live sport, YouTube live) watched at its edge only has a few seconds buffered ahead, so there is nothing to pre-load. The hook flags a stream as live when its MediaSource duration is `Infinity`, or keeps growing at about real time (ARD and hls.js keep a finite duration that grows ~2 s per 2 s segment; a VOD declares its duration upfront), with under 30 s buffered ahead or a live edge (seekable end) well past the buffered end (`isLiveStream()` in `content/mse-hook.js`, checked by `node scripts/test_live_stream.mjs`), and reports how far the playhead is behind the edge. The popup then offers **Live Transcribe** with the tip *go back 5–10 min in the player to use Buffer Transcribe*; detection needs ~4–6 s of playback, and Buffer Transcribe requested at the edge of a stream recognised as live meanwhile is refused with an error.

### Delayed live

Go back 5–10 minutes in the player (anything 60 s or more behind the edge, if the site keeps a rewind window; ardmediathek.de keeps 2 h) and the player buffers ahead again, so the open popup switches to **Buffer Transcribe** (*Delayed live: 5 min behind live*). It runs like Buffer Transcribe on a video, except it never finishes: it keeps transcribing the audio the player appends as the stream goes on, shows *N min behind live* instead of a percentage, and keeps running if you return to the live edge, where subtitles may lag (the popup says so). Chunk size is bounded by how far the player buffers ahead: ardmediathek.de, 5 min back, buffered 10–40 s ahead within the first minute and 40–80 s after 1–3 min (network-dependent), so chunks grow from ~8 s to the full 25–28 s once it is ~30 s ahead. While the stream runs more than 34 s ahead of playback, a quiet gap between the player's top-ups does not commit the open window early (see below).

### Buffer-mode chunking

Contiguous segments stream into one server window (a seek/flush per segment would cut words at every segment boundary), and the extension reports the video position (`mediaSync` with `playheadSec`). The server sizes each chunk by its lead: it commits once the window holds `clamp(audio received ahead of playback − 3 s, 8 s, 28 s)`, cutting at the latest sentence end that leaves a 1.5–3 s tail (else any sentence end, else a word boundary). Right after a seek (no lead) the first chunk is short (~6 s committed); once the player has buffered well ahead chunks run to ~25 s; a machine that falls behind gets shorter chunks automatically. Only pauses of 2 s or more (scene changes) commit early, instead of the 650 ms live-mode pause. When the player stops appending for a segment's length + 2 s (paused, end of stream, a delayed live stream between top-ups) and the streamed audio is no more than 34 s ahead of playback (the longest chunk plus margin), the extension commits the open window but its last words (`flush` with `keepTail`): the next contiguous top-up continues them in the same window, so no word is cut at the end of a burst. The last 1.5–3 s are committed too (plain `flush`) only once playback is within 6 s of the end of the streamed audio. Further ahead it just waits for the next top-up. Segments are decoded in parallel but forwarded in append order, so a replayed buffer (up to 60 segments) stays one contiguous window.

## Studio Lookahead internals (DRM sites)

On DRM sites where two streams are allowed (Disney+, Prime Video and others; not Netflix), **Buffer Transcribe (2nd tab)** runs a muted `3×`/`2×` service tab feeding a foreground viewer tab:

1. **Muted `3×` service lead tab (with automatic `2×` fallback):** the current tab becomes the muted lead tab (`tabCapture` without speaker passthrough). SubDat shrinks its `<video>` to `12×12` (`opacity: 0.01`, playback kept active behind a full-page white service-tab cover, re-attached automatically if the player reloads) so ABR players drop to the lowest video bitrate, plays at `3×` with `preservesPitch = false` (falling back to `2×` if the player clamps speed, stalls/rebuffers, or mutes audio), and resamples the captured audio back to `1×` 16 kHz PCM in the AudioWorklet (`48 kHz / 3 = 16 kHz`, an exact 1:1 ratio) before streaming it to the ASR server in **Studio Long-Chunk Mode** (`studioMode: true`, `studioChunkSec: 10`).
2. **Foreground viewer tab:** SubDat opens the same URL in a foreground tab, holds it paused for ~3.5 s while the `3×` lead tab builds the 10 s cushion (`Buffering studio lookahead at 3.0× (4 / 10 s)...`), and resumes playback once ready, rendering definitive, jitter-free cached subtitles as studio chunks finalize.
3. **Sync, seeks and language re-sync:** pausing or drifting throttles the lead tab (`+4 s` / `+12 s` hysteresis); seeking to an already-cached time plays immediately, seeking ahead re-buffers. After changing the player's audio language, **Re-sync lead tab (language)** reloads and re-aligns the lead tab.
4. **Trade-offs and permissions:** a ~3.5–5 s warm-up on start and on uncached seeks, and a second concurrent playback stream. Major streaming sites are pre-authorized; other sites request a one-time site permission on click.

**DRM privacy:** on DRM sites SubDat never writes subtitles to disk. Buffered cues are encrypted in `chrome.storage.session` with a volatile non-extractable AES-256-GCM WebCrypto key and wiped 5 minutes after the tab closes (allowing accidental-close recovery); only a ±15 s sliding window reaches a closed, non-selectable Shadow DOM overlay; the popup transcript view and all `.srt`/`.txt`/clipboard exports are disabled; transcript text is redacted from `--verbose` server logs.

## Two-tier streaming & diarization pipeline

Cohere Transcribe 2.0 is a bidirectional encoder-decoder ASR model designed for full clips (up to 35 s). Because native GPU inference transcribes multi-second windows in tens of milliseconds, both native servers run the same streaming pipeline:

1. **Adaptive noise-floor VAD** estimates the background level from a 50-frame rolling 20th percentile so silent sections are skipped cleanly.
2. **Fast tail tier** transcribes the trailing ~3.5 s window every `stepMs` (default 300 ms) and merges new edge words onto the latest long-context hypothesis for instant display.
3. **Long-context refinement tier** re-transcribes the full active buffer every `longStepMs` (default 1200 ms) with 10 ms word timestamps, locks agreed prefix words (`confirmedText` vs `liveText`) via LocalAgreement-2, and slides the window on sentence/word boundaries during continuous speech.
4. **Natural pause commit** finalizes the active utterance after `silenceCommitMs` (default 650 ms) of silence.
5. **Hybrid sub-turn speaker diarization** runs **Pyannote Segmentation 3.0** (trailing 10 s window in read-only live passes when ≥ 0.45 s / 7200 samples; sliding 10 s windows on finalized commits), partitions words into atomic sub-turns on Pyannote speaker switches, sentence boundaries and ≥ 80 ms dialogue pauses (merging < 0.25 s fragments), extracts clean-frame masked **WeSpeaker ResNet34-LM** (or `CAM++` / `acoustic-fallback`) embeddings on sub-turns ≥ 0.25 s (ignoring overlapping speech), updates online speaker clusters only on finalized commits (keeping learned centroids across seeks), and stamps `speakerId` on every word (with throttled 400 ms read-only tail prediction for fast words). The overlay and `.srt` export turn speaker IDs into colors and `- ` dialogue dashes on rapid turns.

Diarization models are looked up in `~/.cache/subdat/` (`pyannote_segmentation_3_0.onnx`, `wespeaker_resnet34_lm.onnx`, then `wespeaker_campp.onnx`), unless `--diarizer-model` / `--diarizer-seg-model` (or `SUBDAT_DIARIZER_MODEL` / `SUBDAT_DIARIZER_SEG_MODEL`) say otherwise.

## Server auto-start (native messaging)

`scripts/install-native-host.sh` (run by `./setup.sh`) writes a native messaging host manifest named `com.subdat.server` for Chrome, Chrome Beta, Chromium, Brave and Edge, pointing at `scripts/native-host.sh` and allowing the unpacked extension ID (derived from the absolute path of `extension/`, or the IDs you pass as arguments).

1. When the popup finds `/health` offline, it sends `ENSURE_SERVER` to the service worker, which calls `chrome.runtime.connectNative('com.subdat.server')`.
2. Chrome launches `scripts/native-host.sh`, which runs `./start-server.sh` from the repository root (output in `$TMPDIR/subdat-server.log`), unless a server is already answering on `127.0.0.1:8765`.
3. The popup polls `/health` for up to 90 s while the model loads.
4. The open native port keeps the service worker alive. A `subdat-server-idle` alarm fires 5 minutes after the popup was last opened or subtitles were last stopped (re-arming while a capture runs); with no capture session running, the service worker disconnects the port.
5. When the port closes (idle timeout, extension reload, browser quit), the host stops the server. If the server dies on its own, the host exits too, so the next popup open relaunches it.

## What `./setup.sh` installs

- **On macOS (Apple Silicon, macOS 26+ / Xcode 26+):**
  - Clones `BradleyFarquharson/cohere-metal` into `vendor/cohere-metal` and `antirez/cohere-asr.c` into `vendor/cohere-asr.c`
  - Builds `vendor/cohere-asr.c/libcohere_asr_metal.a` for built-in optional 2B support, then builds `server/mac/.build/release/subdat-mac`
  - Exports Cohere Transcribe 2.0 Nano weights once to `~/.cache/cohere-metal/nano`
  - Installs `onnxruntime` into `vendor/cohere-metal/.venv` (if present) for neural diarization
- **On Linux / WSL2 / other systems:**
  - Clones `antirez/cohere-asr.c` into `vendor/cohere-asr.c`
  - Auto-detects `cuda` (`nvcc`), `rocm` (`hipcc`), or falls back to `blas` (OpenBLAS)
  - Builds `server/other/subdat-server*` linked with `CSubdatDiarizer`
  - Downloads Cohere Transcribe 2.0 Nano weights into `models/cohere-transcribe-2.0-nano`
- **On all platforms (unless `--skip-model` is passed):** downloads the **Pyannote Segmentation 3.0 + WeSpeaker ResNet34-LM** ONNX models (~31 MB) to `~/.cache/subdat/pyannote_segmentation_3_0.onnx` and `~/.cache/subdat/wespeaker_resnet34_lm.onnx` via `scripts/download_diarization.py` (`--embedding campp` / `--with-campp` for the legacy `wespeaker_campp.onnx`; `acoustic-fallback` when ONNX Runtime is unavailable).
- **On all platforms:** registers the native messaging host via `scripts/install-native-host.sh`.

## Running the server manually & server options

```bash
./start-server.sh
```

If `models/cohere-transcribe-2.0/config.json` is present (installed via `./setup.sh --with-2b`), `./start-server.sh` passes `--model-2b models/cohere-transcribe-2.0` on both macOS and other systems. The 2B model is lazy-loaded on first switch to Hybrid or 2B.

- **macOS (`subdat-mac`):** `--port 8765`, `--host 127.0.0.1`, `--model-dir PATH`, `--model-2b PATH` (or `COHERE_2B_DIR`), `--nano-only`, `--preload-2b`, `--encoder gpu|ane`, `--no-keep-warm`, `--diarizer-model PATH`, `--diarizer-seg-model PATH`, `--ort-lib PATH`, `--no-segmentation`, `--no-diarization`, `-v` / `--verbose` (or `SUBDAT_VERBOSE=1`)
- **Other (`subdat-server`):** `-d MODEL_DIR`, `--model-2b PATH` (or `COHERE_2B_DIR`), `--nano-only`, `--preload-2b`, `--port 8765`, `--host 127.0.0.1`, `-t THREADS`, `--diarizer-model PATH`, `--diarizer-seg-model PATH`, `--ort-lib PATH`, `--no-segmentation`, `--no-diarization`, `-v` / `--verbose` (or `SUBDAT_VERBOSE=1`)

`--verbose` logs per-pass timing, `model=nano|2b`, speaker similarity, script-filter drops and text previews to `stderr` (transcript text is redacted on DRM sites).

## WebSocket / HTTP protocol

Both native servers expose the same local API on `127.0.0.1:8765` (the in-browser engine speaks the same JSON messages without a socket):

- `GET /health` → JSON status `{ ok, backend, platform, engine, model, wordTimestamps, diarization, models: { nano, 2bAvailable, 2bLoaded }, languages }`
- `WS /ws`:
  - **Client → Server (Binary):** 16 kHz mono signed 16-bit little-endian PCM (`s16le`)
  - **Client → Server (Text JSON):**
    - `{"type":"config","language":"auto","mode":"clean","qualityMode":"nano"|"hybrid"|"2b","scriptFilter":true,"studioMode":false,"studioChunkSec":10,"stepMs":300,"longStepMs":1200,"tailWindowSec":3.5,"silenceCommitMs":650,"maxWindowSec":22,"silenceThreshold":0.008}` (`studioChunkSec` is clamped to 5–30 s and applies when no `playheadSec` was sent)
    - `{"type":"mediaSync","currentTime":124.5,"playbackRate":1.0,"paused":false}` — anchor subtitle timestamps to video media time
    - `{"type":"mediaSync","playheadSec":118.2}` — buffer mode only: the video's playback position, which the streamed audio runs ahead of; studio chunks are then sized by that lead (see [Buffer-mode chunking](#buffer-mode-chunking)). Cleared by `reset`.
    - `{"type":"seek","currentTime":42.0}` — reset the active audio window on seek while preserving learned speaker centroids
    - `{"type":"muteAsr","muted":true}` — pause/resume ASR inference during cached IndexedDB replay
    - `{"type":"reset"}` — reset timeline, audio buffer, and speaker clusters
    - `{"type":"flush"}` — finalize any buffered speech and reply with `{"type":"flushed"}`
    - `{"type":"flush","keepTail":true}` — buffer mode, between top-ups: finalize the buffered speech up to a word boundary but keep its last 1.5–3 s (nothing if under 4 s) in the window, so contiguous audio that follows continues it; replies `{"type":"flushed"}`. A server that ignores `keepTail` finalizes everything, as a plain `flush`.
  - **Server → Client (Text JSON):**
    - `{"type":"ready","backend":"...","platform":"...","engine":"...","model":"...","wordTimestamps":true,"diarization":"pyannote3+resnet34","qualityMode":"nano","models":{"nano":true,"2bAvailable":true,"2bLoaded":false}}` (sent on connect and whenever `qualityMode` changes)
    - `{"type":"subtitle","id":1,"confirmedText":"...","liveText":"...","text":"...","tier":"fast"|"long","modelTier":"nano"|"2b","isFinal":false,"startSec":12.340,"endSec":14.560,"speakerId":0,"latencyMs":16.2,"audioSec":2.22,"words":[{"text":"Hello","start":12.340,"end":12.610,"speakerId":0}]}` (`words` is included on both `tier: "long"` and `isFinal: true` updates)
    - `{"type":"flushed"}`
    - `{"type":"error","message":"..."}`

## Tests

- `for t in scripts/test_*.mjs; do node $t; done`: self-checks (overlay layout, subtitle cache, browser engine segmenter, MSE stream, live-stream detection, media navigation, usual speeds, interface translations).
- `cd tests/e2e && npm install && npm test`: end-to-end tests in Chrome for Testing (Puppeteer, headless): the popup offers Buffer Transcribe on mock non-DRM MSE pages (top page, cross-origin iframe, click-to-play like ardmediathek.de, not-granted sites), Live Transcribe at the edge of mock live streams (growing or infinite duration) and Buffer Transcribe 5 min behind it, a delayed-live session that keeps subtitling the audio that keeps arriving (fake ASR on the beeps fixture), subtitle timing in Buffer Transcribe, and a long cached cue filling a widened subtitle box. No ASR server needed.
- Diarizer C tests: `server/common/tests/test_diarizer.c` and `diarizer_cli.c` (real-model checks use the models in `~/.cache/subdat`).

---

## Author & license

SubDat is written and maintained by Giovanni Alzetta. Licensed under the GNU AGPL-3.0 (see [LICENSE](LICENSE)); third-party components keep their own licenses (see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)).
