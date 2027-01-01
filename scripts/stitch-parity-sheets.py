#!/usr/bin/env python3
"""
Side-by-Side Visual Parity Stitcher for SimMaster vs Native SimMaster.exe.

Pairs every captured SimMaster screenshot with its matching golden reference in
`tmp/native-ref/` (1280x720), generates:
  1. Individual 2-column side-by-side comparison PNGs: `[Native SimMaster.exe | SimMaster]`
  2. Grouped 2x2 overview contact sheets for rapid visual inspection
  3. Structured visual metrics in `<out>/summary.json` (mean RGB delta, luminance delta,
     MAD pixel diff, top-band sky/studio luminance check, and non-blank canvas check).

Usage:
  python scripts/stitch-parity-sheets.py --native tmp/native-ref --web tmp/parity-diff --out tmp/parity-diff/sheets
"""

from __future__ import annotations

import argparse
import json
import sys
from collections.abc import Sequence
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from PIL import Image

from parity.sheet_images import compute_pair_metrics, load_panel
from parity.sheet_layout import build_contact_sheets, make_placeholder, render_side_by_side_pair
from parity.sheet_pairs import ScreenshotPair, resolve_pairs


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Stitch side-by-side [Native SimMaster.exe | SimMaster] visual parity PNGs and 2x2 contact sheets."
    )
    parser.add_argument(
        "--native",
        type=Path,
        default=Path("tmp/native-ref"),
        help="Directory containing golden native SimMaster.exe PNGs (default: tmp/native-ref)",
    )
    parser.add_argument(
        "--web",
        type=Path,
        required=True,
        help="Directory containing captured SimMaster PNGs",
    )
    parser.add_argument(
        "--out",
        type=Path,
        default=None,
        help="Output directory for paired PNGs, 2x2 sheets, and summary.json (default: <web>/sheets)",
    )
    parser.add_argument(
        "--panel-width",
        type=int,
        default=1280,
        help="Per-side panel width in pixels (default: 1280)",
    )
    parser.add_argument(
        "--panel-height",
        type=int,
        default=720,
        help="Per-side panel height in pixels (default: 720)",
    )
    parser.add_argument(
        "--include-unmatched-native",
        action="store_true",
        help="Also emit placeholder comparison cards for native references that have no matching web capture yet.",
    )
    return parser.parse_args(argv)


def render_pair(
    pair: ScreenshotPair,
    native_dir: Path,
    web_dir: Path,
    panel_size: tuple[int, int],
) -> tuple[Image.Image, dict[str, Any]]:
    native = load_panel(pair.native_path, panel_size)
    web = load_panel(pair.web_path, panel_size)
    metrics = compute_pair_metrics(native, web, pair.is_3d_scene, pair.view_id)

    # Missing captures are illustrated on the sheet but never measured as screenshots.
    if native is None:
        native_panel = make_placeholder(
            *panel_size, "No Dedicated Native Reference", f"Expected in {native_dir}"
        )
        native_label = "N/A (web-only view)"
    else:
        native_panel = native.image
        native_label = native.label
        if pair.baseline_only_note:
            native_label += f" [{pair.baseline_only_note}]"

    if web is None:
        web_panel = make_placeholder(*panel_size, "Web View Not Captured", f"Missing in {web_dir}")
        web_label = "MISSING"
    else:
        web_panel = web.image
        web_label = web.label

    image = render_side_by_side_pair(
        title=pair.title,
        native_panel=native_panel,
        web_panel=web_panel,
        native_label=native_label,
        web_label=web_label,
        metrics=metrics,
        panel_w=panel_size[0],
        panel_h=panel_size[1],
    )
    return image, metrics


def main(argv: Sequence[str] | None = None) -> int:
    args = parse_args(argv)
    native_dir: Path = args.native
    web_dir: Path = args.web
    out_dir: Path = args.out if args.out is not None else (web_dir / "sheets")

    if not web_dir.is_dir():
        print(f"[stitch] ERROR: web screenshot directory not found: {web_dir}", file=sys.stderr)
        return 2

    out_dir.mkdir(parents=True, exist_ok=True)

    panel_size = (args.panel_width, args.panel_height)
    rendered_pairs: list[tuple[str, Image.Image]] = []
    pair_records: list[dict[str, Any]] = []

    for pair in resolve_pairs(native_dir, web_dir, args.include_unmatched_native):
        image, metrics = render_pair(pair, native_dir, web_dir, panel_size)
        pair_file = f"pair_{pair.view_id}.png"
        image.save(out_dir / pair_file, format="PNG", optimize=True)
        rendered_pairs.append((pair.group, image))
        pair_records.append({
            "id": pair.view_id,
            "title": pair.title,
            "group": pair.group,
            "pair_file": pair_file,
            "native_file": pair.native_path.name if pair.native_path else None,
            "web_file": pair.web_path.name if pair.web_path else None,
            "matched_native": pair.native_path is not None,
            "metrics": metrics,
        })

    sheet_files = build_contact_sheets(rendered_pairs, out_dir)

    blank_failures = sum(1 for r in pair_records if not r["metrics"].get("non_blank_pass", True))
    sky_warnings = sum(1 for r in pair_records if not r["metrics"].get("dark_sky_pass", True))
    matched_count = sum(1 for r in pair_records if r["matched_native"])

    summary = {
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "native_dir": str(native_dir.resolve()) if native_dir.exists() else str(native_dir),
        "web_dir": str(web_dir.resolve()),
        "out_dir": str(out_dir.resolve()),
        "panel_size": list(panel_size),
        "totals": {
            "pairs": len(pair_records),
            "matched_with_native": matched_count,
            "web_only": len(pair_records) - matched_count,
            "blank_failures": blank_failures,
            "sky_warnings": sky_warnings,
            "contact_sheets": len(sheet_files),
        },
        "contact_sheets": sheet_files,
        "pairs": pair_records,
    }

    summary_path = out_dir / "summary.json"
    summary_path.write_text(json.dumps(summary, indent=2, ensure_ascii=False), encoding="utf-8")

    print(
        f"[stitch] Generated {len(pair_records)} paired PNG(s) "
        f"({matched_count} matched with native) + {len(sheet_files)} contact sheet(s) -> {out_dir}"
    )
    if blank_failures > 0 or sky_warnings > 0:
        print(f"[stitch] Visual flags: blank_failures={blank_failures}, sky_warnings={sky_warnings}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
