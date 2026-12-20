#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OS="$(uname -s)"
ARCH="$(uname -m)"

HAS_NANO_ONLY=0
HAS_MODEL_2B=0
HAS_MODEL_DIR=0
HAS_TRANSCRIBE=0
HAS_WEB_DIR=0
for arg in "$@"; do
  case "${arg}" in
    --nano-only)
      HAS_NANO_ONLY=1
      ;;
    --model-2b|--model-2b=*)
      HAS_MODEL_2B=1
      ;;
    -d|--model-dir|--model-dir=*)
      HAS_MODEL_DIR=1
      ;;
    --transcribe)
      HAS_TRANSCRIBE=1
      ;;
    --web-dir|--web-dir=*)
      HAS_WEB_DIR=1
      ;;
  esac
done

WEB_ARGS=()
if [[ "${HAS_TRANSCRIBE}" -eq 1 && "${HAS_WEB_DIR}" -eq 0 ]]; then
  WEB_ARGS=(--web-dir "${ROOT_DIR}/extension")
fi

MODEL_2B_DIR="${ROOT_DIR}/models/cohere-transcribe-2.0"
NANO_DIR="${ROOT_DIR}/models/cohere-transcribe-2.0-nano"

if [[ "${OS}" == "Darwin" && "${ARCH}" == "arm64" && "${SUBDAT_FORCE_C:-0}" != "1" ]]; then
  BIN="${ROOT_DIR}/server/mac/.build/release/subdat-mac"
  if [[ ! -x "${BIN}" ]]; then
    echo "subdat-mac binary not found at ${BIN}" >&2
    echo "Run ./setup.sh first to build cohere-metal and export model weights." >&2
    exit 1
  fi
  if [[ "${HAS_NANO_ONLY}" -eq 0 && "${HAS_MODEL_2B}" -eq 0 && -f "${MODEL_2B_DIR}/config.json" ]]; then
    exec "${BIN}" --model-2b "${MODEL_2B_DIR}" ${WEB_ARGS[@]+"${WEB_ARGS[@]}"} "$@"
  else
    exec "${BIN}" ${WEB_ARGS[@]+"${WEB_ARGS[@]}"} "$@"
  fi
else
  BIN=""
  for candidate in \
    "${ROOT_DIR}/server/other/subdat-server-cuda" \
    "${ROOT_DIR}/server/other/subdat-server-rocm" \
    "${ROOT_DIR}/server/other/subdat-server" \
    "${ROOT_DIR}/server/other/subdat-server-metal"
  do
    if [[ -x "${candidate}" ]]; then
      BIN="${candidate}"
      break
    fi
  done

  if [[ -z "${BIN}" ]]; then
    echo "No cohere-asr.c server binary found in ${ROOT_DIR}/server/other/" >&2
    echo "Run ./setup.sh first to build cohere-asr.c and download model weights." >&2
    exit 1
  fi

  EXTRA_ARGS=()
  MODEL_DIR="${COHERE_ASR_MODEL_DIR:-}"
  if [[ "${HAS_MODEL_DIR}" -eq 0 ]]; then
    if [[ -z "${MODEL_DIR}" ]]; then
      if [[ -d "${NANO_DIR}" ]]; then
        MODEL_DIR="${NANO_DIR}"
      elif [[ -d "${MODEL_2B_DIR}" ]]; then
        MODEL_DIR="${MODEL_2B_DIR}"
      fi
    fi
    if [[ -n "${MODEL_DIR}" ]]; then
      EXTRA_ARGS+=(-d "${MODEL_DIR}")
    fi
  fi

  if [[ "${HAS_NANO_ONLY}" -eq 0 && "${HAS_MODEL_2B}" -eq 0 && -f "${MODEL_2B_DIR}/config.json" ]]; then
    if [[ "${MODEL_DIR}" != "${MODEL_2B_DIR}" ]]; then
      EXTRA_ARGS+=(--model-2b "${MODEL_2B_DIR}")
    fi
  fi

  if [[ ${#WEB_ARGS[@]} -gt 0 ]]; then
    EXTRA_ARGS+=(${WEB_ARGS[@]+"${WEB_ARGS[@]}"})
  fi

  if [[ ${#EXTRA_ARGS[@]} -gt 0 ]]; then
    exec "${BIN}" "${EXTRA_ARGS[@]}" "$@"
  else
    exec "${BIN}" "$@"
  fi
fi
