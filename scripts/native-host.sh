#!/usr/bin/env bash
# Chrome native messaging host (com.rtsubs.server).
# Chrome runs this on chrome.runtime.connectNative(); it starts the ASR server
# and stops it when Chrome closes the port (idle timeout, extension reload, browser quit).
# Never write to stdout: Chrome parses it as native messages.

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT_DIR}" || exit 1   # diarizer auto-discovers onnxruntime relative to the repo root
LOG="${TMPDIR:-/tmp}/rtsubs-server.log"

exec 3<&0 </dev/null   # keep Chrome's pipe on fd 3; children must not consume it

pid=""
# Someone already runs a server (e.g. ./start-server.sh by hand): leave it alone.
if ! curl -s -m 1 -o /dev/null http://127.0.0.1:8765/health; then
  "${ROOT_DIR}/start-server.sh" >"${LOG}" 2>&1 3<&- &
  pid=$!
fi

reader=""
cleanup() {
  [[ -n "${pid}" ]] && kill "${pid}" 2>/dev/null
  [[ -n "${reader}" ]] && kill "${reader}" 2>/dev/null
  exit 0
}
trap cleanup EXIT TERM INT HUP

# Run until Chrome closes the pipe, or until the server dies (then exit so the
# extension sees the disconnect and relaunches us next time).
cat <&3 >/dev/null &
reader=$!
while kill -0 "${reader}" 2>/dev/null; do
  [[ -n "${pid}" ]] && ! kill -0 "${pid}" 2>/dev/null && break
  sleep 1
done
