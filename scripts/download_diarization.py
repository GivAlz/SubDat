#!/usr/bin/env python3
"""Download SubDat neural speaker diarization models into ~/.cache/subdat.

Default bundle (~32.5 MB total):
  1. Pyannote Segmentation 3.0:                 pyannote_segmentation_3_0.onnx
  2. WeSpeaker ResNet34-LM speaker embedding:   wespeaker_resnet34_lm.onnx

Optional legacy embedding model:
  3. WeSpeaker CAM++ speaker embedding:         wespeaker_campp.onnx

Source: k2-fsa/sherpa-onnx GitHub model releases.
"""

from __future__ import annotations

import argparse
import os
import shutil
import sys
import tarfile
import urllib.request
from pathlib import Path, PurePosixPath

DEFAULT_DIR = Path.home() / ".cache" / "subdat"

SEGMENTATION_URL = (
    "https://github.com/k2-fsa/sherpa-onnx/releases/download/"
    "speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2"
)
RESNET34_URL = (
    "https://github.com/k2-fsa/sherpa-onnx/releases/download/"
    "speaker-recongition-models/wespeaker_en_voxceleb_resnet34_LM.onnx"
)
CAMPP_URL = (
    "https://github.com/k2-fsa/sherpa-onnx/releases/download/"
    "speaker-recongition-models/wespeaker_en_voxceleb_CAM++.onnx"
)

MIN_SEGMENTATION_BYTES = 1 * 1024 * 1024
MIN_EMBEDDING_BYTES = 5 * 1024 * 1024

EMBEDDING_SPECS = {
    "resnet34": {
        "label": "WeSpeaker ResNet34-LM",
        "filename": "wespeaker_resnet34_lm.onnx",
        "url": RESNET34_URL,
        "min_bytes": MIN_EMBEDDING_BYTES,
    },
    "campp": {
        "label": "WeSpeaker CAM++",
        "filename": "wespeaker_campp.onnx",
        "url": CAMPP_URL,
        "min_bytes": MIN_EMBEDDING_BYTES,
    },
}


def _format_size(num_bytes: int) -> str:
    if num_bytes >= 1_000_000:
        return f"{num_bytes / 1e6:.1f} MB"
    return f"{num_bytes / 1e3:.1f} KB"


def _download_file(url: str, dest_path: Path, label: str) -> None:
    req = urllib.request.Request(url, headers={"User-Agent": "subdat-downloader/1.0"})
    is_tty = sys.stdout.isatty()
    downloaded = 0
    chunk_size = 64 * 1024
    last_pct_printed = -10

    with urllib.request.urlopen(req, timeout=120) as resp, dest_path.open("wb") as fh:
        total_hdr = resp.headers.get("Content-Length")
        total_size = int(total_hdr) if total_hdr and total_hdr.isdigit() else 0
        while True:
            chunk = resp.read(chunk_size)
            if not chunk:
                break
            fh.write(chunk)
            downloaded += len(chunk)
            if total_size > 0:
                pct = min(100.0, (downloaded * 100.0) / total_size)
                if is_tty:
                    sys.stdout.write(
                        f"\r  [{label}] {downloaded / 1e6:5.1f} / {total_size / 1e6:5.1f} MB ({pct:5.1f}%)"
                    )
                    sys.stdout.flush()
                elif int(pct) >= last_pct_printed + 25:
                    last_pct_printed = int(pct)
                    print(
                        f"  [{label}] {downloaded / 1e6:5.1f} / {total_size / 1e6:5.1f} MB ({pct:5.1f}%)"
                    )
            elif is_tty:
                sys.stdout.write(f"\r  [{label}] {downloaded / 1e6:5.1f} MB")
                sys.stdout.flush()
    if is_tty:
        print()


def _validate_tar_member_path(name: str) -> PurePosixPath:
    if not name or "\x00" in name:
        raise ValueError(f"Unsafe tar member name: {name!r}")
    if name.startswith("/") or name.startswith("\\") or os.path.isabs(name):
        raise ValueError(f"Absolute path in tar archive: {name!r}")
    first_segment = name.split("/", 1)[0]
    if ":" in first_segment:
        raise ValueError(f"Drive-prefixed path in tar archive: {name!r}")
    posix_path = PurePosixPath(name)
    if posix_path.is_absolute() or ".." in posix_path.parts:
        raise ValueError(f"Path traversal detected in tar archive: {name!r}")
    if "\\" in name:
        norm_parts = name.replace("\\", "/").split("/")
        if ".." in norm_parts or norm_parts[0] == "":
            raise ValueError(f"Unsafe backslash path in tar archive: {name!r}")
    return posix_path


def _extract_model_from_tar_bz2(archive_path: Path, out_tmp_path: Path) -> None:
    with tarfile.open(archive_path, mode="r:bz2") as tar:
        members = tar.getmembers()
        target_member: tarfile.TarInfo | None = None
        for member in members:
            posix_path = _validate_tar_member_path(member.name)
            if member.issym() or member.islnk():
                _validate_tar_member_path(member.linkname)
            if posix_path.name == "model.onnx":
                if not member.isfile():
                    raise ValueError(f"Archive entry {member.name!r} is not a regular file")
                if target_member is None or len(posix_path.parts) < len(
                    PurePosixPath(target_member.name).parts
                ):
                    target_member = member

        if target_member is None:
            raise FileNotFoundError(f"Could not find model.onnx inside {archive_path.name}")

        src = tar.extractfile(target_member)
        if src is None:
            raise ValueError(f"Failed to read {target_member.name!r} from {archive_path.name}")
        with src, out_tmp_path.open("wb") as dst:
            shutil.copyfileobj(src, dst, length=64 * 1024)


def ensure_direct_onnx(
    url: str, out_path: Path, min_bytes: int, label: str, force: bool = False
) -> Path:
    out_path = out_path.expanduser()
    if out_path.exists() and out_path.stat().st_size > min_bytes and not force:
        print(f"{label} already exists at {out_path} ({_format_size(out_path.stat().st_size)})")
        return out_path

    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = out_path.with_name(out_path.name + ".part")
    print(f"Downloading {label} to {out_path}...")
    try:
        if tmp_path.exists():
            tmp_path.unlink()
        _download_file(url, tmp_path, label)
        size = tmp_path.stat().st_size
        if size <= min_bytes:
            raise ValueError(
                f"Downloaded {label} is too small ({size} bytes <= {min_bytes} bytes); aborting"
            )
        os.replace(tmp_path, out_path)
        print(f"Saved {out_path} ({_format_size(out_path.stat().st_size)})")
        return out_path
    finally:
        if tmp_path.exists():
            tmp_path.unlink()


def ensure_tar_bz2_onnx(
    url: str, out_path: Path, min_bytes: int, label: str, force: bool = False
) -> Path:
    out_path = out_path.expanduser()
    if out_path.exists() and out_path.stat().st_size > min_bytes and not force:
        print(f"{label} already exists at {out_path} ({_format_size(out_path.stat().st_size)})")
        return out_path

    out_path.parent.mkdir(parents=True, exist_ok=True)
    archive_tmp_path = out_path.with_name(out_path.name + ".tar.bz2.part")
    onnx_tmp_path = out_path.with_name(out_path.name + ".part")
    print(f"Downloading {label} archive to {out_path}...")
    try:
        for p in (archive_tmp_path, onnx_tmp_path):
            if p.exists():
                p.unlink()
        _download_file(url, archive_tmp_path, label)
        _extract_model_from_tar_bz2(archive_tmp_path, onnx_tmp_path)
        size = onnx_tmp_path.stat().st_size
        if size <= min_bytes:
            raise ValueError(
                f"Extracted {label} is too small ({size} bytes <= {min_bytes} bytes); aborting"
            )
        os.replace(onnx_tmp_path, out_path)
        print(f"Saved {out_path} ({_format_size(out_path.stat().st_size)})")
        return out_path
    finally:
        for p in (archive_tmp_path, onnx_tmp_path):
            if p.exists():
                p.unlink()


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Download SubDat neural speaker diarization ONNX models"
    )
    parser.add_argument(
        "--dir",
        type=Path,
        default=DEFAULT_DIR,
        help="Destination directory for the diarization bundle (default: ~/.cache/subdat)",
    )
    parser.add_argument(
        "--out",
        type=Path,
        default=None,
        help="Legacy single-file output path: download only the selected embedding model to PATH",
    )
    parser.add_argument(
        "--embedding",
        choices=("resnet34", "campp"),
        default="resnet34",
        help="Primary speaker embedding model to download (default: resnet34)",
    )
    parser.add_argument(
        "--with-campp",
        action="store_true",
        help="Also download legacy wespeaker_campp.onnx into --dir",
    )
    parser.add_argument(
        "--skip-segmentation",
        action="store_true",
        help="Skip downloading pyannote_segmentation_3_0.onnx",
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help="Re-download models even if valid files already exist",
    )
    return parser


def main() -> None:
    parser = build_parser()
    args = parser.parse_args()

    emb_spec = EMBEDDING_SPECS[args.embedding]

    if args.out is not None:
        ensure_direct_onnx(
            url=emb_spec["url"],
            out_path=args.out,
            min_bytes=emb_spec["min_bytes"],
            label=emb_spec["label"],
            force=args.force,
        )
        return

    dest_dir = args.dir.expanduser()
    dest_dir.mkdir(parents=True, exist_ok=True)

    if not args.skip_segmentation:
        ensure_tar_bz2_onnx(
            url=SEGMENTATION_URL,
            out_path=dest_dir / "pyannote_segmentation_3_0.onnx",
            min_bytes=MIN_SEGMENTATION_BYTES,
            label="Pyannote Segmentation 3.0",
            force=args.force,
        )

    ensure_direct_onnx(
        url=emb_spec["url"],
        out_path=dest_dir / emb_spec["filename"],
        min_bytes=emb_spec["min_bytes"],
        label=emb_spec["label"],
        force=args.force,
    )

    if args.with_campp and args.embedding != "campp":
        campp_spec = EMBEDDING_SPECS["campp"]
        ensure_direct_onnx(
            url=campp_spec["url"],
            out_path=dest_dir / campp_spec["filename"],
            min_bytes=campp_spec["min_bytes"],
            label=campp_spec["label"],
            force=args.force,
        )


if __name__ == "__main__":
    main()
