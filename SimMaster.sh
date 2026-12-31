#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

detect_rid() {
    local os_name arch
    os_name="$(uname -s)"
    arch="$(uname -m)"
    if [[ "$os_name" == "Darwin" ]]; then
        [[ "$arch" == "arm64" ]] && printf 'macos-arm64\n' || return 1
    else
        [[ "$arch" == "aarch64" || "$arch" == "arm64" ]] && return 1 || printf 'linux-x64\n'
    fi
}

find_desktop_bin_in_dir() {
    local dir="$1"
    if [[ "$(uname -s)" == "Darwin" ]]; then
        if [[ -x "$dir/SimMaster.app/Contents/MacOS/SimMaster" ]]; then
            printf '%s\n' "$dir/SimMaster.app/Contents/MacOS/SimMaster"
            return 0
        fi
    fi
    if [[ -x "$dir/SimMaster" ]]; then
        printf '%s\n' "$dir/SimMaster"
        return 0
    fi
    return 1
}

extract_dist_zip_to_unpacked() {
    local zip_path="$1"
    local kind="$2" # "web" or "desktop"
    local unpacked_root="$REPO_ROOT/release/unpacked"
    mkdir -p "$unpacked_root"

    local zip_file base_name target_dir="" attempt cand_name
    zip_file="$(basename "$zip_path")"
    base_name="${zip_file%.zip}"
    for attempt in $(seq 1 99); do
        if [[ "$attempt" -eq 1 ]]; then
            cand_name="$base_name"
        else
            cand_name="${base_name}-${attempt}"
        fi
        if [[ ! -e "$unpacked_root/$cand_name" ]]; then
            target_dir="$unpacked_root/$cand_name"
            break
        fi
    done
    [[ -n "$target_dir" ]] || return 1

    local tmp_dir="$unpacked_root/.extract-tmp-${base_name}-$$"
    rm -rf "$tmp_dir"
    mkdir -p "$tmp_dir"

    if [[ "$(uname -s)" == "Darwin" ]] && command -v ditto >/dev/null 2>&1; then
        ditto -x -k "$zip_path" "$tmp_dir" || { rm -rf "$tmp_dir"; return 1; }
    elif command -v unzip >/dev/null 2>&1; then
        unzip -q "$zip_path" -d "$tmp_dir" || { rm -rf "$tmp_dir"; return 1; }
    else
        local py_bin=""
        if command -v python3 >/dev/null 2>&1; then
            py_bin="python3"
        elif command -v python >/dev/null 2>&1; then
            py_bin="python"
        else
            rm -rf "$tmp_dir"
            echo "Missing unzip or python3 to extract $zip_file." >&2
            return 1
        fi
        "$py_bin" - "$zip_path" "$tmp_dir" <<'PY' || { rm -rf "$tmp_dir"; return 1; }
import os, stat, sys, zipfile
zip_path, out_dir = sys.argv[1], sys.argv[2]
out_real = os.path.realpath(out_dir)
with zipfile.ZipFile(zip_path, "r") as zf:
    for zi in zf.infolist():
        dest = os.path.realpath(os.path.join(out_dir, zi.filename))
        if not (dest == out_real or dest.startswith(out_real + os.sep)):
            raise RuntimeError(f"Unsafe ZIP entry: {zi.filename}")
        mode = (zi.external_attr >> 16) & 0o177777
        if stat.S_ISLNK(mode):
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            os.symlink(zf.read(zi).decode("utf-8"), dest)
            continue
        zf.extract(zi, out_dir)
        perm = mode & 0o777
        if perm and not zi.is_dir():
            os.chmod(dest, perm)
PY
    fi

    local extract_root="$tmp_dir"
    local has_entry=0
    if [[ "$kind" == "web" ]]; then
        [[ -f "$extract_root/index.html" ]] && has_entry=1
    else
        find_desktop_bin_in_dir "$extract_root" >/dev/null 2>&1 && has_entry=1
    fi

    if [[ "$has_entry" -eq 0 ]]; then
        local top_entries=()
        local entry
        for entry in "$tmp_dir"/*; do
            [[ -e "$entry" ]] && top_entries+=("$entry")
        done
        if [[ "${#top_entries[@]}" -eq 1 && -d "${top_entries[0]}" ]]; then
            if [[ "$kind" == "web" && -f "${top_entries[0]}/index.html" ]]; then
                extract_root="${top_entries[0]}"
                has_entry=1
            elif [[ "$kind" == "desktop" ]] && find_desktop_bin_in_dir "${top_entries[0]}" >/dev/null 2>&1; then
                extract_root="${top_entries[0]}"
                has_entry=1
            fi
        fi
    fi

    if [[ "$has_entry" -eq 0 ]]; then
        rm -rf "$tmp_dir"
        return 1
    fi

    mv "$extract_root" "$target_dir"
    rm -rf "$tmp_dir"
    touch "$target_dir"
    echo "Extracted $zip_file -> $target_dir" >&2
    printf '%s\n' "$target_dir"
}

resolve_desktop_bin() {
    local unpacked_root="$REPO_ROOT/release/unpacked"
    [[ -d "$unpacked_root" ]] || return 1

    local rid d base cand best_dir="" best_base="" best_bin=""
    rid="$(detect_rid)"
    local re="^SimMaster-Desktop-.+-${rid}(-[0-9]+)?$"

    for d in "$unpacked_root"/*; do
        [[ -d "$d" ]] || continue
        base="$(basename "$d")"
        [[ "$base" == .* ]] && continue
        [[ "$base" =~ $re ]] || continue

        cand="$(find_desktop_bin_in_dir "$d" || true)"
        [[ -n "$cand" ]] || continue

        if [[ -z "$best_dir" || "$d" -nt "$best_dir" ]] || { [[ ! "$best_dir" -nt "$d" ]] && [[ "$(LC_ALL=C printf '%s\n%s\n' "$base" "$best_base" | sort | tail -n 1)" == "$base" ]]; }; then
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

resolve_or_extract_desktop_bin() {
    local bin
    if bin="$(resolve_desktop_bin)"; then
        printf '%s\n' "$bin"
        return 0
    fi

    local dist_root="$REPO_ROOT/release/dist"
    [[ -d "$dist_root" ]] || return 1

    local rid f base best_zip="" best_base=""
    rid="$(detect_rid)"
    local zip_re="^SimMaster-Desktop-.+-${rid}\.zip$"
    for f in "$dist_root"/*; do
        [[ -f "$f" ]] || continue
        base="$(basename "$f")"
        [[ "$base" == .* ]] && continue
        [[ "$base" =~ $zip_re ]] || continue
        if [[ -z "$best_zip" || "$f" -nt "$best_zip" ]] || { [[ ! "$best_zip" -nt "$f" ]] && [[ "$(LC_ALL=C printf '%s\n%s\n' "$base" "$best_base" | sort | tail -n 1)" == "$base" ]]; }; then
            best_zip="$f"
            best_base="$base"
        fi
    done

    [[ -n "$best_zip" ]] || return 1
    local extracted
    if extracted="$(extract_dist_zip_to_unpacked "$best_zip" desktop)"; then
        find_desktop_bin_in_dir "$extracted"
        return $?
    fi
    return 1
}

resolve_unpacked_web_dir() {
    local unpacked_root="$REPO_ROOT/release/unpacked"
    [[ -d "$unpacked_root" ]] || return 1

    local d base best_dir="" best_base=""
    local web_re="^SimMaster-Web-.+$"
    for d in "$unpacked_root"/*; do
        [[ -d "$d" ]] || continue
        base="$(basename "$d")"
        [[ "$base" == .* ]] && continue
        [[ "$base" =~ $web_re ]] || continue
        [[ -f "$d/index.html" ]] || continue

        if [[ -z "$best_dir" || "$d" -nt "$best_dir" ]] || { [[ ! "$best_dir" -nt "$d" ]] && [[ "$(LC_ALL=C printf '%s\n%s\n' "$base" "$best_base" | sort | tail -n 1)" == "$base" ]]; }; then
            best_dir="$d"
            best_base="$base"
        fi
    done

    if [[ -n "$best_dir" ]]; then
        printf '%s\n' "$best_dir"
        return 0
    fi
    return 1
}

resolve_or_extract_unpacked_web_dir() {
    local dir
    if dir="$(resolve_unpacked_web_dir)"; then
        printf '%s\n' "$dir"
        return 0
    fi

    local dist_root="$REPO_ROOT/release/dist"
    [[ -d "$dist_root" ]] || return 1

    local f base best_zip="" best_base=""
    local zip_re="^SimMaster-Web-.+\.zip$"
    for f in "$dist_root"/*; do
        [[ -f "$f" ]] || continue
        base="$(basename "$f")"
        [[ "$base" == .* ]] && continue
        [[ "$base" =~ $zip_re ]] || continue
        if [[ -z "$best_zip" || "$f" -nt "$best_zip" ]] || { [[ ! "$best_zip" -nt "$f" ]] && [[ "$(LC_ALL=C printf '%s\n%s\n' "$base" "$best_base" | sort | tail -n 1)" == "$base" ]]; }; then
            best_zip="$f"
            best_base="$base"
        fi
    done

    [[ -n "$best_zip" ]] || return 1
    extract_dist_zip_to_unpacked "$best_zip" web
}

show_help() {
    cat <<EOF
SimMaster - Linux / macOS Entrypoint

Usage:
  ./SimMaster.sh                               Open the interactive numbered menu
  ./SimMaster.sh <command> [args...]

Commands:
  web [--dev | --port N | --dir PATH | --lan | --no-open]
                                               Serve newest release/unpacked/SimMaster-Web-*/
                                               (extracting from release/dist/ or building if absent)
                                               and open the bound localhost URL, or run Vite with --dev
  desktop [--dev | args...]                    Launch newest packaged desktop app (auto-extracting
                                               from release/dist/ if needed), or run Electron with --dev
  setup <web | desktop | engine | all>         Install scoped dependencies/tools on demand
                                               (prints usage guide when called without a target)
  build [web | desktop | engine | qemu | render | all] [args...]
                                               Build target artifacts (web/desktop/all also package
                                               into release/unpacked/ and release/dist/)
  build-assets [args...]                       Build shared compressed 3D assets and manifest
  test [web | desktop | scripts | engine | render | all] [args...]
                                               Run unit tests for the selected scope (default: all)
  ci [web | engine | render | all] [--fast | --with-render | --only STEP,...]
                                               Run shared local/CI verification checks
  doctor                                       Inspect installed runtimes and ready dev scopes
  package [args...]                            Package release/dist/ (*.zip + SHA256SUMS.txt)
                                               and release/unpacked/
  package engine [args...]                     Package the standalone Engine from prebuilt runtimes
  package qemu-source [args...]                Package matching sources for the native ZIPs
  package all [args...]                        Package Web, Desktop, Engine and QEMU sources
  clean [--all]                                Remove build/ (pass --all to also remove
                                               release/ and tmp/)
  help                                         Show this help message
EOF
}

show_setup_usage() {
    cat <<EOF
Usage: ./SimMaster.sh setup <web | desktop | engine | all> [extra args...]

Targets:
  web        Install Web + root workspace dependencies (sets ELECTRON_SKIP_BINARY_DOWNLOAD=1)
             and generate Proto3 descriptors. Recommended for frontend work.
  desktop    Install full Node workspace dependencies (including Electron) and generate Proto3.
  engine     Prepare the C++20 engine dependencies and MuJoCo SDK.
  all        Run both 'desktop' and 'engine' setup steps.
EOF
}

require_tool() {
    command -v "$1" >/dev/null 2>&1 || { echo "Missing required tool '$1'. Install it and add it to PATH." >&2; exit 1; }
}

ensure_unpacked_web_dir() {
    local web_dir
    if web_dir="$(resolve_or_extract_unpacked_web_dir)"; then
        printf '%s\n' "$web_dir"
        return 0
    fi

    require_tool node
    if [[ ! -f "$REPO_ROOT/build/web/index.html" ]]; then
        require_tool pnpm
        (cd "$REPO_ROOT" && pnpm --filter @simmaster/web build) >&2
    fi
    (cd "$REPO_ROOT" && node scripts/package-desktop.mjs --web-only) >&2

    if web_dir="$(resolve_unpacked_web_dir)"; then
        printf '%s\n' "$web_dir"
        return 0
    fi
    echo "Failed to locate unpacked web build under release/unpacked/SimMaster-Web-*/." >&2
    exit 1
}

split_build_args() {
    ENGINE_ARGS=()
    PKG_ARGS=()
    while [[ $# -gt 0 ]]; do
        local arg="$1"; shift
        case "$arg" in
            --rid|-r)
                if [[ $# -gt 0 ]]; then
                    ENGINE_ARGS+=("$arg" "$1")
                    PKG_ARGS+=("$arg" "$1")
                    shift
                fi
                ;;
            --rid=*)
                ENGINE_ARGS+=("$arg")
                PKG_ARGS+=("$arg")
                ;;
            --output|-o|--version|--firmware-dir|--extra-firmware-dir)
                if [[ $# -gt 0 ]]; then
                    PKG_ARGS+=("$arg" "$1")
                    shift
                fi
                ;;
            --output=*|--version=*|--firmware-dir=*|--extra-firmware-dir=*|--require-built|--skip-zip|--dry-run|--web-only|--skip-web)
                PKG_ARGS+=("$arg")
                ;;
            *)
                ENGINE_ARGS+=("$arg")
                ;;
        esac
    done
}

dispatch_command() {
    local cmd="$1"; shift
    case "$cmd" in
        help|-h|--help) show_help ;;
        web)
            local use_dev=0 has_explicit_dir=0 has_open_ctrl=0 has_help=0 arg web_dir
            local pass=() server_args=()
            for arg in "$@"; do
                if [[ "$arg" == "--dev" ]]; then
                    use_dev=1
                else
                    [[ "$arg" == "--dir" || "$arg" == --dir=* ]] && has_explicit_dir=1
                    [[ "$arg" == "--open" || "$arg" == "--no-open" ]] && has_open_ctrl=1
                    [[ "$arg" == "--help" || "$arg" == "-h" ]] && has_help=1
                    pass+=("$arg")
                fi
            done
            cd "$REPO_ROOT"
            if [[ "$use_dev" -eq 1 ]]; then
                require_tool pnpm; exec pnpm --filter @simmaster/web dev ${pass[@]+"${pass[@]}"}
            fi
            server_args=(scripts/preview-server.mjs)
            if [[ "$has_explicit_dir" -eq 0 && "$has_help" -eq 0 ]]; then
                web_dir="$(ensure_unpacked_web_dir)"
                server_args+=(--dir "$web_dir")
            fi
            if [[ "$has_open_ctrl" -eq 0 && "$has_help" -eq 0 ]]; then
                server_args+=(--open)
            fi
            require_tool node
            exec node "${server_args[@]}" ${pass[@]+"${pass[@]}"}
            ;;
        desktop)
            local use_dev=0 arg desktop_bin
            local pass=()
            for arg in "$@"; do [[ "$arg" == "--dev" ]] && use_dev=1 || pass+=("$arg"); done
            if [[ "$use_dev" -eq 0 ]]; then
                if desktop_bin="$(resolve_or_extract_desktop_bin)"; then
                    exec "$desktop_bin" ${pass[@]+"${pass[@]}"}
                fi
                echo "No packaged desktop build found in release/unpacked/ or release/dist/; starting Electron dev mode (run './SimMaster.sh build desktop' to build a standalone package)."
            fi
            require_tool pnpm; cd "$REPO_ROOT"; exec pnpm --filter @simmaster/desktop dev ${pass[@]+"${pass[@]}"}
            ;;
        setup)
            if [[ $# -eq 0 ]]; then
                show_setup_usage >&2
                exit 1
            fi
            local setup_target="$1"; shift
            case "$setup_target" in
                -h|--help|help)
                    show_setup_usage
                    ;;
                web)
                    require_tool node; require_tool pnpm; cd "$REPO_ROOT"
                    ELECTRON_SKIP_BINARY_DOWNLOAD=1 pnpm install --config.side-effects-cache=false "$@" && node scripts/gen-proto.mjs
                    ;;
                desktop)
                    require_tool node; require_tool pnpm; cd "$REPO_ROOT"
                    pnpm install --config.side-effects-cache=false "$@"
                    if [[ ! -d "$REPO_ROOT/desktop/node_modules/electron/dist" && -f "$REPO_ROOT/desktop/node_modules/electron/install.js" ]]; then
                        pnpm --filter @simmaster/desktop exec node node_modules/electron/install.js
                    fi
                    node scripts/gen-proto.mjs
                    ;;
                engine)
                    require_tool node; cd "$REPO_ROOT"
                    node scripts/build-engine.mjs --setup "$@"
                    node scripts/doctor.mjs
                    ;;
                all)
                    require_tool node; require_tool pnpm; cd "$REPO_ROOT"
                    pnpm install --config.side-effects-cache=false "$@"
                    if [[ ! -d "$REPO_ROOT/desktop/node_modules/electron/dist" && -f "$REPO_ROOT/desktop/node_modules/electron/install.js" ]]; then
                        pnpm --filter @simmaster/desktop exec node node_modules/electron/install.js
                    fi
                    node scripts/gen-proto.mjs
                    node scripts/build-engine.mjs --setup
                    node scripts/doctor.mjs
                    ;;
                *)
                    echo "Unknown setup target '$setup_target'." >&2
                    show_setup_usage >&2
                    exit 1
                    ;;
            esac
            ;;
        build)
            local arg target="all"
            local ENGINE_ARGS=() PKG_ARGS=()
            for arg in "$@"; do
                if [[ "$arg" == "--help" || "$arg" == "-h" ]]; then
                    show_help
                    exit 0
                fi
            done
            if [[ $# -gt 0 ]]; then
                case "$1" in
                    web|desktop|engine|qemu|render|all) target="$1"; shift ;;
                esac
            fi
            require_tool node; cd "$REPO_ROOT"
            if [[ "$target" == "web" ]]; then
                require_tool pnpm
                pnpm --filter @simmaster/web build
                node scripts/package-desktop.mjs --web-only "$@"
            elif [[ "$target" == "engine" ]]; then
                node scripts/build-engine.mjs "$@"
            elif [[ "$target" == "qemu" ]]; then
                node scripts/build-qemu.mjs "$@"
            elif [[ "$target" == "render" ]]; then
                node scripts/build-render.mjs "$@"
            elif [[ "$target" == "desktop" ]]; then
                require_tool pnpm
                split_build_args "$@"
                pnpm --filter @simmaster/web build
                pnpm --filter @simmaster/desktop build
                node scripts/build-engine.mjs --build-render --with-qemu ${ENGINE_ARGS[@]+"${ENGINE_ARGS[@]}"}
                node scripts/package-desktop.mjs --skip-web ${PKG_ARGS[@]+"${PKG_ARGS[@]}"}
            else
                require_tool pnpm
                split_build_args "$@"
                pnpm --filter @simmaster/web build
                pnpm --filter @simmaster/desktop build
                node scripts/build-engine.mjs --build-render --with-qemu ${ENGINE_ARGS[@]+"${ENGINE_ARGS[@]}"}
                node scripts/package-desktop.mjs --all ${PKG_ARGS[@]+"${PKG_ARGS[@]}"}
            fi
            ;;
        build-assets) require_tool node; cd "$REPO_ROOT"; exec node scripts/assets/build-assets.mjs "$@" ;;
        test)
            local test_target="all"
            if [[ $# -gt 0 ]]; then
                case "$1" in
                    web|desktop|scripts|engine|render|all) test_target="$1"; shift ;;
                esac
            fi
            require_tool node; cd "$REPO_ROOT"
            case "$test_target" in
                web)
                    require_tool pnpm
                    pnpm --filter @simmaster/web test "$@"
                    ;;
                desktop)
                    require_tool pnpm
                    pnpm --filter @simmaster/desktop build
                    pnpm --filter @simmaster/desktop test "$@"
                    ;;
                scripts)
                    node --test scripts/__tests__/*.test.mjs "$@"
                    ;;
                engine)
                    node scripts/build-engine.mjs --test "$@"
                    ;;
                render)
                    node scripts/build-render.mjs --test "$@"
                    ;;
                all)
                    require_tool pnpm
                    pnpm --filter @simmaster/web test
                    pnpm --filter @simmaster/desktop build
                    pnpm --filter @simmaster/desktop test
                    node --test scripts/__tests__/*.test.mjs
                    node scripts/build-engine.mjs --test "$@"
                    ;;
            esac
            ;;
        ci) require_tool node; cd "$REPO_ROOT"; exec node scripts/ci-check.mjs "$@" ;;
        doctor) require_tool node; cd "$REPO_ROOT"; exec node scripts/doctor.mjs "$@" ;;
        package)
            require_tool node; cd "$REPO_ROOT"
            case "${1:-}" in
                engine) shift; exec node scripts/package-engine.mjs "$@" ;;
                qemu-source) shift; exec node scripts/package-qemu-source.mjs "$@" ;;
                all) shift; exec node scripts/package-desktop.mjs --all "$@" ;;
            esac
            exec node scripts/package-desktop.mjs "$@"
            ;;
        clean)
            local clean_all=0 arg rel removed_any=0
            local targets=(build)
            for arg in "$@"; do
                if [[ "$arg" == "--all" || "$arg" == "-a" ]]; then
                    clean_all=1
                else
                    echo "Unknown clean option '$arg'. Usage: ./SimMaster.sh clean [--all]" >&2
                    exit 1
                fi
            done
            [[ "$clean_all" -eq 1 ]] && targets=(build release tmp)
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
        *) echo "Unknown command '$cmd'. Run ./SimMaster.sh help for usage." >&2; exit 1 ;;
    esac
}

print_menu_heading() {
    local title="$1"
    if [[ -t 1 && -z "${NO_COLOR:-}" ]]; then
        printf '\n\033[1;34m=== %s ===\033[0m\n' "$title"
    else
        printf '\n=== %s ===\n' "$title"
    fi
}

show_menu_cmd() {
    local rendered="$1"
    if [[ -t 1 && -z "${NO_COLOR:-}" ]]; then
        printf '\033[1;36m$ ./SimMaster.sh %s\033[0m\n' "$rendered"
    else
        printf '$ ./SimMaster.sh %s\n' "$rendered"
    fi
}

interactive_menu() {
    local choice=""
    local mapped=()
    local rc=0

    while true; do
        print_menu_heading 'SimMaster 操作菜单 (Linux / macOS)'
        printf '  1. web              启动最新解包网页版（缺失时自动解包或构建）\n'
        printf '  2. desktop          启动最新解包桌面客户端（缺失时自动解包）\n'
        printf '  3. build web        构建并打包网页版 -> release/unpacked & release/dist\n'
        printf '  4. build desktop    构建并打包桌面客户端 -> release/unpacked & release/dist\n'
        printf '  5. build all        打包网页版、桌面客户端、独立引擎与 QEMU 源码\n'
        printf '  6. web --dev        启动网页端 Vite 开发服（热重载）\n'
        printf '  7. desktop --dev    启动桌面端 Electron 开发模式\n'
        printf '  8. test             运行 web / desktop / backend 单元测试\n'
        printf '  9. clean            清理 build/ 中间编译产物\n'
        printf ' 10. setup web        安装 Web 依赖并生成 Proto3 描述符\n'
        printf ' 11. ci --fast        本地预跑 CI 检查（tsc / vitest / desktop / scripts / C++20）\n'
        printf ' 12. doctor           检查本机工具链与可开发范围\n'
        printf '  0. 退出\n'
        printf '\n请选择编号 [0-12]: '

        if ! IFS= read -r choice && [[ -z "$choice" ]]; then
            printf '\n'
            return 0
        fi
        choice="${choice//$'\r'/}"
        choice="${choice#"${choice%%[![:space:]]*}"}"
        choice="${choice%"${choice##*[![:space:]]}"}"

        case "$choice" in
            0) return 0 ;;
            1) mapped=(web) ;;
            2) mapped=(desktop) ;;
            3) mapped=(build web) ;;
            4) mapped=(build desktop) ;;
            5) mapped=(build all) ;;
            6) mapped=(web --dev) ;;
            7) mapped=(desktop --dev) ;;
            8) mapped=(test) ;;
            9) mapped=(clean) ;;
            10) mapped=(setup web) ;;
            11) mapped=(ci --fast) ;;
            12) mapped=(doctor) ;;
            *)
                printf '无效编号，请重试。\n'
                continue
                ;;
        esac

        show_menu_cmd "${mapped[*]}"
        set +e
        ( set -euo pipefail; dispatch_command "${mapped[@]}" )
        rc=$?
        set -e
        if [[ "$rc" -ne 0 ]]; then
            printf '[失败] 命令退出码: %d\n' "$rc"
        fi
    done
}

if [[ $# -eq 0 ]]; then
    interactive_menu
    exit $?
fi

dispatch_command "$@"
