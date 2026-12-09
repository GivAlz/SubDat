#!/usr/bin/env python3
"""Download WeSpeaker CAM++ speaker embedding ONNX model (Apache-2.0 / CC-BY-4.0)
for fast local speaker diarization in RTSubs (~28 MB).

Source: k2-fsa/sherpa-onnx speaker-recongition-models release (WeSpeaker VoxCeleb CAM++).
Default output: ~/.cache/rtsubs/wespeaker_campp.onnx
"""

import argparse
import os
import sys
import urllib.request
from pathlib import Path

MODEL_URL = (
    "https://github.com/k2-fsa/sherpa-onnx/releases/download/"
    "speaker-recongition-models/wespeaker_en_voxceleb_CAM++.onnx"
)
DEFAULT_OUT = Path.home() / ".cache" / "rtsubs" / "wespeaker_campp.onnx"


def main() -> None:
    parser = argparse.ArgumentParser(description="Download WeSpeaker CAM++ ONNX model")
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT, help="Destination .onnx path")
    parser.add_argument("--force", action="store_true", help="Re-download even if file exists")
    args = parser.parse_args()

    out_path: Path = args.out.expanduser()
    if out_path.exists() and out_path.stat().st_size > 1_000_000 and not args.force:
        print(f"WeSpeaker CAM++ model already exists at {out_path} ({out_path.stat().st_size / 1e6:.1f} MB)")
        return

    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = out_path.with_suffix(".onnx.part")
    print(f"Downloading WeSpeaker CAM++ (~28 MB) to {out_path}...")

    def reporthook(blocks: int, block_size: int, total_size: int) -> None:
        if total_size > 0:
            done = min(blocks * block_size, total_size)
            pct = (done * 100.0) / total_size
            sys.stdout.write(f"\r  {done / 1e6:5.1f} / {total_size / 1e6:5.1f} MB ({pct:5.1f}%)")
            sys.stdout.flush()

    try:
        urllib.request.urlretrieve(MODEL_URL, tmp_path, reporthook=reporthook)
        print()
        os.replace(tmp_path, out_path)
        print(f"Saved {out_path} ({out_path.stat().st_size / 1e6:.1f} MB)")
    except Exception:
        if tmp_path.exists():
            tmp_path.unlink()
        raise


if __name__ == "__main__":
    main()
