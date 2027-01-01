"""Fit screenshot panels and compare their RGB, luminance and canvas statistics."""

from __future__ import annotations

import math
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from PIL import Image, ImageChops, ImageOps, ImageStat

RESAMPLE_LANCZOS = getattr(Image, "Resampling", Image).LANCZOS


@dataclass(frozen=True)
class Panel:
    image: Image.Image
    original_size: tuple[int, int]
    label: str


def load_panel(path: Path | None, panel_size: tuple[int, int]) -> Panel | None:
    if path is None or not path.is_file():
        return None
    with Image.open(path) as source:
        label = f"{path.name} ({source.width}x{source.height})"
        return Panel(fit_panel(source, *panel_size), source.size, label)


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


def rgb_luma(rgb: tuple[float, float, float]) -> float:
    return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]


def analyze_image(img_rgb: Image.Image) -> dict[str, Any]:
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
    native: Panel | None,
    web: Panel | None,
    is_3d_scene: bool,
    view_id: str,
) -> dict[str, Any]:
    native_size = list(native.original_size) if native else None
    if web is None:
        return {
            "web_size": None,
            "native_size": native_size,
            "resolution_match": False,
            "non_blank_pass": False,
            "dark_sky_pass": True,
            "warnings": ["Web screenshot missing"],
        }

    web_stats = analyze_image(web.image)
    warnings: list[str] = []

    if not web_stats["non_blank_pass"]:
        warnings.append(
            f"Web frame appears blank or near-uniform (luma={web_stats['luma_mean']}, std={web_stats['luma_std']}, center_std={web_stats['center_std']})"
        )

    metrics: dict[str, Any] = {
        "web_size": list(web.original_size),
        "native_size": native_size,
        "resolution_match": (native.original_size == web.original_size) if native else None,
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

    if native is not None:
        nat_stats = analyze_image(native.image)
        metrics["native"] = nat_stats

        # Compare fitted pixels, but report the original capture sizes.
        diff_img = ImageChops.difference(native.image, web.image)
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

        if native.original_size != web.original_size:
            warnings.append(f"Resolution mismatch: native={native.original_size} vs web={web.original_size}")

        # Dark studio / sky luminance sanity check for 3D scenes (skip low-exposure aimbot preview)
        if is_3d_scene and "aimbot" not in view_id:
            if abs(d_top) > 55.0 or web_stats["top_band_luma"] > 180.0:
                metrics["dark_sky_pass"] = False
                warnings.append(
                    f"Top/sky band luminance anomaly: web={web_stats['top_band_luma']} vs native={nat_stats['top_band_luma']} (delta={d_top:+.1f})"
                )

    return metrics
