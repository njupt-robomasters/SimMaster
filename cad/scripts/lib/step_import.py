"""Import the three official STEP assemblies and mesh them directly in memory."""

from dataclasses import dataclass, field
from io import BytesIO
from pathlib import Path
import time

import numpy as np

from OCP.BRepMesh import BRepMesh_IncrementalMesh
from OCP.IFSelect import IFSelect_RetDone
from OCP.RWMesh import RWMesh_FaceIterator
from OCP.XCAFPrs import XCAFPrs_DocumentExplorer
from OCP.STEPCAFControl import STEPCAFControl_Reader, STEPCAFControl_Writer
from OCP.STEPControl import STEPControl_AsIs, STEPControl_Reader
from OCP.TCollection import TCollection_ExtendedString as Text
from OCP.TDataStd import TDataStd_Name
from OCP.TDocStd import TDocStd_Document
from OCP.TopAbs import TopAbs_SHELL, TopAbs_SOLID
from OCP.TopLoc import TopLoc_Location
from OCP.XCAFDoc import XCAFDoc_DocumentTool
from OCP.collections import Sequence_TDF_Label

from .occt_gltf import (
    bbox_of,
    explore,
    make_mesh_params,
    sha256_file,
)
from .props import (
    OUTPOST_ROTORS, outpost_shaft,
    CENTRES_MM,
    CORE_CLEARANCE,
    NODES,
    PROP_CN_NAMES,
    SOURCE_7V7_SHA256,
    UPRIGHT_MM,
    analyze_hidden_fasteners,
    joint_for,
    placed,
    revision_parts,
)


def read_xcaf_step(step_path: Path, stream=None):
    t0 = time.perf_counter()
    print(f"[Step 1] Reading STEP (layer-stripped XCAF): {step_path.name} ({step_path.stat().st_size / 1048576:.2f} MB)", flush=True)
    doc = TDocStd_Document(Text("MDTV-XCAF"))
    reader = STEPCAFControl_Reader()
    reader.SetColorMode(True)
    reader.SetNameMode(True)
    reader.SetLayerMode(False)  # Strip thousands of redundant empty layers!
    status = reader.ReadStream(step_path.name, stream) if stream is not None else reader.ReadFile(str(step_path))
    if status != IFSelect_RetDone:
        raise RuntimeError(f"Failed to read STEP: {step_path}")
    if not reader.Transfer(doc):
        raise RuntimeError(f"Failed to transfer XCAF doc: {step_path}")
    dt = time.perf_counter() - t0
    print(f"[Step 1] Loaded XCAF doc in {dt:.1f}s", flush=True)
    return doc


def write_xcaf_step(doc: TDocStd_Document, out_path: Path):
    out_path.parent.mkdir(parents=True, exist_ok=True)
    t0 = time.perf_counter()
    tmp = out_path.with_suffix(".tmp.stp")
    writer = STEPCAFControl_Writer()
    if not writer.Transfer(doc, STEPControl_AsIs) or writer.Write(str(tmp)) != IFSelect_RetDone:
        raise IOError(f"Failed writing patched STEP: {out_path}")
    tmp.replace(out_path)
    dt = time.perf_counter() - t0
    print(f"[Step 1] Wrote patched STEP {out_path} ({out_path.stat().st_size / 1048576:.2f} MB) in {dt:.1f}s", flush=True)
    return dt


def strip_step_layers(src_step: Path):
    # The official 7V7 file devotes more than half its size to redundant layer assignments.
    data = BytesIO()
    skipping = False
    with src_step.open("rb") as source:
        for line in source:
            if line.startswith(b"#") and b"=PRESENTATION_LAYER_ASSIGNMENT(" in line:
                skipping = True
            if not skipping:
                data.write(line)
            elif line.rstrip().endswith(b";"):
                skipping = False
    data.seek(0)
    return data


def verify_step_reopen(stp_path: Path):
    t0 = time.perf_counter()
    reader = STEPControl_Reader()
    if reader.ReadFile(str(stp_path)) != IFSelect_RetDone:
        raise RuntimeError(f"Patched STEP verification failed to read: {stp_path}")
    dt = time.perf_counter() - t0
    return dict(
        path=str(stp_path),
        sizeBytes=stp_path.stat().st_size,
        sizeMb=round(stp_path.stat().st_size / 1048576.0, 2),
        reopenSec=round(dt, 2),
        units="mm",
        coordSystem="right-handed Z-up",
    )


def triangulate(doc, dual_tolerance):
    tool = XCAFDoc_DocumentTool.ShapeTool_s(doc.Main())
    roots = Sequence_TDF_Label()
    tool.GetFreeShapes(roots)
    if dual_tolerance:
        # Mesh every shape definition once in XCAF using CAD-native dual-tolerance parameters!
        shapes_seq = Sequence_TDF_Label()
        tool.GetShapes(shapes_seq)
        visited = set()
        for i in range(1, shapes_seq.Length() + 1):
            lbl = shapes_seq.Value(i)
            if tool.IsAssembly_s(lbl) or tool.IsReference_s(lbl):
                continue
            sh = tool.GetShape_s(lbl)
            if sh.IsNull():
                continue
            key = sh.TShape()
            if key in visited:
                continue
            visited.add(key)
            # Apply dual-tolerance on solids & shells inside each part definition
            has_solids = False
            for s in explore(sh, TopAbs_SOLID):
                has_solids = True
                lo, hi = bbox_of(s)
                diag = float(np.linalg.norm(hi - lo))
                BRepMesh_IncrementalMesh(
                    s, make_mesh_params(0.45, 0.16, 2.2) if diag >= 80.0 else make_mesh_params(1.5, 0.45, 3.0)
                )
            if not has_solids:
                for s in explore(sh, TopAbs_SHELL):
                    lo, hi = bbox_of(s)
                    diag = float(np.linalg.norm(hi - lo))
                    BRepMesh_IncrementalMesh(
                        s, make_mesh_params(0.45, 0.16, 2.2) if diag >= 80.0 else make_mesh_params(1.5, 0.45, 3.0)
                    )
        # Ensure any unmeshed root faces get covered with hero params without overwriting existing meshes
        for i in range(1, roots.Length() + 1):
            BRepMesh_IncrementalMesh(tool.GetShape_s(roots.Value(i)), make_mesh_params(0.45, 0.16, 2.2))
    else:
        for i in range(1, roots.Length() + 1):
            BRepMesh_IncrementalMesh(tool.GetShape_s(roots.Value(i)), 0.5, False, 0.20, True)


@dataclass(slots=True)
class FaceMesh:
    points: np.ndarray
    normals: np.ndarray
    indices: np.ndarray
    material: int

    @property
    def center(self):
        return (self.points.min(0) + self.points.max(0)) * 0.5


@dataclass(slots=True)
class AssemblyNode:
    name: str
    definition: str
    world: np.ndarray
    children: list = field(default_factory=list)
    faces: list = field(default_factory=list)


@dataclass
class Scene:
    nodes: list = field(default_factory=list)
    colors: list = field(default_factory=list)
    shapes: dict = field(default_factory=dict)
    pruned: dict = field(default_factory=dict)

    def color(self, index):
        return self.colors[index] if index >= 0 else (0.35,) * 3


def label_name(label):
    name = TDataStd_Name()
    return name.Get().ToExtString() if label.FindAttribute(TDataStd_Name.GetID_s(), name) else ""


def read_faces(node, basis, palette):
    # Preserve OCCT's face traversal order for the official device joint and LED bindings.
    face = RWMesh_FaceIterator(node.RefLabel, TopLoc_Location(), True, node.Style)
    while face.More():
        if face.NbTriangles() and face.NbNodes():
            material = -1
            if face.HasFaceColor():
                color = face.FaceColor().GetRGB()
                rgb = (color.Red(), color.Green(), color.Blue())
                material = palette.setdefault(rgb, len(palette))
            nodes = range(1, face.NbNodes() + 1)
            points = np.array([face.NodeTransformed(i).Coord() for i in nodes]) @ basis.T * 0.001
            normals = np.array([face.NormalTransformed(i).Coord() for i in nodes]) @ basis.T
            indices = np.array([face.TriangleOriented(i).Get() for i in range(1, face.NbTriangles() + 1)], dtype=np.int32) - 1
            yield FaceMesh(points.astype(np.float32), normals.astype(np.float32), indices, material)
        face.Next()


def build_scene(doc, seven):
    scene = Scene()
    explorer = XCAFPrs_DocumentExplorer(doc, 0)
    tool = XCAFDoc_DocumentTool.ShapeTool_s(doc.Main())
    basis = UPRIGHT_MM.T if seven else np.eye(3)
    palette = {}
    parents = []
    references = {index: ref for pairs in NODES.values() for index, ref in pairs}
    while explorer.More():
        current = explorer.Current()
        depth = explorer.CurrentDepth()
        index = len(scene.nodes)
        trsf = current.Location.Transformation()
        matrix = np.array([[trsf.Value(i, j) for j in range(1, 5)] for i in range(1, 4)])
        world = np.eye(4)
        world[:3, :3] = basis @ matrix[:, :3] @ basis.T
        world[:3, 3] = basis @ matrix[:, 3] * 0.001
        if seven:
            world[:3, 3] += [0, 1.6403, 1.6245]
        node = AssemblyNode(label_name(current.Label), label_name(current.RefLabel), world)
        scene.nodes.append(node)
        if depth:
            parent = parents[depth - 1]
            parent.children.append(index)
            if "新前哨" in parent.name:
                references[index] = (2603221, 2603226)[len(parent.children) - 1]
        parents[depth:] = [node]
        if not current.IsAssembly:
            if index in references:
                scene.shapes[references[index]] = tool.GetShape_s(current.RefLabel)
            node.faces = list(read_faces(current, basis, palette))
        explorer.Next()
    if seven and (len(scene.nodes), len(palette), len(scene.shapes)) != (111, 42, 9):
        raise ValueError("Unexpected RMUC assembly, material palette or device topology")
    scene.colors = list(palette)
    print(f"[Step 1] {len(scene.nodes)} nodes, {len(scene.colors)} colors, {len(scene.shapes)} device definitions", flush=True)
    return scene


def export_patched_prop_steps(shapes: dict, worlds: dict, pruned_map: dict, out_props_dir: Path):
    """Write 5 clean patched prop sub-assembly .stp files in original mm & right-handed Z-up."""
    _, axis, _ = outpost_shaft(shapes)
    labels = {
        0: "固定_底座外框", 1: "可动_叶片与转盘", 2: "可动_外护甲甲", 3: "可动_外护甲乙",
        4: "可动_外护甲丙", 10: "可动_大臂", 11: "可动_小臂", 12: "可动_刻度盘",
        16: "可动_装配柱", 18: "可动_腕部", 20: "可动_闸门与标志", 22: "可动_顶部滑块",
        29: "可动_轴座", 31: "可动_转台", 33: "可动_升降座", 35: "可动_俯仰架",
    }
    out_props_dir.mkdir(parents=True, exist_ok=True)
    results = {}
    for prop in ("base", "outpost", "station", "energy", "core"):
        doc = TDocStd_Document(Text("MDTV-XCAF"))
        tool = XCAFDoc_DocumentTool.ShapeTool_s(doc.Main())
        root = tool.NewShape()

        def set_title(lbl, val):
            TDataStd_Name.Set_s(lbl, Text(val, True))

        set_title(root, PROP_CN_NAMES[prop])
        groups = {}

        def add_comp(comp_label: str, shape):
            category = "_".join(comp_label.split("_")[:2])
            if category not in groups:
                groups[category] = tool.NewShape()
                set_title(groups[category], category)
                set_title(tool.AddComponent(root, groups[category], TopLoc_Location()), category)
            defn = tool.AddShape(shape, False)
            set_title(defn, comp_label)
            set_title(tool.AddComponent(groups[category], defn, TopLoc_Location()), comp_label)

        if prop == "outpost":
            refs = [(None, 2603221), (None, 2603226)]
        else:
            refs = NODES[prop] if prop == "energy" else NODES[prop][: 1 if prop == "core" else 2]

        for node, ref in refs:
            solid = ref in (2603221, 4774230, 1354614, 3749785)
            pruned_ranks = set(pruned_map.get(prop, {}).get(str(ref), []))
            if node is None:
                rotation = UPRIGHT_MM
                sh0 = list(explore(shapes[2603221], TopAbs_SOLID))[0]
                lo0, _ = bbox_of(sh0)
                offset = -UPRIGHT_MM @ np.array([axis[0], lo0[1], axis[1]])
            else:
                rotation = UPRIGHT_MM @ worlds[node][:3, :3] @ UPRIGHT_MM.T
                offset = UPRIGHT_MM @ worlds[node][:3, 3] * 1000.0 - CENTRES_MM[prop]

            for rank, shape in enumerate(explore(shapes[ref], TopAbs_SOLID if solid else TopAbs_SHELL)):
                if rank in pruned_ranks:
                    continue
                if ref == 3749785 and rank == 53:
                    continue  # Replaced by complete mirrored bracket.
                group = joint_for(ref, rank, 0)
                title = labels.get(group, "固定_底座外框")
                if node is None:
                    bidx = rank + (0 if solid else 42)
                    title = "固定_立柱与底座" if bidx + 1 not in OUTPOST_ROTORS else "可动_转子与装甲"
                if ref == 4774230:
                    title = {5: "固定_顶部横移滑轨", 2: "固定_上圈装甲", 3: "固定_上圈装甲", 4: "固定_上圈装甲"}.get(rank, title)
                corr = UPRIGHT_MM @ CORE_CLEARANCE * 1000.0 if prop == "core" and group in (16, 35) else 0.0
                add_comp(title + ("_实体" if solid else "_曲面") + str(rank + 1), placed(shape, rotation, offset + corr))

        for rev_label, _group, _role, rev_shape in revision_parts(prop, shapes, worlds):
            add_comp(rev_label, rev_shape)

        tool.UpdateAssemblies()
        dst = out_props_dir / f"{PROP_CN_NAMES[prop]}_patched.stp"
        write_xcaf_step(doc, dst)
        results[prop] = verify_step_reopen(dst)
    return results


def import_arena(key, step_dir, patched_dir=None):
    seven = key == "7v7"
    source = step_dir / ("RMUC2027_V1.0.0.stp" if seven else f"RMUL2027_{key.upper()}_V1.0.0.stp")
    if seven and sha256_file(source) != SOURCE_7V7_SHA256:
        raise ValueError("7V7 STEP version mismatch")
    stream = strip_step_layers(source) if seven else None
    if patched_dir:
        patched_dir.mkdir(parents=True, exist_ok=True)
    if stream and patched_dir:
        (patched_dir / "RMUC2027_7V7_patched.stp").write_bytes(stream.getbuffer())
    doc = read_xcaf_step(source, stream)
    if stream is not None:
        stream.close()
    if patched_dir and not seven:
        write_xcaf_step(doc, patched_dir / f"RMUL2027_{key.upper()}_patched.stp")
    triangulate(doc, seven)
    print(f"[Step 1] Meshed {key}", flush=True)
    scene = build_scene(doc, seven)
    if seven:
        scene.pruned, audit = analyze_hidden_fasteners(scene.shapes)
        print(f"[Step 1] Fasteners: {audit}", flush=True)
        if patched_dir:
            worlds = [node.world for node in scene.nodes]
            export_patched_prop_steps(scene.shapes, worlds, scene.pruned, patched_dir / "props")
    return scene
