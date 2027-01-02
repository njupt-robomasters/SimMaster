"""2027 dot-matrix masks and screen frames extracted from the official V1.1.0 STEP."""

import json
from pathlib import Path

import numpy as np
import trimesh
from PIL import Image
from OCP.BRepBuilderAPI import BRepBuilderAPI_Transform
from OCP.gp import gp_Trsf
from scipy.spatial.transform import Rotation

from .gltf_mesh import write_simple_glb
from .occt_gltf import REPO_ROOT


SPEC = json.loads((REPO_ROOT / "scripts/assets/armor-2027.json").read_text(encoding="utf-8"))
MODULE = SPEC["moduleMm"]
ROLES = SPEC["roles"]
MOUNTS = json.loads((REPO_ROOT / "web/src/sim/combat/armorMounts.json").read_text(encoding="utf-8"))
BODY = (0.018, 0.021, 0.026)
BLACK_PC = (0.003, 0.0035, 0.004)
UPRIGHT_MM = np.array([[1, 0, 0], [0, 0, -1], [0, 1, 0]], dtype=np.float64)
# Rigid glTF Y-up transform from legacy center-origin (Red +X) to Red bottom-left ([0,28] x [-15,0]).
T_GL_7V7 = np.array(
    [[-1.0, 0.0, 0.0, 14.0], [0.0, 1.0, 0.0, 0.0], [0.0, 0.0, -1.0, -7.5], [0.0, 0.0, 0.0, 1.0]],
    dtype=np.float64,
)


def led_centers(symbol):
    """The four corners each have one additional LED half a pitch along the diagonal."""
    matrix, border = SPEC["matrix"], SPEC["border"]
    width, height = border["horizontalCount"], border["verticalCount"]
    dx, dy = (width + 1) / 2, (height + 1) / 2
    for sign in (-1, 1):
        for x in range(width):
            yield x + 1 - dx, sign * dy
        for y in range(height):
            yield sign * dx, y + 1 - dy
        if border["cornerMidpoints"]:
            for other in (-1, 1):
                yield sign * (dx - .5), other * (dy - .5)
    for y, row in enumerate(matrix["patterns"][symbol]):
        for x, dot in enumerate(row):
            if dot == "#":
                yield x - (matrix["columns"] - 1) / 2, y - (matrix["rows"] - 1) / 2


def write_mask(path: Path):
    """Sample a linear, achromatic radiance mask at physical (non-square) texel centers."""
    atlas = SPEC["atlas"]
    size, columns = atlas["tilePixels"], atlas["columns"]
    image = np.zeros((size * atlas["rows"], size * columns), np.uint8)
    unit = (np.arange(size) + .5) / size - .5
    sx, sy = unit * MODULE["screenWidth"], unit * MODULE["screenHeight"]
    pitch = SPEC["matrix"]["pitchMm"]
    for tile, symbol in enumerate(atlas["order"]):
        row, col = divmod(tile, columns)
        mask = image[row * size:(row + 1) * size, col * size:(col + 1) * size]
        for x, y in led_centers(symbol):
            u, v = sx - x * pitch, sy - y * pitch
            ix = np.flatnonzero(abs(u) < pitch / 2)
            iy = np.flatnonzero(abs(v) < pitch / 2)
            radius = np.hypot(u[ix], v[iy, None])
            # A 3.7 mm diffuser with a slightly brighter central lens. Leave
            # the optical bloom to the main camera rather than baking halos.
            edge = np.clip((2.25 - radius) / .80, 0, 1)
            intensity = (.68 + .32 * np.exp(-radius**2 / .95)) * edge**2 * (3 - 2 * edge)
            region = np.ix_(iy, ix)
            mask[region] = np.maximum(mask[region], np.rint(255 * intensity).astype(np.uint8))
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(image).convert("RGB").save(path, optimize=True)


def placed(shape, rotation, offset):
    trsf = gp_Trsf()
    trsf.SetValues(*np.column_stack([rotation, offset]).flatten())
    return BRepBuilderAPI_Transform(shape, trsf, False).Shape()


def plate_frame(mount):
    normal = np.array(mount["normal"])
    normal /= np.linalg.norm(normal)
    right = np.cross([0, 0, 1], normal)
    right /= np.linalg.norm(right)
    return np.column_stack((right, np.cross(normal, right), normal)), np.array(mount["center"]) * 1000


def screen_uv(points_mm, mount):
    """Validate the STEP bezel aperture in the combat frame, then use the measured extents."""
    axes, center = plate_frame(mount)
    panel = (points_mm - center) @ axes
    size = np.ptp(panel, axis=0)
    if not np.allclose(size, [MODULE["screenWidth"], MODULE["screenHeight"], 0], atol=.02):
        raise ValueError(f"Unexpected V1.1.0 screen dimensions: {size}")
    if np.max(abs((panel.min(0) + panel.max(0)) * .5)) > .02:
        raise ValueError(f"Combat target is not centered on the STEP screen: {center}")
    uv = .5 + panel[:, :2] / (size[:2] * [1, -1])
    return np.clip(uv, 0, 1)


def add_screen(geometry, face, transform, name, slot, team=0, joint=None):
    """Only the optical face emits. Each plane has its own material and RT light origin."""
    outpost = name == "outpost"
    tag = "outpost" if outpost else ("red", "blue")[team]
    mounts = MOUNTS[name] if outpost else MOUNTS[name][tag]
    pos = face.points @ transform[:3, :3].T + transform[:3, 3]
    norms = face.normals @ transform[:3, :3].T
    pos_for_uv = pos if outpost else (pos @ T_GL_7V7[:3, :3].T + T_GL_7V7[:3, 3])
    uv = screen_uv(pos_for_uv @ UPRIGHT_MM.T * 1000, mounts[slot])
    if outpost:
        pos -= joint
    finish = geometry.material(f"Armor screen {tag} {slot}", "robot", BLACK_PC, .88, 0, 6)
    node = "rotor_armor" if outpost else "joint_0"
    key = (*finish, node, ROLES[name], team, slot, 0)
    vertices = np.column_stack((pos, norms, uv)).astype("<f4")
    geometry.parts[key].append((vertices, face.indices.ravel().astype("<u4")))
    geometry.triangle_counts["official STEP"]["input"] += len(face.indices)
    geometry.triangle_counts["official STEP"]["output"] += len(face.indices)


def mounting_heads(points, normals, indices):
    """Expose the two M4 screw heads and washers above the vehicle's original brackets."""
    # In the nominal 15° vehicle installation these screws are vertical. The
    # bracket holes are 95 mm apart, 29 mm behind the optical centreline.
    upright = Rotation.from_euler("x", 15, degrees=True).as_matrix()
    top = MODULE["projectedHeight"] + (points @ upright)[:, 1].min() * 1000
    profile = [(0, -13), (2, -13), (2, -6.2), (4.8, -6.2), (4.8, -4.5),
               (4.6, -4.3), (4.1, -4.3), (4.1, -.35), (3.75, 0),
               (1.75, 0), (1.75, -1.1), (0, -1.1)]
    screw = trimesh.creation.revolve(profile, sections=32)
    # Flat shoulders and caps retain separate normals from the turned barrel.
    vertices = screw.triangles.reshape(-1, 3)[:, [0, 2, 1]] * [1, 1, -1]
    face_normals = screw.face_normals[:, [0, 2, 1]] * [1, 1, -1]
    for x in (-47.5, 47.5):
        start = len(points)
        points = np.vstack([points, (vertices + [x, top, -29]) @ upright.T * .001])
        normals = np.vstack([normals, np.repeat(face_normals @ upright.T, 3, axis=0)])
        indices = np.vstack([indices, np.arange(start, len(points)).reshape(-1, 3)])
    return points, normals, indices


def export_shared_module(assets_dir, faces, screen, transform):
    """Use the same complete module as the base. Robots retain their own brackets."""
    mount = MOUNTS["base"]["red"][0]
    axes, center = plate_frame(mount)
    # The base mounts the pair of threaded bosses downwards. On a vehicle
    # these engage the upper support screws (production manual, fig 3-16).
    axes[:, :2] *= -1
    to_local = transform[:3, :3].T @ UPRIGHT_MM.T @ axes
    offset = (transform[:3, 3] @ UPRIGHT_MM.T - center * .001) @ axes
    meshes = []
    for index, source in enumerate(([f for f in faces if f is not screen], [screen])):
        points = np.concatenate([f.points for f in source]) @ to_local + offset
        normals = np.concatenate([f.normals for f in source]) @ to_local
        offsets = np.cumsum([0] + [len(f.points) for f in source[:-1]])
        indices = np.concatenate([f.indices + start for f, start in zip(source, offsets, strict=True)])
        if index:
            uv = .5 + points[:, :2] / (np.ptp(points[:, :2], axis=0) * [1, -1])
        else:
            points, normals, indices = mounting_heads(points, normals, indices)
            uv = np.zeros((len(points), 2))
        meshes.append((index, points, normals, np.clip(uv, 0, 1), indices.ravel()))
    textures = assets_dir / "robots/shared"
    write_mask(textures / "armor-matrix.png")
    data = [
        dict(name="armor_body", baseColor=[*BODY, 1], roughness=.55, metallic=.6, extras=dict(lightRole=0)),
        dict(name="armor_screen", baseColor=[*BLACK_PC, 1], roughness=.88, metallic=0, extras=dict(lightRole=ROLES["robot"])),
    ]
    write_simple_glb(textures / "armor-module.glb", data, meshes, "armor_module", "SimMaster OCCT 2027 V1.1.0")
