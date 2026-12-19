(() => {
  if (window.__subdatVolumeHook) return;

  const volDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'volume');
  const mutedDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'muted');
  if (!volDesc?.get || !volDesc?.set || !mutedDesc?.get || !mutedDesc?.set) return;

  const CAPTURE_VOLUME = 1.0;
  let enabled = false;
  const stateMap = new WeakMap();
  const tracked = new Set();
  const suppressInternalUntil = new WeakMap();
  const syntheticEvents = new WeakSet();

  function clampVol(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return 1.0;
    return Math.max(0, Math.min(1, n));
  }

  function collectMediaElements(root = document, out = []) {
    if (!root || typeof root.querySelectorAll !== 'function') return out;
    const nodes = root.querySelectorAll('video, audio');
    for (let i = 0; i < nodes.length; i += 1) {
      out.push(nodes[i]);
    }
    const all = root.querySelectorAll('*');
    for (let i = 0; i < all.length; i += 1) {
      if (all[i].shadowRoot) {
        collectMediaElements(all[i].shadowRoot, out);
      }
    }
    return out;
  }

  function snapshotElement(el) {
    let entry = stateMap.get(el);
    if (!entry) {
      entry = {
        volume: clampVol(volDesc.get.call(el)),
        muted: Boolean(mutedDesc.get.call(el))
      };
      stateMap.set(el, entry);
    }
    tracked.add(el);
    return entry;
  }

  function lockElement(el) {
    const entry = snapshotElement(el);
    const realVol = volDesc.get.call(el);
    const realMuted = mutedDesc.get.call(el);
    if (realMuted !== false || Math.abs(realVol - CAPTURE_VOLUME) > 1e-6) {
      suppressInternalUntil.set(el, performance.now() + 250);
      try {
        if (realMuted !== false) mutedDesc.set.call(el, false);
        if (Math.abs(realVol - CAPTURE_VOLUME) > 1e-6) volDesc.set.call(el, CAPTURE_VOLUME);
      } catch {
        // Ignore restricted media element errors
      }
    }
    return entry;
  }

  function postVolumeChanged(entry) {
    const gain = entry.muted ? 0 : entry.volume;
    const msg = {
      source: 'subdat-volume',
      type: 'VOLUME_CHANGED',
      volume: entry.volume,
      muted: entry.muted,
      gain
    };
    try {
      (window.top || window).postMessage(msg, '*');
    } catch {
      try {
        window.postMessage(msg, '*');
      } catch {
        // Ignore postMessage failures
      }
    }
  }

  function dispatchSyntheticVolumeChange(el) {
    const ev = new Event('volumechange');
    syntheticEvents.add(ev);
    el.dispatchEvent(ev);
  }

  function pickPrimaryMedia(elements) {
    if (!elements.length) return null;
    let best = null;
    let bestScore = -1;
    for (let i = 0; i < elements.length; i += 1) {
      const el = elements[i];
      let score = 0;
      if (!el.paused && !el.ended) score += 1000;
      if (el.readyState >= 2) score += 100;
      else if (el.readyState >= 1) score += 50;
      if (el.currentSrc) score += 20;
      const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
      if (rect && rect.width > 0 && rect.height > 0) {
        score += Math.min(500, (rect.width * rect.height) / 10000);
      }
      if (score > bestScore) {
        bestScore = score;
        best = el;
      }
    }
    return best;
  }

  function onNativeVolumeChange(event) {
    if (!enabled) return;
    if (syntheticEvents.has(event)) return;
    const el = event.target;
    if (!(el instanceof HTMLMediaElement)) return;

    const realVol = clampVol(volDesc.get.call(el));
    const realMuted = Boolean(mutedDesc.get.call(el));
    const atCaptureLevel = Math.abs(realVol - CAPTURE_VOLUME) <= 1e-6 && realMuted === false;

    if (atCaptureLevel) {
      if (performance.now() < (suppressInternalUntil.get(el) || 0)) {
        event.stopImmediatePropagation();
        return;
      }
      const entry = snapshotElement(el);
      entry.volume = CAPTURE_VOLUME;
      entry.muted = false;
      postVolumeChanged(entry);
      return;
    }

    // Native browser controls (<video controls>) changed the real volume/mute directly.
    const entry = snapshotElement(el);
    entry.volume = realVol;
    entry.muted = realMuted;
    postVolumeChanged(entry);
    lockElement(el);
  }

  function onMediaPlay(event) {
    if (!enabled) return;
    const el = event.target;
    if (!(el instanceof HTMLMediaElement)) return;
    const wasTracked = tracked.has(el);
    const entry = lockElement(el);
    if (!wasTracked) {
      postVolumeChanged(entry);
    }
  }

  Object.defineProperty(HTMLMediaElement.prototype, 'volume', {
    configurable: true,
    enumerable: volDesc.enumerable,
    get() {
      if (!enabled) return volDesc.get.call(this);
      const entry = stateMap.get(this);
      return entry ? entry.volume : volDesc.get.call(this);
    },
    set(value) {
      if (!enabled) return volDesc.set.call(this, value);
      const num = Number(value);
      if (!Number.isFinite(num) || num < 0 || num > 1) {
        // Trigger the browser's exact native RangeError/IndexSizeError/TypeError.
        return volDesc.set.call(this, value);
      }
      const entry = snapshotElement(this);
      const changed = Math.abs(entry.volume - num) > 1e-6;
      entry.volume = num;
      lockElement(this);
      if (changed) {
        postVolumeChanged(entry);
        dispatchSyntheticVolumeChange(this);
      }
    }
  });

  Object.defineProperty(HTMLMediaElement.prototype, 'muted', {
    configurable: true,
    enumerable: mutedDesc.enumerable,
    get() {
      if (!enabled) return mutedDesc.get.call(this);
      const entry = stateMap.get(this);
      return entry ? entry.muted : mutedDesc.get.call(this);
    },
    set(value) {
      if (!enabled) return mutedDesc.set.call(this, value);
      const bool = Boolean(value);
      const entry = snapshotElement(this);
      const changed = entry.muted !== bool;
      entry.muted = bool;
      lockElement(this);
      if (changed) {
        postVolumeChanged(entry);
        dispatchSyntheticVolumeChange(this);
      }
    }
  });

  function prepare() {
    const elements = collectMediaElements();
    for (let i = 0; i < elements.length; i += 1) {
      snapshotElement(elements[i]);
    }
    const primary = pickPrimaryMedia(elements);
    if (!primary) {
      return { hasMedia: false, playing: false, volume: 1.0, muted: false, gain: 1.0 };
    }
    const entry = snapshotElement(primary);
    return {
      hasMedia: true,
      playing: !primary.paused && !primary.ended,
      volume: entry.volume,
      muted: entry.muted,
      gain: entry.muted ? 0 : entry.volume
    };
  }

  function activate() {
    if (!enabled) {
      enabled = true;
      document.addEventListener('volumechange', onNativeVolumeChange, true);
      document.addEventListener('play', onMediaPlay, true);
    }
    const elements = collectMediaElements();
    for (let i = 0; i < elements.length; i += 1) {
      lockElement(elements[i]);
    }
    return { ok: true };
  }

  function disable() {
    if (enabled) {
      enabled = false;
      document.removeEventListener('volumechange', onNativeVolumeChange, true);
      document.removeEventListener('play', onMediaPlay, true);
    }
    for (const el of tracked) {
      const entry = stateMap.get(el);
      if (!entry) continue;
      try {
        volDesc.set.call(el, entry.volume);
        mutedDesc.set.call(el, entry.muted);
      } catch {
        // Ignore detached or restricted elements
      }
      stateMap.delete(el);
    }
    tracked.clear();
    return { ok: true };
  }

  window.__subdatVolumeHook = { prepare, activate, disable };
})();
