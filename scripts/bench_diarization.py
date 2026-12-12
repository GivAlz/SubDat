#!/usr/bin/env python3
"""Benchmark & fixture generator for RTSubs speaker diarization.

Generates deterministic 16 kHz mono float32 WAV + ground-truth word-timestamp JSON
fixtures across 4 realistic scenarios using macOS `say` European voices + `afconvert`:
  1. rapid_dialogue:       2 speakers trading 0.30-0.65 s turns with 0-120 ms pauses
  2. noisy_movie_dialogue: 3 speakers + synthetic harmonic pad & pink noise (~4 dB SNR)
                           including <0.60 s interjections
  3. overlap_dialogue:     2 speakers with 0.30-0.60 s overlapping speech regions
  4. multi_speaker_scene:  5 European speakers across 3 alternating scenes (centroid stability)

Evaluates `diarizer_cli` across baseline and neural pipeline modes (plus optional ablations)
and reports optimal permutation-invariant WDER, short-turn accuracy (<0.70 s),
speaker count error, and wall-clock latency (ms per 10 s audio).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import random
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import time
import wave
from dataclasses import dataclass
from pathlib import Path
from typing import Any

SAMPLE_RATE = 16000
DEFAULT_MODELS_DIR = Path.home() / ".cache" / "rtsubs"
DEFAULT_FIXTURES_DIR = DEFAULT_MODELS_DIR / "bench_fixtures"
FIXTURE_SPEC_VERSION = "rtsubs-diar-bench-v1"

NOVELTY_VOICES = {
    "Albert",
    "Bad News",
    "Bahh",
    "Bells",
    "Boing",
    "Bubbles",
    "Cellos",
    "Eddy",
    "Flo",
    "Fred",
    "Good News",
    "Grandma",
    "Grandpa",
    "Jester",
    "Junior",
    "Kathy",
    "Organ",
    "Ralph",
    "Reed",
    "Rocko",
    "Sandy",
    "Shelley",
    "Superstar",
    "Trinoids",
    "Whisper",
    "Wobble",
    "Zarvox",
}

# Preferred European voices verified against macOS `say -v '?'`.
VOICE_PREFERENCES: dict[str, list[str]] = {
    "en_male": ["Daniel", "Rishi", "Xander"],
    "en_female": ["Samantha", "Karen", "Moira", "Tessa"],
    "en_female_alt": ["Moira", "Karen", "Tessa", "Samantha"],
    "it_female": ["Alice", "Samantha", "Karen"],
    "fr_male": ["Thomas", "Xander", "Daniel"],
    "es_female": ["Mónica", "Paulina", "Moira", "Karen"],
    "de_female": ["Anna", "Ellen", "Tessa"],
}


@dataclass(frozen=True)
class TurnSpec:
    speaker_id: int
    voice_role: str
    text: str
    fallback_text: str | None = None
    rate: int = 195
    pause_before_sec: float = 0.25
    overlap_prev_sec: float = 0.0
    min_dur_sec: float | None = None
    max_dur_sec: float | None = None


@dataclass
class SynthesizedClip:
    samples: list[float]
    duration_sec: float
    voice_used: str
    text_used: str
    synthetic_fallback: bool = False


def discover_say_voices() -> dict[str, str]:
    """Return {voice_name: locale} from `say -v '?'`, or {} if unavailable."""
    if shutil.which("say") is None or shutil.which("afconvert") is None:
        return {}
    try:
        res = subprocess.run(
            ["say", "-v", "?"],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
    except OSError:
        return {}
    if res.returncode != 0:
        return {}
    voices: dict[str, str] = {}
    pattern = re.compile(r"^\s*(.+?)\s+([a-z]{2,3}_[A-Za-z0-9]+)\s+#")
    paren_suffix = re.compile(r"\s+\([^()]*(?:\([^()]*\)[^()]*)?\)$")
    for line in res.stdout.splitlines():
        m = pattern.match(line)
        if m:
            raw_name = m.group(1).strip()
            locale = m.group(2).strip()
            base_name = paren_suffix.sub("", raw_name).strip()
            voices.setdefault(base_name, locale)
    return voices


def resolve_role_voices(installed: dict[str, str]) -> dict[str, tuple[str, bool]]:
    """Map logical voice roles to (installed_voice_name, is_native_preferred)."""
    used_voices: set[str] = set()
    natural_pool = [
        v for v in installed if v not in NOVELTY_VOICES and installed[v].split("_")[0] in {
            "en", "it", "fr", "es", "de", "nl", "pt", "sv", "nb", "da"
        }
    ]
    resolved: dict[str, tuple[str, bool]] = {}
    for role, prefs in VOICE_PREFERENCES.items():
        primary = prefs[0]
        picked: str | None = None
        for cand in prefs:
            if cand in installed and cand not in used_voices:
                picked = cand
                break
        if picked is None:
            for cand in natural_pool:
                if cand not in used_voices:
                    picked = cand
                    break
        if picked is None:
            for cand in prefs:
                if cand in installed:
                    picked = cand
                    break
        if picked is None and installed:
            picked = next(iter(installed))
        if picked is None:
            picked = primary
        used_voices.add(picked)
        resolved[role] = (picked, picked == primary)
    return resolved


def _trim_and_normalize(samples: list[float], target_rms: float = 0.12) -> list[float]:
    """Trim leading/trailing silence via 10 ms RMS envelope and normalize RMS."""
    if not samples:
        return []
    win = 160  # 10 ms at 16 kHz
    rms_frames: list[float] = []
    for i in range(0, len(samples), win):
        seg = samples[i : i + win]
        mean_sq = sum(x * x for x in seg) / len(seg)
        rms_frames.append(math.sqrt(mean_sq))
    peak_rms = max(rms_frames) if rms_frames else 0.0
    if peak_rms < 1e-4:
        return []

    thresh = max(peak_rms * 0.08, 0.005)
    active = [idx for idx, r in enumerate(rms_frames) if r > thresh]
    if not active:
        return []

    start_idx = max(0, active[0] * win - 80)  # 5 ms onset cushion
    end_idx = min(len(samples), (active[-1] + 1) * win + 80)  # 5 ms release cushion
    trimmed = samples[start_idx:end_idx]

    # Soft 5 ms fade-in / fade-out to avoid boundary clicks.
    fade = min(80, len(trimmed) // 4)
    for i in range(fade):
        gain = i / float(fade)
        trimmed[i] *= gain
        trimmed[-(i + 1)] *= gain

    cur_rms = math.sqrt(sum(x * x for x in trimmed) / len(trimmed))
    if cur_rms > 1e-6:
        scale = target_rms / cur_rms
        trimmed = [max(-0.95, min(0.95, x * scale)) for x in trimmed]
    return trimmed


def _synthesize_synthetic_speech(
    duration_sec: float, role: str, seed_text: str
) -> list[float]:
    """Deterministic formant-like fallback speech signal when macOS `say` is unavailable."""
    base_f0 = {
        "en_male": 115.0,
        "en_female": 205.0,
        "en_female_alt": 185.0,
        "it_female": 220.0,
        "fr_male": 128.0,
        "es_female": 195.0,
        "de_female": 212.0,
    }.get(role, 155.0)
    seed = int(hashlib.sha256(f"{role}:{seed_text}".encode()).hexdigest()[:8], 16)
    rng = random.Random(seed)
    n = max(1600, int(round(duration_sec * SAMPLE_RATE)))
    out: list[float] = []
    phase1 = 0.0
    for i in range(n):
        t = i / SAMPLE_RATE
        f0 = base_f0 * (1.0 + 0.08 * math.sin(2.0 * math.pi * 2.7 * t + seed % 7))
        phase1 += 2.0 * math.pi * f0 / SAMPLE_RATE
        syll_env = 0.35 + 0.65 * abs(math.sin(math.pi * 4.5 * t + (seed % 5) * 0.3))
        sig = (
            0.55 * math.sin(phase1)
            + 0.30 * math.sin(2.0 * phase1 + 0.4)
            + 0.18 * math.sin(3.0 * phase1 + 0.9)
            + 0.08 * math.sin(5.0 * phase1)
            + 0.04 * rng.gauss(0.0, 1.0)
        ) * syll_env
        out.append(sig)
    return _trim_and_normalize(out)


def _run_say_once(voice: str, rate: int, text: str) -> list[float]:
    with tempfile.TemporaryDirectory() as td:
        aiff = Path(td) / "utt.aiff"
        wav = Path(td) / "utt.wav"
        subprocess.run(
            ["say", "-v", voice, "-r", str(rate), "-o", str(aiff), text],
            check=True,
            capture_output=True,
            text=True,
            timeout=30,
        )
        subprocess.run(
            ["afconvert", "-f", "WAVE", "-d", "LEI16@16000", "-c", "1", str(aiff), str(wav)],
            check=True,
            capture_output=True,
            text=True,
            timeout=30,
        )
        with wave.open(str(wav), "rb") as w:
            nframes = w.getnframes()
            if nframes <= 0:
                return []
            raw = w.readframes(nframes)
        ints = struct.unpack(f"<{nframes}h", raw)
        return _trim_and_normalize([x / 32768.0 for x in ints])


def synthesize_turn(
    turn: TurnSpec,
    voice_map: dict[str, tuple[str, bool]],
    allow_say: bool,
) -> SynthesizedClip:
    voice, is_primary = voice_map[turn.voice_role]
    text = turn.text if (is_primary or turn.fallback_text is None) else turn.fallback_text

    if allow_say:
        rate = turn.rate
        for attempt in range(3):
            try:
                samples = _run_say_once(voice, rate, text)
            except (subprocess.SubprocessError, OSError):
                samples = []
            if not samples:
                break
            dur = len(samples) / float(SAMPLE_RATE)
            if turn.max_dur_sec is not None and dur > turn.max_dur_sec and attempt < 2:
                scale = dur / (0.90 * turn.max_dur_sec)
                rate = min(320, max(rate + 20, int(round(rate * scale))))
                continue
            if turn.min_dur_sec is not None and dur < turn.min_dur_sec and attempt < 2:
                scale = dur / (1.10 * turn.min_dur_sec)
                rate = max(120, min(rate - 20, int(round(rate * scale))))
                continue
            return SynthesizedClip(
                samples=samples,
                duration_sec=dur,
                voice_used=voice,
                text_used=text,
                synthetic_fallback=False,
            )

    est_dur = max(0.38, min(2.4, 0.14 * max(2, len(text.split()))))
    if turn.min_dur_sec is not None and turn.max_dur_sec is not None:
        est_dur = 0.5 * (turn.min_dur_sec + turn.max_dur_sec)
    elif turn.max_dur_sec is not None:
        est_dur = min(est_dur, 0.85 * turn.max_dur_sec)
    samples = _synthesize_synthetic_speech(est_dur, turn.voice_role, text)
    return SynthesizedClip(
        samples=samples,
        duration_sec=len(samples) / float(SAMPLE_RATE),
        voice_used=f"synthetic:{turn.voice_role}",
        text_used=text,
        synthetic_fallback=True,
    )


def _distribute_words(
    text: str, start_sec: float, end_sec: float, speaker_id: int, turn_id: int
) -> list[dict[str, Any]]:
    tokens = [tok for tok in text.strip().split() if tok]
    if not tokens:
        return []
    weights: list[float] = []
    for tok in tokens:
        alnum = sum(1 for ch in tok if ch.isalnum())
        punct_bonus = 0.8 if tok[-1] in ".?!," else 0.0
        weights.append(max(2.0, float(alnum)) + punct_bonus)
    total_w = sum(weights)
    dur = max(0.05, end_sec - start_sec)
    words: list[dict[str, Any]] = []
    cursor = start_sec
    for idx, (tok, w) in enumerate(zip(tokens, weights)):
        w_dur = dur * (w / total_w)
        w_end = end_sec if idx == len(tokens) - 1 else cursor + w_dur
        words.append(
            {
                "text": tok,
                "start": round(cursor, 3),
                "end": round(w_end, 3),
                "speakerId": speaker_id,
                "turnId": turn_id,
                "turnDuration": round(dur, 3),
            }
        )
        cursor = w_end
    return words


def _generate_noisy_background(num_samples: int, seed: int = 4242) -> list[float]:
    """Generate deterministic cinema harmonic pad + Paul Kellet pink noise."""
    rng = random.Random(seed)
    chords = [
        (110.0, 164.81, 220.0, 261.63),
        (87.31, 130.81, 174.61, 220.0),
        (130.81, 196.00, 261.63, 329.63),
        (98.00, 146.83, 196.00, 246.94),
    ]
    b0 = b1 = b2 = b3 = b4 = b5 = b6 = 0.0
    pad = [0.0] * num_samples
    pink = [0.0] * num_samples

    for i in range(num_samples):
        t = i / float(SAMPLE_RATE)
        chord_idx = int(t // 4.0) % len(chords)
        freqs = chords[chord_idx]
        lfo = 0.82 + 0.18 * math.sin(2.0 * math.pi * 0.25 * t)
        chord_val = 0.0
        for k, f in enumerate(freqs):
            amp = 0.35 / (1.0 + 0.4 * k)
            chord_val += amp * math.sin(2.0 * math.pi * f * t + 0.3 * k)
            chord_val += 0.30 * amp * math.sin(4.0 * math.pi * f * t)
        pad[i] = chord_val * lfo

        white = rng.gauss(0.0, 1.0)
        b0 = 0.99886 * b0 + white * 0.0555179
        b1 = 0.99332 * b1 + white * 0.0750759
        b2 = 0.96900 * b2 + white * 0.1538520
        b3 = 0.86650 * b3 + white * 0.3104856
        b4 = 0.55000 * b4 + white * 0.5329522
        b5 = -0.7616 * b5 - white * 0.0168980
        pink[i] = b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362
        b6 = white * 0.115926

    pad_rms = math.sqrt(sum(x * x for x in pad) / max(1, num_samples)) or 1.0
    pink_rms = math.sqrt(sum(x * x for x in pink) / max(1, num_samples)) or 1.0
    # 55% harmonic pad energy + 45% pink noise energy (RMS combined).
    w_pad = 0.55 / pad_rms
    w_pink = 0.835 / pink_rms
    return [pad[i] * w_pad + pink[i] * w_pink for i in range(num_samples)]


def write_wav(path: Path, samples: list[float], wav_format: str = "float32") -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    n = len(samples)
    if wav_format == "pcm16":
        with wave.open(str(path), "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(SAMPLE_RATE)
            ints = [max(-32767, min(32767, int(round(s * 32767.0)))) for s in samples]
            w.writeframes(struct.pack(f"<{n}h", *ints))
        return

    # Standard 44-byte RIFF/WAVE IEEE float32 (format_tag=3, 16 kHz, mono).
    data_bytes = n * 4
    riff_size = 36 + data_bytes
    header = struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF",
        riff_size,
        b"WAVE",
        b"fmt ",
        16,
        3,  # WAVE_FORMAT_IEEE_FLOAT
        1,
        SAMPLE_RATE,
        SAMPLE_RATE * 4,
        4,
        32,
        b"data",
        data_bytes,
    )
    clamped = [max(-1.0, min(1.0, float(s))) for s in samples]
    with path.open("wb") as fh:
        fh.write(header)
        fh.write(struct.pack(f"<{n}f", *clamped))


def scenario_definitions() -> dict[str, dict[str, Any]]:
    return {
        "rapid_dialogue": {
            "description": "2 speakers trading rapid 0.30-0.65 s turns with 0-120 ms pauses",
            "snr_db": None,
            "turns": [
                TurnSpec(0, "en_male", "Go left!", rate=225, pause_before_sec=0.10, min_dur_sec=0.30, max_dur_sec=0.65),
                TurnSpec(1, "en_female", "Too late!", rate=225, pause_before_sec=0.04, min_dur_sec=0.30, max_dur_sec=0.65),
                TurnSpec(0, "en_male", "Right here.", rate=225, pause_before_sec=0.08, min_dur_sec=0.30, max_dur_sec=0.65),
                TurnSpec(1, "en_female", "I see it.", rate=225, pause_before_sec=0.00, min_dur_sec=0.30, max_dur_sec=0.65),
                TurnSpec(0, "en_male", "Hold on!", rate=225, pause_before_sec=0.11, min_dur_sec=0.30, max_dur_sec=0.65),
                TurnSpec(1, "en_female", "Not now.", rate=225, pause_before_sec=0.03, min_dur_sec=0.30, max_dur_sec=0.65),
                TurnSpec(0, "en_male", "Watch out!", rate=225, pause_before_sec=0.09, min_dur_sec=0.30, max_dur_sec=0.65),
                TurnSpec(1, "en_female", "Behind you!", rate=225, pause_before_sec=0.05, min_dur_sec=0.30, max_dur_sec=0.65),
                TurnSpec(0, "en_male", "Move fast!", rate=225, pause_before_sec=0.02, min_dur_sec=0.30, max_dur_sec=0.65),
                TurnSpec(1, "en_female", "No way!", rate=225, pause_before_sec=0.12, min_dur_sec=0.30, max_dur_sec=0.65),
                TurnSpec(0, "en_male", "Lock it!", rate=225, pause_before_sec=0.06, min_dur_sec=0.30, max_dur_sec=0.65),
                TurnSpec(1, "en_female", "All done.", rate=225, pause_before_sec=0.00, min_dur_sec=0.30, max_dur_sec=0.65),
                TurnSpec(0, "en_male", "Good call.", rate=225, pause_before_sec=0.10, min_dur_sec=0.30, max_dur_sec=0.65),
                TurnSpec(1, "en_female", "Let us go.", rate=225, pause_before_sec=0.04, min_dur_sec=0.30, max_dur_sec=0.65),
                TurnSpec(0, "en_male", "Check it!", rate=225, pause_before_sec=0.07, min_dur_sec=0.30, max_dur_sec=0.65),
                TurnSpec(1, "en_female", "Right behind.", rate=225, pause_before_sec=0.05, min_dur_sec=0.30, max_dur_sec=0.65),
            ],
        },
        "noisy_movie_dialogue": {
            "description": "3 speakers with harmonic pad + pink noise (~4 dB SNR) & <0.6 s interjections",
            "snr_db": 4.0,
            "turns": [
                TurnSpec(0, "en_male", "Did you hear that noise outside the gate?", rate=185, pause_before_sec=0.20),
                TurnSpec(1, "en_female", "Wait!", rate=180, pause_before_sec=0.12, min_dur_sec=0.28, max_dur_sec=0.58),
                TurnSpec(2, "en_female_alt", "Someone just crossed the courtyard near the shed.", rate=185, pause_before_sec=0.18),
                TurnSpec(0, "en_male", "No way!", rate=225, pause_before_sec=0.10, min_dur_sec=0.28, max_dur_sec=0.58),
                TurnSpec(1, "en_female", "Stay quiet and keep the lights turned off.", rate=185, pause_before_sec=0.22),
                TurnSpec(2, "en_female_alt", "Got it.", rate=225, pause_before_sec=0.10, min_dur_sec=0.28, max_dur_sec=0.58),
                TurnSpec(0, "en_male", "Let us check the side alley before they reach the car.", rate=185, pause_before_sec=0.24),
                TurnSpec(1, "en_female", "Watch out!", rate=225, pause_before_sec=0.09, min_dur_sec=0.28, max_dur_sec=0.58),
                TurnSpec(2, "en_female_alt", "They are heading straight toward the main entrance.", rate=185, pause_before_sec=0.18),
            ],
        },
        "overlap_dialogue": {
            "description": "2 speakers with 0.3-0.6 s overlapping speech regions",
            "snr_db": None,
            "turns": [
                TurnSpec(0, "en_male", "I checked the entire hallway twice before locking the door.", rate=185, pause_before_sec=0.15),
                TurnSpec(1, "en_female", "Hold on, look at the back window!", rate=190, overlap_prev_sec=0.45),
                TurnSpec(0, "en_male", "Did someone actually open it from the outside?", rate=185, pause_before_sec=0.18),
                TurnSpec(1, "en_female", "Yes, right there!", rate=215, overlap_prev_sec=0.38, max_dur_sec=0.68),
                TurnSpec(0, "en_male", "I am calling security right now so please stay back.", rate=185, pause_before_sec=0.20),
                TurnSpec(1, "en_female", "Be careful, they might still be waiting outside.", rate=185, overlap_prev_sec=0.52),
                TurnSpec(0, "en_male", "Got it.", rate=225, pause_before_sec=0.12, max_dur_sec=0.58),
                TurnSpec(1, "en_female", "Stay behind the counter until the patrol arrives.", rate=185, pause_before_sec=0.15),
                TurnSpec(0, "en_male", "Okay, hurry!", rate=215, overlap_prev_sec=0.36, max_dur_sec=0.68),
            ],
        },
        "multi_speaker_scene": {
            "description": "5 European speakers across 3 alternating scenes (centroid stability)",
            "snr_db": None,
            "turns": [
                # Scene 1: speakers 0, 1, 2
                TurnSpec(0, "en_male", "Everyone please check your notes before we begin.", rate=185, pause_before_sec=0.15),
                TurnSpec(1, "it_female", "Va bene, ho già controllato tutti i dettagli.", fallback_text="Sounds good, I already checked every detail.", rate=185, pause_before_sec=0.22),
                TurnSpec(2, "fr_male", "Parfait, le premier dossier est prêt maintenant.", fallback_text="Perfect, the first folder is ready right now.", rate=185, pause_before_sec=0.22),
                TurnSpec(1, "it_female", "Esatto!", fallback_text="Exactly!", rate=215, pause_before_sec=0.10, max_dur_sec=0.62),
                TurnSpec(0, "en_male", "Great, let us bring the regional leads into the room.", rate=185, pause_before_sec=0.20),
                # Scene 2: speakers 2, 3, 4
                TurnSpec(3, "es_female", "Perfecto, empiezo yo con el resumen general.", fallback_text="Perfect, I will start with the general summary.", rate=185, pause_before_sec=0.55),
                TurnSpec(4, "de_female", "Wunderbar, ich ergänze danach die letzten Zahlen.", fallback_text="Wonderful, I will add the latest numbers after.", rate=185, pause_before_sec=0.22),
                TurnSpec(2, "fr_male", "Très bien, je partage les chiffres européens.", fallback_text="Very well, I am sharing the European figures.", rate=185, pause_before_sec=0.22),
                TurnSpec(4, "de_female", "Klar doch.", fallback_text="Sure thing.", rate=215, pause_before_sec=0.10, max_dur_sec=0.62),
                TurnSpec(3, "es_female", "Confirmamos el lanzamiento para el próximo lunes.", fallback_text="We confirm the launch for next Monday.", rate=185, pause_before_sec=0.20),
                # Scene 3: early speakers 0, 1 revisit alongside 3, 4, 2
                TurnSpec(0, "en_male", "Welcome back everyone, let us lock the final schedule.", rate=185, pause_before_sec=0.55),
                TurnSpec(1, "it_female", "Perfetto, siamo pronti a partire lunedì mattina.", fallback_text="Perfect, we are ready to launch Monday morning.", rate=185, pause_before_sec=0.22),
                TurnSpec(3, "es_female", "De acuerdo, envío la nota final ahora mismo.", fallback_text="Agreed, I am sending the final note right now.", rate=185, pause_before_sec=0.22),
                TurnSpec(4, "de_female", "Alles klar, wir sehen uns am Montag früh.", fallback_text="All set, see everyone early Monday morning.", rate=185, pause_before_sec=0.22),
                TurnSpec(2, "fr_male", "Merci à tous, bonne journée!", fallback_text="Thank you all, have a great day!", rate=185, pause_before_sec=0.20),
            ],
        },
    }


def _spec_signature(voice_map: dict[str, tuple[str, bool]], wav_format: str) -> str:
    payload = {
        "version": FIXTURE_SPEC_VERSION,
        "wav_format": wav_format,
        "voices": voice_map,
    }
    return hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()[:16]


def build_or_load_fixtures(
    fixtures_dir: Path,
    scenarios: list[str],
    wav_format: str,
    regenerate: bool,
) -> tuple[dict[str, dict[str, Any]], dict[str, tuple[str, bool]], bool]:
    fixtures_dir.mkdir(parents=True, exist_ok=True)
    installed = discover_say_voices()
    voice_map = resolve_role_voices(installed)
    sig = _spec_signature(voice_map, wav_format)
    manifest_path = fixtures_dir / "manifest.json"
    manifest: dict[str, Any] = {}
    if manifest_path.exists() and not regenerate:
        try:
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            manifest = {}

    all_defs = scenario_definitions()
    # Test whether `say` actually emits audio frames (macOS sandbox blocks Apple TTS XPC).
    say_works: bool | None = None

    def check_say_works() -> bool:
        nonlocal say_works
        if say_works is not None:
            return say_works
        if installed:
            probe_voice = voice_map["en_male"][0]
            try:
                say_works = len(_run_say_once(probe_voice, 195, "Test.")) > 0
            except (subprocess.SubprocessError, OSError):
                say_works = False
        else:
            say_works = False
        if not say_works:
            print(
                "[bench] WARNING: macOS `say` unavailable or emitted 0 frames "
                "(sandboxed?); using deterministic formant speech fallback.",
                file=sys.stderr,
            )
        return say_works

    used_synthetic = False
    results: dict[str, dict[str, Any]] = {}

    for name in scenarios:
        wav_path = fixtures_dir / f"{name}.wav"
        words_path = fixtures_dir / f"{name}.words.json"
        gt_path = fixtures_dir / f"{name}.gt.json"

        cache_ok = (
            not regenerate
            and manifest.get("signature") == sig
            and wav_path.exists()
            and words_path.exists()
            and gt_path.exists()
        )
        if cache_ok:
            gt_data = json.loads(gt_path.read_text(encoding="utf-8"))
            if gt_data.get("syntheticFallback") and check_say_works():
                cache_ok = False
            else:
                results[name] = {
                    "wav_path": wav_path,
                    "words_path": words_path,
                    "gt_path": gt_path,
                    "gt": gt_data,
                    "cached": True,
                }
                if gt_data.get("syntheticFallback"):
                    used_synthetic = True
                continue

        allow_say = check_say_works()

        spec = all_defs[name]
        turns_spec: list[TurnSpec] = spec["turns"]
        placed_clips: list[tuple[int, int, SynthesizedClip, TurnSpec]] = []

        cursor_samples = 0
        for turn_idx, tspec in enumerate(turns_spec):
            clip = synthesize_turn(tspec, voice_map, allow_say=allow_say)
            if clip.synthetic_fallback:
                used_synthetic = True

            if turn_idx == 0:
                start_sample = int(round(tspec.pause_before_sec * SAMPLE_RATE))
            elif tspec.overlap_prev_sec > 0.0:
                ov_samples = int(round(tspec.overlap_prev_sec * SAMPLE_RATE))
                prev_start = placed_clips[-1][0]
                start_sample = max(prev_start + int(0.25 * SAMPLE_RATE), cursor_samples - ov_samples)
            else:
                start_sample = cursor_samples + int(round(tspec.pause_before_sec * SAMPLE_RATE))

            end_sample = start_sample + len(clip.samples)
            placed_clips.append((start_sample, end_sample, clip, tspec))
            cursor_samples = max(cursor_samples, end_sample)

        total_samples = cursor_samples + int(0.20 * SAMPLE_RATE)
        mix = [0.0] * total_samples
        speech_mask = [False] * total_samples

        turns_gt: list[dict[str, Any]] = []
        words_gt: list[dict[str, Any]] = []
        voices_used: dict[str, str] = {}

        for turn_idx, (s0, s1, clip, tspec) in enumerate(placed_clips):
            for i, val in enumerate(clip.samples):
                idx = s0 + i
                mix[idx] += val
                if abs(val) > 0.01:
                    speech_mask[idx] = True

            t_start = s0 / float(SAMPLE_RATE)
            t_end = s1 / float(SAMPLE_RATE)
            voices_used[str(tspec.speaker_id)] = clip.voice_used
            turns_gt.append(
                {
                    "turnId": turn_idx,
                    "speakerId": tspec.speaker_id,
                    "voice": clip.voice_used,
                    "start": round(t_start, 3),
                    "end": round(t_end, 3),
                    "duration": round(t_end - t_start, 3),
                    "overlapPrevSec": tspec.overlap_prev_sec,
                    "text": clip.text_used,
                }
            )
            words_gt.extend(_distribute_words(clip.text_used, t_start, t_end, tspec.speaker_id, turn_idx))

        realized_snr_db: float | None = None
        if spec["snr_db"] is not None:
            active_sq = [mix[i] * mix[i] for i in range(total_samples) if speech_mask[i]]
            speech_rms = math.sqrt(sum(active_sq) / max(1, len(active_sq)))
            bg = _generate_noisy_background(total_samples, seed=4242)
            bg_rms = math.sqrt(sum(x * x for x in bg) / total_samples) or 1.0
            target_noise_rms = speech_rms / (10.0 ** (float(spec["snr_db"]) / 20.0))
            bg_scale = target_noise_rms / bg_rms
            realized_snr_db = round(20.0 * math.log10(speech_rms / (bg_rms * bg_scale)), 2)
            mix = [mix[i] + bg[i] * bg_scale for i in range(total_samples)]

        peak = max((abs(x) for x in mix), default=0.0)
        if peak > 0.95:
            norm = 0.95 / peak
            mix = [x * norm for x in mix]

        words_gt.sort(key=lambda w: (w["start"], w["end"], w["turnId"]))
        clean_words = [{"text": w["text"], "start": w["start"], "end": w["end"]} for w in words_gt]

        audio_sec = total_samples / float(SAMPLE_RATE)
        gt_data = {
            "scenario": name,
            "description": spec["description"],
            "sampleRate": SAMPLE_RATE,
            "audioSec": round(audio_sec, 3),
            "numSpeakers": len({t["speakerId"] for t in turns_gt}),
            "snrDb": realized_snr_db,
            "voices": voices_used,
            "syntheticFallback": used_synthetic,
            "turns": turns_gt,
            "words": words_gt,
        }

        write_wav(wav_path, mix, wav_format=wav_format)
        words_path.write_text(json.dumps({"words": clean_words}, indent=2) + "\n", encoding="utf-8")
        gt_path.write_text(json.dumps(gt_data, indent=2) + "\n", encoding="utf-8")

        results[name] = {
            "wav_path": wav_path,
            "words_path": words_path,
            "gt_path": gt_path,
            "gt": gt_data,
            "cached": False,
        }

    manifest_path.write_text(
        json.dumps(
            {
                "signature": sig,
                "version": FIXTURE_SPEC_VERSION,
                "wav_format": wav_format,
                "voices": voice_map,
                "syntheticFallback": used_synthetic,
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )
    return results, voice_map, used_synthetic


def hungarian_max_weight(matrix: list[list[int]]) -> dict[int, int]:
    """Exact O(n^3) Hungarian algorithm maximizing sum of matched integer entries."""
    rows = len(matrix)
    cols = len(matrix[0]) if rows > 0 else 0
    n = max(rows, cols)
    if n == 0:
        return {}

    max_val = max((max(r) for r in matrix), default=0)
    cost = [[max_val for _ in range(n + 1)] for _ in range(n + 1)]
    for i in range(rows):
        for j in range(cols):
            cost[i + 1][j + 1] = max_val - matrix[i][j]

    u = [0] * (n + 1)
    v = [0] * (n + 1)
    p = [0] * (n + 1)
    way = [0] * (n + 1)

    for i in range(1, n + 1):
        p[0] = i
        j0 = 0
        minv = [10**12] * (n + 1)
        used = [False] * (n + 1)
        while True:
            used[j0] = True
            i0 = p[j0]
            delta = 10**12
            j1 = 0
            for j in range(1, n + 1):
                if not used[j]:
                    cur = cost[i0][j] - u[i0] - v[j]
                    if cur < minv[j]:
                        minv[j] = cur
                        way[j] = j0
                    if minv[j] < delta:
                        delta = minv[j]
                        j1 = j
            for j in range(n + 1):
                if used[j]:
                    u[p[j]] += delta
                    v[j] -= delta
                else:
                    minv[j] -= delta
            j0 = j1
            if p[j0] == 0:
                break
        while True:
            j1 = way[j0]
            p[j0] = p[j1]
            j0 = j1
            if j0 == 0:
                break

    mapping: dict[int, int] = {}
    for j in range(1, n + 1):
        if p[j] != 0 and (p[j] - 1) < rows and (j - 1) < cols:
            mapping[p[j] - 1] = j - 1
    return mapping


def _extract_speaker_id(word: dict[str, Any]) -> int:
    for key in ("speakerId", "speaker_id", "speaker"):
        if key in word and word[key] is not None:
            return int(word[key])
    return 0


def _align_predicted_words(
    gt_words: list[dict[str, Any]], pred_words: list[dict[str, Any]]
) -> list[int]:
    if not gt_words:
        return []
    if not pred_words:
        return [0] * len(gt_words)
    if len(pred_words) == len(gt_words):
        return [_extract_speaker_id(w) for w in pred_words]

    aligned: list[int] = []
    for gw in gt_words:
        gs = float(gw["start"])
        ge = float(gw["end"])
        gmid = 0.5 * (gs + ge)
        best_spk = 0
        best_score = -1.0
        best_dist = 1e9
        for pw in pred_words:
            ps = float(pw.get("start", 0.0))
            pe = float(pw.get("end", ps))
            ov = max(0.0, min(ge, pe) - max(gs, ps))
            dist = abs(gmid - 0.5 * (ps + pe))
            if ov > best_score or (ov == best_score and dist < best_dist):
                best_score = ov
                best_dist = dist
                best_spk = _extract_speaker_id(pw)
        aligned.append(best_spk)
    return aligned


def compute_metrics(
    gt_data: dict[str, Any], pred_payload: dict[str, Any] | list[Any], wall_ms_fallback: float
) -> dict[str, Any]:
    gt_words: list[dict[str, Any]] = gt_data["words"]
    audio_sec = float(gt_data["audioSec"])

    if isinstance(pred_payload, list):
        pred_words = pred_payload
        raw_latency_ms = wall_ms_fallback
        latency_per_10s = None
    else:
        pred_words = pred_payload.get("words", [])
        latency_per_10s = None
        for key in ("latencyMsPer10s", "latency_ms_per_10s"):
            if key in pred_payload and pred_payload[key] is not None:
                latency_per_10s = float(pred_payload[key])
                break
        raw_latency_ms = None
        for key in (
            "latencyMs",
            "latency_ms",
            "elapsedMs",
            "elapsed_ms",
            "wallMs",
            "wall_ms",
            "diarizationMs",
            "diarization_ms",
            "totalMs",
            "total_ms",
        ):
            if key in pred_payload and pred_payload[key] is not None:
                raw_latency_ms = float(pred_payload[key])
                break
        if raw_latency_ms is None:
            raw_latency_ms = wall_ms_fallback

    if latency_per_10s is None:
        latency_per_10s = raw_latency_ms * (10.0 / max(0.001, audio_sec))

    pred_spks = _align_predicted_words(gt_words, pred_words)
    gt_spks = [int(w["speakerId"]) for w in gt_words]

    true_labels = sorted(set(gt_spks))
    pred_labels = sorted(set(pred_spks))
    t_idx = {lbl: idx for idx, lbl in enumerate(true_labels)}
    p_idx = {lbl: idx for idx, lbl in enumerate(pred_labels)}

    confusion = [[0 for _ in pred_labels] for _ in true_labels]
    for g, p in zip(gt_spks, pred_spks):
        confusion[t_idx[g]][p_idx[p]] += 1

    match_idx = hungarian_max_weight(confusion)
    spk_map = {true_labels[ti]: pred_labels[pi] for ti, pi in match_idx.items()}

    matched_words = sum(confusion[ti][pi] for ti, pi in match_idx.items())
    total_words = len(gt_words)
    wder = (total_words - matched_words) / float(total_words) if total_words > 0 else 0.0

    short_total = 0
    short_correct = 0
    for w, g, p in zip(gt_words, gt_spks, pred_spks):
        if float(w.get("turnDuration", 999.0)) < 0.70:
            short_total += 1
            if spk_map.get(g) == p:
                short_correct += 1

    short_acc = (short_correct / float(short_total)) if short_total > 0 else None
    true_count = len(true_labels)
    pred_count = len(pred_labels)
    spk_err = abs(pred_count - true_count)

    return {
        "total_words": total_words,
        "matched_words": matched_words,
        "wder": wder,
        "short_total": short_total,
        "short_correct": short_correct,
        "short_acc": short_acc,
        "true_spk": true_count,
        "pred_spk": pred_count,
        "spk_err": spk_err,
        "latency_ms_per_10s": latency_per_10s,
    }


def _discover_cli_binary(explicit_cli: Path | None) -> Path | None:
    if explicit_cli is not None:
        return explicit_cli.expanduser()
    repo_root = Path(__file__).resolve().parent.parent
    candidates = [
        repo_root / "server" / "other" / "diarizer_cli",
        repo_root / "server" / "mac" / ".build" / "release" / "diarizer_cli",
        repo_root / "server" / "mac" / ".build" / "debug" / "diarizer_cli",
        repo_root / "server" / "common" / ".build" / "release" / "diarizer_cli",
    ]
    for cand in candidates:
        if cand.is_file() and os.access(cand, os.X_OK):
            return cand
    found = shutil.which("diarizer_cli")
    return Path(found) if found else None


def _probe_cli_capabilities(cli_path: Path) -> dict[str, Any]:
    caps: dict[str, Any] = {
        "heuristic_flag": "--baseline-heuristic",
        "supports_models_dir": False,
    }
    try:
        res = subprocess.run(
            [str(cli_path), "--help"],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        help_text = (res.stdout or "") + "\n" + (res.stderr or "")
    except (subprocess.SubprocessError, OSError):
        help_text = ""

    if "--heuristic-turns" in help_text:
        caps["heuristic_flag"] = "--heuristic-turns"
    elif "--baseline-heuristic" in help_text:
        caps["heuristic_flag"] = "--baseline-heuristic"

    if "--models-dir" in help_text:
        caps["supports_models_dir"] = True
    return caps


def _parse_cli_json(stdout: str) -> dict[str, Any] | list[Any]:
    text = stdout.strip()
    if not text:
        raise ValueError("diarizer_cli produced empty stdout")
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        for line in reversed(text.splitlines()):
            line = line.strip()
            if line.startswith("{") or line.startswith("["):
                try:
                    return json.loads(line)
                except json.JSONDecodeError:
                    continue
        start_obj = text.find("{")
        start_arr = text.find("[")
        starts = [x for x in (start_obj, start_arr) if x >= 0]
        if starts:
            return json.loads(text[min(starts) :])
        raise


def _run_cli_with_adaptations(
    cli_path: Path,
    wav_path: Path,
    words_path: Path,
    extra_args: list[str],
    words_format: str,
    heuristic_flag: str | None,
) -> tuple[dict[str, Any] | list[Any], float]:
    base_cmd = [str(cli_path), "--wav", str(wav_path), "--words", str(words_path)]

    def invoke(cmd: list[str]) -> tuple[subprocess.CompletedProcess[str], float]:
        t0 = time.perf_counter()
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=120, check=False)
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        return res, elapsed_ms

    cmd = base_cmd + extra_args + ([heuristic_flag] if heuristic_flag else [])
    res, elapsed_ms = invoke(cmd)

    # Adapt automatically if the binary expects the alternate heuristic flag spelling.
    if res.returncode != 0 and heuristic_flag in ("--baseline-heuristic", "--heuristic-turns"):
        alt_flag = (
            "--heuristic-turns"
            if heuristic_flag == "--baseline-heuristic"
            else "--baseline-heuristic"
        )
        alt_cmd = base_cmd + extra_args + [alt_flag]
        alt_res, alt_ms = invoke(alt_cmd)
        if alt_res.returncode == 0:
            res, elapsed_ms = alt_res, alt_ms
        else:
            # Some binaries treat --no-seg as heuristic turns automatically without a flag.
            no_flag_cmd = base_cmd + extra_args
            nf_res, nf_ms = invoke(no_flag_cmd)
            if nf_res.returncode == 0:
                res, elapsed_ms = nf_res, nf_ms

    # Adapt automatically if CLI expects bare JSON array instead of {"words": [...]}.
    if words_format == "auto" and (res.returncode != 0 or not res.stdout.strip()):
        obj_data = json.loads(words_path.read_text(encoding="utf-8"))
        if isinstance(obj_data, dict) and "words" in obj_data:
            with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as tf:
                json.dump(obj_data["words"], tf)
                arr_path = Path(tf.name)
            try:
                arr_cmd = [
                    str(cli_path),
                    "--wav",
                    str(wav_path),
                    "--words",
                    str(arr_path),
                ] + extra_args + ([heuristic_flag] if heuristic_flag else [])
                arr_res, arr_ms = invoke(arr_cmd)
                if arr_res.returncode == 0:
                    res, elapsed_ms = arr_res, arr_ms
            finally:
                if arr_path.exists():
                    arr_path.unlink()

    if res.returncode != 0:
        raise RuntimeError(
            f"CLI failed (exit {res.returncode}): {' '.join(cmd)}\n"
            f"stderr: {res.stderr.strip()}"
        )

    return _parse_cli_json(res.stdout), elapsed_ms


def _prepare_words_input(words_path: Path, words_format: str, tmp_dir: Path) -> Path:
    if words_format != "array":
        return words_path
    data = json.loads(words_path.read_text(encoding="utf-8"))
    arr_path = tmp_dir / f"{words_path.stem}.array.json"
    arr_path.write_text(json.dumps(data["words"], indent=2) + "\n", encoding="utf-8")
    return arr_path


def print_fixture_summary(fixtures: dict[str, dict[str, Any]], voice_map: dict[str, tuple[str, bool]]) -> None:
    print("\nSelected voices:")
    for role, (voice, is_primary) in voice_map.items():
        tag = "primary" if is_primary else "fallback"
        print(f"  {role:15s} -> {voice} ({tag})")

    print("\nGenerated / cached benchmark fixtures:")
    print(f"{'Scenario':22s} {'Dur (s)':>8s} {'Spk':>4s} {'Turns':>6s} {'Short(<0.7s)':>13s} {'Words':>6s} {'SNR':>8s}")
    print("-" * 74)
    for name, item in fixtures.items():
        gt = item["gt"]
        short_turns = sum(1 for t in gt["turns"] if float(t["duration"]) < 0.70)
        snr_str = f"{gt['snrDb']:.1f} dB" if gt["snrDb"] is not None else "clean"
        print(
            f"{name:22s} {gt['audioSec']:8.2f} {gt['numSpeakers']:4d} "
            f"{len(gt['turns']):6d} {short_turns:13d} {len(gt['words']):6d} {snr_str:>8s}"
        )


def print_eval_table(rows: list[dict[str, Any]], modes_order: list[str]) -> None:
    print("\nDiarization Benchmark Summary")
    header = (
        f"{'Scenario':22s} {'Mode':16s} {'WDER':>8s} {'ShortAcc(<0.7s)':>16s} "
        f"{'Spk(P/T |Err|)':>15s} {'Lat(ms/10s)':>12s}"
    )
    print(header)
    print("-" * len(header))
    for row in rows:
        m = row["metrics"]
        wder_s = f"{m['wder'] * 100.0:6.2f}%"
        short_s = f"{m['short_acc'] * 100.0:6.2f}%" if m["short_acc"] is not None else "   n/a"
        spk_s = f"{m['pred_spk']:2d}/{m['true_spk']:<2d} ({m['spk_err']})"
        lat_s = f"{m['latency_ms_per_10s']:10.2f}"
        print(
            f"{row['scenario']:22s} {row['mode']:16s} {wder_s:>8s} {short_s:>16s} "
            f"{spk_s:>15s} {lat_s:>12s}"
        )

    print("-" * len(header))
    for mode in modes_order:
        mrows = [r["metrics"] for r in rows if r["mode"] == mode]
        if not mrows:
            continue
        tot_w = sum(m["total_words"] for m in mrows)
        tot_matched = sum(m["matched_words"] for m in mrows)
        tot_short_w = sum(m["short_total"] for m in mrows)
        tot_short_ok = sum(m["short_correct"] for m in mrows)
        micro_wder_s = f"{((tot_w - tot_matched) / float(tot_w) * 100.0) if tot_w > 0 else 0.0:6.2f}%"
        micro_short = (
            f"{(tot_short_ok / float(tot_short_w) * 100.0):6.2f}%"
            if tot_short_w > 0
            else "   n/a"
        )
        avg_spk_err = sum(m["spk_err"] for m in mrows) / float(len(mrows))
        avg_lat = sum(m["latency_ms_per_10s"] for m in mrows) / float(len(mrows))
        print(
            f"{'OVERALL':22s} {mode:16s} {micro_wder_s:>8s} {micro_short:>16s} "
            f"{('avg ' + f'{avg_spk_err:.2f}'):>15s} {avg_lat:12.2f}"
        )


def build_parser() -> argparse.ArgumentParser:
    all_scenarios = list(scenario_definitions().keys())
    parser = argparse.ArgumentParser(
        description="Generate diarization benchmark fixtures and evaluate diarizer_cli"
    )
    parser.add_argument(
        "--cli",
        type=Path,
        default=None,
        help="Path to diarizer_cli binary (auto-discovers build output / PATH if omitted)",
    )
    parser.add_argument(
        "--models-dir",
        type=Path,
        default=DEFAULT_MODELS_DIR,
        help="Directory holding ONNX diarization models (default: ~/.cache/rtsubs)",
    )
    parser.add_argument(
        "--fixtures-dir",
        type=Path,
        default=DEFAULT_FIXTURES_DIR,
        help="Directory to cache WAV and ground-truth JSON fixtures",
    )
    parser.add_argument(
        "--scenarios",
        nargs="+",
        choices=all_scenarios,
        default=all_scenarios,
        help="Subset of scenarios to run",
    )
    parser.add_argument(
        "--wav-format",
        choices=("float32", "pcm16"),
        default="float32",
        help="WAV sample encoding for generated fixtures (default: float32)",
    )
    parser.add_argument(
        "--words-format",
        choices=("auto", "object", "array"),
        default="auto",
        help="JSON shape passed via --words to diarizer_cli (default: auto)",
    )
    parser.add_argument(
        "--regenerate",
        action="store_true",
        help="Force regeneration of cached WAV + JSON fixtures",
    )
    parser.add_argument(
        "--generate-only",
        action="store_true",
        help="Generate/cache fixtures and print fixture summary without invoking diarizer_cli",
    )
    parser.add_argument(
        "--compare-campp",
        action="store_true",
        help="Also evaluate pyannote3 + wespeaker_campp.onnx ablation",
    )
    parser.add_argument(
        "--compare-no-seg",
        action="store_true",
        help="Also evaluate heuristic/sub-turn turns + resnet34 without Pyannote (--no-seg)",
    )
    parser.add_argument(
        "--all-ablations",
        action="store_true",
        help="Enable all optional ablation modes (--compare-campp, --compare-no-seg)",
    )
    parser.add_argument(
        "--json-out",
        type=Path,
        default=None,
        help="Optional path to write full machine-readable evaluation JSON",
    )
    return parser


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()

    fixtures, voice_map, used_synthetic = build_or_load_fixtures(
        fixtures_dir=args.fixtures_dir.expanduser(),
        scenarios=args.scenarios,
        wav_format=args.wav_format,
        regenerate=args.regenerate,
    )
    print_fixture_summary(fixtures, voice_map)
    if used_synthetic:
        print(
            "\nNote: one or more fixtures used deterministic synthetic fallback audio "
            "because `say` was unavailable/sandboxed."
        )

    if args.generate_only:
        return 0

    cli_path = _discover_cli_binary(args.cli)
    if cli_path is None or not cli_path.exists():
        print(
            "\nERROR: diarizer_cli binary not found. Pass --cli PATH or --generate-only.",
            file=sys.stderr,
        )
        return 1

    models_dir = args.models_dir.expanduser()
    campp_path = models_dir / "wespeaker_campp.onnx"
    caps = _probe_cli_capabilities(cli_path)

    modes: list[tuple[str, list[str], str | None]] = []
    if campp_path.exists():
        modes.append(
            (
                "baseline",
                ["--no-seg", "--emb-model", str(campp_path)],
                caps["heuristic_flag"],
            )
        )
    else:
        print(
            f"\nWARNING: {campp_path} not found; running baseline with CLI default embedding.",
            file=sys.stderr,
        )
        modes.append(("baseline", ["--no-seg"], caps["heuristic_flag"]))

    new_args: list[str] = []
    if models_dir != DEFAULT_MODELS_DIR and caps["supports_models_dir"]:
        new_args.extend(["--models-dir", str(models_dir)])
    modes.append(("new_pipeline", new_args, None))

    if args.compare_campp or args.all_ablations:
        if campp_path.exists():
            modes.append(("pyannote3_campp", ["--emb-model", str(campp_path)], None))
        else:
            print(
                f"WARNING: --compare-campp skipped because {campp_path} does not exist.",
                file=sys.stderr,
            )

    if args.compare_no_seg or args.all_ablations:
        modes.append(("no_seg_resnet34", ["--no-seg"], None))

    rows: list[dict[str, Any]] = []
    with tempfile.TemporaryDirectory() as td:
        tmp_dir = Path(td)
        for scenario_name in args.scenarios:
            item = fixtures[scenario_name]
            words_input = _prepare_words_input(item["words_path"], args.words_format, tmp_dir)
            for mode_name, extra_args, heur_flag in modes:
                pred_payload, elapsed_ms = _run_cli_with_adaptations(
                    cli_path=cli_path,
                    wav_path=item["wav_path"],
                    words_path=words_input,
                    extra_args=extra_args,
                    words_format=args.words_format,
                    heuristic_flag=heur_flag,
                )
                metrics = compute_metrics(item["gt"], pred_payload, elapsed_ms)
                rows.append(
                    {
                        "scenario": scenario_name,
                        "mode": mode_name,
                        "metrics": metrics,
                    }
                )

    print_eval_table(rows, [m[0] for m in modes])

    if args.json_out is not None:
        out_path = args.json_out.expanduser()
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(
            json.dumps({"results": rows}, indent=2) + "\n", encoding="utf-8"
        )
        print(f"\nSaved JSON report to {out_path}")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
