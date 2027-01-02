"""Unified CLI orchestrator for the SimMaster 3-Step Offline CAD Pipeline."""

import argparse
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]


def run_step2(scenes, assets_dir: Path, cad_dir: Path = REPO_ROOT / "cad", brand_dir=None):
    from lib.arenas import (
        export_1v1_field, export_3v3_field, export_lab_flat_field, export_7v7_field, build_perimeters,
    )
    from lib.props import SOURCE_7V7_SHA256, export_7v7_props
    from lib.environment import build_textures, build_venues, has_textures

    results = {}
    if not has_textures(assets_dir):
        build_textures(assets_dir, cad_dir / "patched/ambientcg")
    build_venues(assets_dir, brand_dir)
    build_perimeters(assets_dir, scenes)
    if "7v7" in scenes:
        export_7v7_field(scenes["7v7"], assets_dir, SOURCE_7V7_SHA256)
        results["7v7_props"] = export_7v7_props(scenes["7v7"], assets_dir)
    if "3v3" in scenes:
        results["3v3_buckets"] = export_3v3_field(scenes["3v3"], assets_dir)
    if "1v1" in scenes:
        results["1v1_buckets"] = export_1v1_field(scenes["1v1"], assets_dir)
    if "lab_flat" in scenes:
        export_lab_flat_field(assets_dir)
    return results


def main():
    p = argparse.ArgumentParser(description="SimMaster 3-Step Offline CAD Pipeline (Step 1 STEP -> Step 2 GLB -> Step 3 Minimap/MJCF).")
    p.add_argument("--arena", default="all", choices=["7v7", "3v3", "1v1", "lab_flat", "all"])
    p.add_argument("--steps", default="1,2,3", help="Comma-separated steps to run (e.g. 1,2,3 or 2,3)")
    p.add_argument("--step-dir", type=Path, default=REPO_ROOT / "cad/raw")
    p.add_argument("--export-patched-step", action="store_true", help="Write inspection STEP files to cad/patched")
    p.add_argument("--assets-dir", type=Path, default=REPO_ROOT / "assets")
    p.add_argument("--cad-dir", type=Path, default=REPO_ROOT / "cad")
    p.add_argument("--brand-dir", type=Path, help="Directory containing RoboMaster gray_1, gray_2 and gray_4 PNGs")
    p.add_argument("--bake-lettering", type=Path, metavar="FONT", help="Bake event lettering using a bold Chinese font and --brand-dir")
    venue = p.add_mutually_exclusive_group()
    venue.add_argument("--venues", action="store_true", help="Build the competition venue without importing STEP files")
    venue.add_argument("--flags", action="store_true", help="Update both banks of flags only")
    venue.add_argument("--screens", type=Path, metavar="JSON", help="Change screen feeds on an existing stadium.glb")
    p.add_argument("--robot", help="Profile directory under assets/robots")
    p.add_argument("--robot-source", type=Path, help="Directory containing the robot's source model")
    p.add_argument("--include-local", action="store_true", help="Include this robot's local ECU and firmware in a separate export")
    args = p.parse_args()
    if args.bake_lettering:
        if not args.brand_dir:
            p.error("--bake-lettering requires --brand-dir")
        from lib.venue_print import bake_lettering
        bake_lettering(args.brand_dir, args.bake_lettering)
        if not (args.flags or args.screens or args.venues):
            return
    if args.screens:
        from lib.venue_screens import update_screens
        update_screens(args.assets_dir, args.screens, args.brand_dir)
        return
    if args.flags:
        from lib.venue_flags import build_flags
        from lib.venue_layout import VENUE_ID
        from lib.venue_print import load_marks
        build_flags(args.assets_dir / 'environments' / VENUE_ID, load_marks(args.brand_dir))
        return
    if args.venues:
        from lib.environment import build_venues
        build_venues(args.assets_dir, args.brand_dir)
        return
    if args.robot or args.robot_source or args.include_local:
        if not (args.robot and args.robot_source):
            p.error("--robot and --robot-source must be specified together")
        from lib.robots import build_robot
        build_robot(args.robot_source, args.robot, args.assets_dir / "robots", include_local=args.include_local)
        return

    try:
        steps = {int(s.strip()) for s in args.steps.split(",") if s.strip()}
    except ValueError:
        p.error("--steps must be a comma-separated subset of 1,2,3")
    arenas = ["7v7", "3v3", "1v1", "lab_flat"] if args.arena == "all" else [args.arena]
    if not steps or not steps <= {1, 2, 3}:
        p.error("--steps must be a comma-separated subset of 1,2,3")
    work = args.cad_dir / "patched" if args.export_patched_step else None
    step2_res = {}
    if 1 in steps or 2 in steps:
        from lib.step_import import import_arena
        scenes = {key: import_arena(key, args.step_dir, work) if key != "lab_flat" else None for key in arenas}
        if 2 in steps:
            step2_res = run_step2(scenes, args.assets_dir, args.cad_dir, args.brand_dir)
        del scenes
    if 3 in steps:
        from lib.derived import run_step3
        run_step3(arenas, args.assets_dir, step2_results=step2_res)


if __name__ == "__main__":
    main()
