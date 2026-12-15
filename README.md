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

## Supported languages

`auto` (automatic detection) plus the 14 Cohere Transcribe 2.0 languages: Arabic (`ar`), German (`de`), Greek (`el`), English (`en`), Spanish (`es`), French (`fr`), Italian (`it`), Japanese (`ja`), Korean (`ko`), Dutch (`nl`), Polish (`pl`), Portuguese (`pt`), Vietnamese (`vi`), Chinese (`zh`). Both engines support all of them.

**Interface language:** English, German, French, Italian and Spanish (Settings → Languages).

## Troubleshooting

- **Popup says "Auto-start unavailable":** the server launcher is not registered for this extension ID. Run `scripts/install-native-host.sh` and reload the extension. If you moved the repository folder or the extension has a different ID, run `scripts/install-native-host.sh <EXTENSION_ID>` (the ID is shown in `chrome://extensions`).
- **Server pill stays on *Starting server...* or turns red:** see the server log at `$TMPDIR/subdat-server.log` (`/tmp/subdat-server.log` if `TMPDIR` is unset).
- **Prefer starting the server yourself:** run `./start-server.sh` in a terminal; the extension uses it and never stops a server it did not start.
- **Buffer Transcribe falls back to Live on a non-DRM site:** the site probably plays the video in a player from another domain (e.g. `iene.mediaset.it` embeds `static3.mediasetplay.mediaset.it`). Click **Enable Buffer for this site**: it asks access for both domains and reloads the tab.
- **Buffer Transcribe is refused on a live stream:** you are at the live edge; go back 5–10 minutes in the player.
- **Windows (native engine):** auto-start is not supported yet; run the server under WSL2 with `./start-server.sh`.

## More

Popup reference, architecture, protocol and tests are in [SOME_TECHNICAL_DETAILS.md](SOME_TECHNICAL_DETAILS.md).

---

## Author & license

SubDat is written and maintained by Giovanni Alzetta. Licensed under the GNU AGPL-3.0 (see [LICENSE](LICENSE)); third-party components keep their own licenses (see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)).
