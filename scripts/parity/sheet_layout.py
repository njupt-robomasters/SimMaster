"""Draw labeled comparisons and grouped contact sheets for the parity audit."""

from __future__ import annotations

import re
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from PIL import Image, ImageDraw, ImageFont, ImageOps

from .sheet_images import RESAMPLE_LANCZOS

GROUP_TITLES: dict[str, str] = {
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
    candidates: list[str] = []
    if mono:
        candidates.extend([
            "C:/Windows/Fonts/consolab.ttf" if bold else "C:/Windows/Fonts/consola.ttf",
            "/System/Library/Fonts/Menlo.ttc",
            "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf" if bold else "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
        ])
    else:
        candidates.extend([
            "C:/Windows/Fonts/segoeuib.ttf" if bold else "C:/Windows/Fonts/segoeui.ttf",
            "C:/Windows/Fonts/msyhbd.ttc" if bold else "C:/Windows/Fonts/msyh.ttc",
            "C:/Windows/Fonts/arialbd.ttf" if bold else "C:/Windows/Fonts/arial.ttf",
            "/System/Library/Fonts/SFNS.ttf",
            "/System/Library/Fonts/Helvetica.ttc",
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


def make_placeholder(target_w: int, target_h: int, heading: str, subtitle: str) -> Image.Image:
    canvas = Image.new("RGB", (target_w, target_h), BG_PLACEHOLDER)
    draw = ImageDraw.Draw(canvas)
    draw.rectangle([16, 16, target_w - 17, target_h - 17], outline=BORDER_SUBTLE, width=2)
    f_head = load_font(28, bold=True)
    f_sub = load_font(18, bold=False)

    hb = draw.textbbox((0, 0), heading, font=f_head)
    sb = draw.textbbox((0, 0), subtitle, font=f_sub)
    hw, hh = hb[2] - hb[0], hb[3] - hb[1]
    sw = sb[2] - sb[0]

    cy = target_h // 2
    draw.text(((target_w - hw) // 2, cy - hh - 8), heading, fill=TEXT_PRIMARY, font=f_head)
    draw.text(((target_w - sw) // 2, cy + 10), subtitle, fill=TEXT_MUTED, font=f_sub)
    return canvas


def render_side_by_side_pair(
    title: str,
    native_panel: Image.Image,
    web_panel: Image.Image,
    native_label: str,
    web_label: str,
    metrics: dict[str, Any],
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
    draw.text((16, 10), title, fill=TEXT_PRIMARY, font=f_title)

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

    # Left subheader (Native reference)
    draw.rectangle([12, top_h + 6, 18, top_h + sub_h - 6], fill=ACCENT_NATIVE)
    draw.text((26, top_h + 5), f"NATIVE REF  ·  {native_label}", fill=TEXT_PRIMARY, font=f_sub)

    # Right subheader (Web)
    rx = panel_w + divider_w
    draw.rectangle([rx + 12, top_h + 6, rx + 18, top_h + sub_h - 6], fill=ACCENT_WEB)
    draw.text((rx + 26, top_h + 5), f"SIMMASTER  ·  {web_label}", fill=TEXT_PRIMARY, font=f_sub)

    # Paste left & right panels
    out.paste(native_panel, (0, top_h + sub_h))
    out.paste(web_panel, (rx, top_h + sub_h))

    # Crisp central vertical divider
    draw.rectangle([panel_w, top_h, panel_w + divider_w - 1, total_h], fill=(18, 28, 44))
    draw.line([(panel_w + divider_w // 2, top_h), (panel_w + divider_w // 2, total_h)], fill=DIVIDER_ACCENT, width=2)

    return out


def build_contact_sheets(
    pair_entries: Sequence[tuple[str, Image.Image]],
    out_dir: Path,
    tile_w: int = 1140,
    tile_h: int = 360,
) -> list[str]:
    """Builds grouped 2x2 contact sheets (up to 4 paired comparisons per sheet)."""
    if not pair_entries:
        return []

    # Group while preserving insertion order
    groups: dict[str, list[Image.Image]] = {}
    for group_key, img in pair_entries:
        groups.setdefault(group_key, []).append(img)

    sheet_files: list[str] = []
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

            legend = "LEFT: Native Reference   |   RIGHT: SimMaster"
            lb = draw.textbbox((0, 0), legend, font=f_sheet_sub)
            draw.text((sheet_w - (lb[2] - lb[0]) - gutter, 15), legend, fill=TEXT_MUTED, font=f_sheet_sub)

            for i, pair_img in enumerate(chunk):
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
