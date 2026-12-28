#!/usr/bin/env bash
# Reproducibly generates Web, iOS, and hero composite screenshots for README.md
# using strictly synthetic mock data (zero live backend or private data required).
#
# Usage:
#   ./scripts/generate-screenshots.sh              # Capture Web + iOS + Hero
#   ./scripts/generate-screenshots.sh --web        # Capture Web only
#   ./scripts/generate-screenshots.sh --ios        # Capture iOS Simulator only
#   ./scripts/generate-screenshots.sh --hero       # Recompose hero.png from existing captures
#   ./scripts/generate-screenshots.sh --skip-build # Skip web/ios build steps
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
SHOTS_SCRIPTS="${SCRIPT_DIR}/screenshots"

RUN_WEB=0
RUN_IOS=0
RUN_HERO=0
SKIP_BUILD=0

if [[ $# -eq 0 ]]; then
  RUN_WEB=1
  RUN_IOS=1
  RUN_HERO=1
else
  for arg in "$@"; do
    case "$arg" in
      --all) RUN_WEB=1; RUN_IOS=1; RUN_HERO=1 ;;
      --web) RUN_WEB=1 ;;
      --ios) RUN_IOS=1 ;;
      --hero) RUN_HERO=1 ;;
      --skip-build) SKIP_BUILD=1 ;;
      -h|--help)
        sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'
        exit 0
        ;;
      *)
        echo "Unknown option: $arg" >&2
        exit 1
        ;;
    esac
  done
  if [[ $RUN_WEB -eq 0 && $RUN_IOS -eq 0 && $RUN_HERO -eq 0 ]]; then
    RUN_WEB=1; RUN_IOS=1; RUN_HERO=1
  fi
fi

# Build Web bundle if capturing Web and not skipped
if [[ $RUN_WEB -eq 1 && $SKIP_BUILD -eq 0 ]]; then
  echo "Building web console..."
  (cd "${REPO_ROOT}/web" && pnpm build >/dev/null)
fi

MOCK_PID=""
MOCK_LOG=""
cleanup() {
  if [[ -n "${MOCK_PID}" ]]; then
    kill "${MOCK_PID}" >/dev/null 2>&1 || true
    wait "${MOCK_PID}" >/dev/null 2>&1 || true
  fi
  if [[ -n "${MOCK_LOG}" && -f "${MOCK_LOG}" ]]; then
    rm -f "${MOCK_LOG}"
  fi
}
trap cleanup EXIT

if [[ $RUN_WEB -eq 1 || $RUN_IOS -eq 1 ]]; then
  MOCK_LOG="$(mktemp)"
  node "${SHOTS_SCRIPTS}/mock-server.mjs" </dev/null >"${MOCK_LOG}" 2>&1 &
  MOCK_PID=$!

  MOCK_BASE_URL=""
  for _ in $(seq 1 40); do
    if grep -q "^MOCK_SERVER_READY " "${MOCK_LOG}"; then
      MOCK_BASE_URL="$(awk '/^MOCK_SERVER_READY /{print $2; exit}' "${MOCK_LOG}")"
      break
    fi
    sleep 0.1
  done
  if [[ -z "${MOCK_BASE_URL}" ]]; then
    echo "Failed to start mock server:" >&2
    cat "${MOCK_LOG}" >&2
    exit 1
  fi
  echo "Mock Triage API running at ${MOCK_BASE_URL}"
  export MOCK_BASE_URL
fi

if [[ $RUN_WEB -eq 1 ]]; then
  node "${SHOTS_SCRIPTS}/capture-web.mjs"
fi

if [[ $RUN_IOS -eq 1 ]]; then
  SKIP_IOS_BUILD="${SKIP_BUILD}" bash "${SHOTS_SCRIPTS}/capture-ios.sh"
fi

if [[ $RUN_HERO -eq 1 ]]; then
  node "${SHOTS_SCRIPTS}/compose-hero.mjs"
fi

echo "Done. Screenshots saved to docs/screenshots/."
