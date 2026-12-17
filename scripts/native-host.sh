#!/usr/bin/env bash
# Chrome native messaging host (com.subdat.server).
# Chrome runs this on chrome.runtime.connectNative(); it starts the ASR server
# and stops it when Chrome closes the port (idle timeout, extension reload, browser quit).
# Only framed Chrome native messages may be written to stdout.

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT_DIR}" || exit 1   # diarizer auto-discovers onnxruntime relative to the repo root
LOG="${TMPDIR:-/tmp}/subdat-server.log"
PORT="${SUBDAT_PORT:-8765}"
START_SERVER="${SUBDAT_START_SERVER:-${ROOT_DIR}/start-server.sh}"

exec 3<&0 </dev/null   # keep Chrome's pipe on fd 3; children must not consume it

send_port() {
  local msg
  if [[ -n "${2:-}" ]]; then
    msg="{\"port\":$1,\"token\":\"$2\"}"
  else
    msg="{\"port\":$1}"
  fi
  local n=${#msg}
  # 4-byte little-endian length prefix (Chrome native messaging; all target CPUs are LE).
  printf "\\$(printf '%03o' $((n & 255)))\\$(printf '%03o' $(((n >> 8) & 255)))\0\0%s" "$msg"
}

pid=""
reader=""
port_file=""
token_file=""
cleanup() {
  [[ -n "${pid}" ]] && kill "${pid}" 2>/dev/null
  [[ -n "${reader}" ]] && kill "${reader}" 2>/dev/null
  [[ -n "${port_file}" ]] && rm -f "${port_file}" "${port_file}.tmp"
  [[ -n "${token_file}" ]] && rm -f "${token_file}"
  exit 0
}
trap cleanup EXIT TERM INT HUP

cat <&3 >/dev/null &
reader=$!

# Reuse a subdat server already running on PORT (e.g. ./start-server.sh by hand);
# verify the backend field so an unrelated server returning 200/404 is not mistaken for it.
if curl -sf --noproxy 127.0.0.1 -m 1 "http://127.0.0.1:${PORT}/health" | grep -q '"backend"[[:space:]]*:[[:space:]]*"cohere'; then
  send_port "${PORT}"
else
  port_file="$(mktemp "${TMPDIR:-/tmp}/subdat-port.XXXXXX")"
  token="$(od -An -tx1 -N16 /dev/urandom | tr -d ' \n')"
  token_file="$(mktemp "${TMPDIR:-/tmp}/subdat-token.XXXXXX")"
  chmod 600 "${token_file}"
  printf '%s\n' "${token}" >"${token_file}"
  SUBDAT_PORT_FILE="${port_file}" SUBDAT_TOKEN_FILE="${token_file}" "${START_SERVER}" --port "${PORT}" >"${LOG}" 2>&1 3<&- &
  pid=$!
  while kill -0 "${reader}" 2>/dev/null && kill -0 "${pid}" 2>/dev/null; do
    if [[ -s "${port_file}" ]]; then
      actual_port="$(tr -d '[:space:]' <"${port_file}")"
      if [[ "${actual_port}" =~ ^[0-9]+$ ]] && (( actual_port >= 1 && actual_port <= 65535 )); then
        send_port "${actual_port}" "${token}"
        break
      fi
    fi
    sleep 0.1
  done
fi

# Run until Chrome closes the pipe, or until the server dies (then exit so the
# extension sees the disconnect and relaunches us next time).
while kill -0 "${reader}" 2>/dev/null; do
  [[ -n "${pid}" ]] && ! kill -0 "${pid}" 2>/dev/null && break
  sleep 1
done
