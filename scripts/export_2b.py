#!/usr/bin/env python3
"""Converts the downloaded 2B weights for the Swift engine (cohere-metal): about 3x faster on a Mac than cohere-asr.c.

    vendor/cohere-metal/.venv/bin/python scripts/export_2b.py [MODEL_DIR] [OUT_DIR]

Runs cohere-metal's own tools/export.py (8-bit encoder, 4-bit decoder, 2.2 GB) on models/cohere-transcribe-2.0.
OUT_DIR appears only once the conversion is complete.
"""
import shutil
import sys
import tempfile
from pathlib import Path

from huggingface_hub import snapshot_download

ROOT = Path(__file__).resolve().parent.parent
EXPORT = ROOT / "vendor/cohere-metal/tools/export.py"
# download_model.py leaves out a few small text files the converter needs. Nano's are identical, and already in the
# Hugging Face cache after a Nano setup.
NANO = ("CohereLabs/cohere-transcribe-2.0-nano", "5c711e69110b7a9759876fe2e1ad4d831ab7bdc8")
SMALL_FILES = ["chat_template.jinja", "tokenizer_config.json", "special_tokens_map.json", "alignment_tokenizer/*"]

# export.py turns the whole model into 32-bit floats (8.6 GB). Converting one tensor at a time gives the same file
# in half the memory. If a later export.py reads differently, it runs as it is.
LOW_MEMORY = [
    ("from_pretrained(snapshot, dtype=torch.float32)", "from_pretrained(snapshot, dtype=torch.bfloat16)"),
    ("sd = {k: v.detach().float() for k, v in model.state_dict().items()}",
     "sd = type('Lazy', (dict,), {'__getitem__': lambda s, k: dict.__getitem__(s, k).detach().float()})(model.state_dict())"),
]


def main() -> None:
    args = [Path(a).expanduser().resolve() for a in sys.argv[1:]]
    model = args[0] if args else ROOT / "models/cohere-transcribe-2.0"
    out = args[1] if len(args) > 1 else Path.home() / ".cache/cohere-metal/full-q8"
    if out.exists():
        sys.exit(f"{out} already exists. Move it aside first.")
    out.parent.mkdir(parents=True, exist_ok=True)

    small = Path(snapshot_download(NANO[0], revision=NANO[1], allow_patterns=SMALL_FILES))
    with tempfile.TemporaryDirectory(dir=out.parent, prefix=".export-2b-") as tmp:
        source, done = Path(tmp) / "source", Path(tmp) / "done"
        source.mkdir()
        for name in ("chat_template.jinja", "tokenizer_config.json", "special_tokens_map.json"):
            (source / name).symlink_to(small / name)
        shutil.copytree(small / "alignment_tokenizer", source / "alignment_tokenizer")
        for file in model.iterdir():
            if file.is_file():
                (source / file.name).unlink(missing_ok=True)
                (source / file.name).symlink_to(file)

        code = EXPORT.read_text()
        if all(old in code for old, _ in LOW_MEMORY):
            for old, new in LOW_MEMORY:
                code = code.replace(old, new)
        sys.argv = [str(EXPORT), "--model-dir", str(source), "--out", str(done), "--encoder-quant", "q8",
                    "--decoder-quant", "q4", "--model-name", "CohereLabs/cohere-transcribe-2.0"]
        exec(compile(code, str(EXPORT), "exec"), {"__name__": "__main__", "__file__": str(EXPORT)})
        done.rename(out)
    print(f"2B is ready for the Swift engine: {out}")


if __name__ == "__main__":
    main()
