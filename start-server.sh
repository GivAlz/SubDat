#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OS="$(uname -s)"
ARCH="$(uname -m)"

if [[ "${OS}" == "Darwin" && "${ARCH}" == "arm64" && "${RTSUBS_FORCE_C:-0}" != "1" ]]; then
  BIN="${ROOT_DIR}/server/mac/.build/release/rtsubs-mac"
  if [[ ! -x "${BIN}" ]]; then
    echo "rtsubs-mac binary not found at ${BIN}" >&2
    echo "Run ./setup.sh first to build cohere-metal and export model weights." >&2
    exit 1
  fi
  exec "${BIN}" "$@"
else
  BIN=""
  for candidate in \
    "${ROOT_DIR}/server/other/rtsubs-server-cuda" \
    "${ROOT_DIR}/server/other/rtsubs-server-rocm" \
    "${ROOT_DIR}/server/other/rtsubs-server" \
    "${ROOT_DIR}/server/other/rtsubs-server-metal"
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

  MODEL_DIR="${COHERE_ASR_MODEL_DIR:-}"
  if [[ -z "${MODEL_DIR}" ]]; then
    if [[ -d "${ROOT_DIR}/models/cohere-transcribe-2.0-nano" ]]; then
      MODEL_DIR="${ROOT_DIR}/models/cohere-transcribe-2.0-nano"
    elif [[ -d "${ROOT_DIR}/models/cohere-transcribe-2.0" ]]; then
      MODEL_DIR="${ROOT_DIR}/models/cohere-transcribe-2.0"
    fi
  fi

  if [[ -n "${MODEL_DIR}" ]]; then
    exec "${BIN}" -d "${MODEL_DIR}" "$@"
  else
    exec "${BIN}" "$@"
  fi
fi
