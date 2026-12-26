#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd -P)"
INSTALL_DIR="${INSTALL_DIR:-${HOME}/Applications}"
APP_NAME="Hierarchy"
DEST_APP="${INSTALL_DIR}/${APP_NAME}.app"
BUNDLE_ID="local.hierarchy.desktop"
VERSION="$(node -p "require('${PROJECT_DIR}/package.json').version" 2>/dev/null || echo "4.0.0")"

TMP_DIR="$(mktemp -d)"
INSTALL_STAGE=""
INSTALL_BACKUP=""

cleanup() {
  rm -rf "${TMP_DIR}"
  if [[ -n "${INSTALL_STAGE}" && -d "${INSTALL_STAGE}" ]]; then
    rm -rf "${INSTALL_STAGE}"
  fi
  if [[ -n "${INSTALL_BACKUP}" && -d "${INSTALL_BACKUP}" ]]; then
    if [[ ! -d "${DEST_APP}" ]]; then
      mv "${INSTALL_BACKUP}" "${DEST_APP}" || true
    else
      rm -rf "${INSTALL_BACKUP}"
    fi
  fi
}
trap cleanup EXIT

STAGE_APP="${TMP_DIR}/${APP_NAME}.app"
CONTENTS_DIR="${STAGE_APP}/Contents"
MACOS_DIR="${CONTENTS_DIR}/MacOS"
RES_DIR="${CONTENTS_DIR}/Resources"
BUNDLE_APP_DIR="${RES_DIR}/app"

echo "Building portable ${APP_NAME}.app v${VERSION}..."
echo "Target install dir: ${INSTALL_DIR}"

mkdir -p "${MACOS_DIR}" "${BUNDLE_APP_DIR}"

# Copy runtime payload into Contents/Resources/app/ (portable, no hardcoded local paths)
for item in server web config scripts package.json package-lock.json node_modules; do
  if [[ -e "${PROJECT_DIR}/${item}" ]]; then
    ditto "${PROJECT_DIR}/${item}" "${BUNDLE_APP_DIR}/${item}"
  fi
done

# Generate AppIcon.icns from macos/icon_gen.swift when available
ICON_PLIST_ENTRY=""
if [[ -f "${PROJECT_DIR}/macos/icon_gen.swift" ]] && command -v iconutil >/dev/null 2>&1; then
  ICONSET_DIR="${TMP_DIR}/AppIcon.iconset"
  ICON_BIN="${TMP_DIR}/icon_gen"
  if swiftc -O -framework AppKit -framework CoreGraphics "${PROJECT_DIR}/macos/icon_gen.swift" -o "${ICON_BIN}" && \
     "${ICON_BIN}" "${ICONSET_DIR}" && \
     iconutil -c icns "${ICONSET_DIR}" -o "${RES_DIR}/AppIcon.icns"; then
    ICON_PLIST_ENTRY="  <key>CFBundleIconFile</key>
  <string>AppIcon</string>"
    echo "Generated AppIcon.icns"
  else
    echo "WARNING: Icon generation failed; continuing without custom icon." >&2
  fi
fi

cat > "${CONTENTS_DIR}/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>${APP_NAME}</string>
  <key>CFBundleDisplayName</key>
  <string>${APP_NAME}</string>
  <key>CFBundleIdentifier</key>
  <string>${BUNDLE_ID}</string>
  <key>CFBundleVersion</key>
  <string>${VERSION}</string>
  <key>CFBundleShortVersionString</key>
  <string>${VERSION}</string>
  <key>CFBundleExecutable</key>
  <string>${APP_NAME}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
${ICON_PLIST_ENTRY}
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
</dict>
</plist>
PLIST

swiftc -O \
  -framework Cocoa \
  -framework WebKit \
  "${PROJECT_DIR}/macos/main.swift" \
  -o "${MACOS_DIR}/${APP_NAME}"

codesign --force --deep --sign - "${STAGE_APP}"
codesign --verify --deep --strict "${STAGE_APP}"

mkdir -p "${INSTALL_DIR}"
INSTALL_STAGE="${INSTALL_DIR}/.${APP_NAME}.app.staging.$$"
INSTALL_BACKUP="${INSTALL_DIR}/.${APP_NAME}.app.backup.$$"

ditto "${STAGE_APP}" "${INSTALL_STAGE}"
if [[ -d "${DEST_APP}" ]]; then
  mv "${DEST_APP}" "${INSTALL_BACKUP}"
fi
mv "${INSTALL_STAGE}" "${DEST_APP}"
INSTALL_STAGE=""
if [[ -d "${INSTALL_BACKUP}" ]]; then
  rm -rf "${INSTALL_BACKUP}"
  INSTALL_BACKUP=""
fi

codesign --verify --deep --strict "${DEST_APP}"
echo "Built, signed, and installed portable app: ${DEST_APP}"
