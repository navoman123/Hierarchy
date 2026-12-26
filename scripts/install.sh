#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd -P)"

detect_node() {
  for candidate in \
    "${HOME}/.local/bin/node" \
    "/opt/homebrew/bin/node" \
    "/usr/local/bin/node" \
    "$(command -v node 2>/dev/null || true)"; do
    if [[ -n "${candidate}" && -x "${candidate}" ]]; then
      printf '%s' "${candidate}"
      return 0
    fi
  done
  echo "ERROR: Node.js 22+ is required. Install from https://nodejs.org or Homebrew." >&2
  exit 1
}

NODE_BIN="$(detect_node)"
NODE_VER="$("${NODE_BIN}" -v)"
echo "Using Node: ${NODE_BIN} (${NODE_VER})"
NODE_MAJOR="$(printf '%s' "${NODE_VER#v}" | cut -d. -f1)"
if [[ -n "${NODE_MAJOR}" && "${NODE_MAJOR}" -lt 22 ]]; then
  echo "ERROR: Node.js 22+ is required (found ${NODE_VER}). Upgrade from https://nodejs.org or Homebrew." >&2
  exit 1
fi

if [[ ! -d "${PROJECT_DIR}/node_modules/@opencode-ai/sdk" ]]; then
  if command -v npm >/dev/null 2>&1; then
    echo "Installing dependencies..."
    (cd "${PROJECT_DIR}" && npm install --omit=dev)
  else
    echo "WARNING: node_modules missing and npm not found on PATH." >&2
  fi
fi

echo "Running doctor..."
"${NODE_BIN}" "${PROJECT_DIR}/scripts/doctor.js" || true

if [[ "$(uname -s)" == "Darwin" && "${SKIP_APP_BUILD:-0}" != "1" ]]; then
  echo ""
  echo "To build and install the portable macOS app:"
  echo "  bash macos/build_app.sh"
  echo "To create a distributable .dmg:"
  echo "  bash macos/package_dmg.sh"
fi

echo ""
echo "Start the monitor UI with:"
echo "  ${NODE_BIN} ${PROJECT_DIR}/server/index.js"
