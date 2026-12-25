#!/usr/bin/env python3
"""
Side-by-Side Visual Parity Stitcher for SimMaster-Web vs Native SimMaster.exe.

Pairs every captured SimMaster-Web screenshot with its matching golden reference in
`tmp/native-ref/` (1280x720), generates:
  1. Individual 2-column side-by-side comparison PNGs: `[Native SimMaster.exe | SimMaster-Web]`
  2. Grouped 2x2 overview contact sheets for rapid visual inspection
  3. Structured visual metrics in `<out>/summary.json` (mean RGB delta, luminance delta,
     MAD pixel diff, top-band sky/studio luminance check, and non-blank canvas check).

Usage:
  python scripts/stitch-parity-sheets.py --native tmp/native-ref --web tmp/parity-diff --out tmp/parity-diff/sheets
"""

from __future__ import annotations

import argparse
import json
import math
import re
import sys
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

from PIL import Image, ImageChops, ImageDraw, ImageFont, ImageOps, ImageStat

RESAMPLE_LANCZOS = getattr(Image, "Resampling", Image).LANCZOS


@dataclass(frozen=True)
class PairDefinition:
    view_id: str
    title: str
    group: str
    native_candidates: Tuple[str, ...]
    web_candidates: Tuple[str, ...]
    is_3d_scene: bool = False
    baseline_only_note: Optional[str] = None


# Canonical mapping covering all 21 golden native-ref PNGs + Stage 1/2/3 web captures
# + legacy `tmp/verify/` names for zero-friction dry runs.
PAIR_DEFINITIONS: Tuple[PairDefinition, ...] = (
    PairDefinition(
        view_id="01-main-menu",
        title="01 · Main Menu",
        group="menus",
        native_candidates=("01-native-main-menu.png",),
        web_candidates=("01-web-main-menu.png", "01-main-menu.png"),
        is_3d_scene=True,
    ),
    PairDefinition(
        view_id="02-create-room",
        title="02 · Create Room",
        group="menus",
        native_candidates=("02-native-create-room.png",),
        web_candidates=("02-web-create-room.png", "02-create-room.png"),
        is_3d_scene=False,
    ),
    PairDefinition(
        view_id="03-join-match",
        title="03 · Join Match / Lobby",
        group="menus",
        native_candidates=("03-native-join-match.png",),
        web_candidates=("03-web-join-match.png", "03-join-match.png", "08-unified-lobby.png"),
        is_3d_scene=False,
    ),
    PairDefinition(
        view_id="04-arena-7v7-broadcast",
        title="04 · RMUC 7V7 Broadcast",
        group="arena3d",
        native_candidates=("04-native-arena-7v7-tpv.png", "04-native-arena-7v7-broadcast.png"),
        web_candidates=("04-web-arena-7v7-broadcast.png", "03-arena-7v7.png"),
        is_3d_scene=True,
    ),
    PairDefinition(
        view_id="04b-arena-7v7-robot3",
        title="04b · RMUC 7V7 Robot #3 HUD (Broadcast)",
        group="arena3d",
        native_candidates=("04b-native-arena-7v7-robot3.png",),
        web_candidates=("04b-web-arena-7v7-robot3.png",),
        is_3d_scene=True,
    ),
    PairDefinition(
        view_id="05-arena-7v7-tpv",
        title="05 · RMUC 7V7 TPV (Robot #3)",
        group="arena3d",
        # Note: in native-ref capture, 05-native-arena-7v7-fpv.png is native camera 2 (TPV behind Robot #3)
        native_candidates=("05-native-arena-7v7-tpv.png", "05-native-arena-7v7-fpv.png", "04b-native-arena-7v7-robot3.png"),
        web_candidates=("05-web-arena-7v7-tpv-robot3.png", "05-web-arena-7v7-tpv.png"),
        is_3d_scene=True,
    ),
    PairDefinition(
        view_id="05b-arena-7v7-fpv",
        title="05b · RMUC 7V7 FPV (Reticle)",
        group="arena3d",
        native_candidates=("05b-native-arena-7v7-fpv.png", "06-native-arena-lab-flat.png", "05-native-arena-7v7-fpv.png"),
        web_candidates=("05b-web-arena-7v7-fpv.png", "05-web-arena-7v7-fpv.png"),
        is_3d_scene=True,
        baseline_only_note="Native FPV reticle ref",
    ),
    PairDefinition(
        view_id="06-arena-lab-flat",
        title="06 · Lab Flat Arena",
        group="arena3d",
        native_candidates=("06-native-arena-lab-flat.png",),
        web_candidates=("06-web-arena-lab-flat.png", "02-arena-lab-flat.png"),
        is_3d_scene=True,
    ),
    PairDefinition(
        view_id="06b-aimbot-low-exp",
        title="06b · Aimbot Low-Exp Preview (Hikvision)",
        group="arena3d",
        native_candidates=("06b-native-aimbot-low-exp.png", "05-native-arena-7v7-fpv.png"),
        web_candidates=("06b-web-aimbot-low-exp.png", "04-aimbot-preview.png"),
        is_3d_scene=True,
        baseline_only_note="Standard exposure baseline",
    ),
    PairDefinition(
        view_id="07-esc-pause",
        title="07 · ESC Pause Rail",
        group="settings",
        native_candidates=("07-native-esc-pause.png", "07-native-settings-graphics.png"),
        web_candidates=("07-web-esc-pause.png",),
        is_3d_scene=False,
    ),
    PairDefinition(
        view_id="08-settings-tab0-graphics",
        title="08 · Settings Tab 0 (Graphics)",
        group="settings",
        native_candidates=(
            "10-native-settings-expanded-0-graphics.png",
            "08-native-settings-graphics.png",
            "07-native-settings-graphics.png",
        ),
        web_candidates=("08-web-settings-tab0-graphics.png", "05-settings.png"),
        is_3d_scene=False,
    ),
    PairDefinition(
        view_id="08b-settings-tab1-audio",
        title="08b · Settings Tab 1 (Audio / Controls)",
        group="settings",
        native_candidates=(
            "10-native-settings-expanded-1-keybinds.png",
            "08-native-settings-audio.png",
            "08-native-settings-controls.png",
            "07b-native-settings-controls.png",
        ),
        web_candidates=("08b-web-settings-tab1-audio.png", "08b-web-settings-tab1.png"),
        is_3d_scene=False,
    ),
    PairDefinition(
        view_id="08c-settings-tab2-system",
        title="08c · Settings Tab 2 (System)",
        group="settings",
        native_candidates=(
            "10-native-settings-expanded-2-audio.png",
            "10-native-settings-expanded-3-system.png",
            "08-native-settings-system.png",
            "07c-native-settings-system.png",
        ),
        web_candidates=("08c-web-settings-tab2-system.png", "08c-web-settings-tab2.png"),
        is_3d_scene=False,
    ),
    PairDefinition(
        view_id="09-player-settings",
        title="09 · P-Key Player Settings Panel",
        group="popovers",
        native_candidates=("09-native-player-settings.png", "08-native-robot-panel.png"),
        web_candidates=("09-web-player-settings.png",),
        is_3d_scene=False,
    ),
    PairDefinition(
        view_id="11-popover-robot",
        title="11 · Top-Right Robot / Control Popover",
        group="popovers",
        native_candidates=("11-native-popover-robot-control.png", "11b-native-popover-robot.png", "09c-native-popover-robot.png"),
        web_candidates=("11-web-popover-robot.png",),
        is_3d_scene=False,
    ),
    PairDefinition(
        view_id="12-popover-graphics",
        title="12 · Top-Right Graphics Popover",
        group="popovers",
        native_candidates=("12-native-popover-graphics.png", "09b-native-popover-graphics.png"),
        web_candidates=("12-web-popover-graphics.png",),
        is_3d_scene=False,
    ),
    PairDefinition(
        view_id="13-console-props",
        title="13 · Referee Console · Props Tab",
        group="hud",
        native_candidates=("13-native-console-props.png",),
        web_candidates=("13-web-console-props.png",),
        is_3d_scene=True,
    ),
    PairDefinition(
        view_id="14-supply-ammo",
        title="14 · O-Key 17mm Supply Modal",
        group="hud",
        native_candidates=("14-native-supply-ammo.png",),
        web_candidates=("14-web-supply-ammo.png",),
        is_3d_scene=False,
    ),
    PairDefinition(
        view_id="15-settlement",
        title="15 · Match Settlement Overlay",
        group="hud",
        native_candidates=("15-native-settlement-stage2.png", "09-native-settlement.png"),
        web_candidates=("15-web-settlement.png",),
        is_3d_scene=False,
    ),
    PairDefinition(
        view_id="16-oscilloscope",
        title="16 · Multi-Channel Oscilloscope (F9)",
        group="tools",
        native_candidates=("16-native-oscilloscope.png", "04b-native-arena-7v7-robot3.png"),
        web_candidates=("16-web-oscilloscope.png", "06-vt13-oscilloscope.png"),
        is_3d_scene=False,
        baseline_only_note="7V7 HUD baseline",
    ),
    PairDefinition(
        view_id="17-vt13",
        title="17 · VT13 Remote Overlay (F10)",
        group="tools",
        native_candidates=("17-native-vt13.png", "04b-native-arena-7v7-robot3.png"),
        web_candidates=("17-web-vt13.png",),
        is_3d_scene=False,
        baseline_only_note="7V7 HUD baseline",
    ),
    PairDefinition(
        view_id="18-refresh-restored",
        title="18 · Browser Refresh State Restoration",
        group="tools",
        native_candidates=("04b-native-arena-7v7-robot3.png", "04-native-arena-7v7-tpv.png"),
        web_candidates=("18-web-refresh-restored.png",),
        is_3d_scene=True,
        baseline_only_note="Post-reload Arena target",
    ),
)

GROUP_TITLES: Dict[str, str] = {
    "arena3d": "3D Arena, Cameras & Lighting Parity",
    "menus": "Menus, Room Setup & Lobby Parity",
    "settings": "Pause Rail & Settings Tabs Parity",
    "popovers": "Player Settings & Quick Popovers Parity",
    "hud": "Referee Console, Supply Modal & Settlement Parity",
    "tools": "Debug Tools & Refresh Restoration",
    "extra": "Additional Captured Views",
}

# Tactical dark slate palette matching SimMaster UI
BG_DARK = (10, 15, 24)
BG_HEADER = (14, 22, 36)
BG_SUBHEADER = (18, 28, 44)
BG_PLACEHOLDER = (15, 21, 33)
BORDER_SUBTLE = (42, 61, 86)
DIVIDER_ACCENT = (56, 189, 248)
TEXT_PRIMARY = (238, 244, 252)
TEXT_MUTED = (148, 163, 184)
ACCENT_NATIVE = (56, 189, 248)   # sky-400
ACCENT_WEB = (52, 211, 153)      # emerald-400
ACCENT_WARN = (251, 191, 36)     # amber-400
ACCENT_FAIL = (248, 113, 113)    # red-400


def load_font(size: int, bold: bool = False, mono: bool = False) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    candidates: List[str] = []
    if mono:
        candidates.extend([
            "C:/Windows/Fonts/consolab.ttf" if bold else "C:/Windows/Fonts/consola.ttf",
            "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf" if bold else "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
        ])
    else:
        candidates.extend([
            "C:/Windows/Fonts/segoeuib.ttf" if bold else "C:/Windows/Fonts/segoeui.ttf",
            "C:/Windows/Fonts/msyhbd.ttc" if bold else "C:/Windows/Fonts/msyh.ttc",
            "C:/Windows/Fonts/arialbd.ttf" if bold else "C:/Windows/Fonts/arial.ttf",
            "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf" if bold else "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        ])

    for path_str in candidates:
        p = Path(path_str)
        if p.exists():
            try:
                return ImageFont.truetype(str(p), size=size)
            except OSError:
                continue

    try:
        return ImageFont.load_default(size=size)
    except TypeError:
        return ImageFont.load_default()


def fit_panel(img: Image.Image, target_w: int, target_h: int) -> Image.Image:
    rgb = img.convert("RGB")
    if rgb.size == (target_w, target_h):
        return rgb
    contained = ImageOps.contain(rgb, (target_w, target_h), method=RESAMPLE_LANCZOS)
    canvas = Image.new("RGB", (target_w, target_h), (7, 11, 18))
    ox = (target_w - contained.width) // 2
    oy = (target_h - contained.height) // 2
    canvas.paste(contained, (ox, oy))
    return canvas


def make_placeholder(target_w: int, target_h: int, heading: str, subtitle: str) -> Image.Image:
    canvas = Image.new("RGB", (target_w, target_h), BG_PLACEHOLDER)
    draw = ImageDraw.Draw(canvas)
    # Subtle diagonal guide border
    draw.rectangle([16, 16, target_w - 17, target_h - 17], outline=BORDER_SUBTLE, width=2)
    f_head = load_font(28, bold=True)
    f_sub = load_font(18, bold=False)

    hb = draw.textbbox((0, 0), heading, font=f_head)
    sb = draw.textbbox((0, 0), subtitle, font=f_sub)
    hw, hh = hb[2] - hb[0], hb[3] - hb[1]
    sw, sh = sb[2] - sb[0], sb[3] - sb[1]

    cy = target_h // 2
    draw.text(((target_w - hw) // 2, cy - hh - 8), heading, fill=TEXT_PRIMARY, font=f_head)
    draw.text(((target_w - sw) // 2, cy + 10), subtitle, fill=TEXT_MUTED, font=f_sub)
    return canvas


def rgb_luma(rgb: Tuple[float, float, float]) -> float:
    return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]


def analyze_image(img_rgb: Image.Image) -> Dict[str, Any]:
    stat = ImageStat.Stat(img_rgb)
    mean_rgb = [round(float(v), 2) for v in stat.mean[:3]]
    std_rgb = [round(float(v), 2) for v in stat.stddev[:3]]
    luma_mean = round(rgb_luma((stat.mean[0], stat.mean[1], stat.mean[2])), 2)
    luma_std = round(rgb_luma((stat.stddev[0], stat.stddev[1], stat.stddev[2])), 2)

    w, h = img_rgb.size
    # Top 18% band (sky / studio ceiling / top bar area)
    top_crop = img_rgb.crop((0, 0, w, max(1, int(h * 0.18))))
    top_stat = ImageStat.Stat(top_crop)
    top_luma = round(rgb_luma((top_stat.mean[0], top_stat.mean[1], top_stat.mean[2])), 2)

    # Center 60%x60% canvas check (avoids HUD chrome on edges)
    cx0, cy0 = int(w * 0.20), int(h * 0.20)
    cx1, cy1 = max(cx0 + 1, int(w * 0.80)), max(cy0 + 1, int(h * 0.80))
    center_crop = img_rgb.crop((cx0, cy0, cx1, cy1))
    center_stat = ImageStat.Stat(center_crop)
    center_luma = round(rgb_luma((center_stat.mean[0], center_stat.mean[1], center_stat.mean[2])), 2)
    center_std = round(rgb_luma((center_stat.stddev[0], center_stat.stddev[1], center_stat.stddev[2])), 2)

    # Non-blank check: reject solid black, solid white, or flat single-color crash frames
    non_blank = (luma_std > 5.0 and center_std > 3.0 and 2.0 < luma_mean < 252.0)

    return {
        "mean_rgb": mean_rgb,
        "std_rgb": std_rgb,
        "luma_mean": luma_mean,
        "luma_std": luma_std,
        "top_band_luma": top_luma,
        "center_luma": center_luma,
        "center_std": center_std,
        "non_blank_pass": non_blank,
    }


def compute_pair_metrics(
    native_img: Optional[Image.Image],
    web_img: Image.Image,
    native_orig_size: Optional[Tuple[int, int]],
    web_orig_size: Tuple[int, int],
    is_3d_scene: bool,
    view_id: str,
) -> Dict[str, Any]:
    web_stats = analyze_image(web_img)
    warnings: List[str] = []

    if not web_stats["non_blank_pass"]:
        warnings.append(
            f"Web frame appears blank or near-uniform (luma={web_stats['luma_mean']}, std={web_stats['luma_std']}, center_std={web_stats['center_std']})"
        )

    metrics: Dict[str, Any] = {
        "web_size": list(web_orig_size),
        "native_size": list(native_orig_size) if native_orig_size else None,
        "resolution_match": (native_orig_size == web_orig_size) if native_orig_size else None,
        "web": web_stats,
        "native": None,
        "mean_rgb_delta": None,
        "mean_rgb_euclidean_delta": None,
        "luma_delta": None,
        "pixel_mad": None,
        "top_band_luma_delta": None,
        "non_blank_pass": web_stats["non_blank_pass"],
        "dark_sky_pass": True,
        "warnings": warnings,
    }

    if native_img is not None:
        nat_stats = analyze_image(native_img)
        metrics["native"] = nat_stats

        # Resize native to web size if needed (both are already fitted to panel size when called)
        nat_cmp = native_img if native_img.size == web_img.size else native_img.resize(web_img.size, RESAMPLE_LANCZOS)
        diff_img = ImageChops.difference(nat_cmp, web_img)
        diff_stat = ImageStat.Stat(diff_img)
        pixel_mad = round(sum(diff_stat.mean[:3]) / 3.0, 2)

        d_rgb = [round(web_stats["mean_rgb"][i] - nat_stats["mean_rgb"][i], 2) for i in range(3)]
        d_euclid = round(math.sqrt(sum(c * c for c in d_rgb)), 2)
        d_luma = round(web_stats["luma_mean"] - nat_stats["luma_mean"], 2)
        d_top = round(web_stats["top_band_luma"] - nat_stats["top_band_luma"], 2)

        metrics["mean_rgb_delta"] = d_rgb
        metrics["mean_rgb_euclidean_delta"] = d_euclid
        metrics["luma_delta"] = d_luma
        metrics["pixel_mad"] = pixel_mad
        metrics["top_band_luma_delta"] = d_top

        if native_orig_size and native_orig_size != web_orig_size:
            warnings.append(f"Resolution mismatch: native={native_orig_size} vs web={web_orig_size}")

        # Dark studio / sky luminance sanity check for 3D scenes (skip low-exposure aimbot preview)
        if is_3d_scene and "aimbot" not in view_id:
            if abs(d_top) > 55.0 or web_stats["top_band_luma"] > 180.0:
                metrics["dark_sky_pass"] = False
                warnings.append(
                    f"Top/sky band luminance anomaly: web={web_stats['top_band_luma']} vs native={nat_stats['top_band_luma']} (delta={d_top:+.1f})"
                )

    return metrics


def render_side_by_side_pair(
    title: str,
    view_id: str,
    native_panel: Image.Image,
    web_panel: Image.Image,
    native_label: str,
    web_label: str,
    metrics: Dict[str, Any],
    panel_w: int,
    panel_h: int,
) -> Image.Image:
    divider_w = 6
    top_h = 44
    sub_h = 28
    total_w = panel_w * 2 + divider_w
    total_h = top_h + sub_h + panel_h

    out = Image.new("RGB", (total_w, total_h), BG_DARK)
    draw = ImageDraw.Draw(out)

    # Top title bar
    draw.rectangle([0, 0, total_w, top_h], fill=BG_HEADER)
    draw.line([(0, top_h - 1), (total_w, top_h - 1)], fill=BORDER_SUBTLE, width=1)

    # Sub-header bar
    draw.rectangle([0, top_h, total_w, top_h + sub_h], fill=BG_SUBHEADER)
    draw.line([(0, top_h + sub_h - 1), (total_w, top_h + sub_h - 1)], fill=BORDER_SUBTLE, width=1)

    f_title = load_font(20, bold=True)
    f_sub = load_font(14, bold=True)
    f_metric = load_font(14, bold=False, mono=True)

    # Left title
    draw.text((16, 10), f"{title}", fill=TEXT_PRIMARY, font=f_title)

    # Right metric summary pill
    non_blank_ok = metrics.get("non_blank_pass", True)
    sky_ok = metrics.get("dark_sky_pass", True)
    luma_delta = metrics.get("luma_delta")
    pixel_mad = metrics.get("pixel_mad")
    top_delta = metrics.get("top_band_luma_delta")

    parts = []
    if luma_delta is not None:
        parts.append(f"dLuma:{luma_delta:+.1f}")
    if pixel_mad is not None:
        parts.append(f"MAD:{pixel_mad:.1f}")
    if top_delta is not None:
        parts.append(f"Sky:{top_delta:+.1f}")
    parts.append(f"Canvas:{'OK' if non_blank_ok else 'BLANK'}")
    if not sky_ok:
        parts.append("SKY_WARN")
    metric_text = "  |  ".join(parts)

    status_color = ACCENT_WEB
    if not non_blank_ok:
        status_color = ACCENT_FAIL
    elif not sky_ok or (luma_delta is not None and abs(luma_delta) > 35.0):
        status_color = ACCENT_WARN

    mb = draw.textbbox((0, 0), metric_text, font=f_metric)
    mw = mb[2] - mb[0]
    mx = total_w - mw - 18
    # Status indicator dot
    draw.ellipse([mx - 16, 17, mx - 6, 27], fill=status_color)
    draw.text((mx, 14), metric_text, fill=TEXT_PRIMARY if non_blank_ok else ACCENT_FAIL, font=f_metric)

    # Left subheader (Native)
    draw.rectangle([12, top_h + 6, 18, top_h + sub_h - 6], fill=ACCENT_NATIVE)
    draw.text((26, top_h + 5), f"NATIVE SimMaster.exe  ·  {native_label}", fill=TEXT_PRIMARY, font=f_sub)

    # Right subheader (Web)
    rx = panel_w + divider_w
    draw.rectangle([rx + 12, top_h + 6, rx + 18, top_h + sub_h - 6], fill=ACCENT_WEB)
    draw.text((rx + 26, top_h + 5), f"SIMMASTER-WEB  ·  {web_label}", fill=TEXT_PRIMARY, font=f_sub)

    # Paste left & right panels
    out.paste(native_panel, (0, top_h + sub_h))
    out.paste(web_panel, (rx, top_h + sub_h))

    # Crisp central vertical divider
    draw.rectangle([panel_w, top_h, panel_w + divider_w - 1, total_h], fill=(18, 28, 44))
    draw.line([(panel_w + divider_w // 2, top_h), (panel_w + divider_w // 2, total_h)], fill=DIVIDER_ACCENT, width=2)

    return out


def build_contact_sheets(
    pair_entries: Sequence[Tuple[str, str, Image.Image]],
    out_dir: Path,
    tile_w: int = 1140,
    tile_h: int = 360,
) -> List[str]:
    """Builds grouped 2x2 contact sheets (up to 4 paired comparisons per sheet)."""
    if not pair_entries:
        return []

    # Group while preserving insertion order
    groups: Dict[str, List[Tuple[str, Image.Image]]] = {}
    for group_key, view_id, img in pair_entries:
        groups.setdefault(group_key, []).append((view_id, img))

    sheet_files: List[str] = []
    sheet_idx = 1
    gutter = 16
    header_h = 46

    f_sheet_title = load_font(20, bold=True)
    f_sheet_sub = load_font(13, bold=False, mono=True)

    for group_key, items in groups.items():
        group_title = GROUP_TITLES.get(group_key, group_key.title())
        # Chunk into pages of 4 (2x2 grid)
        for page_start in range(0, len(items), 4):
            chunk = items[page_start : page_start + 4]
            cols = 2
            rows = 1 if len(chunk) <= 2 else 2
            sheet_w = cols * tile_w + (cols + 1) * gutter
            sheet_h = header_h + rows * tile_h + (rows + 1) * gutter

            sheet = Image.new("RGB", (sheet_w, sheet_h), BG_DARK)
            draw = ImageDraw.Draw(sheet)
            draw.rectangle([0, 0, sheet_w, header_h], fill=BG_HEADER)
            draw.line([(0, header_h - 1), (sheet_w, header_h - 1)], fill=BORDER_SUBTLE, width=1)

            page_num = page_start // 4 + 1
            total_pages = (len(items) + 3) // 4
            page_suffix = f" ({page_num}/{total_pages})" if total_pages > 1 else ""
            draw.text(
                (gutter, 11),
                f"SimMaster Native vs Web Parity  ·  {group_title}{page_suffix}",
                fill=TEXT_PRIMARY,
                font=f_sheet_title,
            )

            legend = "LEFT: Native SimMaster.exe   |   RIGHT: SimMaster-Web"
            lb = draw.textbbox((0, 0), legend, font=f_sheet_sub)
            draw.text((sheet_w - (lb[2] - lb[0]) - gutter, 15), legend, fill=TEXT_MUTED, font=f_sheet_sub)

            for i, (_vid, pair_img) in enumerate(chunk):
                r = i // cols
                c = i % cols
                tx = gutter + c * (tile_w + gutter)
                ty = header_h + gutter + r * (tile_h + gutter)
                thumb = ImageOps.contain(pair_img, (tile_w, tile_h), method=RESAMPLE_LANCZOS)
                ox = tx + (tile_w - thumb.width) // 2
                oy = ty + (tile_h - thumb.height) // 2
                draw.rectangle([tx - 1, ty - 1, tx + tile_w, ty + tile_h], outline=BORDER_SUBTLE, width=1)
                sheet.paste(thumb, (ox, oy))

            safe_group = re.sub(r"[^a-z0-9_-]+", "_", group_key.lower()).strip("_") or "sheet"
            fname = f"sheet_{sheet_idx:02d}_{safe_group}.png"
            sheet.save(out_dir / fname, format="PNG", optimize=True)
            sheet_files.append(fname)
            sheet_idx += 1

    return sheet_files


def pick_first_existing(directory: Path, candidates: Sequence[str]) -> Optional[Path]:
    for name in candidates:
        p = directory / name
        if p.is_file():
            return p
    return None


def discover_extra_web_pngs(web_dir: Path, consumed: set[Path], native_dir: Path) -> List[Tuple[str, str, Optional[Path], Path]]:
    extras: List[Tuple[str, str, Optional[Path], Path]] = []
    if not web_dir.is_dir():
        return extras

    native_files = {p.name: p for p in native_dir.glob("*.png")} if native_dir.is_dir() else {}

    for web_png in sorted(web_dir.glob("*.png")):
        if web_png.resolve() in consumed:
            continue
        stem = web_png.stem
        # Match an unmapped web PNG to a native PNG only if the exact slug matches (replacing -web- -> -native-)
        matched_native: Optional[Path] = None
        if "-web-" in stem:
            exact_native = stem.replace("-web-", "-native-", 1) + ".png"
            if exact_native in native_files:
                matched_native = native_files[exact_native]
        if matched_native is None:
            m = re.match(r"^(\d+[a-z]?)-(?:web-)?(.+)$", stem)
            if m:
                prefix, slug = m.group(1), m.group(2)
                slug_tokens = {tok for tok in re.split(r"[-_]+", slug.lower()) if len(tok) >= 3}
                for nname, npath in sorted(native_files.items()):
                    if not nname.startswith(f"{prefix}-native-"):
                        continue
                    nslug = nname[len(f"{prefix}-native-") : -4].lower()
                    ntokens = {tok for tok in re.split(r"[-_]+", nslug) if len(tok) >= 3}
                    if slug_tokens & ntokens:
                        matched_native = npath
                        break
        clean_id = re.sub(r"[^a-zA-Z0-9_-]+", "-", stem).strip("-")
        title = stem.replace("-", " ").replace("_", " ").title()
        extras.append((clean_id, title, matched_native, web_png))

    return extras


def parse_args(argv: Optional[Sequence[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Stitch side-by-side [Native SimMaster.exe | SimMaster-Web] visual parity PNGs and 2x2 contact sheets."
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
        help="Directory containing captured SimMaster-Web PNGs",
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


def main(argv: Optional[Sequence[str]] = None) -> int:
    args = parse_args(argv)
    native_dir: Path = args.native
    web_dir: Path = args.web
    out_dir: Path = args.out if args.out is not None else (web_dir / "sheets")

    if not web_dir.is_dir():
        print(f"[stitch] ERROR: web screenshot directory not found: {web_dir}", file=sys.stderr)
        return 2

    out_dir.mkdir(parents=True, exist_ok=True)

    consumed_web: set[Path] = set()
    rendered_pairs: List[Tuple[str, str, Image.Image]] = []
    pair_records: List[Dict[str, Any]] = []

    def process_pair(
        view_id: str,
        title: str,
        group: str,
        native_path: Optional[Path],
        web_path: Optional[Path],
        is_3d_scene: bool,
        baseline_note: Optional[str] = None,
    ) -> None:
        if web_path is None and native_path is None:
            return

        nat_orig_size: Optional[Tuple[int, int]] = None
        nat_fitted: Optional[Image.Image] = None
        if native_path is not None and native_path.is_file():
            with Image.open(native_path) as raw_nat:
                nat_orig_size = raw_nat.size
                nat_fitted = fit_panel(raw_nat, args.panel_width, args.panel_height)
            nat_label = f"{native_path.name} ({nat_orig_size[0]}x{nat_orig_size[1]})"
            if baseline_note:
                nat_label += f" [{baseline_note}]"
        else:
            nat_panel = make_placeholder(
                args.panel_width,
                args.panel_height,
                "No Dedicated Native Reference",
                f"Expected in {native_dir}",
            )
            nat_label = "N/A (web-only view)"

        if nat_fitted is not None:
            nat_panel = nat_fitted

        if web_path is not None and web_path.is_file():
            consumed_web.add(web_path.resolve())
            with Image.open(web_path) as raw_web:
                web_orig_size = raw_web.size
                web_fitted = fit_panel(raw_web, args.panel_width, args.panel_height)
            web_label = f"{web_path.name} ({web_orig_size[0]}x{web_orig_size[1]})"
            metrics = compute_pair_metrics(
                native_img=nat_fitted,
                web_img=web_fitted,
                native_orig_size=nat_orig_size,
                web_orig_size=web_orig_size,
                is_3d_scene=is_3d_scene,
                view_id=view_id,
            )
        else:
            web_fitted = make_placeholder(
                args.panel_width,
                args.panel_height,
                "Web View Not Captured",
                f"Missing in {web_dir}",
            )
            web_label = "MISSING"
            metrics = {
                "web_size": None,
                "native_size": list(nat_orig_size) if nat_orig_size else None,
                "resolution_match": False,
                "non_blank_pass": False,
                "dark_sky_pass": True,
                "warnings": ["Web screenshot missing"],
            }

        pair_img = render_side_by_side_pair(
            title=title,
            view_id=view_id,
            native_panel=nat_panel,
            web_panel=web_fitted,
            native_label=nat_label,
            web_label=web_label,
            metrics=metrics,
            panel_w=args.panel_width,
            panel_h=args.panel_height,
        )

        pair_fname = f"pair_{view_id}.png"
        pair_img.save(out_dir / pair_fname, format="PNG", optimize=True)
        rendered_pairs.append((group, view_id, pair_img))

        pair_records.append(
            {
                "id": view_id,
                "title": title,
                "group": group,
                "pair_file": pair_fname,
                "native_file": native_path.name if native_path else None,
                "web_file": web_path.name if web_path else None,
                "matched_native": bool(native_path is not None),
                "metrics": metrics,
            }
        )

    # 1. Process canonical definitions
    for defn in PAIR_DEFINITIONS:
        web_path = pick_first_existing(web_dir, defn.web_candidates)
        nat_path = pick_first_existing(native_dir, defn.native_candidates) if native_dir.is_dir() else None
        if web_path is None and not args.include_unmatched_native:
            continue
        process_pair(
            view_id=defn.view_id,
            title=defn.title,
            group=defn.group,
            native_path=nat_path,
            web_path=web_path,
            is_3d_scene=defn.is_3d_scene,
            baseline_note=defn.baseline_only_note,
        )

    # 2. Process any remaining unmapped PNGs in --web
    for view_id, title, nat_path, web_path in discover_extra_web_pngs(web_dir, consumed_web, native_dir):
        process_pair(
            view_id=view_id,
            title=title,
            group="extra",
            native_path=nat_path,
            web_path=web_path,
            is_3d_scene=False,
        )

    # 3. Build grouped 2x2 overview contact sheets
    sheet_files = build_contact_sheets(rendered_pairs, out_dir)

    blank_failures = sum(1 for r in pair_records if not r["metrics"].get("non_blank_pass", True))
    sky_warnings = sum(1 for r in pair_records if not r["metrics"].get("dark_sky_pass", True))
    matched_count = sum(1 for r in pair_records if r["matched_native"])

    summary = {
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "native_dir": str(native_dir.resolve()) if native_dir.exists() else str(native_dir),
        "web_dir": str(web_dir.resolve()),
        "out_dir": str(out_dir.resolve()),
        "panel_size": [args.panel_width, args.panel_height],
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
