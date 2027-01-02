#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if ! command -v node >/dev/null 2>&1; then
    echo "Missing required tool 'node'. Install Node.js 22+ and add it to PATH." >&2
    exit 1
fi

LAUNCHER="$REPO_ROOT/scripts/launcher.mjs"
if [[ ! -f "$LAUNCHER" ]]; then
    echo "Missing launcher script: $LAUNCHER" >&2
    exit 1
fi

export SIMMASTER_LAUNCHER_SHELL=sh
exec node "$LAUNCHER" "$@"
