# SubDat User Guide

This guide walks through setting up SubDat, using the popup and subtitle overlay, looking up words with dictionary and AI notes, organizing your saved vocabulary, and handling special sites like live streams and DRM streaming platforms.

For a quick overview and installation steps, see [README.md](README.md). For architecture, protocol, and tests, see [SOME_TECHNICAL_DETAILS.md](SOME_TECHNICAL_DETAILS.md).

---

## 1. Welcome page & choosing an engine

When you first load the extension, the **Welcome** page opens (you can reopen it anytime from **Settings → Setup / engines**):

<img src="img/welcome-setup.png" alt="SubDat Welcome page for choosing Browser or Local engine" width="720" />

SubDat supports two local transcription engines:

- **Browser engine (no install):** Runs Cohere Transcribe 2.0 Nano directly inside the extension on your GPU via WebGPU. It downloads once (~376 MB, or ~547 MB on GPUs without `shader-f16`). Slower than native, and no speaker colors yet.
- **Native engine (faster, one-time install):** A small local companion server installed via `./setup.sh`. Much faster, adds speaker colors and turn dashes (`- `), and supports the optional larger 2B model. The extension starts and stops it automatically.

The **Engine** setting lets you choose:
- **Auto:** Uses the local app when available, otherwise falls back to the browser model.
- **Native:** Local app only.
- **Browser:** Browser model only.

### Requirements

Everything runs on your own computer:

- **Minimum:** 8 GB of RAM and a recent computer with a GPU (an Apple Silicon Mac, or a PC with a dedicated or modern integrated GPU). The Nano model needs about 1 GB on disk.
- **Optional 2B model:** 16 GB of RAM or more, and about 2.2 GB of disk on a Mac, 4.3 GB on other systems.
- **Without a usable GPU:** The browser engine falls back to the CPU, which is much slower and subtitles may lag behind the audio. Check the **Stats** tab to see if your machine is keeping up.

### Native engine install options (`./setup.sh`)

You need macOS 26+ with Xcode 26+ on Apple Silicon, or Linux / WSL2 with a C toolchain (CUDA or ROCm optional), plus `git`, `python3`, and a Chromium-based browser.

```bash
./setup.sh
```

Useful flags:
- `--with-2b` — also download the Cohere Transcribe 2.0 2B model (~2.2 GB on a Mac, ~4.3 GB on other systems) for **Balanced** and **Max Live** qualities.
- `--skip-model` — build only, skip model downloads.
- `--backend cuda|rocm|blas|metal` — force a `cohere-asr.c` backend (non-macOS).
- `--model 2b` — use the 2B model as the primary model for `cohere-asr.c`.

---

## 2. The extension popup

Click the **SubDat** toolbar icon on any tab with video or audio. With the native engine, the server starts automatically (the status pill turns green after a few seconds) and shuts down 5 minutes after subtitles stop.

### Transcribe

Pick the spoken language (or leave **Auto-detect**), choose the transcript mode, and click the main button:

<img src="img/popup-transcribe.png" alt="SubDat Transcribe tab" width="380" />

- **Buffer Transcribe** (offered on non-DRM sites): Transcribes ahead of the playhead from the player's own buffer for the highest accuracy and zero lag, showing progress and the video title.
- **Live Transcribe**: Transcribes tab audio as you hear it with a short delay. Used on DRM sites, at the live edge of a stream, and wherever Buffer isn't available.

### Transcript

View the session transcript, copy it, export as `.srt` or `.txt`, import your own `.srt`, or clear the cached subtitles for the current video (export/import is disabled on DRM sites, where subtitles are never written to disk):

<img src="img/popup-transcript.png" alt="SubDat Transcript tab" width="380" />

### Settings

Configure the interface language, word translation language, subtitle lines, font size, background opacity (down to 0% for floating text with no box), AI provider, and cached subtitles:

<img src="img/popup-settings.png" alt="SubDat Settings tab" width="380" />

### Stats

Monitor live transcription speed (for example, `9.9x` realtime) and per-chunk timings to verify your hardware is keeping up:

<img src="img/popup-stats.png" alt="SubDat Stats tab" width="380" />

---

## 3. Subtitle overlay & controls

SubDat places a clean subtitle box over the video, including in fullscreen:

<img src="img/subtitles-two-speakers.png" alt="SubDat fullscreen subtitles over a video interview" width="720" />

- **Hover the subtitles** to reveal the compact toolbar: drag to move, click **A- / A+** to adjust font size, or **×** to hide.
- **Resize:** Drag the edges of the box for wider or taller captions (2 to 5 lines). Double-click an edge to reset.
- **Speaker differentiation:** With the native engine, different speakers get distinct colors and `- ` turn dashes.
- **Cached replay:** Reopening a video you already transcribed shows its subtitles immediately without re-transcribing.

---

## 4. Dictionary, AI notes & lookup anywhere

### Double-click any word in the subtitles

Double-click a word in the subtitle overlay to open its dictionary card with definitions, base form, and grammar, powered by Wiktionary data from [kaikki.org](https://kaikki.org/) (only the looked-up word is sent, never your audio):

<img src="img/dictionary-lookup.png" alt="Dictionary lookup card over fullscreen subtitles" width="720" />

### Optional AI explanations

Open **Settings** to connect an AI provider for context-aware explanations tailored to the exact sentence you heard:

- **Local server:** Ollama, or any OpenAI-compatible server such as llama.cpp or LM Studio (can run on another computer on your network). With a local model, nothing leaves your machine except the dictionary lookup.
- **Google Gemini:** Cloud option with a free API key.
- **Chrome built-in AI:** Works with no setup, though weaker than local/cloud models.

### Lookup anywhere on the web

Press **Option (Alt) + double-click** on any word on any web page—or right-click a selection and choose **Look up word**—to open the same dictionary card outside of videos:

<img src="img/web-lookup.png" alt="Word lookup card on a German news article" width="720" />

---

## 5. Saved words, collections & export

Click **Save** on any word card to add it to your personal vocabulary library, opened from the **Words** bar at the top of the popup.

### Library & collections

SubDat groups saved words by language, video, website, and series collections, and automatically suggests thumbnails and titles for new additions:

<img src="img/words-library.png" alt="SubDat Words library and collections view" width="720" />

### Word study cards

Each saved word keeps its context sentence, a captured video frame, meaning in context, other meanings, examples, and related phrases:

<img src="img/saved-words-german.png" alt="Saved German word card with birthday scene video frame and AI notes" width="720" />

### Export to Anki or Markdown

From the bottom bar of any title, collection, or language filter, export your words as **Anki (TSV)** or **Markdown** (optionally including pictures and only unexported words):

<img src="img/markdown-export.png" alt="Rendered Markdown export with embedded video frame" width="480" />

---

## 6. Special sites

### Embedded players

Some sites play video from a different domain (for example, `iene.mediaset.it` embeds `static3.mediasetplay.mediaset.it`) and need one extra permission for Buffer Transcribe. Click **Enable Buffer for this site** in the popup: it requests access for both domains and reloads the tab.

### Live streams

At the live edge, only **Live Transcribe** is offered. Rewind 5 to 10 minutes in the player (60 s or more, if the site allows rewinding) and the popup switches to **Buffer Transcribe** in *delayed live* mode, showing *N min behind live*. Returning to the live edge keeps subtitles running, though they may lag there.

### DRM sites (Netflix, Disney+, Prime Video)

**Live Transcribe** works everywhere. On DRM sites other than Netflix, **Buffer Transcribe (2nd tab)** provides cleaner subtitles: SubDat plays the video muted and fast in your current tab and opens a second tab where you watch after a 3.5 to 5 s warm-up. Netflix does not allow this, so use **Live Transcribe** there.

- Hide the 2nd-tab button under **Settings → Extra buttons**.
- If you switch the player's audio language afterwards, click **Re-sync lead tab (language)**.

---

## 7. Supported languages

- **Transcription:** `auto` (automatic detection) plus 14 Cohere Transcribe 2.0 languages: Arabic (`ar`), German (`de`), Greek (`el`), English (`en`), Spanish (`es`), French (`fr`), Italian (`it`), Japanese (`ja`), Korean (`ko`), Dutch (`nl`), Polish (`pl`), Portuguese (`pt`), Vietnamese (`vi`), and Chinese (`zh`). Both engines support all of them.
- **Interface language:** English, German, French, Italian, and Spanish (**Settings → Languages**).

---

## 8. Troubleshooting

- **Popup says "Auto-start unavailable":** The server launcher is not registered for this extension ID. Run `scripts/install-native-host.sh` and reload the extension. If you moved the repository folder or have a different extension ID, run `scripts/install-native-host.sh <EXTENSION_ID>` (find the ID in `chrome://extensions`).
- **Server pill stays on *Starting server...* or turns red:** Check the server log at `$TMPDIR/subdat-server.log` (`/tmp/subdat-server.log` if `TMPDIR` is unset).
- **Prefer starting the server manually:** Run `./start-server.sh` in a terminal; the extension detects it and never stops a server it did not start.
- **Buffer Transcribe falls back to Live on a non-DRM site:** Click **Enable Buffer for this site** in the popup to grant access to the embedded player's domain.
- **Buffer Transcribe is refused on a live stream:** You are at the live edge; rewind 5–10 minutes in the player.
- **Windows (native engine):** Auto-start is not supported yet; run the server under WSL2 with `./start-server.sh`.
