#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VENDOR_DIR="${ROOT_DIR}/vendor"
MODELS_DIR="${ROOT_DIR}/models"

SKIP_MODEL=0
WITH_2B=0
BACKEND=""
MODEL_VARIANT="nano"
MODEL_EXPLICIT=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --skip-model)
      SKIP_MODEL=1
      MODEL_EXPLICIT=1
      shift
      ;;
    --with-2b)
      WITH_2B=1
      MODEL_EXPLICIT=1
      shift
      ;;
    --backend)
      BACKEND="${2:-}"
      shift 2
      ;;
    --model)
      MODEL_VARIANT="${2:-nano}"
      MODEL_EXPLICIT=1
      shift 2
      ;;
    -y|--yes)
      MODEL_EXPLICIT=1
      shift
      ;;
    -h|--help)
      cat <<'EOF'
Usage: ./setup.sh [options]

Automatically sets up the native Cohere Transcribe 2.0 backend for this machine:
  - macOS (Apple Silicon): clones & builds BradleyFarquharson/cohere-metal (Swift + Metal)
    plus vendor/cohere-asr.c (libcohere_asr_metal.a) for optional 2B Hybrid/Definitive modes
  - Other systems (Linux / WSL2 / x86_64): clones & builds antirez/cohere-asr.c (C11)

When run interactively without model flags, setup.sh detects your hardware and lets you
choose which model(s) to download.

Options:
  --skip-model               Build the server binary only without downloading weights
  --with-2b                  Also download the Cohere Transcribe 2.0 2B model for Hybrid / Definitive
                             2B modes (macOS: ~2.2 GB into ~/.cache/cohere-metal/full-q8,
                             other systems: ~4.3 GB into models/cohere-transcribe-2.0)
  --backend blas|cuda|rocm   Force a specific cohere-asr.c backend on non-macOS systems
  --model nano|2b            Primary model variant to download for cohere-asr.c (default: nano)
  -y, --yes                  Non-interactive mode (accept defaults without prompting)
EOF
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

OS="$(uname -s)"
ARCH="$(uname -m)"
IS_APPLE_SILICON=0
if [[ "${OS}" == "Darwin" && "${ARCH}" == "arm64" && -z "${BACKEND}" ]]; then
  IS_APPLE_SILICON=1
fi

detect_ram_gb() {
  if [[ "${OS}" == "Darwin" ]]; then
    local bytes
    bytes="$(sysctl -n hw.memsize 2>/dev/null || echo 0)"
    echo $(( bytes / 1073741824 ))
  elif [[ -r /proc/meminfo ]]; then
    awk '/^MemTotal:/ { printf "%d\n", ($2 + 524288) / 1048576 }' /proc/meminfo
  else
    echo 0
  fi
}

if [[ "${MODEL_EXPLICIT}" -eq 0 && -t 0 ]]; then
  RAM_GB="$(detect_ram_gb)"
  HAS_GPU=0
  HW_LABEL="${OS} (${ARCH})"
  if [[ "${IS_APPLE_SILICON}" -eq 1 ]]; then
    HAS_GPU=1
    HW_LABEL="macOS Apple Silicon (Metal)"
  elif [[ "${BACKEND}" == "cuda" ]] || { [[ -z "${BACKEND}" ]] && command -v nvcc >/dev/null 2>&1; }; then
    HAS_GPU=1
    HW_LABEL="${OS} (${ARCH}, CUDA)"
  elif [[ "${BACKEND}" == "rocm" ]] || { [[ -z "${BACKEND}" ]] && command -v hipcc >/dev/null 2>&1; }; then
    HAS_GPU=1
    HW_LABEL="${OS} (${ARCH}, ROCm)"
  else
    HW_LABEL="${OS} (${ARCH}, CPU)"
  fi

  RECOMMENDED=1
  if [[ "${RAM_GB}" -ge 16 && "${HAS_GPU}" -eq 1 ]]; then
    RECOMMENDED=2
  fi

  NANO_TAG=""
  TWO_B_TAG=""
  BOTH_SIZE="5.2"
  if [[ "${IS_APPLE_SILICON}" -eq 1 ]]; then
    CACHE_CHECK="${COHERE_METAL_DIR_OVERRIDE:-${HOME}/.cache/cohere-metal/nano}"
    [[ -f "${CACHE_CHECK}/weights.bin" && -f "${CACHE_CHECK}/index.json" ]] && NANO_TAG=" [installed]"
    CACHE_CHECK="${HOME}/.cache/cohere-metal/full-q8"
    [[ -f "${CACHE_CHECK}/weights.bin" && -f "${CACHE_CHECK}/index.json" ]] && TWO_B_TAG=" [installed]"
    BOTH_SIZE="3.1"
  else
    [[ -f "${MODELS_DIR}/cohere-transcribe-2.0-nano/config.json" ]] && NANO_TAG=" [installed]"
    [[ -f "${MODELS_DIR}/cohere-transcribe-2.0/config.json" ]] && TWO_B_TAG=" [installed]"
  fi

  REC1=""; REC2=""
  [[ "${RECOMMENDED}" -eq 1 ]] && REC1=" [recommended]"
  [[ "${RECOMMENDED}" -eq 2 ]] && REC2=" [recommended]"

  echo ""
  if [[ "${RAM_GB}" -gt 0 ]]; then
    echo "Detected: ${HW_LABEL}, ${RAM_GB} GB RAM"
  else
    echo "Detected: ${HW_LABEL}"
  fi
  echo "Choose which transcription model(s) to download:"
  echo "  1) Nano only (~0.9 GB) — fast, lightweight (8 GB+ RAM)${NANO_TAG}${REC1}"
  echo "  2) Both Nano and 2B (~${BOTH_SIZE} GB) — fast live + higher-accuracy Balanced & Max Live modes (16 GB+ RAM)${TWO_B_TAG}${REC2}"
  if [[ "${IS_APPLE_SILICON}" -eq 1 ]]; then
    MAX_CHOICE=2
  else
    echo "  3) 2B only (~4.3 GB) — highest accuracy only (16 GB+ RAM)${TWO_B_TAG}"
    MAX_CHOICE=3
  fi

  while true; do
    read -r -p "Choice [${RECOMMENDED}]: " CHOICE
    CHOICE="${CHOICE:-${RECOMMENDED}}"
    if [[ "${CHOICE}" =~ ^[0-9]+$ && "${CHOICE}" -ge 1 && "${CHOICE}" -le "${MAX_CHOICE}" ]]; then
      break
    fi
    echo "Please enter a number between 1 and ${MAX_CHOICE}."
  done

  case "${CHOICE}" in
    1) WITH_2B=0; MODEL_VARIANT="nano" ;;
    2) WITH_2B=1; MODEL_VARIANT="nano" ;;
    3) WITH_2B=0; MODEL_VARIANT="2b" ;;
  esac
  echo ""
fi

mkdir -p "${VENDOR_DIR}" "${MODELS_DIR}"
COHERE_ASR_DIR="${VENDOR_DIR}/cohere-asr.c"
DOWNLOADED_2B=0

# The engine versions SubDat is tested with. Rerun the benchmarks before changing them.
COHERE_METAL_COMMIT=6a63cfa0d53b4153ec0430e861e3fc058f007e48
COHERE_ASR_COMMIT=41d2e04e75ed663a369b477e06eda7d29012f14f

# fetch_vendor <dir> <url> <commit>: clone, or move an existing clone, to exactly that commit.
# Local edits are never overwritten: git refuses the checkout and setup stops.
fetch_vendor() {
  local dir="$1" url="$2" commit="$3"
  [[ -d "${dir}/.git" ]] || git init -q "${dir}"
  if [[ "$(git -C "${dir}" rev-parse -q --verify HEAD || true)" == "${commit}" ]]; then
    echo "==> ${dir##*/} already at ${commit:0:7}"
    return
  fi
  echo "==> Fetching ${dir##*/} at ${commit:0:7}..."
  git -C "${dir}" fetch -q --depth 1 "${url}" "${commit}"
  git -C "${dir}" checkout -q --detach "${commit}"
}

checksum_ok() {
  [[ -f "$1/$2" ]] && (cd "$1" && grep "  $2\$" SHA256SUMS | shasum -a 256 -c --status 2>/dev/null)
}

# download_converted <dir> <repo> <commit>: a model converted for cohere-metal, from Hugging Face.
# Files collect in <dir>.part (a rerun resumes there); <dir> appears only once every checksum matches.
download_converted() {
  local dir="${1%/}" url="https://huggingface.co/$2/resolve/$3" file
  local part="${dir}.part"
  if [[ -f "${dir}/weights.bin" && -f "${dir}/index.json" ]]; then
    echo "==> Model already installed at ${dir}"
    return
  fi
  if [[ -e "${dir}" ]] && ! rmdir "${dir}" 2>/dev/null; then
    echo "${dir} exists but is not a complete model. Move it away first." >&2
    return 1
  fi
  echo "==> Downloading $2 to ${dir}..."
  mkdir -p "${part}" || return 1
  curl -fsSL --retry 3 -o "${part}/SHA256SUMS" "${url}/SHA256SUMS" || return 1
  for file in index.json vocab.json alignment.json weights.bin; do
    checksum_ok "${part}" "${file}" && continue
    curl -fL --progress-bar --retry 3 -C - -o "${part}/${file}" "${url}/${file}" || return 1
    if ! checksum_ok "${part}" "${file}"; then
      echo "${file}: wrong checksum" >&2
      rm -f "${part}/${file}"
      return 1
    fi
  done
  mv "${part}" "${dir}"
}

if [[ "${IS_APPLE_SILICON}" -eq 1 ]]; then
  echo "==> Detected macOS Apple Silicon — setting up cohere-metal + cohere-asr.c Metal (optional 2B)"

  COHERE_METAL_DIR="${VENDOR_DIR}/cohere-metal"
  fetch_vendor "${COHERE_METAL_DIR}" https://github.com/BradleyFarquharson/cohere-metal.git "${COHERE_METAL_COMMIT}"
  fetch_vendor "${COHERE_ASR_DIR}" https://github.com/antirez/cohere-asr.c.git "${COHERE_ASR_COMMIT}"

  echo "==> Building vendor/cohere-asr.c libcohere_asr_metal.a..."
  make -C "${COHERE_ASR_DIR}" -j4 libcohere_asr_metal.a

  echo "==> Building subdat-mac (release)..."
  (cd "${ROOT_DIR}/server/mac" && swift build -c release)

  CACHE_DIR="${COHERE_METAL_DIR_OVERRIDE:-${HOME}/.cache/cohere-metal/nano}"
  if [[ "${SKIP_MODEL}" -eq 0 ]]; then
    download_converted "${CACHE_DIR}" GivAlz/cohere-transcribe-2.0-nano-cohere-metal f8c3072b4758567437b01254c68c96f7e96e936f || {
      echo "Could not download the Nano model. Run ./setup.sh again to continue." >&2
      exit 1
    }
  else
    echo "==> Skipping model download (--skip-model)"
  fi
else
  echo "==> Detected ${OS} (${ARCH}) — setting up antirez/cohere-asr.c"

  fetch_vendor "${COHERE_ASR_DIR}" https://github.com/antirez/cohere-asr.c.git "${COHERE_ASR_COMMIT}"

  if [[ -z "${BACKEND}" ]]; then
    if command -v nvcc >/dev/null 2>&1; then
      BACKEND="cuda"
    elif command -v hipcc >/dev/null 2>&1; then
      BACKEND="rocm"
    else
      BACKEND="blas"
    fi
  fi

  echo "==> Building subdat-server with cohere-asr.c backend: ${BACKEND}"
  JOBS="$(nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 4)"
  make -C "${ROOT_DIR}/server/other" -j "${JOBS}" "${BACKEND}"

  if [[ "${SKIP_MODEL}" -eq 0 ]]; then
    if [[ "${MODEL_VARIANT}" == "2b" ]]; then
      TARGET_MODEL_DIR="${MODELS_DIR}/cohere-transcribe-2.0"
      DOWNLOADED_2B=1
    else
      MODEL_VARIANT="nano"
      TARGET_MODEL_DIR="${MODELS_DIR}/cohere-transcribe-2.0-nano"
    fi
    echo "==> Downloading Cohere Transcribe 2.0 (${MODEL_VARIANT}) weights into ${TARGET_MODEL_DIR}..."
    python3 "${COHERE_ASR_DIR}/download_model.py" "${MODEL_VARIANT}" -d "${TARGET_MODEL_DIR}"
  else
    echo "==> Skipping model download (--skip-model)"
  fi
fi

if [[ "${SKIP_MODEL}" -eq 0 && "${WITH_2B}" -eq 1 && "${DOWNLOADED_2B}" -eq 0 ]]; then
  if [[ "${IS_APPLE_SILICON}" -eq 1 ]]; then
    download_converted "${HOME}/.cache/cohere-metal/full-q8" GivAlz/cohere-transcribe-2.0-cohere-metal-q8q4 43af42bba65ec3b0d77de7cb1ea81bdbb5ff8d87 ||
      echo "    (could not download 2B, Nano works without it. Run ./setup.sh --with-2b again to continue)" >&2
  else
    MODEL_2B_DIR="${MODELS_DIR}/cohere-transcribe-2.0"
    echo "==> Downloading Cohere Transcribe 2.0 (2B, ~4.3 GB) weights into ${MODEL_2B_DIR}..."
    python3 "${COHERE_ASR_DIR}/download_model.py" 2b -d "${MODEL_2B_DIR}"
  fi
fi

if [[ "${SKIP_MODEL}" -eq 0 ]]; then
  echo "==> Fetching neural speaker diarization bundle: Pyannote Segmentation 3.0 + WeSpeaker ResNet34-LM (~31 MB)..."
  python3 "${ROOT_DIR}/scripts/download_diarization.py"
  if [[ "${IS_APPLE_SILICON}" -eq 1 ]]; then
    # The server only loads the .dylib in this package, from this folder. The Python version is fixed because the
    # newest package for macOS's own Python 3.9 has no .dylib.
    ORT_VENV_LIB="${COHERE_METAL_DIR}/.venv/lib"
    if ! compgen -G "${ORT_VENV_LIB}/python*/site-packages/onnxruntime/capi/libonnxruntime*.dylib" >/dev/null; then
      echo "==> Installing onnxruntime into vendor/cohere-metal/.venv for neural speaker diarization..."
      python3 -m pip install -q --upgrade --no-deps --only-binary=:all: --platform macosx_14_0_arm64 \
        --python-version 3.12 --ignore-requires-python --target "${ORT_VENV_LIB}/python3.12/site-packages" onnxruntime==1.32.0 ||
        echo "    (failed: speaker colors will be less accurate. Run ./setup.sh again to retry)" >&2
    fi
  fi
fi

echo "==> Registering the native messaging host so the extension can start the server itself..."
"${ROOT_DIR}/scripts/install-native-host.sh" || echo "    (skipped; run scripts/install-native-host.sh after installing Chrome)"

echo ""
echo "Done! Next steps:"
echo "  1. In Chrome, open chrome://extensions, enable Developer mode, click 'Load unpacked', and select:"
echo "     ${ROOT_DIR}/extension"
echo "  2. Open the SubDat popup: the server starts automatically (or run ./start-server.sh yourself)."
