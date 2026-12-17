# Chrome Web Store Listing — SubDat

> Last Updated: 2026-12-17

## Store Listing

**Extension Name** [REQUIRED]
SubDat — Real-Time Local Subtitles

**Short Description** [REQUIRED]
Real-time on-device subtitles for any browser tab, with word lookup and saved vocabulary.

**Detailed Description** [REQUIRED]
SubDat generates live subtitles directly on your device for video and audio playing in any browser tab, paired with instant word lookups and a personal vocabulary list for language learners.

Key features:
Real-time speech-to-text subtitles processed locally on your device in 14 languages (Arabic, Chinese, Dutch, English, French, German, Greek, Italian, Japanese, Korean, Polish, Portuguese, Spanish, and Vietnamese), with automatic language detection
Works out of the box inside the browser, or connects to an optional local companion server for faster transcription and multi-speaker separation
Clean, customizable subtitle overlay with adjustable font size, line count, width, position, and background opacity (including 0% for floating text with no box)
Subtitle caching and buffering on supported streaming sites so captions stay synchronized when you pause or seek, plus SRT import and export
Instant dictionary lookup by double-clicking any word in a subtitle (or selecting a word on a web page via the context menu, keyboard shortcut, or optional Alt/Option + double-click)
Automatic suggestion of the detected language if a looked-up word is not found in the currently selected language
Optional AI explanations for words in context (using Chrome's built-in on-device AI, a local Ollama/LM Studio server, or your own Gemini API key)
Personal saved-words library with example sentences, notes, and Markdown or Anki TSV export

How to use:
1. Open a tab playing video or audio and click the SubDat toolbar icon.
2. Choose the spoken language (or leave it on Auto) and start subtitles. On first use in browser mode, SubDat downloads the speech-recognition model once and stores it locally.
3. Double-click any subtitle word to view its definition and translations, or save it to your vocabulary list.
4. Drag the overlay to reposition it, drag its edges to resize, or adjust font size, lines, and background opacity in Settings.

Privacy:
Your audio is never uploaded to SubDat servers. Speech recognition runs locally in your browser (or on your own local companion server). Subtitles, settings, and saved words are stored locally on your device. External requests are made only to download speech-model weights on first use, look up a word you explicitly select, or request an optional AI explanation when you configure one.

Support and source code:
https://github.com/GivAlz/SubDat/issues

**Category** [REQUIRED]
Accessibility

**Single Purpose** [REQUIRED]
Generates on-device subtitles for media playing in browser tabs, with integrated word lookup and vocabulary saving for language learning.

**Primary Language** [REQUIRED]
English

## Graphics & Assets

| Asset | Dimensions | Status | Filename |
|-------|-----------|--------|----------|
| Store Icon [REQUIRED] | 128×128 PNG | ✅ Ready | `extension/icons/icon-128.png` |
| Screenshot 1 [REQUIRED] | 1280×800 or 640×400 | ⬜ Not created | |
| Screenshot 2 [RECOMMENDED] | 1280×800 or 640×400 | ⬜ Not created | |
| Screenshot 3 [RECOMMENDED] | 1280×800 or 640×400 | ⬜ Not created | |
| Small Promo Tile [RECOMMENDED] | 440×280 | ⬜ Not created | |
| Marquee Promo Tile | 1400×560 | ⬜ Not created | |

### Screenshot Notes
- Screenshot 1: Live subtitles overlaid on a video player (showing a clean overlay with speaker differentiation).
- Screenshot 2: Dictionary word card open after double-clicking a subtitle word, showing translations and definition.
- Screenshot 3: Saved words library page and/or extension popup Settings panel.
- Avoid showing copyrighted movie/TV stills or third-party streaming logos without permission.

## Permissions Justification

| Permission | Type | Justification |
|------------|------|---------------|
| `tabCapture` | permissions | Captures the audio stream of the active tab only when the user explicitly starts subtitles, so speech can be transcribed locally into captions. |
| `nativeMessaging` | permissions | Connects to the user's optional locally installed SubDat companion server (`com.subdat.server`) to start/stop native transcription and receive its local port. Not required when using the built-in browser engine. |
| `offscreen` | permissions | Runs audio processing (Web Audio resampling) and local in-browser speech-recognition inference outside the ephemeral service worker. |
| `scripting` | permissions | Injects the subtitle overlay, fullscreen overlay host, audio-language probe, and optional Alt/Option + double-click word-lookup listener into tabs when requested by the user. |
| `storage` | permissions | Persists user settings (language, overlay size/opacity, dictionary target language), saved vocabulary words, and session state locally. |
| `unlimitedStorage` | permissions | Stores cached subtitle tracks, optional saved-word video frames, and downloaded on-device speech-recognition model weights without hitting the default quota. |
| `alarms` | permissions | Automatically shuts down the idle optional local companion server and performs periodic background maintenance when the service worker wakes. |
| `activeTab` | permissions | Grants temporary access to the current tab when the user clicks the extension icon, runs the word-lookup context menu item, or presses the `Alt+L` shortcut. |
| `tabs` | permissions | Reads the active tab's URL/title to associate cached subtitles and saved vocabulary examples with the page or video, and sends overlay messages to the matching tab. |
| `declarativeNetRequestWithHostAccess` | permissions | Adds dynamic request-header rules (`Origin`) solely for the user's configured local Ollama/LM Studio server URL so optional local AI word explanations are accepted without CORS errors. |
| `contextMenus` | permissions | Adds a "Look up word" entry to the right-click menu when the user selects text on a page. |
| `http://127.0.0.1/*`, `http://localhost/*` | host_permissions | Communicates with the optional local SubDat transcription server and optional local AI servers (e.g. Ollama, LM Studio) running on the user's machine. |
| `https://*.youtube.com/*`, `https://youtu.be/*`, `https://*.netflix.com/*`, `https://*.disneyplus.com/*`, `https://*.primevideo.com/*`, `https://*.amazon.com/*`, `https://*.amazon.it/*`, `https://*.amazon.de/*`, `https://*.amazon.co.uk/*`, `https://*.amazon.fr/*`, `https://*.amazon.es/*` | host_permissions | Allows subtitle overlay injection, subtitle caching/sync, and audio-track language detection on supported video streaming platforms. |
| `https://huggingface.co/*`, `https://*.huggingface.co/*`, `https://*.hf.co/*` | host_permissions | Downloads the open-weights speech-recognition model files (and CDN redirects) on first use when running transcription inside the browser. |
| `https://kaikki.org/*` | host_permissions | Fetches parsed Wiktionary JSONL dictionary definitions, inflections, and translations for words the user explicitly looks up. |
| `https://generativelanguage.googleapis.com/*` | host_permissions | Sends optional word-in-context AI explanation requests only if the user explicitly selects Gemini and provides their own API key. |
| `https://*/*`, `http://*/*` | optional_host_permissions | Requested only when the user explicitly opts in to enabling subtitle buffering on another site, enabling Alt/Option + double-click word lookup across all sites, or connecting to a custom LAN AI/transcription server URL. |

## Privacy & Data Use

### Data Collection

**Does the extension collect user data?** No (no data is collected by or sent to the developer; optional external APIs chosen by the user receive only the specific request input listed below).

| Data Type | Collected? | Transmitted Off-Device? | Purpose | Shared with Third Parties? |
|-----------|-----------|------------------------|---------|---------------------------|
| Personally identifiable info | No | No | — | No |
| Health info | No | No | — | No |
| Financial info | No | No | — | No |
| Authentication info | No (optional user-supplied Gemini API key stored locally only) | Only sent as auth header to Gemini if user enables Gemini | Authenticate user's own Gemini API requests | No |
| Personal communications | No | No | — | No |
| Location | No | No | — | No |
| Web history | No (page URL/title saved locally only for user's cached subtitles & saved words) | No | Re-attach cached subtitles and saved-word source links | No |
| User activity | No | No | — | No |
| Website content | No (selected words/sentences processed on user action) | Only the looked-up word to `kaikki.org`; plus surrounding sentence to Gemini *only* if user enables Gemini | Dictionary lookup and optional AI word explanation | Only the requested service above |

### Data Use Certification
- [x] Data is NOT sold to third parties
- [x] Data is NOT used for purposes unrelated to the extension's core functionality
- [x] Data is NOT used for creditworthiness or lending purposes

## Privacy Policy

**Privacy Policy URL** [REQUIRED]
TODO — Publish a `PRIVACY.md` (e.g. `https://github.com/GivAlz/SubDat/blob/main/PRIVACY.md` or via GitHub Pages) matching the table above and paste the live URL here before submitting.

## Distribution

**Visibility**: Public
**Regions**: All regions

## Developer Info

**Publisher Name** [REQUIRED]
Giovanni Alzetta

**Contact Email** [REQUIRED]
TODO — Add your monitored public contact email.

**Support URL / Email** [RECOMMENDED]
https://github.com/GivAlz/SubDat/issues

**Homepage URL** [RECOMMENDED]
https://github.com/GivAlz/SubDat

## Version History

| Version | Date | Changes | Status |
|---------|------|---------|--------|
| 1.0.0 | 2026-12-17 | Initial release: local real-time subtitles, streaming site caching/sync, word lookup with empty-lookup language hint, saved vocabulary, optional AI explanations, gap-hold overlay, and 0% opacity mode. | Draft |

## Review Notes

### Known Issues / Limitations
- **Reviewer testing without the native server:** SubDat works standalone using the built-in browser transcription engine (no companion server installation needed). Select any tab with audio, open the popup, and start subtitles; the first run downloads the model weights from Hugging Face.
- **No remote executable code:** All JavaScript and ONNX Runtime WebAssembly files are bundled in the extension package (`vendor/transformers/transformers.js`, `vendor/ort/ort-wasm-simd-threaded.asyncify.{mjs,wasm}`).
- **MAIN-world content script:** `content/mse-hook.js` runs in `world: "MAIN"` on YouTube solely to inspect buffered audio/media track segments and language metadata for subtitle synchronization.
- **Native messaging extension ID:** After publishing, add the Chrome Web Store-assigned extension ID to `scripts/install-native-host.sh` (or document passing it as an argument) so CWS installs can talk to the optional local server.
- **Minor cleanup for a future release:** `web_accessible_resources` currently lists `offscreen/pcm-worklet.js` with `matches: ["<all_urls>"]`, though it is only loaded by `offscreen/offscreen.js` (same-origin extension page).
