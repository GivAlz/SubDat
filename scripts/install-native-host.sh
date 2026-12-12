#!/usr/bin/env bash
# Registers scripts/native-host.sh so the extension can start the server itself.
# Usage: scripts/install-native-host.sh [EXTENSION_ID ...]
# With no IDs, uses the ID Chrome assigns to the unpacked extension/ folder
# (derived from its absolute path, so it changes if you move the repo).
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
HOST_NAME="com.rtsubs.server"
HOST_PATH="${ROOT_DIR}/scripts/native-host.sh"
chmod +x "${HOST_PATH}"

if [[ $# -gt 0 ]]; then
  IDS=("$@")
else
  # Unpacked extension ID = sha256(path) first 32 hex chars, mapped 0-f -> a-p.
  if command -v shasum >/dev/null; then SHA=(shasum -a 256); else SHA=(sha256sum); fi
  IDS=("$(printf %s "${ROOT_DIR}/extension" | "${SHA[@]}" | cut -c1-32 | tr 0-9a-f a-p)")
fi

ORIGINS=""
for id in "${IDS[@]}"; do
  ORIGINS+="${ORIGINS:+, }\"chrome-extension://${id}/\""
done

MANIFEST=$(cat <<EOF
{
  "name": "${HOST_NAME}",
  "description": "RTSubs local ASR server launcher",
  "path": "${HOST_PATH}",
  "type": "stdio",
  "allowed_origins": [${ORIGINS}]
}
EOF
)

if [[ "$(uname -s)" == "Darwin" ]]; then
  BASE="${HOME}/Library/Application Support"
  BROWSERS=("Google/Chrome" "Google/Chrome Beta" "Chromium" "BraveSoftware/Brave-Browser" "Microsoft Edge")
else
  BASE="${XDG_CONFIG_HOME:-${HOME}/.config}"
  BROWSERS=("google-chrome" "google-chrome-beta" "chromium" "BraveSoftware/Brave-Browser" "microsoft-edge")
fi

installed=0
for b in "${BROWSERS[@]}"; do
  [[ -d "${BASE}/${b}" ]] || continue
  mkdir -p "${BASE}/${b}/NativeMessagingHosts"
  printf '%s\n' "${MANIFEST}" > "${BASE}/${b}/NativeMessagingHosts/${HOST_NAME}.json"
  echo "==> Registered ${HOST_NAME} for ${b}"
  installed=1
done

if [[ "${installed}" -eq 0 ]]; then
  echo "No Chromium-based browser profile found under ${BASE}" >&2
  exit 1
fi
echo "    Allowed extension ID(s): ${IDS[*]}"
echo "    Reload the extension in chrome://extensions; the server now starts when you open the popup."
