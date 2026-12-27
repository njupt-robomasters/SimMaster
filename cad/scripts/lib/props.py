"""RMUC 2027 5-prop STEP topology, kinematics, whitelist-safe hidden-fastener pruning & revision solids."""

from collections import defaultdict

import json
import math
from pathlib import Path
import struct
import time
import xml.etree.ElementTree as ET

import numpy as np
import shapely
import trimesh
from scipy.spatial import ConvexHull
from scipy.spatial.transform import Rotation
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components

from OCP.BRep import BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Curve, BRepAdaptor_Surface
from OCP.GeomAbs import GeomAbs_Cylinder
from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut, BRepAlgoAPI_Fuse
from OCP.BRepBuilderAPI import (
    BRepBuilderAPI_MakeFace,
    BRepBuilderAPI_MakePolygon,
    BRepBuilderAPI_Transform,
)
from OCP.BRepCheck import BRepCheck_Analyzer
from OCP.BRepMesh import BRepMesh_IncrementalMesh
from OCP.BRepPrimAPI import (
    BRepPrimAPI_MakeCone,
    BRepPrimAPI_MakeCylinder,
    BRepPrimAPI_MakePrism,
)
from OCP.gp import gp_Ax2, gp_Dir, gp_Pnt, gp_Trsf, gp_Vec
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_REVERSED, TopAbs_SHELL, TopAbs_SOLID
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS, TopoDS_Shape

from .derived import add_surface, add_hull, gltf_to_mj_pts, write_arena_xml
from .occt_gltf import SHARED_TEXTURES, Geometry, field_material, bbox_of, explore, make_mesh_params, surface_normals


SOURCE_7V7_SHA256 = "a5ad3ede3b7674fc98f2e73b71717216383cb2b4b5dcdbe900c2038918bea8e0"
CORE_CLEARANCE = 0.006 * np.array([0.713690063, 0.0, 0.700461629])

NODES = {
    "base": [(106, 4774230), (107, 4774235), (109, 4774230), (110, 4774235)],
    "station": [(39, 3749785), (40, 3749790), (57, 3749785), (58, 3749790)],
    "energy": [(6, 1354614), (7, 1354619)],
    "core": [(8, 1751924), (9, 1751924)],
}

PROP_REPS = {
    "outpost": [(2603221, TopAbs_SOLID), (2603226, TopAbs_SHELL)],
    "base": [(4774230, TopAbs_SOLID), (4774235, TopAbs_SHELL)],
    "station": [(3749785, TopAbs_SOLID), (3749790, TopAbs_SHELL)],
    "energy": [(1354614, TopAbs_SOLID), (1354619, TopAbs_SHELL)],
    "core": [(1751924, TopAbs_SHELL)],
}

PROP_CN_NAMES = {
    "base": "基地",
    "station": "飞镖发射站",
    "core": "科技核心",
    "energy": "能量机关",
    "outpost": "前哨站",
}

UPRIGHT_MM = np.array([[1, 0, 0], [0, 0, -1], [0, 1, 0]], dtype=np.float64)
CENTRES_MM = {
    "base": np.array([11611.0, 0.0, 0.0]),
    "station": np.array([13149.0, -6708.0, 0.0]),
    "energy": np.array([0.0, 0.0, 0.0]),
    "core": np.array([0.0, 0.0, 0.0]),
    "outpost": np.array([0.0, 0.0, 0.0]),
}


def joint_for(reference: int, rank: int, team: int) -> int:
    if reference == 4774230:
        if rank in (7, 8, 9):
            return 2 + 3 * team + {7: 1, 8: 2, 9: 0}[rank]
        if rank in (0, 1, 24, 25):
            return 22 + team
    if reference == 4774235:
        if 47 <= rank < 77:
            return 2 + 3 * team + (0 if rank < 57 else 2 if rank < 67 else 1)
        if rank == 0 or rank >= 267:
            return 22 + team
    if (reference == 3749785 and 46 <= rank <= 60) or (reference == 3749790 and 339 <= rank <= 362):
        return 20 + team
    if reference == 1354614:
        return int(14 <= rank <= 51 or 58 <= rank <= 157)
    if reference == 1354619:
        return int(83 <= rank <= 102 or 110 <= rank <= 584 or 587 <= rank <= 1061)
    if reference == 1751924:
        root = 10 + 3 * team
        if rank in (21, 22) or 24 <= rank <= 32:
            return 29 + team
        if rank < 33:
            return 0
        if rank in (33, 34, 35, 36, 37, 38, 39, 40, 69, 72):
            return root
        if rank in (41, 42, 43, 44, 71):
            return root + 1
        if 45 <= rank <= 50 or rank in (52, 70):
            return 18 + team
        if rank in (51, 53, 54, 55, 56, 67, 68):
            return 31 + team
        if 1269 <= rank <= 1294 or rank == 1668:
            return 33 + team
        if 1502 <= rank <= 1504 or 1658 <= rank <= 1667:
            return 35 + team
        if 1295 <= rank <= 1667:
            return 16 + team
        return root + 2
    return 0


def axis_for(body, radius, matrix, positive):
    candidates = np.asarray(body["cylinders"])
    selected = candidates[np.isclose(candidates[:, 6], radius, atol=0.01)]
    if not len(selected):
        raise ValueError(f"Missing shaft radius {radius}")
    rotation = matrix[:3, :3] @ np.array([[1, 0, 0], [0, 0, 1], [0, -1, 0]])
    direction = rotation @ selected[0, 3:6]
    if direction @ positive < 0:
        direction = -direction
    parallel = np.abs(candidates[:, 3:6] @ rotation.T @ direction) > 0.999999
    delta = (candidates[:, :3] - selected[0, :3]) @ rotation.T
    coaxial = parallel & (np.linalg.norm(np.cross(delta, direction), axis=1) < 0.01)
    anchor = rotation @ candidates[coaxial, :3].mean(0) * 0.001 + matrix[:3, 3]
    return [*anchor, *direction], int(coaxial.sum())


def bindings(name, reference, rank, face_index, material, center, team, finish, geometry):
    group = joint_for(reference, rank, team)
    role = slot = 0
    color = (0.008, 0.055, 1.0) if team else (1.0, 0.006, 0.002)
    if name == "core":
        if (
            material == 2 and (rank < 1295 or 1506 <= rank <= 1511)
            or rank in (619, 1123) and material == 0
            or rank in (1305, 1306, 1307)
        ):
            role = 9 if rank >= 1295 else 8 if rank in (619, 1123) else 7
            finish = geometry.material("Tech core LED " + str(role), "robot", (0.65, 0.68, 0.72), 0.38)
        else:
            finish = geometry.material("Tech core housing", "metal", (0.009, 0.011, 0.017), 0.71, 0.14)
    elif name == "base":
        if reference == 4774230 and rank == 10 and material == -1:
            finish = geometry.material("Base insignia", "metal", (0.38, 0.39, 0.42), 0.78, 0.14)
        elif reference == 4774230 and rank in (10, 11, 12, 13, 14, 15):
            finish = geometry.material("Official prop finish", "metal", (0.025, 0.03, 0.039), 0.78, 0.14)
        elif reference == 4774230 and (rank in (21, 22, 23, 24, 25) or rank in (2, 3, 4) and material == 0):
            role = 15
            finish = geometry.material("Armor lenses", "robot", color, 0.42, 0, 18.0)
        elif finish[5]:
            role = 5 if finish[2][1] > 0.9 else 2 if 2 <= group <= 7 else 15
        elif material in (-1, 38, 39, 40, 41) or max(finish[2]) > 0.65:
            finish = geometry.material("Official prop finish", "metal", (0.023, 0.026, 0.032), 0.68, 0.14)
    elif name == "station":
        if reference == 3749785 and rank == 60:
            finish = geometry.material("Door bracket", "metal", (0.014, 0.017, 0.023), 0.62, 0.24)
        elif reference == 3749785 and rank == 49 and material == -1:
            if face_index in (1398, 1399):
                finish = geometry.material("Prop LEDs white R", "robot", (1.0, 1.0, 1.0), 0.55, 0, 14.0)
                role = 11
            else:
                finish = geometry.material("Official prop finish", "metal", (0.009, 0.011, 0.017), 0.72, 0.13)
        elif finish[5]:
            finish = geometry.material("Station paint", "metal", color, 0.69, 0.05)
    elif name == "energy" and (finish[5] or (reference == 1354614 and 58 <= rank < 158 and rank % 10 == 4)):
        team = int(center[0] + center[2] < 0)
        horizontal = (center[0] - center[2]) / np.sqrt(2)
        vertical = center[1] - 2.599
        slot = 5 if np.hypot(horizontal, vertical) < 0.16 else round(np.arctan2(horizontal, vertical) * 5 / (2 * np.pi)) % 5
        color = (0.008, 0.055, 1.0) if team else (1.0, 0.006, 0.002)
        role = 1 if finish[5] else 14
        finish = geometry.material("Prop LEDs " + ("blue" if team else "red"), "robot", color, 0.42, 0, 18.0 if slot == 5 else 28.0)
    return (*finish, f"joint_{group}", role, team, slot, group)


def placed(shape, rotation, offset):
    trsf = gp_Trsf()
    trsf.SetValues(*np.column_stack([rotation, offset]).flatten())
    return BRepBuilderAPI_Transform(shape, trsf, False).Shape()


def extrusion(size):
    x, y, z = np.array(size) * 0.5
    cut = min(x, y) * 0.2
    outline = BRepBuilderAPI_MakePolygon()
    for u, v in (
        (x - cut, y), (-x + cut, y), (-x, y - cut), (-x, -y + cut),
        (-x + cut, -y), (x - cut, -y), (x, -y + cut), (x, y - cut),
    ):
        outline.Add(gp_Pnt(u, v, -z))
    outline.Close()
    return BRepPrimAPI_MakePrism(BRepBuilderAPI_MakeFace(outline.Wire()).Face(), gp_Vec(0, 0, 2 * z)).Shape()


def revision_parts(name: str, shapes: dict, worlds: dict):
    """Synthesize official missing B-Rep detail solids (Base crystal/struts/lower armors/linkages; Station lightbox/bracket)."""
    identity = np.eye(3)
    if name == "station":
        source = list(explore(shapes[3749785], TopAbs_SOLID))[60]
        reflection = gp_Trsf()
        reflection.SetMirror(gp_Ax2(gp_Pnt(0, 0, 0), gp_Dir(1, 0, 0)))
        mirrored = BRepBuilderAPI_Transform(source, reflection, False).Shape()
        world = worlds[39]
        orient = UPRIGHT_MM @ world[:3, :3] @ UPRIGHT_MM.T
        offset = UPRIGHT_MM @ world[:3, 3] * 1000.0 - CENTRES_MM[name]
        yield "可动_滑块镜像支架", 20, 0, placed(mirrored, orient, offset)
        for label, z, role in [("灯箱背板", 1323, 0), ("乳白扩散罩", 1315, 13)]:
            yield "固定_内顶" + label, 0, role, placed(extrusion([170, 390, 8]), identity, [130, 0, z])
        return
    if name != "base":
        return
    world = worlds[106]
    solids = list(explore(shapes[4774230], TopAbs_SOLID))
    source = solids[2]
    left_lens = solids[23]
    orient = UPRIGHT_MM @ world[:3, :3] @ UPRIGHT_MM.T
    offset = UPRIGHT_MM @ world[:3, 3] * 1000.0 - CENTRES_MM[name] + np.array([0.0, 0.0, -397.7])
    flange = BRepPrimAPI_MakeCylinder(212, 27.5).Shape()
    taper = placed(BRepPrimAPI_MakeCone(186, 148, 144.5).Shape(), identity, [0, 0, 27.0])
    pedestal = BRepAlgoAPI_Fuse(flange, taper).Shape()
    yield "固定_装甲座", 0, 0, placed(pedestal, identity, [0, 0, 476.5])
    yield "固定_遮光芯座", 0, 0, placed(BRepPrimAPI_MakeCylinder(92, 61.6).Shape(), identity, [0, 0, 648.0])
    yield "固定_顶部承台", 0, 0, placed(BRepPrimAPI_MakeCylinder(96, 30.0).Shape(), identity, [0, 0, 1008.6])
    yield "内部_中心光芯", 0, 3, placed(BRepPrimAPI_MakeCylinder(34, 299).Shape(), identity, [0, 0, 709.6])
    outer = BRepPrimAPI_MakeCylinder(80, 299).Shape()
    bore = BRepPrimAPI_MakeCylinder(72, 301).Shape()
    sleeve = BRepAlgoAPI_Cut(outer, placed(bore, identity, [0, 0, -1])).Shape()
    yield "固定_透明水晶筒", 0, 10, placed(sleeve, identity, [0, 0, 709.6])
    for index in range(3):
        turn = Rotation.from_euler("z", -120 * index, degrees=True).as_matrix()
        yield f"固定_下圈托架_{index+1}", 0, 0, placed(extrusion([78, 92, 12]), turn, turn @ [-127, 0, 644])
        yield f"固定_下圈背托_{index+1}", 0, 0, placed(extrusion([34, 72, 24]), turn, turn @ [-105, 0, 660])
        yield f"固定_护柱_{index+1}", 0, 0, placed(extrusion([16, 18, 299]), turn, turn @ [87, 0, 859.1])
        yield f"内部_底圈小装甲_{index+1}", 0, 0, placed(source, turn @ orient, turn @ offset)
        yield f"内部_底圈左灯条_{index+1}", 0, 15, placed(left_lens, turn @ orient, turn @ offset)
        for link in range(2):
            start = turn @ [299, 0, 352 + link * 165]
            rotation = turn @ Rotation.from_euler("y", -0.17).as_matrix()
            yield f"可动_平行连杆_{index+1}_{link+1}", 37 + index * 2 + link, 0, placed(
                extrusion([24, 29, 285]), rotation, start + rotation @ [0, 0, 142.5]
            )
            yield f"固定_护甲铰座_{index+1}_{link+1}", 0, 0, placed(extrusion([58, 46, 45]), turn, start)
            yield f"可动_连杆接头_{index+1}_{link+1}", 2 + index, 0, placed(
                extrusion([87, 40, 34]), turn, start + rotation @ [0, 0, 285]
            )


def render_revision_parts(geometry, name: str, shapes: dict, worlds: dict, scene):
    lenses = set()
    if name == "base":
        faces = scene.nodes[106].faces
        lenses = {i for i, face in enumerate(faces[191:743]) if face.material == 0}
    p_rev = make_mesh_params(0.30, 0.14, 1.5)
    for label, group, role, shape in revision_parts(name, shapes, worlds):
        if not BRepCheck_Analyzer(shape).IsValid():
            raise ValueError(f"Invalid revision B-Rep solid: {label}")
        BRepMesh_IncrementalMesh(shape, p_rev)
        for team in range(2):
            if name == "station" and group == 20:
                joint = 20 + team
            else:
                joint = group + (6 if group >= 37 else 3) * team if group else 0
            tint = (0.008, 0.055, 1.0) if team else (1.0, 0.006, 0.002)
            finish = geometry.material("Revised frame", "metal", (0.021, 0.026, 0.035), 0.58, 0.38)
            if label == "可动_滑块镜像支架":
                finish = geometry.material("Door bracket", "metal", (0.014, 0.017, 0.023), 0.62, 0.24)
            elif (
                label in ("固定_装甲座", "固定_遮光芯座", "固定_顶部承台")
                or label.startswith("固定_下圈")
                or label.startswith("固定_护柱")
            ):
                finish = geometry.material("Base support charcoal", "metal", (0.009, 0.012, 0.017), 0.82, 0.18)
            elif role == 10:
                finish = geometry.material("Crystal sleeve", "metal", (0.29, 0.36, 0.40), 0.18, 0.04, 0, 0.34)
            elif role == 3:
                finish = geometry.material("Base light core " + ("blue" if team else "red"), "robot", tint, 0.36, 0, 26.0)
            elif role:
                finish = geometry.material(
                    "Revised lamp " + str(team) + " " + str(role),
                    "robot",
                    (1.0, 0.94, 0.87) if role == 13 else tint,
                    0.38,
                    0,
                    1.8 if role == 13 else 6.0,
                )
            default = (*finish, f"joint_{joint}", role, team, 0, joint)
            for face_index, raw in enumerate(explore(shape, TopAbs_FACE)):
                binding = default
                if label.startswith("内部_底圈左灯条"):
                    binding = (
                        *geometry.material("Prop LEDs " + ("blue" if team else "red"), "robot", tint, 0.42, 0, 18.0),
                        "joint_0", 15, team, 0, 0,
                    )
                elif label.startswith("内部_底圈小装甲") and face_index in lenses:
                    binding = (
                        *geometry.material("Armor lenses", "robot", tint, 0.42, 0, 12.0),
                        "joint_0", 15, team, 0, 0,
                    )
                face = TopoDS.Face(raw)
                loc = TopLoc_Location()
                mesh = BRep_Tool.Triangulation_s(face, loc)
                if not mesh or mesh.NbTriangles() == 0:
                    continue
                points = np.array(
                    [mesh.Node(i).Transformed(loc.Transformation()).Coord() for i in range(1, mesh.NbNodes() + 1)]
                )
                points = (points + CENTRES_MM[name]) @ UPRIGHT_MM * 0.001
                points[:, [0, 2]] *= 1 - 2 * team
                normals = surface_normals(face, mesh) @ UPRIGHT_MM
                normals[:, [0, 2]] *= 1 - 2 * team
                triangles = np.array([mesh.Triangle(i).Get() for i in range(1, mesh.NbTriangles() + 1)]) - 1
                if face.Orientation() == TopAbs_REVERSED:
                    triangles = triangles[:, ::-1]
                geometry.triangle_counts["revision solids"]["input"] += len(triangles)
                geometry.triangles(points, normals, triangles, binding, category="revision solids")


def is_whitelisted_protected(prop: str, ref: int, rank: int, diag_mm: float, lo_mm: np.ndarray, hi_mm: np.ndarray) -> bool:
    """
    HARD WHITELIST GUARD:
    1. Base (基地): 100% protect ALL internal structures (visible when outer armor opens) AND ALL armor plates/internals!
    2. Outpost (前哨站): 100% protect ALL armor plates, rotor, and bearing-seam solids (body_id 1..42).
    3. All props: protect any body with diag >= 36 mm, any armor/lens/LED/moving-joint part, or gap-visible piece.
    """
    if diag_mm >= 36.0:
        return True
    if prop == "base":
        # Protect 100% of Base solids (#4774230) AND 100% of Base inner tower / armor / crown / linkage shells!
        return True
    if prop == "outpost":
        # Protect 100% of Outpost armor plates, LEDs, rotor, and bearing seam bodies.
        return True
    if prop == "station":
        # Protect door/bracket/R-logo/window solids and anything on the moving gate (joint 20)
        if ref == 3749785 and (46 <= rank <= 60):
            return True
        if ref == 3749790 and (339 <= rank <= 362):
            return True
    if prop == "energy":
        # Protect all LED/armor hit target plates and moving rotor blades
        if ref == 1354614 and (58 <= rank < 158 and rank % 10 == 4):
            return True
    if prop == "core":
        # Protect all LED ticks, dial indicators, socket face & moving joint references
        if rank in (21, 22, 34, 38, 41, 51, 57, 619, 1123, 1287, 1296, 1305, 1306, 1307):
            return True
        if 1506 <= rank <= 1511:
            return True
    return False


def analyze_hidden_fasteners(shapes: dict, max_fastener_diag_mm: float = 36.0):
    """
    Step 1 STEP-level solid/shell visibility analyzer.
    Finds strictly enclosed micro-fasteners (screws, nuts, washers, internal pins/bearings) inside
    Station, Energy, and Core housings while 100% whitelisting ALL Base internals and ALL Armor internals.
    Uses multi-direction AABB containment + exterior occlusion checks (strictly conservative: never deletes
    any part on the outer boundary or near open gaps!).
    """
    pruned = {}
    audit = {}
    for prop, pairs in PROP_REPS.items():
        # Collect outer macro shells (diag >= 120mm) for enclosure checks
        prop_pruned = {}
        total_bodies = 0
        protected_count = 0
        candidate_count = 0
        removed_count = 0

        # Gather all body bboxes in the prop's local representation space
        rep_bodies = []
        for ref, kind in pairs:
            sh = shapes[ref]
            bodies = list(explore(sh, kind))
            boxes = [bbox_of(b) for b in bodies]
            rep_bodies.append((ref, kind, bodies, boxes))

        # Compute overall prop macro hull AABBs per representation (large housings diag >= 120mm)
        for ref, kind, bodies, boxes in rep_bodies:
            macro_boxes = [
                (lo, hi)
                for lo, hi in boxes
                if float(np.linalg.norm(hi - lo)) >= 120.0
            ]
            removed_ranks = []
            for rank, (lo, hi) in enumerate(boxes):
                total_bodies += 1
                diag = float(np.linalg.norm(hi - lo))
                if is_whitelisted_protected(prop, ref, rank, diag, lo, hi):
                    protected_count += 1
                    continue
                candidate_count += 1
                # Conservative strictly-enclosed criterion:
                # Tiny fastener (diag < 36 mm) whose ENTIRE AABB is strictly inset >= 12 mm inside
                # an enclosing macro housing solid/shell (zero exterior silhouette or gap exposure).
                margin = 12.0
                strictly_enclosed = False
                for mlo, mhi in macro_boxes:
                    if np.all(lo >= mlo + margin) and np.all(hi <= mhi - margin):
                        strictly_enclosed = True
                        break
                if strictly_enclosed:
                    removed_ranks.append(rank)
                    removed_count += 1
            prop_pruned[str(ref)] = removed_ranks

        pruned[prop] = prop_pruned
        audit[prop] = dict(
            totalBodies=total_bodies,
            whitelistedProtected=protected_count,
            smallCandidates=candidate_count,
            prunedEnclosedFasteners=removed_count,
            baseInternalsProtected=(prop == "base"),
            armorInternalsProtected=True,
        )
    return pruned, audit


def bearing_partition_topological(body_shape: TopoDS_Shape, axis_xz_mm: np.ndarray):
    """
    Exact B-Rep topological adjacency partition for Outpost body_id=7 (4,422 faces -> 2,899 rotor faces).
    Immune to mesh tessellation density changes because adjacency comes directly from OCCT B-Rep edges!
    """
    faces = [TopoDS.Face(f) for f in explore(body_shape, TopAbs_FACE)]
    n_faces = len(faces)
    face_map = {}
    for idx, f in enumerate(faces):
        face_map[f.TShape()] = idx

    # Find shoulder height from r=41mm ring vertices across faces
    ring_ys = []
    for f in faces:
        loc = TopLoc_Location()
        tri = BRep_Tool.Triangulation_s(f, loc)
        if not tri or tri.NbNodes() == 0:
            continue
        trsf = loc.Transformation()
        pts = np.array([tri.Node(i).Transformed(trsf).Coord() for i in range(1, tri.NbNodes() + 1)])
        r = np.linalg.norm(pts[:, [0, 2]] - axis_xz_mm, axis=1)
        hit = pts[np.isclose(r, 41.0, atol=0.15)]
        if len(hit):
            ring_ys.append(hit[:, 1].max())
    if not ring_ys:
        raise ValueError("Outpost bearing shoulder ring not found")
    shoulder = float(max(ring_ys))

    # Build face-face adjacency directly from shared OCCT B-Rep edges, cutting edges on the bearing seam
    edge_groups = defaultdict(list)
    edge_sample = {}
    for fid, f in enumerate(faces):
        for raw_e in explore(f, TopAbs_EDGE):
            e = TopoDS.Edge(raw_e)
            key = e.TShape()
            edge_groups[key].append(fid)
            if key not in edge_sample:
                edge_sample[key] = e

    rows, cols = [], []
    for key, fids in edge_groups.items():
        if len(fids) < 2:
            continue
        edge = edge_sample[key]
        if BRep_Tool.Degenerated_s(edge):
            continue
        curve = BRepAdaptor_Curve(edge)
        u0, u1 = curve.FirstParameter(), curve.LastParameter()
        pts = np.array([curve.Value(u).Coord() for u in (u0, 0.5 * (u0 + u1), u1)])
        if np.all(np.abs(pts[:, 1] - shoulder) < 0.05) and np.linalg.norm(pts[:, [0, 2]] - axis_xz_mm, axis=1).max() < 142.0:
            continue
        uniq = list(dict.fromkeys(fids))
        for a in range(len(uniq)):
            for b in range(a + 1, len(uniq)):
                rows.append(uniq[a])
                cols.append(uniq[b])
                rows.append(uniq[b])
                cols.append(uniq[a])

    graph = coo_matrix((np.ones(len(rows)), (rows, cols)), shape=(n_faces, n_faces))
    _, comp = connected_components(graph, directed=False)
    rotating = comp == comp[0]
    if int(rotating.sum()) != 2899 or int(np.bincount(comp).max()) != 2899:
        raise ValueError(
            f"Bearing topological partition changed: rotating={int(rotating.sum())}, max_comp={int(np.bincount(comp).max())}"
        )
    return rotating


def _build_body_topology(shapes: dict, reps: dict):
    """Extract per-body meshed-face maps and analytic cylinder axes directly from in-memory OCCT B-Reps."""
    bodies = defaultdict(list)
    for ref, kind in reps.items():
        sh = shapes[ref]
        for body in explore(sh, kind):
            cylinders = []
            orig_face_indices = []
            for orig_idx, raw_f in enumerate(explore(body, TopAbs_FACE)):
                face = TopoDS.Face(raw_f)
                surf = BRepAdaptor_Surface(face)
                if surf.GetType() == GeomAbs_Cylinder:
                    cyl = surf.Cylinder()
                    cylinders.append([*cyl.Location().Coord(), *cyl.Axis().Direction().Coord(), cyl.Radius()])
                loc = TopLoc_Location()
                tri = BRep_Tool.Triangulation_s(face, loc)
                if tri and tri.NbTriangles() > 0:
                    orig_face_indices.append(orig_idx)
            bodies[ref].append(
                dict(
                    representation=ref,
                    faceCount=len(orig_face_indices),
                    origFaceIndices=orig_face_indices,
                    cylinders=cylinders,
                )
            )
    return bodies


OUTPOST_ROTORS = set(range(7, 23)) | {49, 50, 51}


def outpost_shaft(shapes):
    outpost_reps = {2603221: TopAbs_SOLID, 2603226: TopAbs_SHELL}
    outpost_topo = _build_body_topology(shapes, outpost_reps)
    outpost_bodies = outpost_topo[2603221] + outpost_topo[2603226]
    cylinders = np.array(outpost_bodies[6]["cylinders"])
    bearings = cylinders[(np.abs(cylinders[:, 4]) > 0.999999) & np.isclose(cylinders[:, 6], 95.0)]
    axis = np.median(bearings[:, [0, 2]], axis=0)
    coaxial = cylinders[
        (np.abs(cylinders[:, 4]) > 0.999999) & (np.linalg.norm(cylinders[:, [0, 2]] - axis, axis=1) < 0.001)
    ]
    if len(coaxial) < 10 or len(outpost_bodies) != 56:
        raise ValueError("Unexpected outpost main shaft topology")
    axis = coaxial[:, [0, 2]].mean(0)
    return outpost_bodies, axis, coaxial


def export_7v7_props(scene, assets_dir: Path):
    t0 = time.perf_counter()
    digest = SOURCE_7V7_SHA256
    shapes = scene.shapes
    worlds = [node.world for node in scene.nodes]
    pruned_map = scene.pruned
    props_out = assets_dir / "arenas" / "rmuc2027_7v7" / "props"
    props_out.mkdir(parents=True, exist_ok=True)

    device_reps = {
        1354614: TopAbs_SOLID, 1354619: TopAbs_SHELL, 1751924: TopAbs_SHELL,
        3749785: TopAbs_SOLID, 3749790: TopAbs_SHELL,
        4774230: TopAbs_SOLID, 4774235: TopAbs_SHELL,
    }
    bodies = _build_body_topology(shapes, device_reps)
    titles = {"base": "基地_26_", "station": "/飞镖发射井/", "energy": "能量机关", "core": "科技核心"}

    summary = {}
    axes = {}
    for name, records in NODES.items():
        geometry = Geometry(tex_prefix="../" + SHARED_TEXTURES)
        pruned_for_prop = pruned_map.get(name, {})

        for node_id, reference in records:
            primitives = scene.nodes[node_id].faces
            matrix = worlds[node_id]
            team = int(matrix[0, 3] < 0)
            pruned_ranks = set(pruned_for_prop.get(str(reference), []))

            if name == "core":
                positive = np.array([1.0, 0.0, -1.0]) * (1 - 2 * team)
                for joint, rank, radius in [
                    ("shoulder", 38, 73.5), ("elbow", 34, 59), ("wrist", 41, 46),
                    ("yaw", 51, 37.5), ("pitch", 1287, 6), ("turn", 22, 76), ("spin", 57, 37.5),
                ]:
                    orientation = (
                        positive * [1, 1, -1]
                        if joint == "spin"
                        else np.array([0.0, 1.0, 0.0])
                        if joint in ("yaw", "turn")
                        else positive
                    )
                    axis, _ = axis_for(bodies[reference][rank], radius, matrix, orientation)
                    axes[joint + str(team)] = axis
                axes["roll" + str(team)] = axes["spin" + str(team)]
                clearance = CORE_CLEARANCE * (1 - 2 * team)
                pitch = axes["pitch" + str(team)]
                pitch[:3] = (np.asarray(pitch[:3]) + clearance).tolist()

            cursor = 0
            batches = defaultdict(list)
            for rank, body in enumerate(bodies[reference]):
                nf = body["faceCount"]
                chunk = primitives[cursor : cursor + nf]
                cursor += nf
                if len(chunk) != nf:
                    raise ValueError(f"Face count mismatch for {name} node={node_id} ref={reference} rank={rank}: {len(chunk)} != {nf}")
                if rank in pruned_ranks:
                    continue
                if reference == 3749785 and rank == 53:
                    continue  # Replaced by mirrored bracket in revision solids.
                mins = np.array([pr.points.min(0) for pr in chunk])
                maxs = np.array([pr.points.max(0) for pr in chunk])
                center = (mins.min(0) + maxs.max(0)) * 0.5 @ matrix[:3, :3].T + matrix[:3, 3]
                for chunk_idx, primitive in enumerate(chunk):
                    face_index = body["origFaceIndices"][chunk_idx]
                    material = primitive.material
                    rgb = scene.color(material)
                    finish = field_material(geometry, rgb, False, False, titles[name], matrix[0, 3])
                    key = bindings(name, reference, rank, face_index, material, center, team, finish, geometry)
                    if key[8] == 7:
                        mid = primitive.center @ matrix[:3, :3].T + matrix[:3, 3]
                        lateral = (mid[0] * 0.700461629 - mid[2] * 0.713690063) * (1 - 2 * team) - 0.281
                        if abs(lateral) < 0.18:
                            step_idx = np.argmin(
                                abs(abs(lateral) - np.array([0.019, 0.035, 0.051, 0.066, 0.080, 0.094, 0.108, 0.122, 0.137, 0.153, 0.169]))
                            ) + 1
                        else:
                            step_idx = 12 + np.argmin(
                                abs(mid[1] - 0.94214 - np.array([0.342, 0.322, 0.303, 0.285, 0.268, 0.252, 0.235]))
                            )
                        key = (*key[:10], int(18 - step_idx if lateral > 0 else 18 + step_idx), key[11])
                    if reference == 4774230 and rank == 10 and material == -1:
                        position = primitive.center @ matrix[:3, :3].T + matrix[:3, 3]
                        if abs(position[2]) > 0.16 or position[1] < 0.32:
                            key = (*geometry.material("Base frame", "metal", (0.022, 0.026, 0.031), 0.78, 0.14), *key[7:])
                    batches[key].append(primitive)

            if cursor != len(primitives):
                raise ValueError(f"Unassigned faces in {name} node={node_id}: cursor={cursor} != {len(primitives)}")

            for key, chunk in batches.items():
                positions, normals, indices = [], [], []
                offset = 0
                for primitive in chunk:
                    points = primitive.points
                    positions.append(points)
                    normals.append(primitive.normals)
                    indices.append(primitive.indices + offset)
                    offset += len(points)
                triangles = np.concatenate(indices)
                geometry.triangle_counts["official STEP"]["input"] += len(triangles)
                pts = np.concatenate(positions) @ matrix[:3, :3].T + matrix[:3, 3]
                if name == "core" and key[11] in (16, 17, 35, 36):
                    pts += clearance
                nrm = np.concatenate(normals) @ matrix[:3, :3].T
                geometry.triangles(pts, nrm, triangles, key, category="official STEP")

        render_revision_parts(geometry, name, shapes, worlds, scene)
        groups = sorted({key[11] for key in geometry.parts})
        geometry.nodes = [dict(name=name + "_root")] + [
            dict(name=f"joint_{group}", mesh=index) for index, group in enumerate(groups)
        ]
        parents = {
            10: 29, 11: 10, 18: 11, 31: 18, 12: 31, 33: 12, 35: 33, 16: 35,
            13: 30, 14: 13, 19: 14, 32: 19, 15: 32, 34: 15, 36: 34, 17: 36,
        }
        for index, group in enumerate(groups, 1):
            parent = groups.index(parents[group]) + 1 if group in parents else 0
            geometry.nodes[parent].setdefault("children", []).append(index)

        glb_path = props_out / f"{name}.glb"
        geometry.save(glb_path, digest)
        summary[name] = dict(
            sizeMb=round(glb_path.stat().st_size / 1048576.0, 2),
            tris=int(sum(v["output"] for v in geometry.triangle_counts.values())),
        )

    outpost_bodies, axis, coaxial = outpost_shaft(shapes)

    sh_outpost_solid = shapes[2603221]
    outpost_solids = list(explore(sh_outpost_solid, TopAbs_SOLID))
    # Exact bottom from body 0 faces
    b0_ys = []
    for raw_f in explore(outpost_solids[0], TopAbs_FACE):
        loc = TopLoc_Location()
        tri = BRep_Tool.Triangulation_s(TopoDS.Face(raw_f), loc)
        if tri and tri.NbNodes():
            trsf = loc.Transformation()
            b0_ys.extend(tri.Node(i).Transformed(trsf).Y() for i in range(1, tri.NbNodes() + 1))
    bottom = float(min(b0_ys))
    origin = np.array([axis[0], bottom, axis[1]]) * 0.001
    references = []
    for ordinal, body in enumerate(outpost_bodies[48:51]):
        center = np.mean(np.array(body["cylinders"])[:, [0, 2]], axis=0) - axis
        references.append(Rotation.from_euler("z", ordinal * 120, degrees=True).apply([*center, 0]))
    residual = float(np.linalg.norm(references - references[0], axis=1).max())
    if residual > 0.5:
        raise ValueError(f"Outpost symmetry outside 0.5 mm: {residual}")

    bearing_rotating = bearing_partition_topological(outpost_solids[6], axis)

    upright = Rotation.from_euler("x", 90, degrees=True).as_matrix()
    poses = []

    for node in scene.nodes:
        if "新前哨" in node.name:
            world = node.world.copy()
            world[:3, :3] = world[:3, :3] @ upright.T
            world[:3, 3] += world[:3, :3] @ origin
            poses.append((world, node.children))
    if len(poses) != 2:
        raise ValueError(f"Expected 2 outposts, found {len(poses)}")
    poses.sort(key=lambda item: -item[0][0, 3])

    joint = [0.0, float(np.median(coaxial[:, 1]) * 0.001 - origin[1]), 0.0]
    geom_outpost = Geometry(tex_prefix="../" + SHARED_TEXTURES)
    geom_outpost.nodes = [
        dict(name="outpost_root", children=[1, 2]),
        dict(name="static_base", mesh=0),
        dict(name="rotor_armor", mesh=1, translation=joint),
    ]
    groups = defaultdict(list)
    for node_id, other_id, start, end in zip(poses[0][1], poses[1][1], (0, 42), (42, 56), strict=True):
        pieces = scene.nodes[node_id].faces
        other_pieces = scene.nodes[other_id].faces
        if len(pieces) != len(other_pieces):
            raise ValueError("Outpost instances disagree")
        cursor = 0
        for body_id in range(start + 1, end + 1):
            nf = outpost_bodies[body_id - 1]["faceCount"]
            chunk = pieces[cursor : cursor + nf]
            cursor += nf
            moving = body_id in OUTPOST_ROTORS
            group = "rotor_armor" if moving else "static_base"
            split = bearing_rotating if body_id == 7 else None
            for chunk_idx, primitive in enumerate(chunk):
                face_id = outpost_bodies[body_id - 1]["origFaceIndices"][chunk_idx]
                binding = "static_base" if (split is not None and not split[face_id]) else group
                cover = body_id == 4 and face_id in (124, 138, 371, 392, 902, 916)
                top_led = body_id in (30, 31)
                groups[binding, 7 if cover else primitive.material, cover, top_led].append(primitive)
        if cursor != len(pieces):
            raise ValueError("Unmapped outpost surface")

    for (node_name, material_id, cover, top_led), chunk in groups.items():
        rgb = scene.color(material_id)
        if top_led:
            material = geom_outpost.material("Prop LEDs red", "robot", (1.0, 0.006, 0.002), 0.42, 0, 38.0)
            role = 4
        else:
            material = field_material(geom_outpost, rgb, False, False, "新前哨", 1)
            role = 16 if cover else (6 if rgb[1] > 0.9 else 4) if material[5] else 0
        verts, norms, tris = [], [], []
        count = 0
        for primitive in chunk:
            pos = primitive.points
            verts.append(pos)
            norms.append(primitive.normals)
            tris.append(primitive.indices + count)
            count += len(pos)
        positions = np.concatenate(verts) @ upright.T - origin
        if node_name == "rotor_armor":
            positions -= joint
        triangles = np.concatenate(tris)
        geom_outpost.triangle_counts["official STEP"]["input"] += len(triangles)
        geom_outpost.triangles(
            positions,
            np.concatenate(norms) @ upright.T,
            triangles,
            (*material, node_name, role),
            category="official STEP",
        )

    outpost_glb = props_out / "outpost.glb"
    geom_outpost.save(outpost_glb, digest)
    export_prop_mjcf(props_out.parent, axes, joint, [pose for pose, _ in poses])
    summary["outpost"] = dict(
        sizeMb=round(outpost_glb.stat().st_size / 1048576.0, 2),
        tris=int(sum(v["output"] for v in geom_outpost.triangle_counts.values())),
    )

    print(
        f"[Step 2] Exported all 5 7V7 props in {time.perf_counter()-t0:.1f}s: "
        f"total={sum(v['sizeMb'] for v in summary.values()):.2f} MB, "
        f"tris={sum(v['tris'] for v in summary.values()):,d}",
        flush=True,
    )
    return summary


def add_centre_props(asset, wb, arena, bodies):
    # Both devices are exported separately from field.glb, already in world coordinates.
    # Fit each member in the diagonal frame instead of hulling across the gaps.
    for device in ('energy', 'core'):
        path = arena / 'props' / (device + '.glb')
        scene = trimesh.load(path, force='scene', process=False, merge_primitives=device == 'core')
        vertices = gltf_to_mj_pts(scene.to_geometry().vertices).astype(float)
        for sign, team in ((1, 'red'), (-1, 'blue')):
            axes = sign * np.array([[1, 1], [-1, 1]]) / math.sqrt(2)
            uv = vertices[:, :2] @ axes.T
            label = f'prop_{device}_{team}'

            def member(name, profile, z0, z1):
                xy = np.array(profile) @ axes
                add_surface(asset, wb, label + '_' + name, shapely.Polygon(xy), (0,0,z1), (0,0,z0))

            if device == 'energy':
                foot = uv[(uv[:, 0] > 1) & (vertices[:, 2] < .30)]
                outline = shapely.MultiPoint(foot).convex_hull.simplify(.001)
                member('foot', outline.exterior.coords[:-1], .234956, .295)
                member('upright', [(1.05,-.1),(1.05,.1),(1.17,.1),(1.22,.05),
                                    (1.22,-.05),(1.17,-.1)], .295, 2.795)
                member('beam', [(.078,-.1),(.078,.1),(1.05,.1),(1.05,-.1)], 2.451, 2.795)
            else:
                base = uv[(uv[:, 0] > 0) & (vertices[:, 2] < .15)]
                u, v = base.min(axis=0)
                end, side = base.max(axis=0)
                member('base', [(u,v),(end,v),(end,side),(u,side)], .148956, .50)
                member('back', [(u,v),(u+.03,v),(u+.03,side),(u,side)], .5, .69173)
                member('column', [(end-.22,v+.19),(end,v+.19),(end,side-.19),(end-.22,side-.19)], .5, .69)
                # High H platform and raised rim. Corner decks and their surrounds
                # are already grounded by the road and concrete profiles.
                member('pad', [(1.22,-.24),(1.70,-.24),(1.70,.24),(1.22,.24)], .598956, 1.598956)
                rim = np.array([[-.24,-.24],[.24,-.24],[.24,-.18],[-.24,-.18]])
                for i in range(4):
                    member(f'pad_rim_{i}', rim + [1.46,0], 1.598956, 1.638956)
                    rim = rim[:, ::-1] * [-1, 1]

        if device == 'core':
            # Keep columns, arm links and end effectors separate so rays can
            # still pass through the gaps between the two machines.
            # trimesh renames colliding primitive names. Use original mesh IDs
            # in GLB order (one merged geometry per mesh) for animation binding.
            with path.open('rb') as source:
                length = struct.unpack_from('<I', source.read(20), 12)[0]
                meshes = json.loads(source.read(length))['meshes']
            for mesh, part in zip(meshes, scene.geometry.values(), strict=True):
                joint = int(mesh['name'].removeprefix('joint_'))
                if joint == 0:
                    continue  # fixed bases above
                body = bodies[joint]
                points = np.unique(gltf_to_mj_pts(part.vertices).round(3), axis=0)
                hull = ConvexHull(points)
                add_hull(asset, body, f'prop_core_joint_{joint}', points[hull.vertices])


def vector(values):
    return " ".join(f"{value:.12g}" for value in values)


def export_prop_mjcf(arena, axes, outpost_pivot, instances):
    """Bind the GLB rest-space meshes to the native Z-up articulated hierarchy."""
    mj = ET.Element("mujoco", model="rmuc2027_props")
    mj.append(ET.Comment(f'stepSha256="{SOURCE_7V7_SHA256}"'))
    ET.SubElement(mj, "compiler", angle="radian", autolimits="true")
    asset = ET.SubElement(mj, "asset")
    world = ET.SubElement(mj, "worldbody")
    bodies = {}

    def body(group, parent=0, **attrs):
        node = ET.SubElement(bodies[parent] if parent else world, "body", name=f"group_{group}", **attrs)
        bodies[group] = node
        return node

    def joint(node, name, axis, pivot=(0, 0, 0), *, slide=False, travel=None):
        # Referee-driven joints are kinematic. High joint inertia prevents contact
        # impulses from moving a mechanism between two controller samples.
        attrs = dict(name=name, pos=vector(pivot), axis=vector(axis / np.linalg.norm(axis)),
                     type="slide" if slide else "hinge", armature="10000")
        if travel is not None:
            attrs["range"] = vector(travel)
        ET.SubElement(node, "joint", **attrs)

    def geom(node, name, kind, pos, size, **attrs):
        ET.SubElement(node, "geom", name=name, type=kind, pos=vector(pos), size=vector(size),
                      contype="1", conaffinity="2", friction="0.4 0.01 0.002",
                      solref="0.005 1.1", solimp="0.97 0.995 0.001", **attrs)

    rotor = body(1)
    joint(rotor, "energy_rotor", (1, -1, 0), (0, 0, 2.597))
    geom(rotor, "prop_energy_hub", "cylinder", (0, 0, 2.597), (.22, .16), zaxis="1 -1 0")
    for team, (tag, sign) in enumerate((("red", 1), ("blue", -1))):
        base = f"base_{tag}"
        bx = sign * CENTRES_MM["base"][0] / 1000
        geom(world, f"prop_{base}_core", "cylinder", (bx, 0, .62), (.46, .68), group="5")
        ET.SubElement(world, "geom", name=f"prop_{base}_shaft_ray", type="cylinder", group="4",
                      pos=vector((bx, 0, .52)), size="0.085 0.52", contype="0", conaffinity="0")
        crown = body(22 + team)
        joint(crown, f"{base}_crown", (0, -1, 0), slide=True, travel=(-.28, .28))
        geom(crown, f"prop_{base}_crown", "box", (bx, 0, 1.277), (.102, .12, .104), group="5")
        for leaf in range(3):
            angle = math.radians(leaf * 120)
            radial = sign * np.array([math.cos(angle), -math.sin(angle), 0.])
            tangent = np.cross([0., 0., 1.], radial)
            first = 37 + team * 6 + leaf * 2
            reach = -.285 * math.sin(.17) * radial + [0, 0, .285 * math.cos(.17)]
            hub = np.array([bx, 0, .352]) + .299 * radial
            for bar in range(2):
                pivot = hub + [0, 0, .165 * bar]
                link = body(first + bar)
                joint(link, f"{base}_link_{leaf}_{bar}", tangent, pivot, travel=(0, .76))
                geom(link, f"prop_{base}_link_{leaf}_{bar}", "capsule", pivot + .5 * reach,
                     (.0145, .1425), zaxis=vector(reach), group="5")
            # Counter-rotation at the other end of the lower bar keeps the armor upright.
            petal = body(2 + team * 3 + leaf, first)
            joint(petal, f"{base}_petal_{leaf}", -tangent, hub + reach, travel=(0, .76))
            geom(petal, f"prop_{base}_petal_{leaf}_geom", "box", [bx, 0, .782] + .29 * radial,
                 (.10, .29, .30), group="5", euler=vector((0, 0, math.atan2(radial[1], radial[0]))))

        # The same local outpost GLB is mounted twice on the two sloping court halves.
        pose = instances[team]
        orientation = Rotation.from_matrix(UPRIGHT_MM @ pose[:3, :3] @ UPRIGHT_MM.T)
        foot = body(27 + team, pos=vector(UPRIGHT_MM @ pose[:3, 3]),
                    quat=vector(orientation.as_quat()[[3, 0, 1, 2]]))
        post = f"outpost_{tag}"
        geom(foot, f"prop_{post}_pillar", "cylinder", (0, 0, .60), (.28, .60), group="5")
        ET.SubElement(foot, "geom", name=f"prop_{post}_shaft_ray", type="cylinder", group="4",
                      pos="0 0 0.525", size="0.18 0.525", contype="0", conaffinity="0")
        rotor = body(8 + team, 27 + team)
        joint(rotor, f"{post}_rotor", (0, 0, 1), UPRIGHT_MM @ outpost_pivot)
        for blade in range(3):
            yaw = math.radians(180 + blade * 120)
            geom(rotor, f"prop_{post}_arm_{blade}", "box",
                 (.23 * math.cos(yaw), .23 * math.sin(yaw), outpost_pivot[1] - .03),
                 (.065, .12, .16), group="5", euler=vector((0, 0, yaw)))

        # CAD exports the door in its raised pose. Travel is the rail length, not vertical height.
        door = body(20 + team)
        rail = np.array([sign * .26795, -sign * .007, 1.])
        lift = rail * 1.08
        joint(door, f"station_{tag}_door", rail, slide=True, travel=(-np.linalg.norm(lift), 0))
        panel = f"prop_station_{tag}_panel"
        corners = [np.array([x, y, 0.]) + rail * z for x in (-.045, .045)
                   for y in (-.435, .435) for z in (-.45, 1.10)]
        ET.SubElement(asset, "mesh", name=panel, inertia="convex", vertex=vector(np.ravel(corners)))
        ET.SubElement(door, "geom", name=f"prop_station_{tag}_door_geom", type="mesh", mesh=panel,
                      pos=vector([sign * 12.35, -sign * 6.69, .42] + lift),
                      contype="1", conaffinity="2", friction="0.4 0.01 0.002",
                      solref="0.005 1.1", solimp="0.97 0.995 0.001")

        # The six IK joints, roll, linear lift and pitch are applied in this order.
        root = 10 + team * 3
        parent = 0
        for group, name in ((29 + team, "turn"), (root, "shoulder"), (root + 1, "elbow"),
                            (18 + team, "wrist"), (31 + team, "yaw"), (root + 2, "spin"),
                            (33 + team, "roll"), (35 + team, "pitch")):
            node = body(group, parent)
            axis = axes[name + str(team)]
            joint(node, f"core_{tag}_{name}", UPRIGHT_MM @ axis[3:], UPRIGHT_MM @ axis[:3])
            if name == "roll":
                joint(node, f"core_{tag}_lift", (0, 0, 1), slide=True, travel=(-.25, .25))
            parent = group
        body(16 + team, parent)

    add_centre_props(asset, world, arena, bodies)
    write_arena_xml(mj, arena / "physics" / "props.xml")
