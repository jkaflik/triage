#!/usr/bin/env bash
# Captures native SwiftUI screenshots from the iOS Simulator against the shared mock server.
# Uses an in-app DEBUG window capture hook so it works reliably on headless macOS without
# requiring Simulator.app's GUI window or hanging on `simctl io`.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
IOS_DIR="${REPO_ROOT}/ios"
OUT_DIR="${REPO_ROOT}/docs/screenshots"
MOCK_BASE_URL="${MOCK_BASE_URL:?MOCK_BASE_URL must be set}"

export DEVELOPER_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}"
mkdir -p "${OUT_DIR}"

# Pick an available iPhone simulator (prefer iPhone 17 / 16 / 15)
SIM_UDID="${IOS_SIM_UDID:-}"
if [[ -z "${SIM_UDID}" ]]; then
  SIM_UDID="$(xcrun simctl list devices available | awk -F '[()]' '/iPhone 17 \(/{print $2; exit}')"
fi
if [[ -z "${SIM_UDID}" ]]; then
  SIM_UDID="$(xcrun simctl list devices available | awk -F '[()]' '/iPhone (17|16|15)/{print $2; exit}')"
fi
if [[ -z "${SIM_UDID}" ]]; then
  echo "No available iPhone Simulator found. Install an iOS Simulator runtime in Xcode." >&2
  exit 1
fi

echo "Using iOS Simulator: ${SIM_UDID}"

xcrun simctl boot "${SIM_UDID}" >/dev/null 2>&1 || true
xcrun simctl bootstatus "${SIM_UDID}" -b
xcrun simctl ui "${SIM_UDID}" appearance light >/dev/null 2>&1 || true

# Generate Xcode project from ios/project.yml on clean checkouts
if [[ ! -d "${IOS_DIR}/Triage.xcodeproj" ]]; then
  if ! command -v xcodegen >/dev/null 2>&1; then
    echo "ios/Triage.xcodeproj is missing and xcodegen is not installed. Run 'brew install xcodegen' first." >&2
    exit 1
  fi
  echo "Generating ios/Triage.xcodeproj with XcodeGen..."
  (cd "${IOS_DIR}" && xcodegen generate)
fi

# Build Debug app for Simulator without requiring signing credentials
DERIVED_DATA="${REPO_ROOT}/ios/.build/screenshot-derived"
if [[ "${SKIP_IOS_BUILD:-0}" != "1" ]]; then
  echo "Building Triage.app for iOS Simulator..."
  xcodebuild \
    -project "${IOS_DIR}/Triage.xcodeproj" \
    -scheme Triage \
    -configuration Debug \
    -destination "platform=iOS Simulator,id=${SIM_UDID}" \
    -derivedDataPath "${DERIVED_DATA}" \
    CODE_SIGNING_ALLOWED=NO \
    CODE_SIGNING_REQUIRED=NO \
    build | tail -n 10
fi

APP_PATH="${DERIVED_DATA}/Build/Products/Debug-iphonesimulator/Triage.app"
if [[ ! -d "${APP_PATH}" ]]; then
  echo "Built app not found at ${APP_PATH}" >&2
  exit 1
fi

BUNDLE_ID="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "${APP_PATH}/Info.plist")"
xcrun simctl install "${SIM_UDID}" "${APP_PATH}"
DATA_DIR="$(xcrun simctl get_app_container "${SIM_UDID}" "${BUNDLE_ID}" data)"

# Refresh mock server clock right after build so countdown timers start fresh
curl -sf -X POST "${MOCK_BASE_URL}/__mock/reset-clock" >/dev/null || true

capture_screen() {
  local filename="$1"
  local incident_id="$2"
  local scroll_y="${3:-0}"
  local tmp_file="${DATA_DIR}/tmp/${filename}"

  xcrun simctl terminate "${SIM_UDID}" "${BUNDLE_ID}" >/dev/null 2>&1 || true
  rm -f "${tmp_file}" "${DATA_DIR}/tmp/.${filename}.part"
  sleep 0.3

  SIMCTL_CHILD_TRIAGE_SCREENSHOT_SERVER="${MOCK_BASE_URL}" \
  SIMCTL_CHILD_TRIAGE_SCREENSHOT_TOKEN="screenshot-demo-token" \
  SIMCTL_CHILD_TRIAGE_SCREENSHOT_INCIDENT_ID="${incident_id}" \
  SIMCTL_CHILD_TRIAGE_SCREENSHOT_SCROLL_Y="${scroll_y}" \
  SIMCTL_CHILD_TRIAGE_SCREENSHOT_FILENAME="${filename}" \
    xcrun simctl launch "${SIM_UDID}" "${BUNDLE_ID}" \
    -AppleLanguages "(en)" \
    -AppleLocale "en_US" >/dev/null

  for _ in $(seq 1 80); do
    if [[ -s "${tmp_file}" ]]; then
      cp "${tmp_file}" "${OUT_DIR}/${filename}"
      rm -f "${tmp_file}"
      echo "Captured docs/screenshots/${filename}"
      xcrun simctl terminate "${SIM_UDID}" "${BUNDLE_ID}" >/dev/null 2>&1 || true
      return 0
    fi
    sleep 0.25
  done

  echo "Timed out waiting for iOS screenshot ${filename}" >&2
  xcrun simctl terminate "${SIM_UDID}" "${BUNDLE_ID}" >/dev/null 2>&1 || true
  exit 1
}

capture_screen "ios-incidents.png" "" 0
capture_screen "ios-incident-promql.png" "inc_disk_pressure" 165
capture_screen "ios-incident-frigate.png" "inc_front_entrance" 150
capture_screen "ios-incident-clickhouse.png" "inc_clickhouse_errors" 140
capture_screen "ios-incident-ai.png" "inc_api_latency" 104
capture_screen "ios-incident-group.png" "inc_node_lost" 0
