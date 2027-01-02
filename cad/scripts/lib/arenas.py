"""Mesh the competition fields, the flat lab and their perimeters."""

from collections import defaultdict
from pathlib import Path

import numpy as np
from PIL import Image
import trimesh

from .gltf_mesh import make_flat_shaded_tris, write_simple_glb
from .occt_gltf import DEFAULT_ASSETS_DIR, SHARED_TEXTURES, Geometry, field_material


def frame_mesh(arena, points, steel):
    panes = np.split(points, len(points) // 6)
    for pane in panes:
        p = np.unique(pane.round(6), axis=0)
        if len(p) != 4:
            raise ValueError('Expected a rectangular fan opening')
        bottom, top = np.split(p[p[:, 1].argsort()], 2)
        up = top.mean(0) - bottom.mean(0)
        up /= np.linalg.norm(up)
        side = bottom[1] - bottom[0]
        side /= np.linalg.norm(side)
        front = np.cross(side, up)
        axes = np.column_stack((side, up, front))
        local = p @ axes
        center = axes @ ((local.max(0) + local.min(0)) / 2)
        width, height, depth = np.ptp(local, axis=0)
        def bar(size, offset, material):
            box = trimesh.creation.box(extents=size)
            vertices = box.triangles.reshape(-1, 3) @ axes.T + center + axes @ offset
            normals = np.repeat(box.face_normals @ axes.T, 3, axis=0)
            arena.triangle_counts["grille"]["input"] += len(box.faces)
            arena.triangles(vertices, normals, np.arange(len(vertices)).reshape(-1, 3),
                            material, category="grille")
        rows, columns = round(height/.020), round(width/.062)
        for index in range(rows+1):
            bar([width,.004,.003], [0,(index/rows-.5)*(height-.004),0],steel)
        for index in range(columns+1):
            bar([.005,height,.003], [(index/columns-.5)*(width-.005),0,.003],steel)
        arena.intakes.append(dict(center=center.round(4).tolist(), rows=rows, uprights=columns))


def complete_fortress_markers(arena, vertices, normals, faces, material, center_x):
    # V1.1.0 has five chevrons. The one at the inner vertex straddles the
    # PVC ridge. Mirror both halves onto the empty corner beside the base.
    inner = np.abs(vertices[faces, 0]).max(axis=1) < abs(center_x) - 1.1
    if not inner.any():
        raise ValueError("Missing fortress ridge marker")
    points = vertices.copy()
    points[:, 0] = 2 * center_x - points[:, 0]
    arena.triangles(points, normals * [-1, 1, 1], faces[inner, ::-1], material, category="fortress print")


def export_7v7_field(scene, assets_dir, digest):
    """Use the same dual-tolerance STEP mesh as the five articulated devices."""
    arena = Geometry()

    def walk(idx, assembly):
        node = scene.nodes[idx]
        world, name = node.world, node.name
        if name in {"前哨站_261201", "基地_261201", "能量机关", "KJHX_ASM", "飞镖发射井"}:
            return
        if node.faces:
            grouped = defaultdict(list)
            for face in node.faces:
                grouped[face.material].append(face)
            court = name == "战场大地面_带丝印"
            deck = name == "中央高地_地面带丝印" or name.startswith("梯形高地带丝印_")
            for material_id, group in grouped.items():
                rgb = scene.color(material_id)
                path = assembly + "/" + name
                points, normals, faces = [], [], []
                offset = 0
                for pr in group:
                    p = pr.points
                    f = pr.indices
                    normals.append(pr.normals)
                    faces.append(f + offset)
                    points.append(p)
                    offset += len(p)
                p, n, f = np.concatenate(points), np.concatenate(normals), np.concatenate(faces)
                counts = arena.triangle_counts["official STEP"]
                counts["input"] += len(f)
                # Keep the main driving surfaces and all light strips exactly as exported.
                original = len(f)
                component = arena.component_counts[assembly + "/" + name]
                component[0] += original
                before = counts["output"]
                p = p @ world[:3, :3].T + world[:3, 3]
                n = n @ np.linalg.inv(world[:3, :3])
                n /= np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-12)
                material = field_material(arena, rgb, court, deck, path, p[:, 0].mean())
                if material[0] == 'Floor markings red' and np.max(p[:, 0]) < 0:
                    material = arena.material('Floor markings blue', 'rubber', (.008, .055, 1.), .88)
                if name == '堡垒_新' and material[0].startswith('Floor markings '):
                    crest = p[p[:, 1] > .14, 0]
                    complete_fortress_markers(arena, p, n, f, material, (crest.min() + crest.max()) / 2)
                if not len(f):
                    continue
                if material[0] == 'Black powder coated grille' and '风机框' in path:
                    frame_mesh(arena, p[f].reshape(-1, 3), material)
                    arena.material_fixes["fan_grille_triangles"] += len(f)
                    counts["filtered"] += len(f)
                    component[1] += counts["output"]-before
                    continue
                scale = 1.4 if court or deck or material[0] == "Road deck" else 1.
                arena.triangles(p, n, f, material, scale, category="official STEP")
                component[1] += counts["output"] - before
        for child in node.children:
            walk(child, assembly + "/" + name)

    walk(0, "")
    arena.transform_to_red_bottom_left(28.0, 15.0)
    arena.save(assets_dir / "arenas/rmuc2027_7v7/field.glb", digest)


def _make_box_tris(cx, cy, cz, hx, hy, hz):
    m = trimesh.creation.box(extents=[2 * hx, 2 * hy, 2 * hz])
    m.apply_translation([cx, cy, cz])
    return m.triangles.astype(np.float32)


def _make_quad_tris(x0, x1, z0, z1, y):
    return np.array(
        [[[x0, y, z0], [x0, y, z1], [x1, y, z1]], [[x0, y, z0], [x1, y, z1], [x1, y, z0]]],
        dtype=np.float32,
    )


def _load_scene_with_transform(scene, transform):
    for node in scene.nodes:
        for face in node.faces:
            mesh = trimesh.Trimesh(face.points, face.indices, process=False)
            mesh.apply_transform(transform @ node.world)
            yield mesh, scene.color(face.material)


def export_3v3_field(scene, assets_dir: Path):
    print("\n[Step 2] Building RMUL 2027 3V3 field.glb from official STEP...", flush=True)
    # Official RMUL 3V3 STEP is Y-down -> 180 deg around X gives center-origin Red +X;
    # compose with 180 deg around Y + (+6, 0, -4) -> Red bottom-left [0, 12] x [-8, 0] (det = +1).
    tf_3v3 = np.array(
        [[-1.0, 0.0, 0.0, 6.0], [0.0, -1.0, 0.0, 0.0], [0.0, 0.0, 1.0, -4.0], [0.0, 0.0, 0.0, 1.0]],
        dtype=np.float64,
    )
    aligned = _load_scene_with_transform(scene, tf_3v3)
    tex = SHARED_TEXTURES
    mats = [
        dict(name="Matte PVC court", baseColor=[0.162, 0.168, 0.182, 1.0], roughness=0.98, metallic=0.0, normalScale=0.04,
             baseTex=tex + "court-color.png", normalTex=tex + "concrete-normal.png", mrTex=tex + "concrete-mr.png"),
        dict(name="Printed platform deck", baseColor=[0.62, 0.66, 0.72, 1.0], roughness=0.98, metallic=0.0, normalScale=0.04,
             baseTex=tex + "deck-color.png", normalTex=tex + "concrete-normal.png", mrTex=tex + "concrete-mr.png"),
        dict(name="Industrial field concrete", baseColor=[0.286, 0.293, 0.304, 1.0], roughness=0.98, metallic=0.0, normalScale=0.18,
             baseTex=tex + "concrete-color.png", normalTex=tex + "concrete-normal.png", mrTex=tex + "concrete-mr.png"),
        dict(name="Perimeter guard wall", baseColor=[0.045, 0.050, 0.060, 1.0], roughness=0.82, metallic=0.18, normalScale=0.09,
             baseTex=tex + "metal-color.png", normalTex=tex + "metal-normal.png", mrTex=tex + "metal-mr.png"),
        dict(name="Central buff deck", baseColor=[0.46, 0.50, 0.56, 1.0], roughness=0.96, metallic=0.0, normalScale=0.05,
             baseTex=tex + "deck-color.png", normalTex=tex + "concrete-normal.png", mrTex=tex + "concrete-mr.png"),
        dict(name="Highland capture pad", baseColor=[0.15, 0.17, 0.20, 1.0], roughness=0.96, metallic=0.0, normalScale=0.04,
             baseTex=tex + "court-color.png", normalTex=tex + "concrete-normal.png", mrTex=tex + "concrete-mr.png"),
        dict(name="Floor markings red", baseColor=[0.95, 0.04, 0.03, 1.0], roughness=0.88, metallic=0.0, normalScale=0.06,
             baseTex=tex + "rubber-color.png", normalTex=tex + "rubber-normal.png", mrTex=tex + "rubber-mr.png"),
        dict(name="Floor markings blue", baseColor=[0.02, 0.18, 0.96, 1.0], roughness=0.88, metallic=0.0, normalScale=0.06,
             baseTex=tex + "rubber-color.png", normalTex=tex + "rubber-normal.png", mrTex=tex + "rubber-mr.png"),
        dict(name="Floor markings green", baseColor=[0.05, 0.78, 0.20, 1.0], roughness=0.88, metallic=0.0, normalScale=0.06,
             baseTex=tex + "rubber-color.png", normalTex=tex + "rubber-normal.png", mrTex=tex + "rubber-mr.png"),
    ]
    buckets = {i: [] for i in range(len(mats))}
    for g, (r, gr, b) in aligned:
        tris = g.triangles.astype(np.float32)
        fn = g.face_normals
        fc = g.triangles_center
        is_red = r > 0.7 and gr < 0.2 and b < 0.2
        is_blue = b > 0.7 and r < 0.2 and gr < 0.2
        is_green = gr > 0.7 and r < 0.2 and b < 0.2
        is_dark = max(r, gr, b) < 0.12
        is_med_grey = 0.25 < r < 0.55 and abs(r - gr) < 0.05 and abs(r - b) < 0.05
        is_slate_blue = 0.25 < r < 0.50 and 0.50 < gr < 0.70 and b > 0.65 and (b - r) > 0.15
        is_ice_blue = r > 0.65 and gr > 0.80 and b > 0.90 and (b - r) > 0.10
        is_white = r > 0.90 and gr > 0.90 and b > 0.90
        for i in range(len(tris)):
            tri = tris[i].copy()
            ny, cy = float(fn[i, 1]), float(fc[i, 1])
            # These markings fill cutouts in the STEP panels. Seat the paint
            # on the same tread plane as its surrounding mat.
            if is_red or is_blue:
                tri[:, 1] = .003
                buckets[6 if is_red else 7].append(tri)
            elif is_green:
                # Retain the original sidewalls and underside of each mat.
                tri[:, 1] = np.minimum(tri[:, 1], .2012 if cy > .12 else .010)
                buckets[8].append(tri)
            elif is_dark:
                buckets[3].append(tri)
            elif is_med_grey:
                buckets[1].append(tri)
            elif is_slate_blue:
                buckets[5 if cy > 0.12 else 4].append(tri)
            elif is_ice_blue:
                buckets[1 if ny > 0.85 else 2].append(tri)
            elif is_white:
                buckets[0 if cy <= 0.05 else 2].append(tri)
            else:
                buckets[2].append(tri)

    for t in _make_box_tris(6.0, -0.1875, -4.0, 6.30, 0.1725, 4.30):
        buckets[3].append(t)

    prims = []
    for mi, tlist in buckets.items():
        if not tlist:
            continue
        res = make_flat_shaded_tris(np.asarray(tlist, dtype=np.float32), uv_scale=1.0 if mi == 2 else 1.4)
        if res is not None:
            prims.append((mi, *res))

    out_dir = assets_dir / "arenas" / "rmul2027_3v3"
    write_simple_glb(out_dir / "field.glb", mats, prims, "RMUL 2027 3V3 Field", "SimMaster OCCT 3-Step Pipeline / RMUL 2027 3V3")
    return buckets


def export_1v1_field(scene, assets_dir: Path):
    print("\n[Step 2] Building RMUL 2027 1V1 field.glb from official STEP...", flush=True)
    # Official RMUL 1V1 STEP is center-origin Y-up -> rotate 180 deg around Y + (+2.5, 0, -2.5) -> [0, 5] x [-5, 0].
    tf_1v1 = np.array(
        [[-1.0, 0.0, 0.0, 2.5], [0.0, 1.0, 0.0, 0.0], [0.0, 0.0, -1.0, -2.5], [0.0, 0.0, 0.0, 1.0]],
        dtype=np.float64,
    )
    aligned = _load_scene_with_transform(scene, tf_1v1)
    tex = SHARED_TEXTURES
    mats = [
        dict(name="Matte PVC court", baseColor=[0.162, 0.168, 0.182, 1.0], roughness=0.98, metallic=0.0, normalScale=0.04,
             baseTex=tex + "court-color.png", normalTex=tex + "concrete-normal.png", mrTex=tex + "concrete-mr.png"),
        dict(name="Printed platform deck", baseColor=[0.62, 0.66, 0.72, 1.0], roughness=0.98, metallic=0.0, normalScale=0.04,
             baseTex=tex + "deck-color.png", normalTex=tex + "concrete-normal.png", mrTex=tex + "concrete-mr.png"),
        dict(name="Industrial field concrete", baseColor=[0.286, 0.293, 0.304, 1.0], roughness=0.98, metallic=0.0, normalScale=0.18,
             baseTex=tex + "concrete-color.png", normalTex=tex + "concrete-normal.png", mrTex=tex + "concrete-mr.png"),
        dict(name="Perimeter guard wall", baseColor=[0.045, 0.050, 0.060, 1.0], roughness=0.82, metallic=0.18, normalScale=0.09,
             baseTex=tex + "metal-color.png", normalTex=tex + "metal-normal.png", mrTex=tex + "metal-mr.png"),
        dict(name="Floor markings red", baseColor=[0.95, 0.04, 0.03, 1.0], roughness=0.88, metallic=0.0, normalScale=0.06,
             baseTex=tex + "rubber-color.png", normalTex=tex + "rubber-normal.png", mrTex=tex + "rubber-mr.png"),
        dict(name="Floor markings blue", baseColor=[0.02, 0.18, 0.96, 1.0], roughness=0.88, metallic=0.0, normalScale=0.06,
             baseTex=tex + "rubber-color.png", normalTex=tex + "rubber-normal.png", mrTex=tex + "rubber-mr.png"),
        dict(name="Floor markings white", baseColor=[0.88, 0.90, 0.94, 1.0], roughness=0.88, metallic=0.0, normalScale=0.06,
             baseTex=tex + "rubber-color.png", normalTex=tex + "rubber-normal.png", mrTex=tex + "rubber-mr.png"),
    ]
    buckets = {i: [] for i in range(len(mats))}
    for g, (r, gr, b) in aligned:
        tris = g.triangles.astype(np.float32)
        fn = g.face_normals
        fc = g.triangles_center
        is_dark = max(r, gr, b) < 0.12
        is_ice = r > 0.65 and gr > 0.80 and b > 0.90 and (b - r) > 0.10
        is_white = r > 0.90 and gr > 0.90 and b > 0.90
        for i in range(len(tris)):
            tri = tris[i].copy()
            ny, cy = float(fn[i, 1]), float(fc[i, 1])
            if is_ice and cy < 0.05:
                buckets[0].append(tri)
            elif is_dark:
                buckets[3].append(tri)
            elif is_white:
                buckets[1 if ny > 0.85 else 2].append(tri)
            else:
                buckets[2].append(tri)

    # Split the 50 mm outline where it crosses the 1 mm raised corner mat.
    # Offset paint by just 0.1 mm above each substrate.
    for bucket, sign in ((4, 1), (5, -1)):
        for x0, x1, z0, z1, height in (
            (1.35, 2.35, 1.35, 1.40, 0), (1.35, 1.40, 1.40, 2.30, 0),
            (1.35, 1.50, 2.30, 2.35, 0), (1.50, 2.35, 2.30, 2.35, .001),
            (2.30, 2.35, 1.40, 1.50, 0), (2.30, 2.35, 1.50, 2.30, .001),
        ):
            xa, xb = sorted((2.5 - sign * x0, 2.5 - sign * x1))
            za, zb = sorted((-2.5 - sign * z0, -2.5 - sign * z1))
            buckets[bucket].extend(_make_quad_tris(xa, xb, za, zb, height + .0001))
    for t in _make_box_tris(2.5, -0.1875, -2.5, 2.80, 0.1725, 2.80):
        buckets[3].append(t)
    for t in _make_quad_tris(2.475, 2.525, -4.95, -0.05, 0.0001):
        buckets[6].append(t)

    prims = []
    for mi, tlist in buckets.items():
        if not tlist:
            continue
        res = make_flat_shaded_tris(np.asarray(tlist, dtype=np.float32), uv_scale=1.0 if mi == 2 else 1.4)
        if res is not None:
            prims.append((mi, *res))

    out_dir = assets_dir / "arenas" / "rmul2027_1v1"
    write_simple_glb(out_dir / "field.glb", mats, prims, "RMUL 2027 1V1 Field", "SimMaster OCCT 3-Step Pipeline / RMUL 2027 1V1")
    return buckets


def export_lab_flat_field(assets_dir: Path):
    print("\n[Step 2] Building Lab Flat calibration grid field.glb...", flush=True)
    out_dir = assets_dir / "arenas" / "lab_flat"
    out_dir.mkdir(parents=True, exist_ok=True)
    S = 1024
    yy, xx = np.mgrid[0:S, 0:S].astype(np.float32)
    u, v = xx / S, yy / S

    def line_profile(coord, period, half_width):
        p = np.abs(((coord / period) + 0.5) % 1.0 - 0.5) * period
        t = np.clip((p - half_width * 0.45) / (half_width * 0.55), 0.0, 1.0)
        return 1.0 - (t * t * (3.0 - 2.0 * t))

    maj = np.maximum(line_profile(u, 1.0, 0.011), line_profile(v, 1.0, 0.011))
    mid = np.maximum(line_profile(u, 0.5, 0.0075), line_profile(v, 0.5, 0.0075))
    sub = np.maximum(line_profile(u, 0.25, 0.0045), line_profile(v, 0.25, 0.0045))
    checker = np.abs((np.floor(u * 2.0) % 2) - (np.floor(v * 2.0) % 2)).astype(np.float32)

    rgb = np.zeros((S, S, 3), dtype=np.float32)
    rgb[:, :, 0] = 0.225 + 0.018 * checker
    rgb[:, :, 1] = 0.248 + 0.018 * checker
    rgb[:, :, 2] = 0.282 + 0.020 * checker

    def blend(img, mask, col, alpha):
        a = (mask * alpha)[:, :, None]
        return img * (1.0 - a) + np.array(col, dtype=np.float32)[None, None, :] * a

    rgb = blend(rgb, sub, [0.30, 0.34, 0.39], 0.35)
    rgb = blend(rgb, mid, [0.42, 0.49, 0.58], 0.58)
    rgb = blend(rgb, maj, [0.56, 0.67, 0.78], 0.80)
    Image.fromarray(np.clip(rgb * 255.0, 0, 255).astype(np.uint8), mode="RGB").save(out_dir / "grid-color.png")

    tex = SHARED_TEXTURES
    mats = [
        dict(name="Lab calibration grid", baseColor=[0.78, 0.80, 0.84, 1.0], roughness=0.92, metallic=0.0, normalScale=0.0,
             baseTex="grid-color.png", normalTex=tex + "flat-normal.png", mrTex=tex + "matte-mr.png"),
        dict(name="Perimeter guard wall", baseColor=[0.055, 0.062, 0.074, 1.0], roughness=0.80, metallic=0.16, normalScale=0.08,
             baseTex=tex + "metal-color.png", normalTex=tex + "metal-normal.png", mrTex=tex + "metal-mr.png"),
        dict(name="Floor markings red", baseColor=[0.95, 0.06, 0.04, 1.0], roughness=0.88, metallic=0.0, normalScale=0.0,
             baseTex=tex + "rubber-color.png", normalTex=tex + "flat-normal.png", mrTex=tex + "rubber-mr.png"),
        dict(name="Floor markings blue", baseColor=[0.04, 0.24, 0.96, 1.0], roughness=0.88, metallic=0.0, normalScale=0.0,
             baseTex=tex + "rubber-color.png", normalTex=tex + "flat-normal.png", mrTex=tex + "rubber-mr.png"),
        dict(name="Floor markings white", baseColor=[0.85, 0.90, 0.95, 1.0], roughness=0.88, metallic=0.0, normalScale=0.0,
             baseTex=tex + "rubber-color.png", normalTex=tex + "flat-normal.png", mrTex=tex + "rubber-mr.png"),
    ]
    H = 16.0
    floor_tris = np.vstack([_make_quad_tris(ix * 4.0, (ix + 1) * 4.0, iz * 4.0, (iz + 1) * 4.0, 0.0) for ix in range(-4, 4) for iz in range(-4, 4)])
    curb_h, curb_w = 0.38, 0.30
    curb_tris = np.vstack([
        _make_box_tris(-H - curb_w * 0.5, curb_h * 0.5, 0, curb_w * 0.5, curb_h * 0.5, H + curb_w),
        _make_box_tris(H + curb_w * 0.5, curb_h * 0.5, 0, curb_w * 0.5, curb_h * 0.5, H + curb_w),
        _make_box_tris(0, curb_h * 0.5, -H - curb_w * 0.5, H + curb_w, curb_h * 0.5, curb_w * 0.5),
        _make_box_tris(0, curb_h * 0.5, H + curb_w * 0.5, H + curb_w, curb_h * 0.5, curb_w * 0.5),
        _make_box_tris(0, -0.06, 0, H + curb_w, 0.05, H + curb_w),
    ])
    red_mark = np.vstack([_make_quad_tris(-4.0, -0.15, -0.04, 0.04, 0.002), _make_quad_tris(-2.04, -1.96, -0.35, 0.35, 0.002)])
    blue_mark = np.vstack([_make_quad_tris(0.15, 4.0, -0.04, 0.04, 0.002), _make_quad_tris(1.96, 2.04, -0.35, 0.35, 0.002)])
    white_mark = np.vstack([_make_quad_tris(-0.03, 0.03, -4.0, 4.0, 0.0018), _make_quad_tris(-0.15, 0.15, -0.15, 0.15, 0.0022)])
    prims = [
        (0, *make_flat_shaded_tris(floor_tris, uv_scale=0.5)),
        (1, *make_flat_shaded_tris(curb_tris, uv_scale=1.0)),
        (2, *make_flat_shaded_tris(red_mark, uv_scale=1.0)),
        (3, *make_flat_shaded_tris(blue_mark, uv_scale=1.0)),
        (4, *make_flat_shaded_tris(white_mark, uv_scale=1.0)),
    ]
    write_simple_glb(out_dir / "field.glb", mats, prims, "Lab Flat Calibration Grid", "SimMaster Lab Flat")


COURTS = {
    "7v7": ("rmuc2027_7v7", 28, 15),
    "3v3": ("rmul2027_3v3", 12, 8),
    "1v1": ("rmul2027_1v1", 5, 5),
}
HEIGHT = 2.4


def build_wire_texture(textures):
    textures.mkdir(parents=True, exist_ok=True)
    # One periodic 20 mm cell with a 1 mm wire. Integrate edge pixels before
    # the GPU builds the remaining coverage mips, including the 1 x 1 average.
    size = 128
    phase = np.abs(np.arange(size) + 0.5 - size / 2)
    coverage = np.clip(size * 0.001 / 0.020 / 2 + 0.5 - phase, 0, 1)
    alpha = 1 - (1 - coverage[:, None]) * (1 - coverage[None, :])
    net = np.empty((size, size, 4), dtype=np.uint8)
    net[:, :, :3] = (40, 43, 48)
    net[:, :, 3] = np.rint(alpha * 255)
    Image.fromarray(net).save(textures / "perimeter-net.png")


def build_perimeters(assets_dir=DEFAULT_ASSETS_DIR, arenas=COURTS):
    root = assets_dir / "arenas"
    build_wire_texture(assets_dir / "arenas/shared")
    for key, (folder, width, depth) in COURTS.items():
        if key not in arenas:
            continue
        frame = Geometry()
        steel = frame.material("Perimeter rails", "metal", (.022, .026, .032), .96, .08)
        mesh = frame.material("Perimeter filtered net", "metal", (1, 1, 1), .98, 0, 0, .74)
        # Small fields already have a 420 mm concrete curb. On the crowned UC
        # court the continuous plinth must extend past both low edges of the PVC.
        sill = .420
        foot = -.220 if key == '7v7' else sill
        lower_rail = (foot, sill) if key == '7v7' else (sill, sill + .05)
        for side in (-1, 1):
            for end, length, span in ((True, depth, width), (False, width, depth)):
                def point(t, y):
                    edge = side * span / 2
                    return (edge, y, t) if end else (t, y, edge)

                # Posts own the corners. Trim beams at each post to avoid coplanar faces.
                posts = np.linspace(-length / 2, length / 2, 1 + round(length / 1.4))
                for t in posts if end else posts[1:-1]:
                    frame.box(point(t, (HEIGHT + foot) / 2), (.056, HEIGHT - foot, .056), steel)
                for left, right in zip(posts, posts[1:]):
                    run = right - left - .056
                    for bottom, top in (lower_rail, (HEIGHT - .05, HEIGHT)):
                        y, h = (bottom + top) / 2, top - bottom
                        size = (.048, h, run) if end else (run, h, .048)
                        frame.box(point((left + right) / 2, y), size, steel)

                half = length / 2
                limits = [(-half, sill), (half, sill), (half, HEIGHT - .05), (-half, HEIGHT - .05)]
                corners = [point(t, y) for t, y in limits]
                normal = [-side, 0, 0] if end else [0, 0, -side]
                uv = np.array(limits) / .020
                vertices = np.column_stack((corners, np.tile(normal, (4, 1)), uv)).astype("<f4")
                faces = np.array([[0, 1, 2], [0, 2, 3]], dtype="<u4")
                if end != (side > 0):
                    faces = faces[:, ::-1]
                frame.parts[mesh].append((vertices, faces.ravel()))
                frame.triangle_counts["wire"]["input"] += 2
                frame.triangle_counts["wire"]["output"] += 2
        frame.transform_to_red_bottom_left(width, depth)
        frame.save(root / folder / "perimeter.glb", node_name=folder + " perimeter")
