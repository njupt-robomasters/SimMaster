"""Embed independent HLSL passes and their local includes in the native executable."""

import hashlib
import json
from pathlib import Path
import re
import sys


ROOT = Path(__file__).parent
INCLUDE = re.compile(r'^#include "(\w+\.hlsli)"$', re.MULTILINE)
ENTRY = re.compile(r'\b(\w+(?:VS|PS|CS))\(')


def expand(path, stack=()):
    if path in stack:
        raise ValueError(f"Recursive shader include: {path}")
    source = path.read_text(encoding="utf-8")
    return INCLUDE.sub(lambda m: expand(ROOT / m[1], stack + (path,)), source)


def main(output):
    digest = hashlib.sha256()
    entries = {}
    lines = ['#pragma once', '#include <stdexcept>', '#include <string_view>',
             'namespace simrender::shaders {']
    for path in sorted(ROOT.glob("*.hlsl")):
        # Select entry points declared by the pass itself, excluding shared helpers.
        names = ENTRY.findall(path.read_text(encoding="utf-8"))
        if not names:
            raise ValueError(f"Missing shader entry point: {path}")
        for name in names:
            if name in entries:
                raise ValueError(f"Duplicate shader entry point: {name}")
            entries[name] = path.stem
        source = expand(path)
        digest.update(path.name.encode() + b"\0" + source.encode())
        lines.append(f'inline constexpr char {path.stem}[] =')
        lines.extend(json.dumps(line) for line in source.splitlines(keepends=True))
        lines.append(';')
    lines.append(f'inline constexpr char digest[] = "{digest.hexdigest()}";')
    lines.append('inline const char *source(std::string_view entry) {')
    for name, unit in entries.items():
        lines.append(f'    if (entry == "{name}") return {unit};')
    lines.extend(['    throw std::invalid_argument("Unknown shader entry");', '}', '}'])
    output.write_text("\n".join(lines) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main(Path(sys.argv[1]))
