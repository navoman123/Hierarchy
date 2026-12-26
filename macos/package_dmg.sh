#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd -P)"
VERSION="$(node -p "require('${PROJECT_DIR}/package.json').version" 2>/dev/null || echo "4.0.0")"
APP_NAME="Hierarchy"
DIST_DIR="${PROJECT_DIR}/dist"
STAGE_DIR="$(mktemp -d)"
DMG_PATH="${DIST_DIR}/${APP_NAME}-${VERSION}.dmg"

cleanup() {
  rm -rf "${STAGE_DIR}"
}
trap cleanup EXIT

echo "Building portable ${APP_NAME}.app into staging dir..."
INSTALL_DIR="${STAGE_DIR}" bash "${PROJECT_DIR}/macos/build_app.sh"

ln -s /Applications "${STAGE_DIR}/Applications"
mkdir -p "${DIST_DIR}"
rm -f "${DMG_PATH}"

echo "Creating ${DMG_PATH}..."
if diskutil help image create from >/dev/null 2>&1; then
  diskutil image create from \
    --format UDZO \
    --volumeName "${APP_NAME}" \
    "${STAGE_DIR}" \
    "${DMG_PATH}" >/dev/null
else
  hdiutil create \
    -volname "${APP_NAME}" \
    -srcfolder "${STAGE_DIR}" \
    -ov \
    -format UDZO \
    "${DMG_PATH}" >/dev/null
fi

echo "Created distributable DMG: ${DMG_PATH}"
