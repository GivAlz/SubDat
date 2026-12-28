/**
 * SubDat Non-DRM MSE Audio Pre-Loader Hook (MAIN world, document_start).
 * Transparently observes unencrypted audio/* SourceBuffer appends on MSE players
 * (e.g. YouTube), extracts exact media timestamps from fMP4 (mdhd/tfdt) or WebM
 * (TimecodeScale/Cluster Timecode) headers, retains a bounded idle ring buffer,
 * and bridges segments to overlay.js via window.postMessage when requested.
 *
 * Strictly ignores DRM/encrypted streams (pssh/enca/sinf, WebM ContentEncryption,
 * or video.mediaKeys != null) and leaves video/* SourceBuffers untouched.
 */
(() => {
  // hls.js keeps 30-80 s of 2 s segments ahead (ardmediathek.de, also seeked back in a live
  // stream): keep all of it, the byte cap bounds memory.
  const MAX_RING_SEGMENTS = 60;
  const MAX_RING_BYTES = 6 * 1024 * 1024; // 6 MB cap for audio-only tracks
  const MAX_MUXED_RING_SEGMENTS = 6;
  const MAX_MUXED_RING_BYTES = 24 * 1024 * 1024; // 24 MB cap for muxed A/V tracks
  const DEFAULT_WEBM_TIMESCALE = 1000000; // 1 ms in ns
  // YouTube appends one ~10 s audio Cluster in several appendBuffer calls as it downloads
  // (16-128 KiB first chunk, 16 KiB continuations 5-220 ms apart). A unit is recorded once its
  // last byte (size from its header) is appended, or when the next unit starts on its
  // SourceBuffer. ponytail: the idle timeouts only close a unit the player stopped appending
  // to; a continuation arriving after that is dropped (re-posting a grown segment would need
  // the overlay to send only the new tail). Known size (YouTube): only a stalled download is
  // cut, so wait long. Unknown size (live WebM): the end is only seen as silence, so wait
  // a few appends' worth.
  const OPEN_SEGMENT_IDLE_MS = 3000;
  const OPEN_SEGMENT_STALL_MS = 30000;

  const MP4_CONTAINERS = new Set([
    'moov', 'trak', 'mdia', 'minf', 'stbl', 'moof', 'traf', 'dinf', 'edts'
  ]);
  const MP4_ENCRYPTED_BOXES = new Set(['pssh', 'enca', 'sinf', 'encv']);
  const AUDIO_CODEC_RE = /(?:mp4a|opus|vorbis|aac|flac|ac-3|ec-3|mp3)/i;

  function isTrackableMime(mimeType) {
    if (typeof mimeType !== 'string') return null;
    const trimmed = mimeType.trim();
    if (/^audio\//i.test(trimmed)) return { kind: 'audio' };
    if (/^video\//i.test(trimmed)) {
      if (AUDIO_CODEC_RE.test(trimmed)) return { kind: 'muxed' };
      // Codec-less container MIME (e.g. "video/mp4"): inspect moov before recording
      if (!/codecs\s*=/i.test(trimmed)) return { kind: 'muxed-probe' };
    }
    return null;
  }

  // ---------------- Pure fMP4 binary parser ----------------

  function readUint32BE(bytes, offset) {
    return (
      ((bytes[offset] << 24) >>> 0) +
      (bytes[offset + 1] << 16) +
      (bytes[offset + 2] << 8) +
      bytes[offset + 3]
    );
  }

  function readFourCC(bytes, offset) {
    return String.fromCharCode(
      bytes[offset],
      bytes[offset + 1],
      bytes[offset + 2],
      bytes[offset + 3]
    );
  }

  function parseMp4Boxes(bytes, start = 0, end = bytes.length) {
    const boxes = [];
    let offset = start;
    while (offset + 8 <= end) {
      const size32 = readUint32BE(bytes, offset);
      const type = readFourCC(bytes, offset + 4);
      let headerSize = 8;
      let boxSize = size32;

      if (size32 === 1) {
        if (offset + 16 > end) break;
        const hi = readUint32BE(bytes, offset + 8);
        const lo = readUint32BE(bytes, offset + 12);
        boxSize = hi * 4294967296 + lo;
        headerSize = 16;
      } else if (size32 === 0) {
        boxSize = end - offset;
      }

      if (boxSize < headerSize || offset + boxSize > end) break;

      boxes.push({
        type,
        start: offset,
        contentStart: offset + headerSize,
        end: offset + boxSize
      });
      offset += boxSize;
    }
    return boxes;
  }

  function parseTkhdTrackId(bytes, contentStart, boxEnd) {
    if (contentStart + 4 > boxEnd) return null;
    const version = bytes[contentStart];
    const idOffset = version === 1 ? contentStart + 20 : contentStart + 12;
    if (idOffset + 4 > boxEnd) return null;
    const id = readUint32BE(bytes, idOffset);
    return id > 0 ? id : null;
  }

  function parseTfhdTrackId(bytes, contentStart, boxEnd) {
    if (contentStart + 8 > boxEnd) return null;
    const id = readUint32BE(bytes, contentStart + 4);
    return id > 0 ? id : null;
  }

  function parseMdhdTimescale(bytes, contentStart, boxEnd) {
    if (contentStart + 4 > boxEnd) return null;
    const version = bytes[contentStart];
    const tsOffset = version === 1 ? contentStart + 20 : contentStart + 12;
    if (tsOffset + 4 > boxEnd) return null;
    const ts = readUint32BE(bytes, tsOffset);
    return ts > 0 ? ts : null;
  }

  const MDHD_PLACEHOLDER_LANGS = new Set(['und', 'zxx', 'mul', 'mis', 'qaa']);

  function parseMdhdLanguage(bytes, contentStart, boxEnd) {
    if (contentStart + 4 > boxEnd) return null;
    const version = bytes[contentStart];
    const langOffset = version === 1 ? contentStart + 32 : contentStart + 20;
    if (langOffset + 2 > boxEnd) return null;
    const packed = (bytes[langOffset] << 8) | bytes[langOffset + 1];
    const c1 = ((packed >> 10) & 0x1f) + 0x60;
    const c2 = ((packed >> 5) & 0x1f) + 0x60;
    const c3 = (packed & 0x1f) + 0x60;
    if (
      c1 < 0x61 || c1 > 0x7a ||
      c2 < 0x61 || c2 > 0x7a ||
      c3 < 0x61 || c3 > 0x7a
    ) {
      return null;
    }
    const code = String.fromCharCode(c1, c2, c3);
    return MDHD_PLACEHOLDER_LANGS.has(code) ? null : code;
  }

  function parseTfdtBaseDecodeTime(bytes, contentStart, boxEnd) {
    if (contentStart + 4 > boxEnd) return null;
    const version = bytes[contentStart];
    if (version === 1) {
      if (contentStart + 12 > boxEnd) return null;
      const hi = readUint32BE(bytes, contentStart + 4);
      const lo = readUint32BE(bytes, contentStart + 8);
      return hi * 4294967296 + lo;
    }
    if (contentStart + 8 > boxEnd) return null;
    return readUint32BE(bytes, contentStart + 4);
  }

  function inspectMp4Buffer(bytes) {
    const result = {
      isInit: false,
      isMedia: false,
      hasAudioTrack: false,
      audioLanguage: null,
      encrypted: false,
      timescale: null,
      timescalesByTrackId: {},
      baseMediaDecodeTime: null,
      tfdtByTrackId: {},
      moofOffset: -1
    };
    if (!bytes || bytes.length < 8) return result;

    let hasMoof = false;
    let hasMdat = false;
    const topBoxes = parseMp4Boxes(bytes, 0, bytes.length);

    function walk(boxList, depth, ctx) {
      if (depth > 8) return;
      for (let i = 0; i < boxList.length; i += 1) {
        const box = boxList[i];
        if (MP4_ENCRYPTED_BOXES.has(box.type)) {
          result.encrypted = true;
        }
        if (depth === 0) {
          if (box.type === 'ftyp' || box.type === 'moov') {
            result.isInit = true;
          } else if (box.type === 'moof') {
            hasMoof = true;
            if (result.moofOffset < 0) result.moofOffset = box.start;
          } else if (box.type === 'mdat') {
            hasMdat = true;
          }
        }

        if (box.type === 'trak') {
          const trakCtx = { trackId: null, timescale: null, isAudio: false, language: null };
          walk(parseMp4Boxes(bytes, box.contentStart, box.end), depth + 1, trakCtx);
          if (trakCtx.trackId != null && trakCtx.timescale != null) {
            result.timescalesByTrackId[trakCtx.trackId] = trakCtx.timescale;
          }
          if (trakCtx.isAudio && trakCtx.language && !result.audioLanguage) {
            result.audioLanguage = trakCtx.language;
          }
        } else if (box.type === 'traf') {
          const trafCtx = { trackId: null, tfdt: null };
          walk(parseMp4Boxes(bytes, box.contentStart, box.end), depth + 1, trafCtx);
          if (trafCtx.trackId != null && trafCtx.tfdt != null) {
            result.tfdtByTrackId[trafCtx.trackId] = trafCtx.tfdt;
          }
        } else if (box.type === 'tkhd' && ctx) {
          ctx.trackId = parseTkhdTrackId(bytes, box.contentStart, box.end);
        } else if (box.type === 'tfhd' && ctx) {
          ctx.trackId = parseTfhdTrackId(bytes, box.contentStart, box.end);
        } else if (box.type === 'mdhd') {
          const ts = parseMdhdTimescale(bytes, box.contentStart, box.end);
          if (ts !== null) {
            if (result.timescale === null) result.timescale = ts;
            if (ctx) ctx.timescale = ts;
          }
          const lang = parseMdhdLanguage(bytes, box.contentStart, box.end);
          if (lang !== null && ctx) {
            ctx.language = lang;
          }
        } else if (box.type === 'tfdt') {
          const dt = parseTfdtBaseDecodeTime(bytes, box.contentStart, box.end);
          if (dt !== null) {
            if (result.baseMediaDecodeTime === null) result.baseMediaDecodeTime = dt;
            if (ctx) ctx.tfdt = dt;
          }
        } else if (box.type === 'hdlr' && box.contentStart + 12 <= box.end) {
          const handlerType = readFourCC(bytes, box.contentStart + 8);
          if (handlerType === 'soun') {
            result.hasAudioTrack = true;
            if (ctx) ctx.isAudio = true;
          }
        } else if (MP4_CONTAINERS.has(box.type)) {
          walk(parseMp4Boxes(bytes, box.contentStart, box.end), depth + 1, ctx);
        } else if (box.type === 'stsd' && box.contentStart + 8 <= box.end) {
          // FullBox: 4-byte version/flags + 4-byte entry_count before sample entries
          walk(parseMp4Boxes(bytes, box.contentStart + 8, box.end), depth + 1, ctx);
        } else if (
          (box.type === 'mp4a' || box.type === 'enca' || box.type === 'Opus' || box.type === 'ac-3' || box.type === 'ec-3') &&
          box.contentStart + 28 <= box.end
        ) {
          result.hasAudioTrack = true;
          if (ctx) ctx.isAudio = true;
          // AudioSampleEntry has 28 bytes of header fields before nested boxes (e.g. sinf)
          walk(parseMp4Boxes(bytes, box.contentStart + 28, box.end), depth + 1, ctx);
        }
      }
    }

    walk(topBoxes, 0, null);
    result.isMedia = hasMoof && hasMdat;
    return result;
  }

  function resolveMp4StartSec(info, meta) {
    if (!info) return null;
    const tsMap = meta?.timescalesByTrackId;
    if (tsMap && info.tfdtByTrackId) {
      const trackIds = Object.keys(info.tfdtByTrackId);
      for (let i = 0; i < trackIds.length; i += 1) {
        const tid = trackIds[i];
        const ts = tsMap[tid];
        const dt = info.tfdtByTrackId[tid];
        if (ts > 0 && Number.isFinite(dt)) {
          return dt / ts;
        }
      }
    }
    const fallbackTs = meta?.timescale || info.timescale;
    if (fallbackTs > 0 && info.baseMediaDecodeTime !== null) {
      return info.baseMediaDecodeTime / fallbackTs;
    }
    return null;
  }

  // ---------------- Pure WebM / EBML binary parser ----------------

  function readEbmlId(bytes, pos, end) {
    if (pos >= end) return null;
    const first = bytes[pos];
    if (first === 0) return null;
    let mask = 0x80;
    let length = 1;
    while (length <= 4 && (first & mask) === 0) {
      mask >>= 1;
      length += 1;
    }
    if (length > 4 || pos + length > end) return null;
    let id = 0;
    for (let i = 0; i < length; i += 1) {
      id = id * 256 + bytes[pos + i];
    }
    return { id, length, nextPos: pos + length };
  }

  function readEbmlSize(bytes, pos, end) {
    if (pos >= end) return null;
    const first = bytes[pos];
    if (first === 0) return null;
    let mask = 0x80;
    let length = 1;
    while (length <= 8 && (first & mask) === 0) {
      mask >>= 1;
      length += 1;
    }
    if (length > 8 || pos + length > end) return null;

    const firstMask = mask - 1;
    const firstVal = first & firstMask;
    let size = firstVal;
    let allOnes = firstVal === firstMask;

    for (let i = 1; i < length; i += 1) {
      const b = bytes[pos + i];
      size = size * 256 + b;
      if (b !== 0xff) allOnes = false;
    }
    return { size, unknown: allOnes, length, nextPos: pos + length };
  }

  function readEbmlUint(bytes, pos, size) {
    let val = 0;
    for (let i = 0; i < size; i += 1) {
      val = val * 256 + bytes[pos + i];
    }
    return val;
  }

  function isWebmInit(bytes) {
    return (
      Boolean(bytes) &&
      bytes.length >= 4 &&
      bytes[0] === 0x1a &&
      bytes[1] === 0x45 &&
      bytes[2] === 0xdf &&
      bytes[3] === 0xa3
    );
  }

  function isWebmCluster(bytes) {
    return (
      Boolean(bytes) &&
      bytes.length >= 4 &&
      bytes[0] === 0x1f &&
      bytes[1] === 0x43 &&
      bytes[2] === 0xb6 &&
      bytes[3] === 0x75
    );
  }

  function scanEbmlChildren(bytes, start, end, onElement) {
    let pos = start;
    while (pos < end) {
      const idInfo = readEbmlId(bytes, pos, end);
      if (!idInfo) break;
      const sizeInfo = readEbmlSize(bytes, idInfo.nextPos, end);
      if (!sizeInfo) break;
      const dataStart = sizeInfo.nextPos;
      const dataEnd = sizeInfo.unknown ? end : Math.min(end, dataStart + sizeInfo.size);
      const stop = onElement(idInfo.id, dataStart, dataEnd, sizeInfo.unknown);
      if (stop === true) break;
      if (sizeInfo.unknown) break;
      pos = dataEnd;
    }
  }

  function parseWebmInit(bytes) {
    const result = {
      isInit: false,
      timecodeScale: DEFAULT_WEBM_TIMESCALE,
      encrypted: false
    };
    if (!isWebmInit(bytes)) return result;
    result.isInit = true;

    scanEbmlChildren(bytes, 0, bytes.length, (id, dataStart, dataEnd) => {
      if (id !== 0x18538067) return false; // Segment
      scanEbmlChildren(bytes, dataStart, dataEnd, (segChildId, childStart, childEnd) => {
        if (segChildId === 0x1549a966) {
          // Info
          scanEbmlChildren(bytes, childStart, childEnd, (infoId, infoStart, infoEnd) => {
            if (infoId === 0x2ad7b1 && infoEnd > infoStart && infoEnd - infoStart <= 8) {
              const scale = readEbmlUint(bytes, infoStart, infoEnd - infoStart);
              if (scale > 0) result.timecodeScale = scale;
              return true;
            }
            return false;
          });
        } else if (segChildId === 0x1654ae6b) {
          // Tracks -> TrackEntry -> ContentEncodings -> ContentEncoding -> ContentEncryption (0x5035)
          scanEbmlChildren(bytes, childStart, childEnd, (trackId, tStart, tEnd) => {
            if (trackId !== 0xae) return false;
            scanEbmlChildren(bytes, tStart, tEnd, (entryId, eStart, eEnd) => {
              if (entryId !== 0x6d80) return false;
              scanEbmlChildren(bytes, eStart, eEnd, (encId, cStart, cEnd) => {
                if (encId !== 0x6240) return false;
                scanEbmlChildren(bytes, cStart, cEnd, (innerId) => {
                  if (innerId === 0x5035) {
                    result.encrypted = true;
                    return true;
                  }
                  return false;
                });
                return result.encrypted;
              });
              return result.encrypted;
            });
            return result.encrypted;
          });
        }
        return false;
      });
      return true;
    });

    return result;
  }

  function parseWebmCluster(bytes, timecodeScale = DEFAULT_WEBM_TIMESCALE) {
    const result = {
      isMedia: false,
      timecode: null,
      startSec: null
    };
    if (!isWebmCluster(bytes)) return result;
    result.isMedia = true;

    const idInfo = readEbmlId(bytes, 0, bytes.length);
    if (!idInfo || idInfo.id !== 0x1f43b675) return result;
    const sizeInfo = readEbmlSize(bytes, idInfo.nextPos, bytes.length);
    if (!sizeInfo) return result;

    const clusterStart = sizeInfo.nextPos;
    const clusterEnd = sizeInfo.unknown
      ? bytes.length
      : Math.min(bytes.length, clusterStart + sizeInfo.size);

    scanEbmlChildren(bytes, clusterStart, clusterEnd, (childId, cStart, cEnd) => {
      if (childId === 0xe7 && cEnd > cStart && cEnd - cStart <= 8) {
        const tc = readEbmlUint(bytes, cStart, cEnd - cStart);
        result.timecode = tc;
        const scale = timecodeScale > 0 ? timecodeScale : DEFAULT_WEBM_TIMESCALE;
        result.startSec = (tc * scale) / 1e9;
        return true;
      }
      return false;
    });

    return result;
  }

  // Byte length of the media unit at bytes[0] (WebM Cluster, or MP4 [styp/sidx] moof ... mdat),
  // read from its headers; Infinity if unknown (unknown-size Cluster, 64-bit/open-ended box).
  function mediaUnitLength(bytes) {
    if (isWebmCluster(bytes)) {
      const id = readEbmlId(bytes, 0, bytes.length);
      const size = id && readEbmlSize(bytes, id.nextPos, bytes.length);
      return size && !size.unknown ? size.nextPos + size.size : Infinity;
    }
    let offset = 0;
    while (offset + 8 <= bytes.length) {
      const size = readUint32BE(bytes, offset);
      if (size < 8) return Infinity;
      if (readFourCC(bytes, offset + 4) === 'mdat') return offset + size;
      offset += size;
    }
    return Infinity;
  }

  function diffBufferedStart(before, after) {
    if (!Array.isArray(after) || after.length === 0) return null;
    const prev = Array.isArray(before) ? before : [];
    const EPS = 0.05;

    for (let i = 0; i < after.length; i += 1) {
      const [aStart, aEnd] = after[i];
      let matched = null;
      for (let j = 0; j < prev.length; j += 1) {
        const [bStart, bEnd] = prev[j];
        if (bEnd >= aStart - EPS && bStart <= aEnd + EPS) {
          matched = prev[j];
          break;
        }
      }
      if (!matched) {
        return aStart;
      }
      if (aEnd > matched[1] + EPS) {
        return matched[1];
      }
      if (aStart < matched[0] - EPS) {
        return aStart;
      }
    }
    return null;
  }

  // Live stream: the player only ever has a few seconds ahead of the playhead, so Buffer
  // Transcribe cannot run ahead. samples: [{ t (ms), end (s) }] of the MediaSource duration (=
  // seekable end) over the last 30 s. Live if the duration is Infinity, or it keeps growing at
  // about real time (ardmediathek.de, hls.js: +2 s per 2 s segment). A VOD declares its duration
  // upfront; one correction or a fast initial burst (much faster than real time) is not live.
  // behindSec: live edge (duration) - playhead. Far ahead with the duration hugging the buffered
  // end is a VOD player growing it as it appends; far behind the edge is a delayed live stream.
  function isLiveStream({ duration, samples = [], bufferedAhead = null, behindSec = null }) {
    if (duration === Infinity) return true;
    if (bufferedAhead > 30 && !(behindSec - bufferedAhead >= 30)) return false;
    let steps = 0;
    let lastGrowT = 0;
    for (let i = 1; i < samples.length; i += 1) {
      if (samples[i].end > samples[i - 1].end + 0.05) {
        steps += 1;
        lastGrowT = samples[i].t;
      }
    }
    if (steps < 2) return false;
    const grown = samples[samples.length - 1].end - samples[0].end;
    const spanSec = (lastGrowT - samples[0].t) / 1000;
    return spanSec >= 2 && grown >= 1 && grown <= 2 * spanSec + 4;
  }

  // Export pure parsers for Node unit tests without touching browser globals
  if (typeof window === 'undefined' && typeof module !== 'undefined' && module.exports) {
    module.exports = {
      isTrackableMime,
      parseMp4Boxes,
      parseMdhdLanguage,
      inspectMp4Buffer,
      resolveMp4StartSec,
      readEbmlId,
      readEbmlSize,
      readEbmlUint,
      isWebmInit,
      isWebmCluster,
      parseWebmInit,
      parseWebmCluster,
      diffBufferedStart,
      isLiveStream
    };
    return;
  }

  if (typeof window === 'undefined') return;
  if (window.__subdatMseHookInstalled) return;
  window.__subdatMseHookInstalled = true;

  // Inside an embedded player iframe (e.g. iene.mediaset.it embeds a mediasetplay
  // player), the overlay lives in the top frame: send segments and status there.
  const isSubframe = window.top !== window;
  const overlayWindow = isSubframe ? window.top : window;

  // ---------------- Browser MAIN-world MSE hook ----------------

  const trackedBuffers = new WeakMap();
  const videoMediaSources = new WeakSet();

  const state = {
    lastUrl: window.location.href,
    initSegment: null, // Uint8Array
    mimeType: '',
    hasPureAudio: false,
    audioLanguage: null,
    encrypted: false,
    streaming: false,
    seq: 0,
    ringBuffer: [], // [{ startSec, bytes, initBytes, mimeType, seq }]
    ringBytes: 0,
    mediaSource: null, // the one holding the tracked audio, for live detection
    liveSamples: [] // [{ t, end }] of mediaSource.duration, last 30 s
  };
  window.__subdatMseAudioLang = null;

  function hasDrmVideo() {
    try {
      const videos = document.querySelectorAll('video');
      for (let i = 0; i < videos.length; i += 1) {
        if (videos[i] && videos[i].mediaKeys != null) {
          return true;
        }
      }
    } catch {
      // Ignore DOM access errors
    }
    return false;
  }

  function resetRingState() {
    state.initSegment = null;
    state.mimeType = '';
    state.hasPureAudio = false;
    state.audioLanguage = null;
    window.__subdatMseAudioLang = null;
    state.encrypted = false;
    state.ringBuffer = [];
    state.ringBytes = 0;
    state.liveSamples = [];
  }

  // Sampled on every tracked append (live players append in real time) and on each probe.
  function sampleLiveDuration(ms) {
    if (ms !== state.mediaSource) {
      state.mediaSource = ms;
      state.liveSamples = [];
    }
    const end = ms.duration;
    if (!Number.isFinite(end)) return;
    const t = performance.now();
    const samples = state.liveSamples;
    samples.push({ t, end });
    while (samples.length > 1 && t - samples[0].t > 30000) samples.shift();
  }

  // { live, behindSec }: behindSec = live edge (seekable end) - playhead, null if not live.
  function liveNow() {
    const ms = state.mediaSource;
    if (!ms || ms.readyState === 'closed') return { live: false, behindSec: null };
    sampleLiveDuration(ms);
    let bufferedAhead = null;
    let behindSec = null;
    for (const v of document.querySelectorAll('video, audio')) {
      const b = v.buffered;
      for (let i = 0; i < b.length; i += 1) {
        if (b.start(i) <= v.currentTime + 0.5 && b.end(i) >= v.currentTime) bufferedAhead = b.end(i) - v.currentTime;
      }
      const s = v.seekable;
      if (s.length && v.readyState > 0) behindSec = Math.max(0, s.end(s.length - 1) - v.currentTime);
    }
    const live = isLiveStream({ duration: ms.duration, samples: state.liveSamples, bufferedAhead, behindSec });
    return { live, behindSec: live ? behindSec : null };
  }

  function checkUrlChange() {
    const href = window.location.href;
    if (href !== state.lastUrl) {
      state.lastUrl = href;
      resetRingState();
    }
  }

  function toUint8ArrayCopy(data) {
    if (!data) return null;
    if (data instanceof ArrayBuffer) {
      return new Uint8Array(data.slice(0));
    }
    if (ArrayBuffer.isView(data)) {
      return new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
    }
    return null;
  }

  function snapshotBuffered(sb) {
    const ranges = [];
    try {
      const buf = sb.buffered;
      if (!buf) return ranges;
      for (let i = 0; i < buf.length; i += 1) {
        ranges.push([buf.start(i), buf.end(i)]);
      }
    } catch {
      // SourceBuffer may be removed or updating
    }
    return ranges;
  }

  function concatBuffers(a, b) {
    const out = new Uint8Array(a.byteLength + b.byteLength);
    out.set(a, 0);
    out.set(b, a.byteLength);
    return out.buffer;
  }

  // RaiPlay Sound's fMP4 numbers its only track 0 (tkhd, trex, tfhd): MSE plays it, but
  // decodeAudioData rejects it ("Unable to decode audio data"). Renumber a lone track 0 to 1,
  // in place, on the copy about to be posted.
  function fixZeroTrackId(bytes) {
    const top = parseMp4Boxes(bytes);
    const moov = top.find((b) => b.type === 'moov');
    if (!moov) return;
    const moovKids = parseMp4Boxes(bytes, moov.contentStart, moov.end);
    const traks = moovKids.filter((b) => b.type === 'trak');
    if (traks.length !== 1) return;
    const tkhd = parseMp4Boxes(bytes, traks[0].contentStart, traks[0].end).find((b) => b.type === 'tkhd');
    if (!tkhd || tkhd.contentStart + 24 > tkhd.end) return;
    const tkhdId = tkhd.contentStart + (bytes[tkhd.contentStart] === 1 ? 20 : 12);
    if (readUint32BE(bytes, tkhdId) !== 0) return;
    const idOffsets = [tkhdId];
    const mvex = moovKids.find((b) => b.type === 'mvex');
    for (const trex of mvex ? parseMp4Boxes(bytes, mvex.contentStart, mvex.end) : []) {
      if (trex.type === 'trex' && trex.contentStart + 8 <= trex.end) idOffsets.push(trex.contentStart + 4);
    }
    for (const moof of top) {
      if (moof.type !== 'moof') continue;
      for (const traf of parseMp4Boxes(bytes, moof.contentStart, moof.end)) {
        if (traf.type !== 'traf') continue;
        for (const tfhd of parseMp4Boxes(bytes, traf.contentStart, traf.end)) {
          if (tfhd.type === 'tfhd' && tfhd.contentStart + 8 <= tfhd.end) idOffsets.push(tfhd.contentStart + 4);
        }
      }
    }
    for (const o of idOffsets) {
      if (readUint32BE(bytes, o) === 0) bytes[o + 3] = 1;
    }
  }

  function postSegmentToExtension(seg) {
    if (!seg || !seg.initBytes || !seg.bytes || !Number.isFinite(seg.startSec)) return;
    if (state.encrypted || hasDrmVideo()) return;
    const initAndMediaBuffer = concatBuffers(seg.initBytes, seg.bytes);
    try {
      fixZeroTrackId(new Uint8Array(initAndMediaBuffer));
    } catch {
      // Never disrupt media playback
    }
    overlayWindow.postMessage(
      {
        source: 'subdat-mse',
        type: 'MSE_SEGMENT',
        initAndMediaBuffer,
        startSec: seg.startSec,
        mimeType: seg.mimeType,
        seq: seg.seq
      },
      '*',
      [initAndMediaBuffer]
    );
  }

  function recordMediaSegment(meta, mediaBytes, startSec) {
    if (meta.encrypted || state.encrypted || hasDrmVideo()) {
      state.encrypted = true;
      state.audioLanguage = null;
      window.__subdatMseAudioLang = null;
      state.ringBuffer = [];
      state.ringBytes = 0;
      return;
    }
    if (meta.kind === 'muxed-probe' && !meta.confirmedAudio) {
      return;
    }
    if (meta.kind !== 'audio' && state.hasPureAudio) {
      return;
    }
    const initBytes = meta.initSegment || state.initSegment;
    if (!initBytes || !mediaBytes || mediaBytes.byteLength === 0 || !Number.isFinite(startSec)) {
      return;
    }

    state.seq += 1;
    const seg = {
      startSec: Math.max(0, startSec),
      bytes: mediaBytes,
      initBytes,
      mimeType: meta.mimeType,
      seq: state.seq
    };

    const maxSegs = meta.kind === 'audio' ? MAX_RING_SEGMENTS : MAX_MUXED_RING_SEGMENTS;
    const maxBytes = meta.kind === 'audio' ? MAX_RING_BYTES : MAX_MUXED_RING_BYTES;

    state.ringBuffer.push(seg);
    state.ringBytes += mediaBytes.byteLength;
    while (
      state.ringBuffer.length > maxSegs ||
      (state.ringBytes > maxBytes && state.ringBuffer.length > 1)
    ) {
      const removed = state.ringBuffer.shift();
      if (removed) {
        state.ringBytes -= removed.bytes.byteLength;
      }
    }

    if (state.streaming) {
      postSegmentToExtension(seg);
    }
  }

  // meta.open: the media unit (WebM Cluster / MP4 fragment) still being appended to this
  // SourceBuffer: { bytes, startSec, fallback, url, timer }. Recorded once, here, so a
  // replayed or streamed segment always carries the whole unit. Not on remove(): YouTube evicts
  // played ranges while the current cluster is still arriving.
  function finalizeOpen(meta) {
    const open = meta.open;
    if (!open) return;
    meta.open = null;
    clearTimeout(open.timer);
    checkUrlChange();
    if (open.url !== state.lastUrl || meta.mediaSource !== state.mediaSource) return; // the previous video's audio
    recordMediaSegment(meta, open.bytes, open.startSec ?? open.fallback);
  }

  function touchOpen(meta) {
    const open = meta.open;
    clearTimeout(open.timer);
    const length = mediaUnitLength(open.bytes);
    if (open.startSec !== null && open.bytes.byteLength >= length) {
      finalizeOpen(meta);
      return;
    }
    open.timer = setTimeout(() => {
      try {
        if (meta.open === open) finalizeOpen(meta);
      } catch {
        // Never disrupt media playback
      }
    }, Number.isFinite(length) ? OPEN_SEGMENT_STALL_MS : OPEN_SEGMENT_IDLE_MS);
  }

  function hookMediaSourceClass(MsClass) {
    if (!MsClass || !MsClass.prototype || typeof MsClass.prototype.addSourceBuffer !== 'function') {
      return;
    }
    const origAddSourceBuffer = MsClass.prototype.addSourceBuffer;
    MsClass.prototype.addSourceBuffer = function subdatAddSourceBuffer(mimeType) {
      const sb = origAddSourceBuffer.apply(this, arguments);
      try {
        if (typeof mimeType === 'string' && /^video\//i.test(mimeType.trim())) {
          videoMediaSources.add(this);
        }
        const trackable = isTrackableMime(mimeType);
        if (trackable) {
          checkUrlChange();
          // A new MediaSource on the same page is a new media with its own timeline from 0
          // (YouTube plays a pre-roll ad, then the video, in the same <video>): drop the
          // previous one's audio and tell the overlay, which handles it like a navigation.
          if (this !== state.mediaSource) {
            if (state.mediaSource) {
              resetRingState();
              overlayWindow.postMessage({ source: 'subdat-mse', type: 'MSE_MEDIA_CHANGED' }, '*');
            }
            state.mediaSource = this;
          }
          const lower = mimeType.toLowerCase();
          trackedBuffers.set(sb, {
            mimeType,
            kind: trackable.kind,
            confirmedAudio: trackable.kind !== 'muxed-probe',
            isMp4: lower.includes('mp4') || lower.includes('aac') || lower.includes('m4a'),
            isWebm: lower.includes('webm') || lower.includes('opus'),
            timescale: null,
            timescalesByTrackId: {},
            timecodeScale: DEFAULT_WEBM_TIMESCALE,
            initSegment: null,
            encrypted: false,
            mediaSource: this
          });
        }
      } catch {
        // Never disrupt media playback
      }
      return sb;
    };
  }

  if (typeof window.MediaSource === 'function') {
    hookMediaSourceClass(window.MediaSource);
  }
  if (typeof window.ManagedMediaSource === 'function') {
    hookMediaSourceClass(window.ManagedMediaSource);
  }

  if (
    typeof window.SourceBuffer === 'function' &&
    window.SourceBuffer.prototype &&
    typeof window.SourceBuffer.prototype.appendBuffer === 'function'
  ) {
    const origAppendBuffer = window.SourceBuffer.prototype.appendBuffer;

    window.SourceBuffer.prototype.appendBuffer = function subdatAppendBuffer(data) {
      const meta = trackedBuffers.get(this);
      if (!meta) {
        return origAppendBuffer.call(this, data);
      }

      try {
        sampleLiveDuration(meta.mediaSource);
      } catch {
        // Never disrupt media playback
      }

      let copy = null;
      let beforeBuffered = null;
      let pendingMediaBytes = null;
      let fallbackStartSec = null;

      try {
        checkUrlChange();
        if (meta.kind !== 'audio' && state.hasPureAudio) {
          return origAppendBuffer.call(this, data);
        }
        if (!meta.encrypted && !state.encrypted) {
          if (hasDrmVideo()) {
            meta.encrypted = true;
            state.encrypted = true;
            state.audioLanguage = null;
            window.__subdatMseAudioLang = null;
            state.ringBuffer = [];
            state.ringBytes = 0;
          } else {
            copy = toUint8ArrayCopy(data);
          }
        }

        const tsOffset = Number.isFinite(this.timestampOffset) ? this.timestampOffset : 0;

        if (copy && copy.byteLength >= 8) {
          if (meta.isMp4 || (!meta.isWebm && !isWebmInit(copy) && !isWebmCluster(copy))) {
            const info = inspectMp4Buffer(copy);
            if (info.encrypted) {
              meta.encrypted = true;
              state.encrypted = true;
              state.audioLanguage = null;
              window.__subdatMseAudioLang = null;
              state.ringBuffer = [];
              state.ringBytes = 0;
            } else {
              if (info.timescale) {
                meta.timescale = info.timescale;
              }
              if (info.timescalesByTrackId) {
                Object.assign(meta.timescalesByTrackId, info.timescalesByTrackId);
              }
              if (info.isInit || info.moofOffset >= 0) {
                finalizeOpen(meta);
              }
              if (info.isInit) {
                if (meta.kind === 'muxed-probe') {
                  meta.confirmedAudio = Boolean(info.hasAudioTrack);
                }
                if (meta.confirmedAudio) {
                  const initSlice =
                    info.moofOffset > 0 ? copy.slice(0, info.moofOffset) : copy;
                  meta.initSegment = initSlice;
                  if (meta.kind === 'audio' && !state.hasPureAudio) {
                    state.hasPureAudio = true;
                    state.ringBuffer = [];
                    state.ringBytes = 0;
                  }
                  if (meta.kind === 'audio' || !state.hasPureAudio) {
                    state.initSegment = initSlice;
                    state.mimeType = meta.mimeType;
                    if (info.audioLanguage) {
                      state.audioLanguage = info.audioLanguage;
                      window.__subdatMseAudioLang = state.audioLanguage || null;
                    }
                  }
                }
              }
              // A moof starts a fragment; its mdat may still be cut short (continued below).
              if (info.moofOffset >= 0 && meta.confirmedAudio) {
                const mediaSlice =
                  info.isInit && info.moofOffset > 0 ? copy.slice(info.moofOffset) : copy;
                const rawStartSec = resolveMp4StartSec(info, meta);
                fallbackStartSec = rawStartSec !== null ? Math.max(0, rawStartSec + tsOffset) : null;
                beforeBuffered = snapshotBuffered(this);
                pendingMediaBytes = mediaSlice;
              }
            }
          } else if (isWebmInit(copy)) {
            finalizeOpen(meta);
            const info = parseWebmInit(copy);
            if (info.encrypted) {
              meta.encrypted = true;
              state.encrypted = true;
              state.audioLanguage = null;
              window.__subdatMseAudioLang = null;
              state.ringBuffer = [];
              state.ringBytes = 0;
            } else {
              meta.timecodeScale = info.timecodeScale;
              meta.initSegment = copy;
              if (meta.kind === 'audio' && !state.hasPureAudio) {
                state.hasPureAudio = true;
                state.ringBuffer = [];
                state.ringBytes = 0;
              }
              if (meta.kind === 'audio' || !state.hasPureAudio) {
                state.initSegment = copy;
                state.mimeType = meta.mimeType;
              }
            }
          } else if (isWebmCluster(copy)) {
            const cluster = parseWebmCluster(copy, meta.timecodeScale);
            fallbackStartSec = cluster.startSec !== null ? Math.max(0, cluster.startSec + tsOffset) : null;
            beforeBuffered = snapshotBuffered(this);
            pendingMediaBytes = copy;
          }
        }
      } catch {
        // Never disrupt media playback
      }

      const result = origAppendBuffer.call(this, data);

      try {
        if (pendingMediaBytes) {
          finalizeOpen(meta);
          const open = (meta.open = {
            bytes: pendingMediaBytes,
            startSec: null,
            fallback: fallbackStartSec,
            url: state.lastUrl,
            timer: null
          });
          this.addEventListener('updateend', () => {
            if (meta.open !== open) return;
            try {
              // Prefer authoritative SourceBuffer.buffered delta (exact video.currentTime
              // coordinates regardless of HLS timestampOffset or edit lists).
              open.startSec = diffBufferedStart(beforeBuffered, snapshotBuffered(this)) ?? open.fallback;
              touchOpen(meta);
            } catch {
              // Never disrupt media playback
            }
          }, { once: true });
          touchOpen(meta);
        } else if (copy && meta.open && !meta.encrypted && !state.encrypted) {
          // Continuation: starts mid-Cluster / mid-mdat, matches nothing on its own.
          meta.open.bytes = new Uint8Array(concatBuffers(meta.open.bytes, copy));
          touchOpen(meta);
        }
      } catch {
        // Never disrupt media playback
      }

      return result;
    };

    // abort() resets the parser: what follows starts a new unit.
    const origAbort = window.SourceBuffer.prototype.abort;
    if (typeof origAbort === 'function') {
      window.SourceBuffer.prototype.abort = function subdatAbort() {
        const meta = trackedBuffers.get(this);
        if (meta) {
          try {
            finalizeOpen(meta);
          } catch {
            // Never disrupt media playback
          }
        }
        return origAbort.apply(this, arguments);
      };
    }
  }

  window.addEventListener('popstate', checkUrlChange);
  window.addEventListener('yt-navigate-start', checkUrlChange);
  window.addEventListener('yt-navigate-finish', checkUrlChange);

  let postRemoteVideo = null;

  window.addEventListener('message', (event) => {
    if ((event.source !== window && event.source !== window.top) || !event.data || event.data.source !== 'subdat-ext') return;

    const msg = event.data;
    if (msg.type === 'MSE_PROBE') {
      checkUrlChange();
      const drm = state.encrypted || hasDrmVideo();
      if (drm) {
        state.encrypted = true;
        state.audioLanguage = null;
        window.__subdatMseAudioLang = null;
        state.ringBuffer = [];
        state.ringBytes = 0;
      }
      const live = liveNow();
      postRemoteVideo?.('heartbeat');
      event.source.postMessage(
        {
          source: 'subdat-mse',
          type: 'MSE_STATUS',
          requestId: msg.requestId ?? null,
          hookInstalled: true,
          available: !drm && Boolean(state.initSegment),
          audioOnly: !drm && Boolean(state.initSegment) && !videoMediaSources.has(state.mediaSource),
          encrypted: drm,
          bufferedCount: drm ? 0 : state.ringBuffer.length,
          mimeType: state.mimeType || '',
          audioLanguage: drm ? null : (state.audioLanguage || null),
          live: live.live,
          liveBehindSec: live.behindSec
        },
        '*'
      );
      return;
    }

    if (msg.type === 'MSE_START') {
      checkUrlChange();
      if (state.encrypted || hasDrmVideo()) {
        state.encrypted = true;
        state.audioLanguage = null;
        window.__subdatMseAudioLang = null;
        state.streaming = false;
        state.ringBuffer = [];
        state.ringBytes = 0;
        return;
      }
      state.streaming = true;
      const rawFrom = Number(msg.fromTime);
      const fromTime = Number.isFinite(rawFrom) ? Math.max(0, rawFrom) : 0;
      for (let i = 0; i < state.ringBuffer.length; i += 1) {
        const seg = state.ringBuffer[i];
        if (seg.startSec + 30 >= fromTime) {
          postSegmentToExtension(seg);
        }
      }
      return;
    }

    if (msg.type === 'MSE_STOP') {
      state.streaming = false;
    }
  });

  // The top-frame overlay cannot read a cross-origin frame's <video>: mirror the
  // player's state to it on media events plus a 1 s heartbeat.
  if (isSubframe) {
    const RELAY_EVENTS = ['play', 'pause', 'seeked', 'ratechange', 'timeupdate', 'loadedmetadata'];
    let relayed = null;
    const post = (event) => {
      const v = relayed;
      if (!v) return;
      const src = v.currentSrc || v.src || v.querySelector?.('source[src]')?.src || '';
      const plainUrl = !v.srcObject && /^https?:/i.test(src) ? src : '';
      overlayWindow.postMessage(
        {
          source: 'subdat-mse',
          type: 'REMOTE_VIDEO',
          event,
          currentTime: v.currentTime,
          paused: v.paused,
          playbackRate: v.playbackRate,
          duration: v.duration,
          readyState: v.readyState,
          drm: v.mediaKeys != null,
          isAudioOnly: Boolean(
            v.tagName === 'AUDIO' ||
            (v.tagName === 'VIDEO' && v.readyState >= 1 && v.videoWidth === 0 && v.videoHeight === 0)
          ),
          plainFile: Boolean(plainUrl),
          mediaSrc: plainUrl
        },
        '*'
      );
    };
    const onMediaEvent = (e) => post(e.type);
    window.addEventListener('message', (event) => {
      if (event.source !== overlayWindow || !event.data || event.data.source !== 'subdat-ext') return;
      if (event.data.type !== 'REMOTE_SEEK') return;
      const t = Number(event.data.time);
      if (!relayed || relayed.mediaKeys != null || state.encrypted || !Number.isFinite(t)) return;
      const dur = Number.isFinite(relayed.duration) && relayed.duration > 0 ? relayed.duration : Infinity;
      try {
        relayed.currentTime = Math.max(0, Math.min(dur, t));
      } catch {
        // Ignore seek errors on unready media
      }
    });
    const syncRelayed = (event = 'heartbeat') => {
      let best = null;
      let bestArea = 0;
      let bestAudio = null;
      for (const v of document.querySelectorAll('video, audio')) {
        const r = v.getBoundingClientRect();
        if (r.width * r.height > bestArea) {
          best = v;
          bestArea = r.width * r.height;
        }
        if (
          (v.tagName === 'AUDIO' && (v.readyState >= 1 || v.currentSrc || v.getAttribute('src') || v.querySelector?.('source[src]'))) ||
          (v.tagName === 'VIDEO' && v.readyState >= 1 && v.videoWidth === 0 && v.videoHeight === 0)
        ) {
          if (!bestAudio || (!v.paused && bestAudio.paused) || v.readyState > bestAudio.readyState) {
            bestAudio = v;
          }
        }
      }
      best = best || bestAudio;
      if (best !== relayed) {
        if (relayed) RELAY_EVENTS.forEach((t) => relayed.removeEventListener(t, onMediaEvent));
        relayed = best;
        if (relayed) RELAY_EVENTS.forEach((t) => relayed.addEventListener(t, onMediaEvent));
      }
      post(event);
    };
    postRemoteVideo = syncRelayed;
    setInterval(() => syncRelayed('heartbeat'), 1000);
  }
})();
