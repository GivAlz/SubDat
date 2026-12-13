#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VENDOR_DIR="${ROOT_DIR}/vendor"
MODELS_DIR="${ROOT_DIR}/models"

SKIP_MODEL=0
WITH_2B=0
BACKEND=""
MODEL_VARIANT="nano"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --skip-model)
      SKIP_MODEL=1
      shift
      ;;
    --with-2b)
      WITH_2B=1
      shift
      ;;
    --backend)
      BACKEND="${2:-}"
      shift 2
      ;;
    --model)
      MODEL_VARIANT="${2:-nano}"
      shift 2
      ;;
    -h|--help)
      cat <<'EOF'
Usage: ./setup.sh [options]

Automatically sets up the native Cohere Transcribe 2.0 backend for this machine:
  - macOS (Apple Silicon): clones & builds BradleyFarquharson/cohere-metal (Swift + Metal)
    plus vendor/cohere-asr.c (libcohere_asr_metal.a) for optional 2B Hybrid/Definitive modes
  - Other systems (Linux / WSL2 / x86_64): clones & builds antirez/cohere-asr.c (C11)

Options:
  --skip-model               Build the server binary only without downloading/exporting weights
  --with-2b                  Also download the ~4.3 GB Cohere Transcribe 2.0 2B model into
                             models/cohere-transcribe-2.0 for Hybrid / Definitive 2B modes
  --backend blas|cuda|rocm   Force a specific cohere-asr.c backend on non-macOS systems
  --model nano|2b            Primary model variant to download for cohere-asr.c (default: nano)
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

mkdir -p "${VENDOR_DIR}" "${MODELS_DIR}"
COHERE_ASR_DIR="${VENDOR_DIR}/cohere-asr.c"
DOWNLOADED_2B=0

if [[ "${OS}" == "Darwin" && "${ARCH}" == "arm64" && -z "${BACKEND}" ]]; then
  echo "==> Detected macOS Apple Silicon — setting up cohere-metal + cohere-asr.c Metal (optional 2B)"

  COHERE_METAL_DIR="${VENDOR_DIR}/cohere-metal"
  if [[ ! -d "${COHERE_METAL_DIR}/.git" ]]; then
    echo "==> Cloning BradleyFarquharson/cohere-metal..."
    git clone --depth 1 https://github.com/BradleyFarquharson/cohere-metal.git "${COHERE_METAL_DIR}"
  else
    echo "==> vendor/cohere-metal already present"
  fi

  if [[ ! -d "${COHERE_ASR_DIR}/.git" ]]; then
    echo "==> Cloning antirez/cohere-asr.c (for built-in optional 2B support)..."
    git clone --depth 1 https://github.com/antirez/cohere-asr.c.git "${COHERE_ASR_DIR}"
  else
    echo "==> vendor/cohere-asr.c already present"
  fi

  echo "==> Building vendor/cohere-asr.c libcohere_asr_metal.a..."
  make -C "${COHERE_ASR_DIR}" -j4 libcohere_asr_metal.a

  echo "==> Building subdat-mac (release)..."
  (cd "${ROOT_DIR}/server/mac" && swift build -c release)

  CACHE_DIR="${COHERE_METAL_DIR_OVERRIDE:-${HOME}/.cache/cohere-metal/nano}"
  if [[ "${SKIP_MODEL}" -eq 0 ]]; then
    if [[ -f "${CACHE_DIR}/weights.bin" && -f "${CACHE_DIR}/index.json" ]]; then
      echo "==> Model weights already exported at ${CACHE_DIR}"
    else
      echo "==> Exporting Cohere Transcribe 2.0 Nano weights to ${CACHE_DIR} (one-time ~0.9 GB download)..."
      if [[ ! -d "${COHERE_METAL_DIR}/.venv" ]]; then
        python3 -m venv "${COHERE_METAL_DIR}/.venv"
      fi
      "${COHERE_METAL_DIR}/.venv/bin/pip" install -r "${COHERE_METAL_DIR}/tools/requirements.txt"
      (cd "${COHERE_METAL_DIR}" && HF_HUB_DISABLE_XET=1 .venv/bin/python tools/export.py)
    fi
  else
    echo "==> Skipping model export (--skip-model)"
  fi
else
  echo "==> Detected ${OS} (${ARCH}) — setting up antirez/cohere-asr.c"

  if [[ ! -d "${COHERE_ASR_DIR}/.git" ]]; then
    echo "==> Cloning antirez/cohere-asr.c..."
    git clone --depth 1 https://github.com/antirez/cohere-asr.c.git "${COHERE_ASR_DIR}"
  else
    echo "==> vendor/cohere-asr.c already present"
  fi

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
  MODEL_2B_DIR="${MODELS_DIR}/cohere-transcribe-2.0"
  echo "==> Downloading Cohere Transcribe 2.0 (2B, ~4.3 GB) weights into ${MODEL_2B_DIR}..."
  python3 "${COHERE_ASR_DIR}/download_model.py" 2b -d "${MODEL_2B_DIR}"
fi

if [[ "${SKIP_MODEL}" -eq 0 ]]; then
  echo "==> Fetching neural speaker diarization bundle: Pyannote Segmentation 3.0 + WeSpeaker ResNet34-LM (~31 MB)..."
  python3 "${ROOT_DIR}/scripts/download_diarization.py"
  if [[ -x "${VENDOR_DIR}/cohere-metal/.venv/bin/pip" ]]; then
    if ! "${VENDOR_DIR}/cohere-metal/.venv/bin/python" -c "import onnxruntime" >/dev/null 2>&1; then
      echo "==> Installing onnxruntime into vendor/cohere-metal/.venv for neural speaker diarization..."
      "${VENDOR_DIR}/cohere-metal/.venv/bin/pip" install -q onnxruntime || true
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
