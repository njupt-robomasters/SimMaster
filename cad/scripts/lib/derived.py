"""MuJoCo terrain, driveable surfaces, tunnels and interactive devices for RMUC."""

import math
from pathlib import Path
import xml.etree.ElementTree as ET

import numpy as np
import shapely
import trimesh
from PIL import Image, ImageDraw
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components


def gltf_to_mj_pts(pts: np.ndarray) -> np.ndarray:
    """Exact right-handed glTF Y-up (X, Y, Z) -> MuJoCo Z-up (X, -Z, Y)."""
    pts = np.asarray(pts, dtype=np.float32)
    out = np.empty_like(pts)
    out[..., 0] = pts[..., 0]
    out[..., 1] = -pts[..., 2]
    out[..., 2] = pts[..., 1]
    return out


def write_arena_xml(root: ET.Element, out_path: Path):
    out_path.parent.mkdir(parents=True, exist_ok=True)
    ET.indent(root, space="  ")
    out_path.write_bytes(ET.tostring(root, encoding="utf-8", xml_declaration=True))
    print(f"[Step 3] Wrote MuJoCo arena XML -> {out_path}", flush=True)


# Court centre and transverse grade from the two PVC faces, in metres.
COURT_Z = -0.00104366
GRADE = math.tan(math.radians(1.5))
FOUNDATION = -0.22


def transform_plane_z(plane, cx: float, cy: float):
    """Transform z = a*x_old + b*y_old + c under x_old = cx - x, y_old = cy - y."""
    a, b, c = plane
    return (-a, -b, c + a * cx + b * cy)


def convex_parts(polygon):
    """Constrained triangulation preserves recesses. Merge only across shared internal edges."""
    if polygon.equals(polygon.convex_hull):
        return [polygon]
    pieces = list(shapely.get_parts(shapely.constrained_delaunay_triangles(polygon)))
    merged = []
    while pieces:
        part = pieces.pop()
        for i, other in enumerate(pieces):
            if not part.touches(other):
                continue
            hull = part.union(other).convex_hull
            if abs(hull.area - part.area - other.area) < 1e-10:
                pieces[i] = hull
                break
        else:
            merged.append(part)
    return merged


def add_hull(asset, wb, label, points):
    vertices = '  '.join(' '.join(f'{v:.6f}' for v in pt) for pt in points)
    ET.SubElement(asset, 'mesh', name=label, inertia='convex', vertex=vertices)
    ET.SubElement(wb, 'geom', name=label, type='mesh', mesh=label,
                  contype='1', conaffinity='2', friction='1.05 0.01 0.002',
                  solref='0.004 1', solimp='0.97 0.995 0.001')


def add_surface(asset, wb, label, footprint, plane, bottom=(0, 0, FOUNDATION)):
    # Each plane is z = a*x + b*y + c in the official right-handed coordinate system.
    for i, part in enumerate(convex_parts(footprint)):
        xy = np.array(part.exterior.coords[:-1])
        heights = np.column_stack((xy, np.ones(len(xy)))) @ np.array([plane, bottom]).T
        if np.any(heights[:, 0] <= heights[:, 1]):
            raise ValueError(f'Inverted prism {label}')
        points = np.vstack([np.column_stack((xy, h)) for h in heights.T])
        add_hull(asset, wb, f'{label}_{i}', points)


def planar_faces(triangles):
    # Group by approximate plane, then fit original (unrounded) vertices. CAD decals
    # split a single driving face into many islands and holes in the material mesh.
    normals = np.cross(triangles[:, 1] - triangles[:, 0], triangles[:, 2] - triangles[:, 0])
    keep = normals[:, 2] > 1e-7
    faces = triangles[keep]
    slopes = -normals[keep, :2] / normals[keep, 2:3]
    offsets = faces[:, 0, 2] - (slopes * faces[:, 0, :2]).sum(axis=1)
    keys = np.column_stack((slopes, offsets)).round(3)
    _, indices = np.unique(keys, axis=0, return_inverse=True)
    indices = indices.ravel()
    areas = np.bincount(indices, weights=normals[keep, 2] / 2)
    for index in np.flatnonzero(areas > .001):
        group = faces[indices == index]
        pts = group.reshape(-1, 3)
        design = np.column_stack((pts[:, :2], np.ones(len(pts))))
        plane = np.linalg.lstsq(design, pts[:, 2], rcond=None)[0]
        if np.max(abs(design @ plane - pts[:, 2])) > .001:
            raise ValueError('Non-planar CAD group')
        polygons = shapely.union_all(shapely.polygons(group[:, :, :2]), grid_size=.00001)
        for shape in shapely.get_parts(polygons):
            if shape.area > .001:
                yield shape.simplify(.00035), plane


def add_field(asset, wb, field):
    # Explicit roof clearances at the three pairs of gates. Each soffit is parallel
    # to the PVC, even over the inclined lane. The road below it is a separate solid.
    cx, cy = 14.0, 7.5
    gates = [
        ('highway', -.15125, 6.536, .19875, 7.33575, .45, .47),
        ('low', -1.10125, 5.5611, -.75125, 6.36085, .25, .417),
        ('incline', 4.28645, 5.06685, 5.08645, 5.4167, .46, .5585),
    ]
    apertures = []
    for sign, team in ((1, 'red'), (-1, 'blue')):
        def pt(points):
            return np.array([cx, cy]) - np.array(points) * sign

        def box_new(x0, y0, x1, y1):
            xs = sorted((cx - sign * x0, cx - sign * x1))
            ys = sorted((cy - sign * y0, cy - sign * y1))
            return shapely.box(xs[0], ys[0], xs[1], ys[1])

        def road(height):
            return transform_plane_z((0, -sign * GRADE, COURT_Z + height), cx, cy)

        def solid(name, points, plane):
            add_surface(asset, wb, team + '_' + name, shapely.Polygon(pt(points)), transform_plane_z(plane, cx, cy))

        # Separate the station shell from its moving front. The floor and guide
        # rails follow the same transverse grade as the approach plate.
        def slab(name, x0, y0, x1, y1, top, bottom=FOUNDATION):
            footprint = box_new(x0, y0, x1, y1)
            add_surface(asset, wb, team + '_' + name, footprint, transform_plane_z(top, cx, cy), (0, 0, bottom))

        solid('station_apron', [(11.925,-6.861), (11.925,-6.481), (11.985,-6.421),
                                (12.33,-6.421), (12.33,-6.921), (11.985,-6.921)],
              (0, sign*GRADE, .189))
        slab('station_floor', 12.33,-7.13,13.65,-6.25, (0, sign*GRADE, .189))
        for i, y in enumerate((-7.065, -6.397)):
            slab(f'station_rail_{i}', 12.4,y,13.59,y+.077, (0, sign*GRADE, .21))
        slab('station_left', 12.35,-7.13,13.65,-7.065, (0,0,1.54))
        slab('station_right', 12.35,-6.32,13.65,-6.25, (0,0,1.54))
        slab('station_rear', 13.59,-7.13,13.67,-6.25, (0,0,1.46))
        slab('station_cover', 12.65,-7.13,13.65,-6.25, (0,0,1.63), 1.31)

        # The energy cell stack and CAD hanger have different widths.
        slab('rack_cells', 13.154,6.333,13.249,6.773, (0,0,.756))
        slab('rack_frame', 13.099,6.382,13.681,6.724, (0,0,.772))

        for label, x0, y0, x1, y1, clearance, top in gates:
            opening = box_new(x0, y0, x1, y1)
            # The inclined upper skin projects 2.6 mm beyond the soffit.
            # Trim the entire projection so a rounding sliver cannot seal the lane.
            if label == 'incline':
                apertures.append(box_new(x0, y0-.004, x1, y1+.004))
            else:
                apertures.append(box_new(x0-.0001, y0, x1+.0001, y1))
            add_surface(asset, wb, f'{team}_tunnel_{label}', opening, road(top), road(clearance))

        # Two small bevels join the sloping foundation to the platform edge.
        solid('foundation_bevel', [(2.03954,-1.23375), (1.91011,-.55607),
                                    (2.03923,-1.23406)], (-sign*1.02472, 0, 2.35628))
        # Restore the uninterrupted substrate under inlaid paint, lettering and RFID cards.
        add_surface(asset, wb, team + '_highway',
                    shapely.Polygon(pt([(-1.5013,6.3595), (1.39875,6.3595), (1.39875,7.4992), (-1.5013,7.4992)])),
                    road(.2))
        # The two fan bays have hollow vertical fascias but continuous driving surfaces.
        # Span the narrow bay and the surrounding platform with one slab. The wide
        # bay is joined to the adjacent Road deck by planar_faces below.
        solid('trapezoid', [(1.50128,-7.49944), (10.9,-7.49944), (10.9,-3.36827),
                            (6.31381,-3.36827), (4.2184,-6.35983), (1.50128,-6.35983)],
              (0, sign * GRADE, .199029))
        # Flags and outlines cut the same plane into several disconnected islands.
        # Emit each half only once to avoid coincident hulls at the new print edges.
        outline = [(-3.87,0), (-3.87,1.956), (-1.8374,4.8583), (3.8202,4.8583),
                   (3.4011,4.26), (3.4011,3.4604), (3.87,2.38), (3.87,0)]
        cutout = [(-2.0073,0), (-2.0395,1.2334), (-1.0783,2.1945), (.8182,1.5958),
                  (2.0176,.3965), (2.0073,0)]
        central = shapely.Polygon(pt(outline)).difference(shapely.Polygon(pt(cutout)))
        add_surface(asset, wb, team + '_highland', central, road(.3))
        solid('incline', [(3.87745,4.6709), (3.895,4.65853), (5.18645,4.65853),
                          (5.18645,5.40992), (4.2084,5.40992), (4.1464,5.05758)],
              (0, sign * .24008, -1.24162))
        add_surface(asset, wb, team + '_incline_left',
                    shapely.Polygon(pt([(3.9633,5.0653), (4.28645,5.05758), (4.28645,5.4167), (4.2084,5.4167)])),
                    road(.46))
        add_surface(asset, wb, team + '_incline_right',
                    shapely.Polygon(pt([(5.08645,5.05758), (5.18645,5.05758), (5.18645,5.4167), (5.08645,5.4167)])),
                    road(.46))
        add_surface(asset, wb, team + '_apron',
                    shapely.Polygon(pt([(-1.4492,5.4097), (.6988,5.4097), (.6988,5.4258), (-1.4492,5.4258)])),
                    road(.2))
        solid('crest', [(-1.8374,4.8583), (3.8202,4.8583), (4.2084,5.4098), (-1.4492,5.4098)],
              (0, -sign * .212556, 1.204386))
        # Longitudinal corrugation from the STEP road profile, ten 70 mm waves.
        # Minimax fit at the GLB vertices and intersections of its edges with
        # the 16 break planes per period. Maximum vertical residual 1.61 mm.
        profile = [.200425, .203213, .210994, .223229, .234922, .247080, .258842, .266454,
                   .269189, .266445, .258726, .247132, .234784, .222918, .211238, .203136]
        hs = profile * 10 + [profile[0]]
        xs = np.linspace(6.33479, 8.74121, len(hs))
        for j, (left, right) in enumerate(zip(xs, xs[1:])):
            slope = (hs[j+1] - hs[j]) / (right - left)
            solid(f'rumble_{j}', [(left,5.4101), (right,5.4101), (right,7.5), (left,7.5)],
                  (sign*slope, -sign*GRADE, COURT_Z + hs[j] - left*slope))

    openings = shapely.union_all(apertures)
    for g in field.geometry.values():
        material = g.visual.material.name
        category = {'Printed platform deck': 'deck', 'Road deck': 'road',
                    'CAD (0.053, 0.053, 0.053)': 'ledge',
                    'CAD (0.0, 0.0, 0.0)': 'fan_frame',
                    'Industrial field concrete': 'concrete', 'CAD (0.521, 0.521, 0.521)': 'foundation'}.get(material)
        if not category:
            continue
        triangles = gltf_to_mj_pts(g.triangles).astype(float)
        centre = triangles.mean(axis=1)
        if category == 'road':
            dx = centre[:, 0] - cx
            dy = centre[:, 1] - cy
            corrugated = ((abs(dx) > 6.33478) & (abs(dx) < 8.74122) &
                          (abs(dy) > 5.41009) & (dx * dy > 0))
            triangles = triangles[~corrugated]
        for j, (shape, plane) in enumerate(planar_faces(triangles)):
            x, y = shape.centroid.coords[0]
            h = plane @ [x, y, 1] - COURT_Z + GRADE * abs(y - cy)
            if h < .008 or shape.area < .001:
                continue
            if category == 'deck':
                if abs(plane[0]) < .001 and .20 < abs(plane[1]) < .22:
                    continue  # continuous crest above
                if shape.area < 1:
                    continue
                z_center = plane @ [cx, cy, 1.0]
                if abs(z_center - .199) < .001 or abs(z_center - .299) < .001:
                    continue  # continuous platform slabs above
            elif category == 'road':
                if shape.area < .04:
                    continue
                shape = shapely.Polygon(shape.exterior)
            elif category == 'concrete':
                if abs(abs(plane[1]) - .24) < .001 and 3.8 < abs(x - cx) < 5.2:
                    continue  # painted incline
                if h > .22 and shape.intersects(openings):
                    shape = shape.difference(openings)
            elif category == 'foundation':
                shape = shapely.Polygon(shape.exterior)
            for k, face in enumerate(shapely.get_parts(shape)):
                if face.area > .00001:
                    add_surface(asset, wb, f'{category}_{j}_{k}', face, plane)


def export_arena_physics_7v7(assets_dir: Path):
    arena = assets_dir / 'arenas' / 'rmuc2027_7v7'
    field = trimesh.load(arena / 'field.glb', force='scene', process=False)
    cx, cy = 14.0, 7.5
    court_z0, court_slope = COURT_Z, -GRADE
    mj = ET.Element("mujoco", model="simmaster_rmuc2027_7v7")
    ET.SubElement(mj, "compiler", angle="radian", autolimits="true", meshdir="meshes")
    ET.SubElement(mj, "option", timestep="0.002", gravity="0 0 -9.81", integrator="implicitfast")
    asset = ET.SubElement(mj, "asset")
    wb = ET.SubElement(mj, "worldbody")

    # Exact 2-half analytic PVC court floor (exact 1.5-deg symmetric gable centered at y = 7.5 m)
    half_y = 4.0
    slope_ang = math.atan(court_slope)  # negative (~ -0.02618 rad)
    thick_floor = 0.15
    for sname, sign_y in (("court_floor_pos_y", 1.0), ("court_floor_neg_y", -1.0)):
        # Top face passes through (y=7.5, z=court_z0) and slopes down by court_slope*|y - 7.5|
        rx = sign_y * slope_ang
        ny_n = -math.sin(rx)
        nz_n = math.cos(rx)
        mid_y = cy + sign_y * half_y
        top_z_mid = court_z0 + court_slope * half_y
        pos_y = mid_y - ny_n * thick_floor
        pos_z = top_z_mid - nz_n * thick_floor
        ET.SubElement(
            wb, "geom", name=sname, type="box",
            pos=f"{cx:.5f} {pos_y:.5f} {pos_z:.5f}",
            size=f"14.5 {half_y / math.cos(slope_ang):.5f} {thick_floor:.4f}",
            euler=f"{rx:.6f} 0 0",
            contype="1", conaffinity="2", friction="1.0 0.01 0.002",
            solref="0.004 1", solimp="0.97 0.995 0.001",
        )
    # 4 Perimeter walls enclosing [0, 28] x [0, 15]
    for wname, pos, size in (
        ("wall_pos_x", "28.15 7.5 1.0", "0.15 7.80 1.40"),
        ("wall_neg_x", "-0.15 7.5 1.0", "0.15 7.80 1.40"),
        ("wall_pos_y", "14.0 15.15 1.0", "14.30 0.15 1.40"),
        ("wall_neg_y", "14.0 -0.15 1.0", "14.30 0.15 1.40"),
    ):
        ET.SubElement(
            wb, "geom", name=wname, type="box", pos=pos, size=size,
            contype="1", conaffinity="2", friction="0.4 0.01 0.002",
            solref="0.004 1", solimp="0.97 0.995 0.001",
        )

    add_field(asset, wb, field)
    if not (arena / 'physics' / 'props.xml').is_file():
        raise FileNotFoundError('Generate the official prop assembly with --arena 7v7 --steps 2 first.')
    ET.SubElement(mj, "include", file="props.xml")
    write_arena_xml(mj, arena / "physics" / "mujoco.xml")


def render_tactical_minimap(out_path: Path, buckets: dict, half_w: float, half_d: float, out_w: int, out_h: int, palette: dict):
    """Render orthographic top-down minimap in unified Red bottom-left coordinates (Red x=0 LEFT, Blue x=W RIGHT, North -z=D UP)."""
    SS = 2
    W, H = out_w * SS, out_h * SS
    img = Image.new("RGB", (W, H), (16, 22, 30))
    dr = ImageDraw.Draw(img)

    draw_list = []
    for mi, tlist in buckets.items():
        col = palette.get(mi, (50, 62, 78))
        for tri in tlist:
            n = np.cross(tri[1] - tri[0], tri[2] - tri[0])
            nl = float(np.linalg.norm(n))
            if nl < 1e-9 or n[1] / nl < 0.15:
                continue
            ym = float(tri[:, 1].mean())
            boost = 1.0 + 0.18 * np.clip(ym / 0.4, 0.0, 1.0)
            c = tuple(int(np.clip(v * boost, 0, 255)) for v in col)
            draw_list.append((ym, mi, tri, c))

    # A long triangle on a banked deck can have a higher centroid than the
    # short inlaid strokes at its low end. Paint the markings after the deck.
    draw_list.sort(key=lambda item: (str(item[1]).startswith('Floor markings '), item[0]))
    width_m = 2.0 * half_w
    depth_m = 2.0 * half_d
    for _ym, _mi, tri, col in draw_list:
        poly = [
            (float(v[0]) / width_m * W, (depth_m + float(v[2])) / depth_m * H)
            for v in tri
        ]
        dr.polygon(poly, fill=col)

    img = img.resize((out_w, out_h), Image.Resampling.LANCZOS)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    img.save(out_path)
    print(f"[Step 3] Wrote minimap -> {out_path}", flush=True)


def export_7v7_minimap(assets_dir: Path):
    output = assets_dir / "arenas/rmuc2027_7v7"
    scene = trimesh.load(str(output / "field.glb"), force="scene")
    palette = {
        "Matte PVC court": (22, 29, 39), "Road deck": (60, 75, 92),
        "Printed platform deck": (66, 80, 98), "Floor markings white": (155, 168, 181),
        "Floor markings red": (230, 57, 70), "Floor markings blue": (31, 168, 232),
    }
    buckets = {}
    for mesh in scene.geometry.values():
        # Subpixel fasteners and vertical facades do not contribute to a top view.
        min_area = 0 if mesh.visual.material.name.startswith('Floor markings ') else .00002
        keep = (mesh.face_normals[:, 1] > .15) & (mesh.area_faces > min_area)
        buckets.setdefault(mesh.visual.material.name, []).extend(mesh.triangles[keep])
    render_tactical_minimap(output / "minimap.png", buckets, 14, 7.5, 1344, 720, palette)


def export_lab_flat_minimap(assets_dir: Path):
    out_dir = assets_dir / "arenas" / "lab_flat"
    out_dir.mkdir(parents=True, exist_ok=True)
    M, H = 512, 16.0
    img = Image.new("RGB", (M, M), (18, 25, 35))
    dr = ImageDraw.Draw(img)
    px_per_m = M / (2.0 * H)
    for m in range(-16, 17):
        p = int(round((m + H) * px_per_m))
        col = (44, 60, 78) if (m % 4 == 0) else (25, 35, 48)
        w = 2 if (m % 8 == 0) else 1
        dr.line([(p, 0), (p, M)], fill=col, width=w)
        dr.line([(0, p), (M, p)], fill=col, width=w)
    mid = M // 2
    dr.line([(mid - int(4 * px_per_m), mid), (mid - 4, mid)], fill=(230, 57, 70), width=3)
    dr.line([(mid + 4, mid), (mid + int(4 * px_per_m), mid)], fill=(31, 168, 232), width=3)
    dr.line([(mid, mid - int(4 * px_per_m)), (mid, mid + int(4 * px_per_m))], fill=(140, 168, 196), width=2)
    dr.rectangle([mid - 4, mid - 4, mid + 4, mid + 4], fill=(220, 232, 245))
    dr.rectangle([0, 0, M - 1, M - 1], outline=(74, 96, 122), width=3)
    img.save(out_dir / "minimap.png")
    print(f"[Step 3] Wrote minimap -> {out_dir / 'minimap.png'}", flush=True)


def export_arena_physics_lab_flat(assets_dir: Path):
    """Lab Flat: single analytic infinite plane at Z = 0."""
    mj = ET.Element("mujoco", model="simmaster_lab_flat")
    ET.SubElement(mj, "compiler", angle="radian", autolimits="true")
    ET.SubElement(mj, "option", timestep="0.002", gravity="0 0 -9.81", integrator="implicitfast")
    wb = ET.SubElement(mj, "worldbody")
    ET.SubElement(
        wb, "geom", name="lab_floor", type="plane", pos="0 0 0", size="0 0 0.1",
        contype="1", conaffinity="2", friction="1.0 0.01 0.002",
        solref="0.008 1.2", solimp="0.9 0.95 0.002", rgba="0.22 0.25 0.29 1",
    )
    write_arena_xml(mj, assets_dir / "arenas" / "lab_flat" / "physics" / "mujoco.xml")


def add_mat(wb, name, x, y, half_x, half_y, height):
    # The backing overlaps the supporting floor. Only the top and exposed
    # perimeter participate in wheel contacts, including narrow printed inlays.
    ET.SubElement(wb, 'geom', name=name, type='box', pos=f'{x} {y} {height - .01:.5f}',
                  size=f'{half_x} {half_y} 0.01', contype='1', conaffinity='2',
                  friction='1.0 0.01 0.002', solref='0.004 1', solimp='0.97 0.995 0.001')


def export_arena_physics_1v1(assets_dir: Path):
    """
    RMUL 2027 1V1 (5m x 5m interior: X in [0, 5], Y_mj in [0, 5], floor Z = 0).
    Extracts exact oriented barrier boxes directly from assets/arenas/rmul2027_1v1/field.glb!
    """
    cx, cy = 2.5, 2.5
    field_glb = assets_dir / "arenas" / "rmul2027_1v1" / "field.glb"
    scene = trimesh.load(str(field_glb), force="scene")

    # Find internal barrier connected components strictly inside [0.05, 4.95] x [-4.95, -0.05] with height > 0.04m
    inner_tris = []
    for _gn, g in scene.geometry.items():
        mn = getattr(getattr(g.visual, "material", None), "name", "")
        if "markings" in mn.lower() or "court" in mn.lower() or "guard" in mn.lower():
            continue
        t = g.triangles.astype(np.float64)
        c = t.mean(axis=1)
        inside = (np.abs(c[:, 0] - cx) < 2.45) & (np.abs(c[:, 2] + cy) < 2.45) & (t[:, :, 1].max(axis=1) > 0.04)
        if np.any(inside):
            inner_tris.append(t[inside])

    mj = ET.Element("mujoco", model="simmaster_rmul2027_1v1")
    ET.SubElement(mj, "compiler", angle="radian", autolimits="true")
    ET.SubElement(mj, "option", timestep="0.002", gravity="0 0 -9.81", integrator="implicitfast")
    wb = ET.SubElement(mj, "worldbody")
    # Analytic solid floor & 4 outer perimeter walls enclosing [0, 5] x [0, 5]
    ET.SubElement(
        wb, "geom", name="floor", type="box", pos="2.5 2.5 -0.10", size="3.0 3.0 0.10",
        contype="1", conaffinity="2", friction="1.0 0.01 0.002", solref="0.004 1", solimp="0.97 0.995 0.001",
    )
    for wname, pos, size in (
        ("wall_pos_x", "5.15 2.5 1.20", "0.15 2.80 1.20"),
        ("wall_neg_x", "-0.15 2.5 1.20", "0.15 2.80 1.20"),
        ("wall_pos_y", "2.5 5.15 1.20", "2.80 0.15 1.20"),
        ("wall_neg_y", "2.5 -0.15 1.20", "2.80 0.15 1.20"),
    ):
        ET.SubElement(
            wb, "geom", name=wname, type="box", pos=pos, size=size,
            contype="1", conaffinity="2", friction="0.4 0.01 0.002", solref="0.004 1", solimp="0.97 0.995 0.001",
        )

    for sign, team in ((1, 'red'), (-1, 'blue')):
        add_mat(wb, team + '_corner_mat', cx - 2 * sign, cy + 2 * sign, .5, .5, .001)

    if inner_tris:
        arr = np.vstack(inner_tris)
        # Convert glTF Y-up to MuJoCo Z-up
        pts_mj = gltf_to_mj_pts(arr.reshape(-1, 3))
        m = trimesh.Trimesh(vertices=pts_mj, faces=np.arange(len(pts_mj)).reshape(-1, 3), process=False)
        m.merge_vertices(digits_vertex=3)
        # Split into connected islands using scipy (zero networkx dependency)
        f = m.faces
        n_v = len(m.vertices)
        edges = np.vstack([f[:, [0, 1]], f[:, [1, 2]], f[:, [2, 0]]])
        adj = coo_matrix(
            (np.ones(len(edges) * 2), (np.concatenate([edges[:, 0], edges[:, 1]]), np.concatenate([edges[:, 1], edges[:, 0]]))),
            shape=(n_v, n_v),
        )
        n_comp, labels = connected_components(adj, directed=False)
        idx = 0
        for cid in range(n_comp):
            verts = m.vertices[labels == cid]
            if len(verts) < 6:
                continue
            ext = verts.max(axis=0) - verts.min(axis=0)
            if ext[2] < 0.04 or max(ext[0], ext[1]) < 0.05:
                continue
            # Use exact OBB in XY plane + Z bounds
            xy = verts[:, :2]
            tf_obb, obb_ext = trimesh.bounds.oriented_bounds_2D(xy)
            inv = np.linalg.inv(tf_obb)
            cx, cy = float(inv[0, 2]), float(inv[1, 2])
            yaw = float(math.atan2(inv[1, 0], inv[0, 0]))
            z0, z1 = float(max(0.0, verts[:, 2].min())), float(verts[:, 2].max())
            cz = 0.5 * (z0 + z1)
            hz = max(0.02, 0.5 * (z1 - z0))
            hx, hy = max(0.02, 0.5 * float(obb_ext[0])), max(0.02, 0.5 * float(obb_ext[1]))
            ET.SubElement(
                wb, "geom", name=f"barrier_{idx}", type="box",
                pos=f"{cx:.4f} {cy:.4f} {cz:.4f}",
                size=f"{hx:.4f} {hy:.4f} {hz:.4f}",
                euler=f"0 0 {yaw:.5f}",
                contype="1", conaffinity="2", friction="0.45 0.01 0.002",
                solref="0.004 1", solimp="0.97 0.995 0.001",
            )
            idx += 1
        print(f"[Step 3] 1V1 extracted {idx} exact oriented barrier boxes", flush=True)

    write_arena_xml(mj, assets_dir / "arenas" / "rmul2027_1v1" / "physics" / "mujoco.xml")


def export_arena_physics_3v3(assets_dir: Path):
    """STEP edges in metres, with the underpass separated from the raised deck (Red bottom-left [0,12] x [0,8])."""
    cx, cy = 6.0, 4.0
    mj = ET.Element("mujoco", model="simmaster_rmul2027_3v3")
    ET.SubElement(mj, "compiler", angle="radian", autolimits="true", meshdir="meshes")
    ET.SubElement(mj, "option", timestep="0.002", gravity="0 0 -9.81", integrator="implicitfast")
    asset = ET.SubElement(mj, "asset")
    wb = ET.SubElement(mj, "worldbody")

    ET.SubElement(
        wb, "geom", name="floor", type="box", pos="6 4 -0.10", size="6.5 4.5 0.10",
        contype="1", conaffinity="2", friction="1.0 0.01 0.002", solref="0.004 1", solimp="0.97 0.995 0.001",
    )
    for wname, pos, size in (
        ("wall_pos_x", "12.15 4 1.20", "0.15 4.30 1.20"),
        ("wall_neg_x", "-0.15 4 1.20", "0.15 4.30 1.20"),
        ("wall_pos_y", "6 8.15 1.20", "6.30 0.15 1.20"),
        ("wall_neg_y", "6 -0.15 1.20", "6.30 0.15 1.20"),
    ):
        ET.SubElement(
            wb, "geom", name=wname, type="box", pos=pos, size=size,
            contype="1", conaffinity="2", friction="0.4 0.01 0.002", solref="0.004 1", solimp="0.97 0.995 0.001",
        )

    add_mat(wb, 'central_mat', cx, cy, 1.5, 1.5, .010)
    for sign, team in ((1, 'red'), (-1, 'blue')):
        add_mat(wb, team + '_supply_mat', cx - 4.75 * sign, cy + 3 * sign, 1.25, 1, .003)
        add_mat(wb, team + '_highland_mat', cx - 2.5 * sign, cy + .8 * sign, .6, .6, .2012)

        def solid(label, height, xy, bottom=0):
            footprint = shapely.Polygon(np.array([cx, cy]) - np.array(xy) * sign)
            add_surface(asset, wb, team + '_' + label, footprint, (0,0,height), (0,0,bottom))

        solid('highland', .2, [(1.5,-2.98), (1.63856,-3.06), (3.36144,-3.06),
                               (3.5,-2.98), (3.5,1), (1.5,1)])
        solid('ledge', .4, [(1.5,-1.7), (1.65,-1.7), (1.65,.1), (1.5,.1)])
        solid('border', .2, [(1.5,-4), (3.5,-4), (3.5,-3.94), (3.36144,-3.86),
                             (1.63856,-3.86), (1.5,-3.94)])
        solid('lintel', .27, [(2.325,-3.86), (2.675,-3.86), (2.675,-3.06), (2.325,-3.06)], .25)
        for i, y in enumerate((-3.94, -3.06)):
            solid(f'jamb_{i}', .27, [(2.325,y), (2.675,y), (2.675,y+.08), (2.325,y+.08)])
        # The 60 mm chamfers run outwards from each jamb onto the 200 mm deck.
        # Rotate the slope as well as the footprint on the opposite half of the field.
        for i, (edge, slope) in enumerate(((-3.94, 1), (-2.98, -1))):
            outer = edge - slope * .06
            footprint = shapely.Polygon(np.array([cx, cy]) - np.array([(2.325, edge), (2.675, edge),
                                                 (2.675, outer), (2.325, outer)]) * sign)
            add_surface(asset, wb, f'{team}_shoulder_{i}', footprint,
                        transform_plane_z((0, sign * slope, .27 - slope * edge), cx, cy), (0, 0, .2))
        solid('supply', .403, [(5.3,-4), (5.95,-4), (6,-3.95), (6,-3.6),
                               (5.95,-3.55), (5.3,-3.55), (5.25,-3.6), (5.25,-3.95)])

    write_arena_xml(mj, assets_dir / "arenas" / "rmul2027_3v3" / "physics" / "mujoco.xml")


def run_step3(arenas, assets_dir: Path, step2_results=None):
    step2_results = step2_results or {}
    if "3v3" in arenas:
        if "3v3_buckets" in step2_results:
            render_tactical_minimap(
                assets_dir / "arenas" / "rmul2027_3v3" / "minimap.png",
                step2_results["3v3_buckets"],
                half_w=6.0, half_d=4.0, out_w=720, out_h=480,
                palette={
                    0: (22, 29, 39), 1: (55, 70, 88), 2: (42, 54, 68), 3: (16, 22, 30),
                    4: (44, 62, 82), 5: (24, 33, 45), 6: (230, 57, 70), 7: (31, 168, 232), 8: (46, 213, 115),
                },
            )
        export_arena_physics_3v3(assets_dir)
    if "1v1" in arenas:
        if "1v1_buckets" in step2_results:
            render_tactical_minimap(
                assets_dir / "arenas" / "rmul2027_1v1" / "minimap.png",
                step2_results["1v1_buckets"],
                half_w=2.5, half_d=2.5, out_w=512, out_h=512,
                palette={
                    0: (22, 29, 39), 1: (78, 96, 118), 2: (56, 70, 88), 3: (16, 22, 30),
                    4: (230, 57, 70), 5: (31, 168, 232), 6: (100, 122, 146),
                },
            )
        export_arena_physics_1v1(assets_dir)
    if "lab_flat" in arenas:
        export_lab_flat_minimap(assets_dir)
        export_arena_physics_lab_flat(assets_dir)
    if "7v7" in arenas:
        from .floor_print import export_floor_print
        export_floor_print(assets_dir / 'arenas' / 'rmuc2027_7v7')
        export_7v7_minimap(assets_dir)
        export_arena_physics_7v7(assets_dir)
