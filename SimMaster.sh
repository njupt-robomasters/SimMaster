#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PREVIEW_DEFAULT_PORT=8080
PREVIEW_URL="http://localhost:${PREVIEW_DEFAULT_PORT}"

resolve_desktop_bin() {
    local unpacked_root="$REPO_ROOT/release/unpacked"
    [[ -d "$unpacked_root" ]] || return 1

    local os_name arch rid
    os_name="$(uname -s)"
    arch="$(uname -m)"
    if [[ "$os_name" == "Darwin" ]]; then
        [[ "$arch" == "arm64" ]] && rid="osx-arm64" || rid="osx-x64"
    else
        [[ "$arch" == "aarch64" || "$arch" == "arm64" ]] && rid="linux-arm64" || rid="linux-x64"
    fi

    local d base cand best_dir="" best_base="" best_bin=""
    for d in "$unpacked_root"/*; do
        [[ -d "$d" ]] || continue
        base="$(basename "$d")"
        [[ "$base" == .* ]] && continue
        [[ "$base" == *-web || "$base" == *-web-* ]] && continue
        [[ "$base" == SimMaster-*-"$rid" || "$base" == SimMaster-*-"$rid"-* ]] || continue

        cand=""
        if [[ "$os_name" == "Darwin" ]]; then
            if [[ -x "$d/SimMaster.app/Contents/MacOS/SimMaster" ]]; then
                cand="$d/SimMaster.app/Contents/MacOS/SimMaster"
            elif [[ -x "$d/SimMaster" ]]; then
                cand="$d/SimMaster"
            fi
        elif [[ -x "$d/SimMaster" ]]; then
            cand="$d/SimMaster"
        fi
        [[ -n "$cand" ]] || continue

        if [[ -z "$best_dir" || "$d" -nt "$best_dir" || ( ! "$best_dir" -nt "$d" && "$base" > "$best_base" ) ]]; then
            best_dir="$d"
            best_base="$base"
            best_bin="$cand"
        fi
    done

    if [[ -n "$best_bin" ]]; then
        printf '%s\n' "$best_bin"
        return 0
    fi
    return 1
}

has_unpacked_web() {
    local unpacked_root="$REPO_ROOT/release/unpacked"
    [[ -d "$unpacked_root" ]] || return 1
    local d base
    for d in "$unpacked_root"/*; do
        [[ -d "$d" ]] || continue
        base="$(basename "$d")"
        [[ "$base" == .* ]] && continue
        if [[ "$base" == SimMaster-*-web || "$base" == SimMaster-*-web-* ]] && [[ -f "$d/index.html" ]]; then
            return 0
        fi
    done
    return 1
}

DESKTOP_BIN="$(resolve_desktop_bin || true)"

show_help() {
    cat <<EOF
SimMaster 2027 - Linux / macOS Entrypoint

Usage:
  ./SimMaster.sh                       Launch newest desktop app in release/unpacked/,
                                       else start preview server and open $PREVIEW_URL
  ./SimMaster.sh <command> [args...]

Commands:
  web [--dev | --port N | --dir PATH]  Serve build/web/ (or newest unpacked web, or Vite dev with --dev)
  desktop [--dev | args...]            Launch newest packaged desktop app (or Electron dev)
  build [engine args...]               Build web (build/web/), desktop shell, and .NET engine (build/backend/)
  build-assets [args...]               Build shared compressed 3D assets and manifest
  test [engine args...]                Run web, desktop, and backend unit tests
  package [args...]                    Package release/dist/ (*.zip + SHA256SUMS.txt) and release/unpacked/
  clean [--all]                        Remove build/ (pass --all to also remove release/ and tmp/)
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

ensure_web_preview_ready() {
    if [[ -f "$REPO_ROOT/build/web/index.html" ]] || has_unpacked_web; then
        return 0
    fi
    require_tool pnpm
    (cd "$REPO_ROOT" && pnpm --filter @simmaster/web build)
}

if [[ $# -eq 0 ]]; then
    [[ -x "$DESKTOP_BIN" ]] && exec "$DESKTOP_BIN"
    if running_url="$(find_running_preview_url)"; then
        echo "SimMaster web preview is running at $running_url"; open_browser "$running_url"; exit 0
    fi
    ensure_web_preview_ready; require_tool node; open_browser "$PREVIEW_URL"
    cd "$REPO_ROOT" && exec node scripts/preview-server.mjs
fi

cmd="$1"; shift
case "$cmd" in
    help|-h|--help) show_help ;;
    web)
        use_dev=0; has_explicit_dir=0; pass=()
        for arg in "$@"; do
            if [[ "$arg" == "--dev" ]]; then
                use_dev=1
            else
                [[ "$arg" == "--dir" || "$arg" == --dir=* ]] && has_explicit_dir=1
                pass+=("$arg")
            fi
        done
        cd "$REPO_ROOT"
        if [[ "$use_dev" -eq 1 ]]; then
            require_tool pnpm; exec pnpm --filter @simmaster/web dev ${pass[@]+"${pass[@]}"}
        fi
        [[ "$has_explicit_dir" -eq 0 ]] && ensure_web_preview_ready
        require_tool node; exec node scripts/preview-server.mjs ${pass[@]+"${pass[@]}"}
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
        clean_all=0
        for arg in "$@"; do
            if [[ "$arg" == "--all" || "$arg" == "-a" ]]; then
                clean_all=1
            else
                echo "Unknown clean option '$arg'. Usage: ./SimMaster.sh clean [--all]" >&2
                exit 1
            fi
        done
        targets=(build)
        [[ "$clean_all" -eq 1 ]] && targets=(build release tmp)
        removed_any=0
        for rel in "${targets[@]}"; do
            if [[ -e "$REPO_ROOT/$rel" ]]; then
                rm -rf "${REPO_ROOT:?}/$rel"
                echo "Removed $rel"
                removed_any=1
            fi
        done
        if [[ "$removed_any" -eq 0 ]]; then
            echo "Nothing to clean (${targets[*]})."
        fi
        ;;
    install-deps)
        require_tool node; require_tool pnpm; cd "$REPO_ROOT"
        pnpm install "$@" && node scripts/gen-proto.mjs
        ;;
    *) echo "Unknown command '$cmd'. Run ./SimMaster.sh help for usage." >&2; exit 1 ;;
esac
