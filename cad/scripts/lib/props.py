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

from OCP.BRep import BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Surface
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
from OCP.TopAbs import TopAbs_FACE, TopAbs_REVERSED, TopAbs_SHELL, TopAbs_SOLID
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS

from . import armor
from .armor import T_GL_7V7, UPRIGHT_MM, placed
from .derived import add_surface, add_hull, gltf_to_mj_pts, write_arena_xml
from .occt_gltf import SHARED_TEXTURES, Geometry, field_material, bbox_of, explore, make_mesh_params, surface_normals


SOURCE_7V7_SHA256 = "c41256f923d4f9e4abd72b41892f5a75a8a5c6e9533e7e9a33cade7ea45ad352"
CORE_CLEARANCE = 0.006 * np.array([0.713690063, 0.0, 0.700461629])

NODES = {
    "base": [(389, 4998292), (390, 4998297), (386, 4998292), (387, 4998297)],
    "station": [(128, 3744433), (129, 3744438), (230, 3744433), (231, 3744438)],
    "energy": [(6, 1271427), (7, 1271432)],
    "core": [(12, 1920905), (13, 1920910), (15, 1920905), (16, 1920910)],
    "outpost": [(30, 2583745), (31, 2583750), (27, 2583745), (28, 2583750)],
}

PROP_REPS = {
    name: [(parts[0][1], TopAbs_SOLID), (parts[1][1], TopAbs_SHELL)]
    for name, parts in NODES.items()
}

PROP_CN_NAMES = {
    "base": "基地",
    "station": "飞镖发射站",
    "core": "科技核心",
    "energy": "能量机关",
    "outpost": "前哨站",
}

CENTRES_MM = {
    "base": np.array([11611.0, 0.0, 0.0]),
    "station": np.array([13149.0, -6708.0, 0.0]),
    "energy": np.array([0.0, 0.0, 0.0]),
    "core": np.array([0.0, 0.0, 0.0]),
    "outpost": np.array([0.0, 0.0, 0.0]),
}


def joint_for(reference: int, rank: int, team: int) -> int:
    if reference == 4998292:
        if rank in (6, 7, 8):
            return 2 + 3 * team + {6: 0, 7: 2, 8: 1}[rank]
        if rank >= 18:
            return 22 + team
    if reference == 4998297:
        if 56 <= rank < 86:
            return 2 + 3 * team + (0 if rank < 66 else 2 if rank < 76 else 1)
        if rank >= 307:
            return 22 + team
    if (reference == 3744433 and 46 <= rank <= 60) or (reference == 3744438 and 339 <= rank <= 362):
        return 20 + team
    if reference == 1271427:
        return int(9 <= rank <= 108)
    if reference == 1271432:
        return int(6 <= rank <= 25 or 29 <= rank <= 677)
    if reference in (1920905, 1920910):
        from . import tech_core
        return tech_core.joint_for(reference, rank, team)
    # The V1.1.0 hub has a separate solid, including the three complete armors.
    if (reference == 2583745 and rank == 6) or (reference == 2583750 and 85 <= rank <= 170):
        return 8 + team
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
    if name == "base":
        if reference == 4998292 and rank == 0 and material == -1:
            finish = geometry.material("Base insignia", "metal", (0.38, 0.39, 0.42), 0.78, 0.14)
        elif reference == 4998292 and rank <= 4:
            finish = geometry.material("Official prop finish", "metal", (0.025, 0.03, 0.039), 0.78, 0.14)
        elif reference == 4998292 and rank in (20, 21):
            role = 15  # Team-color lenses on the moving dart detector.
            finish = geometry.material("Dart detector lenses", "robot", color, 0.42, 0, 18.0)
        elif reference == 4998292 and rank == 22 and material == 14:
            role = 5
        elif reference == 4998292 and rank in (6, 7, 8) and face_index == 870:
            role = 2
        elif material in (-1, 26, 27, 28, 29) or finish[5] or max(finish[2]) > 0.65:
            finish = geometry.material("Official prop finish", "metal", (0.023, 0.026, 0.032), 0.68, 0.14)
    elif name == "station":
        if reference == 3744433 and rank == 60:
            finish = geometry.material("Door bracket", "metal", (0.014, 0.017, 0.023), 0.62, 0.24)
        elif reference == 3744433 and rank == 49 and material == -1:
            if face_index in (1398, 1399):
                finish = geometry.material("Prop LEDs white R", "robot", (1.0, 1.0, 1.0), 0.55, 0, 14.0)
                role = 11
            else:
                finish = geometry.material("Official prop finish", "metal", (0.009, 0.011, 0.017), 0.72, 0.13)
        elif finish[5]:
            finish = geometry.material("Station paint", "metal", color, 0.69, 0.05)
    elif name == "energy" and (finish[5] or (reference == 1271427 and 9 <= rank <= 108 and rank % 10 == 5)):
        team = int(center[0] + center[2] < 0)
        horizontal = (center[0] - center[2]) / np.sqrt(2)
        vertical = center[1] - 2.599
        slot = 5 if np.hypot(horizontal, vertical) < 0.16 else round(np.arctan2(horizontal, vertical) * 5 / (2 * np.pi)) % 5
        color = (0.008, 0.055, 1.0) if team else (1.0, 0.006, 0.002)
        role = 1 if finish[5] else 14
        finish = geometry.material("Prop LEDs " + ("blue" if team else "red"), "robot", color, 0.42, 0, 18.0 if slot == 5 else 28.0)
    return (*finish, f"joint_{group}", role, team, slot, group)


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
        source = list(explore(shapes[3744433], TopAbs_SOLID))[60]
        reflection = gp_Trsf()
        reflection.SetMirror(gp_Ax2(gp_Pnt(0, 0, 0), gp_Dir(1, 0, 0)))
        mirrored = BRepBuilderAPI_Transform(source, reflection, False).Shape()
        world = worlds[128]
        orient = UPRIGHT_MM @ world[:3, :3] @ UPRIGHT_MM.T
        offset = UPRIGHT_MM @ world[:3, 3] * 1000.0 - CENTRES_MM[name]
        yield "可动_滑块镜像支架", 20, 0, placed(mirrored, orient, offset)
        for label, z, role in [("灯箱背板", 1323, 0), ("乳白扩散罩", 1315, 13)]:
            yield "固定_内顶" + label, 0, role, placed(extrusion([170, 390, 8]), identity, [130, 0, z])
        return
    if name != "base":
        return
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


def render_revision_parts(geometry, name: str, shapes: dict, worlds: dict):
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
            for raw in explore(shape, TopAbs_FACE):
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
                geometry.triangles(points, normals, triangles, default, category="revision solids")


def is_whitelisted_protected(prop, ref, rank, diag_mm, limit):
    # Retain whole interiors, optical/electrical modules, and all moving hardware.
    # Never run the enclosed-fastener test on a tower or the articulated core.
    if prop in ("base", "outpost", "core") or diag_mm >= limit:
        return True
    return joint_for(ref, rank, 0) != 0


def analyze_hidden_fasteners(shapes: dict, max_fastener_diag_mm: float = 36.0):
    """
    Step 1 STEP-level solid/shell visibility analyzer.
    Test small static parts against the station and energy housings in local millimetres.
    Preserve the base, outpost and core assemblies in full.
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
                if is_whitelisted_protected(prop, ref, rank, diag, max_fastener_diag_mm):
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


def _build_body_topology(shapes: dict, reps: dict):
    """Extract per-body meshed-face maps and analytic cylinder axes directly from in-memory OCCT B-Reps."""
    bodies = defaultdict(list)
    for ref, kind in reps.items():
        sh = shapes[ref]
        for body in explore(sh, kind):
            cylinders = []
            face_count = 0
            for raw_f in explore(body, TopAbs_FACE):
                face = TopoDS.Face(raw_f)
                surf = BRepAdaptor_Surface(face)
                if surf.GetType() == GeomAbs_Cylinder:
                    cyl = surf.Cylinder()
                    cylinders.append([*cyl.Location().Coord(), *cyl.Axis().Direction().Coord(), cyl.Radius()])
                loc = TopLoc_Location()
                tri = BRep_Tool.Triangulation_s(face, loc)
                if tri and tri.NbTriangles() > 0:
                    face_count += 1
            bodies[ref].append(dict(faceCount=face_count, cylinders=cylinders))
    return bodies


def outpost_shaft(shapes):
    bodies = _build_body_topology(shapes, dict(PROP_REPS["outpost"]))
    solids = bodies[2583745]
    if len(solids) != 13 or len(bodies[2583750]) != 223:
        raise ValueError("Unexpected 261201 outpost topology")
    cylinders = np.array(solids[6]["cylinders"])
    bearings = cylinders[(np.abs(cylinders[:, 4]) > .999999) & np.isclose(cylinders[:, 6], 41)]
    if len(bearings) != 2 or np.ptp(bearings[:, :3], axis=0).max() > .001:
        raise ValueError("Outpost 41 mm shaft is not concentric")
    center = bearings[:, :3].mean(axis=0)
    foot = next(explore(shapes[2583745], TopAbs_SOLID))
    origin = outpost_origin(foot, center[[0, 2]])
    return bodies, origin, (center - origin) * .001


def outpost_origin(foot, axis):
    # Exact local foot plane shared by inspection STEP and GLB. Avoid BRep bounding-box padding.
    bottom = []
    for raw in explore(foot, TopAbs_FACE):
        loc = TopLoc_Location()
        mesh = BRep_Tool.Triangulation_s(TopoDS.Face(raw), loc)
        if mesh and mesh.NbNodes():
            trsf = loc.Transformation()
            bottom.extend(mesh.Node(i).Transformed(trsf).Y() for i in range(1, mesh.NbNodes() + 1))
    return np.array([axis[0], min(bottom), axis[1]])


def patched_components(prop, shapes, worlds, pruned_map, labels):
    """Place the same revision solids and joint members into the local inspection STEP."""
    if prop == "outpost":
        _, origin, _ = outpost_shaft(shapes)
    for (node, ref), (_, kind) in zip(NODES[prop][:2], PROP_REPS[prop], strict=True):
        world = worlds[node]
        rotation = UPRIGHT_MM @ world[:3, :3] @ UPRIGHT_MM.T
        offset = UPRIGHT_MM @ world[:3, 3] * 1000 - CENTRES_MM[prop]
        if prop == "outpost":
            rotation, offset = UPRIGHT_MM, -UPRIGHT_MM @ origin
        for rank, shape in enumerate(explore(shapes[ref], kind)):
            if rank in pruned_map[prop][str(ref)] or (ref == 3744433 and rank == 53):
                continue
            group = joint_for(ref, rank, 0)
            title = labels.get(group, "固定_底座外框")
            if prop == "outpost":
                title = "可动_转子与装甲" if group == 8 else "固定_立柱与底座"
            if ref == 4998292 and rank in (15, 16, 17):
                title = "固定_上圈点阵装甲"
                if rank == 17:
                    for index in range(3):
                        turn = Rotation.from_euler("z", -120 * index, degrees=True).as_matrix()
                        yield f"内部_下圈点阵装甲_{index+1}", placed(shape, turn @ rotation, turn @ (offset - [0, 0, 397.7]))
            corr = UPRIGHT_MM @ CORE_CLEARANCE * 1000 if prop == "core" and group in (16, 35) else 0
            yield title + ("_实体" if kind == TopAbs_SOLID else "_曲面") + str(rank + 1), placed(shape, rotation, offset + corr)
    for label, _, _, shape in revision_parts(prop, shapes, worlds):
        yield label, shape


def _chunks(node, topology):
    cursor = 0
    for rank, body in enumerate(topology):
        count = body["faceCount"]
        chunk = node.faces[cursor:cursor + count]
        if len(chunk) != count:
            raise ValueError(f"Truncated {node.name} at body {rank}")
        yield rank, chunk
        cursor += count
    if cursor != len(node.faces):
        raise ValueError(f"Unmapped {node.name} surfaces")


def _geometry_batches(geometry, batches, matrix, pivot=None):
    for key, chunk in batches.items():
        offsets = np.cumsum([0] + [len(face.points) for face in chunk[:-1]])
        triangles = np.concatenate([face.indices + k for k, face in zip(offsets, chunk, strict=True)])
        points = np.concatenate([face.points for face in chunk]) @ matrix[:3, :3].T + matrix[:3, 3]
        if key[7] == "rotor_armor":
            points -= pivot
        normals = np.concatenate([face.normals for face in chunk]) @ matrix[:3, :3].T
        geometry.triangle_counts["official STEP"]["input"] += len(triangles)
        geometry.triangles(points, normals, triangles, key, category="official STEP")


def _base_module(geometry, chunk, matrix, team, slot, assets_dir):
    # The middle module and its two siblings share a B-Rep, but the ordering
    # of two seam faces differs. Locate the optical face by its STEP geometry.
    screen, = (face for face in chunk if len(face.points) == 56 and len(face.indices) == 54
               and np.linalg.norm(np.ptp(face.points, axis=0)) > .14)
    armor.add_screen(geometry, screen, matrix, "base", slot, team)
    finish = geometry.material("Armor housing", "robot", armor.BODY, .55, .6)
    key = (*finish, "joint_0", 0, team, 0, 0)
    _geometry_batches(geometry, {key: [f for f in chunk if f is not screen]}, matrix)
    if team == 0 and slot == 0:
        armor.export_shared_module(assets_dir, chunk, screen, T_GL_7V7 @ matrix)
        # The inner set is a three-way copy of the forward module. Preserve
        # the measured clocking of the original, including its cable exit.
        source_axes, source = armor.plate_frame(armor.MOUNTS["base"]["red"][0])
        for side, mounts in enumerate(armor.MOUNTS["base"].values()):
            for i, mount in enumerate(mounts[3:], 3):
                axes, dest = armor.plate_frame(mount)
                rotation = axes @ source_axes.T
                local = np.eye(4)
                local[:3, :3] = UPRIGHT_MM.T @ rotation @ UPRIGHT_MM
                local[:3, 3] = UPRIGHT_MM.T @ (dest - rotation @ source) * .001
                _base_module(geometry, chunk, T_GL_7V7 @ local @ T_GL_7V7 @ matrix, side, i, assets_dir)


def _export_fixed(scene, name, assets_dir):
    titles = {"base": "基地_261201", "station": "/飞镖发射井/", "energy": "能量机关"}
    geometry = Geometry(tex_prefix="../" + SHARED_TEXTURES)
    bodies = _build_body_topology(scene.shapes, dict(PROP_REPS[name]))
    for node_id, ref in NODES[name]:
        node = scene.nodes[node_id]
        matrix = node.world
        team = int(matrix[0, 3] < 0)
        pruned = set(scene.pruned[name][str(ref)])
        batches = defaultdict(list)
        for rank, chunk in _chunks(node, bodies[ref]):
            if rank in pruned or (ref == 3744433 and rank == 53):
                continue
            if ref == 4998292 and rank in (15, 16, 17):
                slot = (2, 1, 0)[rank - 15] if not team else (1, 2, 0)[rank - 15]
                _base_module(geometry, chunk, matrix, team, slot, assets_dir)
                continue
            mins = np.array([pr.points.min(0) for pr in chunk])
            maxs = np.array([pr.points.max(0) for pr in chunk])
            center = (mins.min(0) + maxs.max(0)) * .5 @ matrix[:3, :3].T + matrix[:3, 3]
            for index, face in enumerate(chunk):
                rgb = scene.color(face.material)
                finish = field_material(geometry, rgb, False, False, titles[name], matrix[0, 3])
                key = bindings(name, ref, rank, index, face.material, center, team, finish, geometry)
                if ref == 4998292 and rank == 0 and face.material == -1:
                    position = face.center @ matrix[:3, :3].T + matrix[:3, 3]
                    if abs(position[2]) > .16 or position[1] < .32:
                        key = (*geometry.material("Base frame", "metal", (.022, .026, .031), .78, .14), *key[7:])
                batches[key].append(face)
        _geometry_batches(geometry, batches, matrix)
    render_revision_parts(geometry, name, scene.shapes, [node.world for node in scene.nodes])
    groups = sorted({key[11] for key in geometry.parts})
    geometry.nodes = [dict(name=name + "_root", children=list(range(1, len(groups) + 1)))] + [
        dict(name=f"joint_{group}", mesh=index) for index, group in enumerate(groups)
    ]
    geometry.transform_to_red_bottom_left(28.0, 15.0)
    return geometry


def _rotor_contacts(faces, origin):
    """Fit each moving arm outside the central 180 mm bearing in its own radial frame."""
    points = (np.concatenate([face.points for face in faces]) @ UPRIGHT_MM.T - origin * .001) @ UPRIGHT_MM.T
    contacts = []
    for mount in armor.MOUNTS["outpost"]:
        nx, ny, _ = mount["normal"]
        yaw = math.atan2(ny, nx)
        basis = Rotation.from_euler("z", yaw).as_matrix()
        local = points @ basis
        arm = local[local[:, 0] > .18]
        low, high = arm.min(0), arm.max(0)
        # The three arms have different elevations. Include their support all
        # the way to the shaft, even where there is no vertex at the junction.
        low[0] = .18
        contacts.append((basis @ ((low + high) * .5), (high - low) * .5, yaw))
    return contacts


def _export_outpost(scene):
    bodies, origin, pivot = outpost_shaft(scene.shapes)
    poses = []
    for node_id, _ in NODES["outpost"][::2]:
        world = scene.nodes[node_id].world.copy()
        world[:3, :3] = world[:3, :3] @ UPRIGHT_MM.T
        world[:3, 3] += world[:3, :3] @ origin * .001
        poses.append(T_GL_7V7 @ world)
    matrix = np.eye(4)
    matrix[:3, :3] = UPRIGHT_MM
    matrix[:3, 3] = -origin * .001
    geometry = Geometry(tex_prefix="../" + SHARED_TEXTURES)
    geometry.nodes = [dict(name="outpost_root", children=[1, 2]), dict(name="static_base", mesh=0),
                      dict(name="rotor_armor", mesh=1, translation=pivot.tolist())]
    # These faces belong to the same solid as the three rotor arms. The six
    # cover faces are the front and rear diffusers of the three vertical HP bars.
    screens = {8144: 0, 1692: 1, 4382: 2}
    covers = {15, 29, 309, 323, 631, 645}
    batches = defaultdict(list)
    for node_id, ref in NODES["outpost"][:2]:
        for rank, chunk in _chunks(scene.nodes[node_id], bodies[ref]):
            rotor = joint_for(ref, rank, 0) == 8
            if ref == 2583745 and rank == 6:
                contacts = _rotor_contacts(chunk, origin)
            group = "rotor_armor" if rotor else "static_base"
            for index, face in enumerate(chunk):
                if ref == 2583745 and rank == 6 and index in screens:
                    armor.add_screen(geometry, face, matrix, "outpost", screens[index], joint=pivot)
                    continue
                role = 0
                rgb = scene.color(face.material)
                if ref == 2583745 and rank in (11, 12):
                    role = 4  # Independent team-color lenses on the dart detector.
                    rgb = scene.color(7)
                elif ref == 2583745 and rank == 7 and face.material == 14:
                    role = 6
                elif ref == 2583745 and rank == 2 and (face.material == 7 or index in covers):
                    role = 16
                    rgb = scene.color(7)
                if rotor and face.material == -1:
                    finish = geometry.material("Armor housing", "robot", armor.BODY, .55, .6)
                else:
                    finish = field_material(geometry, rgb, False, False, "前哨站_261201", 1)
                batches[(*finish, group, role)].append(face)
    _geometry_batches(geometry, batches, matrix, pivot)
    return geometry, pivot, poses, contacts


def export_7v7_props(scene, assets_dir: Path):
    from .tech_core import export_core
    t0 = time.perf_counter()
    props = assets_dir / "arenas" / "rmuc2027_7v7" / "props"
    props.mkdir(parents=True, exist_ok=True)
    axes = {}
    summary = {}
    for name in ("base", "outpost", "station", "energy", "core"):
        path = props / f"{name}.glb"
        if name == "core":
            summary[name] = export_core(scene, path, SOURCE_7V7_SHA256, axes)
            continue
        if name == "outpost":
            geometry, pivot, poses, contacts = _export_outpost(scene)
        else:
            geometry = _export_fixed(scene, name, assets_dir)
        geometry.save(path, SOURCE_7V7_SHA256)
        summary[name] = dict(sizeMb=round(path.stat().st_size / 1048576, 2),
                             tris=int(sum(v["output"] for v in geometry.triangle_counts.values())))
    export_prop_mjcf(props.parent, axes, pivot, poses, contacts)
    print(f"[Step 2] Exported 5 RMUC props in {time.perf_counter()-t0:.1f}s: {summary}", flush=True)
    return summary


def add_centre_props(asset, wb, arena, bodies):
    # Both devices are exported separately from field.glb, already in Red bottom-left world coordinates.
    # Fit each member in the diagonal frame relative to the 7V7 center (14, 7.5).
    center = np.array([14.0, 7.5])
    for device in ('energy', 'core'):
        path = arena / 'props' / (device + '.glb')
        scene = trimesh.load(path, force='scene', process=False, merge_primitives=device == 'core')
        vertices = gltf_to_mj_pts(scene.to_geometry().vertices).astype(float)
        for sign, team in ((-1, 'red'), (1, 'blue')):
            axes = sign * np.array([[1, 1], [-1, 1]]) / math.sqrt(2)
            uv = (vertices[:, :2] - center) @ axes.T
            label = f'prop_{device}_{team}'

            def member(name, profile, z0, z1):
                xy = np.array(profile) @ axes + center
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


def add_ballistic_solids(world, bodies, tag, team, sign, bx, by, contacts):
    """Inset ray surfaces use the same moving bodies as the driving hulls."""
    def ray(node, name, kind, pos, size, **attrs):
        ET.SubElement(node, "geom", name=f"prop_{name}_ray", type=kind, group="4",
                      pos=vector(pos), size=vector(size), contype="0", conaffinity="0", **attrs)

    base = f"base_{tag}"
    ray(world, f"{base}_upper", "cylinder", (bx, by, 1.183), (.060, .143))
    ray(bodies[22 + team], f"{base}_crown", "box", (bx, by, 1.2495), (.098, .116, .0765))
    for leaf in range(3):
        angle = math.radians(leaf * 120)
        radial = -sign * np.array([math.cos(angle), -math.sin(angle), 0.])
        # The three shield ribs sit between adjacent armor windows. Keep the
        # open sectors clear even for grazing shots at the bottom row.
        ray(bodies[2 + team * 3 + leaf], f"{base}_petal_{leaf}", "box",
            [bx, by, .745] + .315 * radial, (.063, .163, .244),
            euler=vector((0, 0, math.atan2(radial[1], radial[0]))))

    post = f"outpost_{tag}"
    foot = bodies[27 + team]
    ray(foot, f"{post}_hub", "cylinder", (0, 0, 1.157), (.155, .107))
    ray(foot, f"{post}_top", "cylinder", (0, 0, 1.3665), (.095, .1025))
    for blade, (center, half_extents, yaw) in enumerate(contacts):
        # End the arm behind the tilted armor, including its lower edge.
        distance = math.hypot(center[0], center[1]) - half_extents[0]
        reach = (distance - .150) / 2 + .028
        radius = .150 + reach
        ray(bodies[8 + team], f"{post}_arm_{blade}", "box",
            (radius * math.cos(yaw), radius * math.sin(yaw), center[2]),
            (reach, half_extents[1], half_extents[2]), euler=vector((0, 0, yaw)))


def export_prop_mjcf(arena, axes, outpost_pivot, instances, contacts):
    """Bind the GLB rest-space meshes to the native Z-up articulated hierarchy (Red bottom-left [0,28] x [0,15])."""
    cx, cy = 14.0, 7.5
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
    joint(rotor, "energy_rotor", (-1, 1, 0), (cx, cy, 2.597))
    geom(rotor, "prop_energy_hub", "cylinder", (cx, cy, 2.597), (.22, .16), zaxis="-1 1 0")
    for team, (tag, sign) in enumerate((("red", 1), ("blue", -1))):
        base = f"base_{tag}"
        bx = cx - sign * CENTRES_MM["base"][0] / 1000
        by = cy
        geom(world, f"prop_{base}_core", "cylinder", (bx, by, .62), (.46, .68), group="5")
        ET.SubElement(world, "geom", name=f"prop_{base}_shaft_ray", type="cylinder", group="4",
                      pos=vector((bx, by, .52)), size="0.085 0.52", contype="0", conaffinity="0")
        crown = body(22 + team)
        joint(crown, f"{base}_crown", (0, 1, 0), slide=True, travel=(-.28, .28))
        geom(crown, f"prop_{base}_crown", "box", (bx, by, 1.277), (.102, .12, .104), group="5")
        for leaf in range(3):
            angle = math.radians(leaf * 120)
            radial = -sign * np.array([math.cos(angle), -math.sin(angle), 0.])
            tangent = np.cross([0., 0., 1.], radial)
            first = 37 + team * 6 + leaf * 2
            reach = -.285 * math.sin(.17) * radial + [0, 0, .285 * math.cos(.17)]
            hub = np.array([bx, by, .352]) + .299 * radial
            for bar in range(2):
                pivot = hub + [0, 0, .165 * bar]
                link = body(first + bar)
                joint(link, f"{base}_link_{leaf}_{bar}", tangent, pivot, travel=(0, .76))
                geom(link, f"prop_{base}_link_{leaf}_{bar}", "capsule", pivot + .5 * reach,
                     (.0145, .1425), zaxis=vector(reach), group="5")
            # Counter-rotation at the other end of the lower bar keeps the armor upright.
            petal = body(2 + team * 3 + leaf, first)
            joint(petal, f"{base}_petal_{leaf}", -tangent, hub + reach, travel=(0, .76))
            geom(petal, f"prop_{base}_petal_{leaf}_geom", "box", [bx, by, .782] + .29 * radial,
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
        for blade, (center, half_extents, yaw) in enumerate(contacts):
            geom(rotor, f"prop_{post}_arm_{blade}", "box", center, half_extents,
                 group="5", euler=vector((0, 0, yaw)))
        add_ballistic_solids(world, bodies, tag, team, sign, bx, by, contacts)

        # CAD exports the door in its raised pose. Travel is the rail length, not vertical height.
        door = body(20 + team)
        rail = np.array([-sign * .26795, sign * .007, 1.])
        lift = rail * 1.08
        joint(door, f"station_{tag}_door", rail, slide=True, travel=(-np.linalg.norm(lift), 0))
        panel = f"prop_station_{tag}_panel"
        corners = [np.array([x, y, 0.]) + rail * z for x in (-.045, .045)
                   for y in (-.435, .435) for z in (-.45, 1.10)]
        ET.SubElement(asset, "mesh", name=panel, inertia="convex", vertex=vector(np.ravel(corners)))
        ET.SubElement(door, "geom", name=f"prop_station_{tag}_door_geom", type="mesh", mesh=panel,
                      pos=vector([cx - sign * 12.35, cy + sign * 6.69, .42] + lift),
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
