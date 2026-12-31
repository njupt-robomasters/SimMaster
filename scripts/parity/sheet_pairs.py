"""Map native and Web screenshots to comparison views without loading image data."""

from __future__ import annotations

import re
from collections.abc import Iterator, Sequence
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class PairDefinition:
    view_id: str
    title: str
    group: str
    native_candidates: tuple[str, ...]
    web_candidates: tuple[str, ...]
    is_3d_scene: bool = False
    baseline_only_note: str | None = None


# Each view uses the first available file on each side, in the order given.
# Secondary Web candidates include older captures from tmp/verify/.
PAIR_DEFINITIONS: tuple[PairDefinition, ...] = (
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


@dataclass(frozen=True)
class ScreenshotPair:
    view_id: str
    title: str
    group: str
    native_path: Path | None
    web_path: Path | None
    is_3d_scene: bool = False
    baseline_only_note: str | None = None


def pick_first_existing(directory: Path, candidates: Sequence[str]) -> Path | None:
    for name in candidates:
        path = directory / name
        if path.is_file():
            return path
    return None


def _slug_tokens(slug: str) -> set[str]:
    return {token for token in re.split(r"[-_]+", slug.lower()) if len(token) >= 3}


def _extra_native(stem: str, native_files: dict[str, Path]) -> Path | None:
    """Prefer the exact slug, then a shared token under the same numbered prefix."""
    if "-web-" in stem:
        exact = native_files.get(stem.replace("-web-", "-native-", 1) + ".png")
        if exact is not None:
            return exact
    match = re.match(r"^(\d+[a-z]?)-(?:web-)?(.+)$", stem)
    if not match:
        return None
    prefix = f"{match.group(1)}-native-"
    tokens = _slug_tokens(match.group(2))
    for name, path in native_files.items():
        if name.startswith(prefix) and tokens & _slug_tokens(name[len(prefix) : -4]):
            return path
    return None


def resolve_pairs(
    native_dir: Path,
    web_dir: Path,
    include_unmatched_native: bool = False,
) -> Iterator[ScreenshotPair]:
    """Emit canonical views in capture order, then extra PNGs in filename order."""
    consumed: set[Path] = set()
    has_native = native_dir.is_dir()
    for view in PAIR_DEFINITIONS:
        web_path = pick_first_existing(web_dir, view.web_candidates)
        if web_path is None and not include_unmatched_native:
            continue
        native_path = pick_first_existing(native_dir, view.native_candidates) if has_native else None
        if web_path is None and native_path is None:
            continue
        if web_path is not None:
            consumed.add(web_path.resolve())
        yield ScreenshotPair(
            view.view_id, view.title, view.group, native_path, web_path,
            view.is_3d_scene, view.baseline_only_note,
        )

    natives = sorted(native_dir.glob("*.png"), key=lambda path: path.name) if has_native else []
    native_files = {p.name: p for p in natives}
    for path in sorted(web_dir.glob("*.png")):
        if path.resolve() in consumed:
            continue
        yield ScreenshotPair(
            view_id=re.sub(r"[^a-zA-Z0-9_-]+", "-", path.stem).strip("-"),
            title=path.stem.replace("-", " ").replace("_", " ").title(),
            group="extra",
            native_path=_extra_native(path.stem, native_files),
            web_path=path,
        )
