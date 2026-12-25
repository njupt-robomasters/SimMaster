#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PREVIEW_URL="http://localhost:18080"

if [[ "$(uname -s)" == "Darwin" ]]; then
    DESKTOP_BIN="$REPO_ROOT/release/osx-arm64/SimMaster.app/Contents/MacOS/SimMaster"
    [[ -x "$DESKTOP_BIN" ]] || DESKTOP_BIN="$REPO_ROOT/release/osx-arm64/SimMaster"
else
    DESKTOP_BIN="$REPO_ROOT/release/linux-x64/SimMaster"
fi

show_help() {
    cat <<EOF
SimMaster 2027 - Linux / macOS Entrypoint

Usage:
  ./SimMaster.sh                       Launch packaged desktop app if present,
                                       else start preview server and open $PREVIEW_URL
  ./SimMaster.sh <command> [args...]

Commands:
  web [--dev | --port N | --dir PATH]  Serve tmp/preview/web/ (or Vite dev with --dev)
  desktop [--dev | args...]            Launch packaged desktop app (or Electron dev)
  build [engine args...]               Build web, desktop shell, and .NET engine
  build-assets [args...]               Build shared compressed 3D assets and manifest
  test [engine args...]                Run web, desktop, and backend unit tests
  package [args...]                    Package web zip, desktop release, and SHA256SUMS.txt
  clean                                Remove build, preview mirror, and release outputs
  install-deps [pnpm args...]          Install workspace dependencies and generate proto
  help                                 Show this help message
EOF
}

require_tool() {
    command -v "$1" >/dev/null 2>&1 || { echo "Missing required tool '$1'. Install it and add it to PATH." >&2; exit 1; }
}

open_browser() {
    if [[ "$(uname -s)" == "Darwin" ]] && command -v open >/dev/null 2>&1; then
        open "$1" >/dev/null 2>&1 &
    elif [[ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]] && command -v xdg-open >/dev/null 2>&1; then
        xdg-open "$1" >/dev/null 2>&1 &
    fi
}

preview_running() {
    command -v curl >/dev/null 2>&1 && curl -fsS --max-time 2 "http://127.0.0.1:18080/__health" >/dev/null 2>&1
}

ensure_preview_ready() {
    if [[ ! -f "$REPO_ROOT/tmp/preview/web/index.html" ]]; then
        if [[ ! -f "$REPO_ROOT/web/dist/index.html" ]]; then
            require_tool pnpm; (cd "$REPO_ROOT" && pnpm --filter @simmaster/web build)
        fi
        require_tool node; (cd "$REPO_ROOT" && node scripts/publish-preview.mjs)
    fi
}

if [[ $# -eq 0 ]]; then
    [[ -x "$DESKTOP_BIN" ]] && exec "$DESKTOP_BIN"
    if preview_running; then
        echo "SimMaster web preview is running at $PREVIEW_URL"; open_browser "$PREVIEW_URL"; exit 0
    fi
    ensure_preview_ready; require_tool node; open_browser "$PREVIEW_URL"
    cd "$REPO_ROOT" && exec node scripts/preview-server.mjs
fi

cmd="$1"; shift
case "$cmd" in
    help|-h|--help) show_help ;;
    web)
        use_dev=0; pass=()
        for arg in "$@"; do [[ "$arg" == "--dev" ]] && use_dev=1 || pass+=("$arg"); done
        cd "$REPO_ROOT"
        if [[ "$use_dev" -eq 1 ]]; then
            require_tool pnpm; exec pnpm --filter @simmaster/web dev ${pass[@]+"${pass[@]}"}
        fi
        ensure_preview_ready; require_tool node; exec node scripts/preview-server.mjs ${pass[@]+"${pass[@]}"}
        ;;
    desktop)
        use_dev=0; pass=()
        for arg in "$@"; do [[ "$arg" == "--dev" ]] && use_dev=1 || pass+=("$arg"); done
        [[ "$use_dev" -eq 0 && -x "$DESKTOP_BIN" ]] && exec "$DESKTOP_BIN" ${pass[@]+"${pass[@]}"}
        require_tool pnpm; cd "$REPO_ROOT"; exec pnpm --filter @simmaster/desktop dev ${pass[@]+"${pass[@]}"}
        ;;
    build)
        require_tool pnpm; require_tool node; cd "$REPO_ROOT"
        pnpm --filter @simmaster/web build
        node scripts/publish-preview.mjs
        pnpm --filter @simmaster/desktop build
        node scripts/build-engine.mjs "$@"
        ;;
    build-assets) require_tool node; cd "$REPO_ROOT"; exec node scripts/assets/build-assets.mjs "$@" ;;
    test)
        require_tool pnpm; require_tool node; cd "$REPO_ROOT"
        pnpm --filter @simmaster/web test
        pnpm --filter @simmaster/desktop build
        node scripts/build-engine.mjs --test --no-publish "$@"
        ;;
    package) require_tool node; cd "$REPO_ROOT"; exec node scripts/package-desktop.mjs "$@" ;;
    clean)
        for rel in web/dist desktop/dist desktop/out backend/.artifacts release tmp/preview; do
            [[ -e "$REPO_ROOT/$rel" ]] && { rm -rf "${REPO_ROOT:?}/$rel"; echo "Removed $rel"; }
        done
        ;;
    install-deps)
        require_tool node; require_tool pnpm; cd "$REPO_ROOT"
        pnpm install "$@" && node scripts/gen-proto.mjs
        ;;
    *) echo "Unknown command '$cmd'. Run ./SimMaster.sh help for usage." >&2; exit 1 ;;
esac
