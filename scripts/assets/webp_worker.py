#!/usr/bin/env python3
"""
Persistent stdin/stdout WebP encoder worker for scripts/assets/build-assets.mjs.
Protocol per request:
  Request:  [uint32 LE quality][uint32 LE max_size][uint32 LE byte_len][image bytes]
  Response: [uint32 LE status (0=ok,1=err)][uint32 LE out_len][webp bytes]
"""
import io
import struct
import sys
from PIL import Image


def read_exact(stream, n):
    buf = bytearray()
    while len(buf) < n:
        chunk = stream.read(n - len(buf))
        if not chunk:
            return None
        buf.extend(chunk)
    return bytes(buf)


def main():
    stdin = sys.stdin.buffer
    stdout = sys.stdout.buffer
    while True:
        hdr = read_exact(stdin, 12)
        if hdr is None:
            break
        quality, max_size, length = struct.unpack("<III", hdr)
        data = read_exact(stdin, length)
        if data is None:
            break
        try:
            with Image.open(io.BytesIO(data)) as img:
                if max_size > 0 and (img.width > max_size or img.height > max_size):
                    img.thumbnail((max_size, max_size), Image.Resampling.LANCZOS)
                if img.mode not in ("RGB", "RGBA"):
                    img = img.convert("RGBA" if "A" in img.getbands() else "RGB")
                out = io.BytesIO()
                img.save(out, format="WEBP", quality=quality, method=4)
                out_bytes = out.getvalue()
            stdout.write(struct.pack("<II", 0, len(out_bytes)))
            stdout.write(out_bytes)
            stdout.flush()
        except Exception:
            stdout.write(struct.pack("<II", 1, 0))
            stdout.flush()


if __name__ == "__main__":
    main()
