"""Validate the shared render schema and embed it in SimRender at build time."""
import json
from pathlib import Path
import sys


def embed(source: Path, header: Path) -> None:
    schema = source.read_text(encoding="utf-8")
    json.loads(schema)
    # Keep individual string literals below MSVC's size limit.
    chunks = (json.dumps(schema[i:i + 2048], ensure_ascii=False) for i in range(0, len(schema), 2048))
    header.write_text("#pragma once\nnamespace simrender {\ninline constexpr char kRenderSettings[] =\n"
                      + "\n".join(chunks) + ";\n}\n", encoding="utf-8")


if __name__ == "__main__":
    embed(Path(sys.argv[1]), Path(sys.argv[2]))
