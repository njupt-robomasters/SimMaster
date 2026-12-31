"""Generate a display version for the native engine and renderer."""
from __future__ import annotations

import json
import os
import re
from datetime import datetime
from pathlib import Path, PureWindowsPath
import subprocess
import sys


def git_command(root: Path) -> list[str]:
    """Locate the index in ordinary checkouts and Windows worktrees mounted by WSL."""
    marker = root / ".git"
    if not marker.exists():
        raise FileNotFoundError(marker)
    args = ["git", "--no-optional-locks"]
    if marker.is_file():
        git_dir = marker.read_text(encoding="utf-8").removeprefix("gitdir: ").strip()
        if not (root / git_dir).exists():
            parts = PureWindowsPath(git_dir).parts
            if len(parts) < 4 or parts[-3:-1] != (".git", "worktrees"):
                raise FileNotFoundError(git_dir)
            sibling = root.parent.joinpath(*parts[-4:])
            if not (sibling / "HEAD").is_file():
                raise FileNotFoundError(sibling)
            args.extend([f"--git-dir={sibling}", f"--work-tree={root}", "-c", "core.filemode=false"])
    return args


def git_version(root: Path) -> str:
    try:
        args = git_command(root)

        def git(*command: str) -> str:
            return subprocess.check_output([*args, *command], cwd=root, stderr=subprocess.DEVNULL,
                                           encoding="utf-8").strip()

        commit = git("rev-parse", "HEAD")
        try:
            tag = git("describe", "--tags", "--exact-match")
        except subprocess.CalledProcessError:
            tag = ""
        paths = ("--", ".", ":!tools", ":!tmp", ":!refs")
        status = git("status", "--porcelain", *paths)
        suffix = "-dirty" if status else ""
        if tag:
            return tag + suffix
        stamp = datetime.now().strftime("%Y%m%d-%H%M")
        return f"{commit[:7]}-{stamp}{suffix}"
    except (OSError, UnicodeError, subprocess.CalledProcessError):
        return "unknown"


def numeric_version(version: str) -> str:
    """Windows VERSIONINFO requires four unsigned 16-bit decimal components."""
    tag = re.fullmatch(r"v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?", version)
    if tag:
        parts = (*map(int, tag.groups()), 0)
    else:
        # Both native and archive builds carry YYYYMMDD-HHmm alongside the commit.
        stamp = re.search(r"(?:^|-)(\d{4})(\d{2})(\d{2})-(\d{4})(?:-|$)", version)
        parts = tuple(map(int, stamp.groups())) if stamp else (0, 0, 0, 0)
    if max(parts) > 65535:
        raise ValueError(f"Version component exceeds VERSIONINFO limit: {version}")
    return ",".join(map(str, parts))


def generate(target: Path, version: str) -> None:
    literal = json.dumps(version, ensure_ascii=False)
    if target.name == 'engine_version.hpp':
        content = (f"#pragma once\n#define ENGINE_VERSION {literal}\n"
                   f"#define ENGINE_VERSION_NUMERIC {numeric_version(version)}\n")
    else:
        content = ("#pragma once\nnamespace render {\n"
                   f"inline constexpr char kAppVersion[] = {literal};\n}}\n")
    if not target.exists() or target.read_text(encoding="utf-8") != content:
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")


def find_repo_root(start: Path) -> Path:
    for parent in (start, *start.parents):
        if (parent / ".git").exists():
            return parent
    return start.parents[1]


if __name__ == "__main__":
    root = find_repo_root(Path(__file__).resolve().parent)
    value = os.environ.get("SIMMASTER_BUILD_VERSION") or git_version(root)
    if len(sys.argv) > 1:
        generate(Path(sys.argv[1]), value)
    else:
        print(value)
