#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PREVIEW_DEFAULT_PORT=8080
PREVIEW_URL="http://localhost:${PREVIEW_DEFAULT_PORT}"

resolve_desktop_bin() {
    local arch rid cand
    arch="$(uname -m)"
    if [[ "$(uname -s)" == "Darwin" ]]; then
        [[ "$arch" == "arm64" ]] && rid="osx-arm64" || rid="osx-x64"
        for cand in \
            "$REPO_ROOT/release/$rid/SimMaster.app/Contents/MacOS/SimMaster" \
            "$REPO_ROOT/release/$rid/SimMaster" \
            "$REPO_ROOT/release/dist/$rid/SimMaster.app/Contents/MacOS/SimMaster" \
            "$REPO_ROOT/release/dist/$rid/SimMaster"; do
            if [[ -x "$cand" ]]; then
                printf '%s\n' "$cand"
                return 0
            fi
        done
    else
        [[ "$arch" == "aarch64" || "$arch" == "arm64" ]] && rid="linux-arm64" || rid="linux-x64"
        for cand in \
            "$REPO_ROOT/release/$rid/SimMaster" \
            "$REPO_ROOT/release/dist/$rid/SimMaster"; do
            if [[ -x "$cand" ]]; then
                printf '%s\n' "$cand"
                return 0
            fi
        done
    fi
    return 1
}

DESKTOP_BIN="$(resolve_desktop_bin || true)"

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
  package [args...]                    Package release/web/, desktop copies, dist/*.zip, and dist/SHA256SUMS.txt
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

find_running_preview_url() {
    command -v curl >/dev/null 2>&1 || return 1
    local p
    for p in $(seq "$PREVIEW_DEFAULT_PORT" $((PREVIEW_DEFAULT_PORT + 9))); do
        if curl -fsS --max-time 1 "http://127.0.0.1:${p}/__health" >/dev/null 2>&1; then
            printf 'http://localhost:%s\n' "$p"
            return 0
        fi
    done
    return 1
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
    if running_url="$(find_running_preview_url)"; then
        echo "SimMaster web preview is running at $running_url"; open_browser "$running_url"; exit 0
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
            if [[ -e "$REPO_ROOT/$rel" ]]; then
                rm -rf "${REPO_ROOT:?}/$rel"
                echo "Removed $rel"
            fi
        done
        ;;
    install-deps)
        require_tool node; require_tool pnpm; cd "$REPO_ROOT"
        pnpm install "$@" && node scripts/gen-proto.mjs
        ;;
    *) echo "Unknown command '$cmd'. Run ./SimMaster.sh help for usage." >&2; exit 1 ;;
esac
