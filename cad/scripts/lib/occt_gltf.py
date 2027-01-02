"""Shared OCCT B-Rep, analytic NURBS normal, dual-tolerance meshing, and glTF 2.0 binary utilities."""

from collections import defaultdict
import hashlib
import json
import math
from pathlib import Path
import struct

import meshoptimizer
import numpy as np
import trimesh

from OCP.Bnd import Bnd_Box
from OCP.BRep import BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.BRepBndLib import BRepBndLib
from OCP.BRepLProp import BRepLProp_SLProps
from OCP.gp import gp_Vec
from OCP.IMeshTools import IMeshTools_Parameters
from OCP.TopAbs import TopAbs_FACE, TopAbs_REVERSED
from OCP.TopExp import TopExp_Explorer
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS


REPO_ROOT = Path(__file__).resolve().parents[3]
DEFAULT_STEP_DIR = REPO_ROOT / "cad" / "raw"
DEFAULT_ASSETS_DIR = REPO_ROOT / "assets"
SHARED_TEXTURES = "../shared/"


def external_image(glb: Path, uri: str) -> dict:
    """Use the original PNG when present, or the packed WebP from an existing asset tree."""
    source = (glb.parent / uri).resolve()
    if source.is_file():
        return {"uri": uri}
    if source.with_suffix(".webp").is_file():
        return {"uri": Path(uri).with_suffix(".webp").as_posix(), "mimeType": "image/webp"}
    raise FileNotFoundError(f"Missing texture {uri} for {glb}")


def sha256_file(path: Path) -> str:
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def explore(shape, kind):
    cursor = TopExp_Explorer(shape, kind)
    while cursor.More():
        yield cursor.Current()
        cursor.Next()


def bbox_of(shape):
    box = Bnd_Box()
    BRepBndLib.Add_s(shape, box)
    if box.IsVoid():
        return np.zeros(3, dtype=np.float64), np.zeros(3, dtype=np.float64)
    cmin = box.CornerMin()
    cmax = box.CornerMax()
    return (
        np.array([cmin.X(), cmin.Y(), cmin.Z()], dtype=np.float64),
        np.array([cmax.X(), cmax.Y(), cmax.Z()], dtype=np.float64),
    )


def surface_normals(face, triangulation):
    """Evaluate exact analytic NURBS/B-Rep surface normals at every triangulated UV node."""
    surface = BRepAdaptor_Surface(face, True)
    reverse = face.Orientation() == TopAbs_REVERSED
    n_nodes = triangulation.NbNodes()
    normals = np.zeros((n_nodes, 3), dtype=np.float64)
    for index in range(1, n_nodes + 1):
        uv = triangulation.UVNode(index)
        props = BRepLProp_SLProps(surface, uv.X(), uv.Y(), 1, 1e-8)
        if props.IsNormalDefined():
            normal = gp_Vec(props.Normal())
            if reverse:
                normal.Reverse()
            val = np.array([normal.X(), normal.Y(), normal.Z()], dtype=np.float64)
            length = np.linalg.norm(val)
            if length >= 1e-12 and np.isfinite(val).all():
                normals[index - 1] = val / length
                continue
        # Singular apex/pole fallback: leave zero so Geometry.triangles assigns exact triangle normal.
        normals[index - 1] = (0.0, 0.0, 0.0)
    return normals


def make_mesh_params(deflection: float, angle: float, min_size: float) -> IMeshTools_Parameters:
    params = IMeshTools_Parameters()
    params.Deflection = float(deflection)
    params.Angle = float(angle)
    params.MinSize = float(min_size)
    params.InParallel = True
    params.Relative = False
    return params


def smooth_finish(name: str) -> bool:
    return name.startswith(
        (
            "Official prop finish",
            "Tech core housing",
            "Tech core LED ",
            "Prop LEDs ",
            "Crystal sleeve",
            "Base support charcoal",
            "Revised frame",
        )
    )


class Geometry:
    """Lossless glTF 2.0 binary scene builder preserving exact analytic normals, hard edges & material extras."""

    def __init__(self, tex_prefix: str = SHARED_TEXTURES):
        self.tex_prefix = tex_prefix
        self.parts = defaultdict(list)
        self.triangle_counts = defaultdict(
            lambda: dict(input=0, filtered=0, simplified=0, degenerate=0, output=0)
        )
        self.component_counts = defaultdict(lambda: [0, 0])
        self.wheel_planes = {}
        self.intakes = []
        self.simplify = False
        self.nodes = []
        self.features = defaultdict(int)
        self.material_fixes = dict(
            energy_reassigned_triangles=0,
            blue_energy_source_red_triangles=0,
            core_emitting_triangles=0,
            core_unlit_triangles=0,
            fan_grille_triangles=0,
        )

    @staticmethod
    def material(name, kind, color, roughness=1, metallic=0, emissive=0, alpha=1):
        return (name, kind, tuple(color), roughness, metallic, emissive, alpha)

    def triangles(self, positions, normals, faces, material, scale=1.0, category="venue"):
        p = np.asarray(positions, dtype=np.float32)
        n = np.asarray(normals, dtype=np.float32)
        f = np.asarray(faces, dtype=np.int64).reshape(-1, 3)
        if not len(f):
            return
        if category == "venue":
            self.triangle_counts[category]["input"] += len(f)
        tri = p[f]
        normal = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
        valid = np.einsum("ij,ij->i", normal, normal) > (0 if category == "official STEP" else 1e-18)
        self.triangle_counts[category]["degenerate"] += int((~valid).sum())
        f = f[valid]
        normal = normal[valid]
        if not len(f):
            return
        self.triangle_counts[category]["output"] += len(f)
        # Fix any isolated geometric singularity normals without altering valid analytic normals.
        broken = (~np.isfinite(n).all(axis=1) | (np.linalg.norm(n, axis=1) < 1e-6))[f]
        if broken.any():
            rows, columns = np.nonzero(broken)
            corners = f[rows, columns]
            fn = normal[rows]
            fn_len = np.maximum(np.linalg.norm(fn, axis=1, keepdims=True), 1e-12)
            f = f.copy()
            f[rows, columns] = np.arange(len(corners)) + len(p)
            p = np.concatenate((p, p[corners]))
            n = np.concatenate((n, (fn / fn_len).astype(np.float32)))
        if category == "official STEP":
            aligned = np.einsum("ij,ij->i", normal, n[f].mean(1))
            self.features["opposedWinding"] += int((aligned < 0).sum())
            self.features["occtCorners"] += f.size
        if smooth_finish(material[0]):
            vertices = np.column_stack((p, n, np.zeros((len(p), 2), np.float32))).astype("<f4")
            self.parts[material].append((vertices, np.ascontiguousarray(f.ravel(), dtype="<u4")))
            return
        axis = np.abs(normal).argmax(1)
        for major, uv_axes in enumerate(((2, 1), (0, 2), (0, 1))):
            selected = f[axis == major]
            if not len(selected):
                continue
            ids, local = np.unique(selected, return_inverse=True)
            pos = p[ids]
            nor = n[ids]
            vertices = np.column_stack((pos, nor, pos[:, uv_axes] * scale)).astype("<f4")
            indices = np.ascontiguousarray(local.ravel(), dtype="<u4")
            self.parts[material].append((vertices, indices))

    def box(self, center, size, material):
        m = trimesh.creation.box(extents=size)
        m.apply_translation(center)
        tri = m.triangles.reshape(-1, 3)
        self.triangles(
            tri,
            np.repeat(m.face_normals, 3, axis=0),
            np.arange(len(tri)).reshape(-1, 3),
            material,
        )

    def repeated_boxes(self, centers, size, material, exposed=None):
        template = trimesh.creation.box(extents=size)
        faces = np.ones(len(template.faces), dtype=bool) if exposed is None else exposed(template.face_normals)
        corners = template.triangles[faces].reshape(-1, 3)
        instances = np.asarray(centers)[:, None, :] + corners
        normals = np.tile(np.repeat(template.face_normals[faces], 3, axis=0), (len(centers), 1))
        self.triangles(instances.reshape(-1, 3), normals,
                       np.arange(instances.size // 3).reshape(-1, 3), material)

    def save(self, out: Path, source_hash: str = "", node_name: str = "RMUC 2027 Field"):
        binary = bytearray()
        views = []
        accessors = []
        materials = []
        images = []
        textures = []
        primitives = []

        def view(data, target, stride=0):
            pad = (-len(binary)) % 4
            if pad:
                binary.extend(b"\x00" * pad)
            v = dict(buffer=0, byteOffset=len(binary), byteLength=len(data), target=target)
            if stride:
                v["byteStride"] = stride
            views.append(v)
            binary.extend(data)
            return len(views) - 1

        def accessor(v, offset, ctype, n, t, **kw):
            accessors.append(
                dict(bufferView=v, byteOffset=offset, componentType=ctype, count=n, type=t, **kw)
            )
            return len(accessors) - 1

        def tex(name):
            if name in ("court-mr", "deck-mr", "court-normal", "deck-normal"):
                name = "concrete-" + name.split("-")[1]
            uri = self.tex_prefix + name + ".png"
            item = external_image(out, uri)
            if item not in images:
                images.append(item)
                textures.append(dict(source=len(images) - 1, sampler=0))
            return {"index": images.index(item)}

        node_primitives = defaultdict(list)
        for key, parts in self.parts.items():
            name, kind, color, rough, metal, glow, alpha = key[:7]
            parts = [(p, f) for p, f in parts if f.size]
            if not parts:
                continue
            vertices = np.vstack([p for p, _ in parts])
            offsets = np.cumsum([0] + [len(p) for p, _ in parts[:-1]])
            indices = np.concatenate(
                [f.reshape(-1) + base for (_, f), base in zip(parts, offsets)]
            ).astype("<u4")
            # Lossless deduplication of strictly identical (pos, normal, uv) tuples only.
            remap = np.empty(len(vertices), dtype=np.uint32)
            unique_count = meshoptimizer.generate_vertex_remap(remap, indices, vertices=vertices)
            compact = np.empty((unique_count, vertices.shape[1]), dtype=vertices.dtype)
            meshoptimizer.remap_vertex_buffer(compact, vertices, remap=remap)
            remapped = np.empty_like(indices)
            meshoptimizer.remap_index_buffer(remapped, indices, remap=remap)
            vertices, indices = compact, remapped

            v = view(vertices.tobytes(), 34962, 32)
            iv = view(indices.tobytes(), 34963)
            n = len(vertices)
            attrs = dict(
                POSITION=accessor(
                    v, 0, 5126, n, "VEC3",
                    min=vertices[:, :3].min(0).tolist(),
                    max=vertices[:, :3].max(0).tolist(),
                ),
                NORMAL=accessor(v, 12, 5126, n, "VEC3"),
                TEXCOORD_0=accessor(v, 24, 5126, n, "VEC2"),
            )
            primitives.append(
                dict(
                    attributes=attrs,
                    indices=accessor(iv, 0, 5125, len(indices), "SCALAR"),
                    material=len(materials),
                )
            )
            texture_family = {
                "Matte PVC court": "court",
                "Floor print undercoat": "court",
                "Printed platform deck": "deck",
                "Road deck": "deck",
                "Industrial field concrete": "concrete",
            }.get(name, kind)
            smooth = smooth_finish(name)
            flat = smooth or kind == "robot" or name.startswith("Perimeter ")
            m = dict(
                name=name,
                doubleSided=True,
                pbrMetallicRoughness=dict(
                    baseColorFactor=[*color, alpha],
                    baseColorTexture=tex(
                        "perimeter-net"
                        if name == "Perimeter filtered net"
                        else "led-emission"
                        if flat
                        else texture_family + "-color"
                    ),
                    roughnessFactor=rough,
                    metallicFactor=metal,
                    metallicRoughnessTexture=tex(
                        "led-emission"
                        if flat
                        else "matte-mr"
                        if name.startswith("CAD ")
                        else texture_family + "-mr"
                    ),
                ),
                normalTexture=dict(
                    **tex("flat-normal" if flat else texture_family + "-normal"),
                    scale=0.0
                    if flat
                    else 0.042
                    if texture_family in ("court", "deck")
                    else {"rubber": 0.07, "metal": 0.09, "concrete": 0.18}[kind],
                ),
            )
            if glow:
                m.update(
                    emissiveFactor=list(color),
                    emissiveTexture=tex("led-emission"),
                    extensions={"KHR_materials_emissive_strength": {"emissiveStrength": glow}},
                )
            if alpha < 1:
                m["alphaMode"] = "BLEND"
            if self.nodes:
                node_primitives[key[7]].append(primitives[-1])
                m["extras"] = {"lightRole": key[8]}
                if len(key) > 9:
                    m["extras"].update(team=int(key[9]), slot=int(key[10]), joint=int(key[11]))
            materials.append(m)

        pad = (-len(binary)) % 4
        if pad:
            binary.extend(b"\x00" * pad)

        g = dict(
            asset=dict(
                version="2.0",
                generator="SimMaster OCCT 3-Step CAD Pipeline",
                extras=dict(stepSha256=source_hash) if source_hash else {},
            ),
            scene=0,
            scenes=[dict(nodes=[0])],
            nodes=[dict(mesh=0, name=node_name)],
            meshes=[dict(primitives=primitives)],
            materials=materials,
            images=images,
            textures=textures,
            samplers=[dict(magFilter=9729, minFilter=9987, wrapS=10497, wrapT=10497)],
            buffers=[dict(byteLength=len(binary))],
            bufferViews=views,
            accessors=accessors,
            extensionsUsed=["KHR_materials_emissive_strength"],
        )
        g["asset"]["extras"]["triangleCounts"] = dict(self.triangle_counts)
        if self.nodes:
            g["nodes"] = self.nodes
            g["meshes"] = [
                dict(name=node["name"], primitives=node_primitives[node["name"]])
                for node in self.nodes
                if "mesh" in node
            ]
        g["asset"]["extras"]["components"] = dict(self.component_counts)
        if self.wheel_planes:
            g["asset"]["extras"]["vehicleGroundPlanes"] = self.wheel_planes
        g["asset"]["extras"]["features"] = dict(self.features)
        g["asset"]["extras"]["intakes"] = self.intakes
        g["asset"]["extras"]["materialFixes"] = self.material_fixes

        header = json.dumps(g, separators=(",", ":")).encode("utf-8")
        header += b" " * (-len(header) % 4)
        out.parent.mkdir(parents=True, exist_ok=True)
        tmp = out.with_suffix(".tmp")
        tmp.write_bytes(
            struct.pack(
                "<4sIIII",
                b"glTF",
                2,
                28 + len(header) + len(binary),
                len(header),
                0x4E4F534A,
            )
            + header
            + struct.pack("<II", len(binary), 0x004E4942)
            + binary
        )
        tmp.replace(out)
        total_tris = sum(a["count"] // 3 for m in g["meshes"] for pr in m["primitives"] for a in [g["accessors"][pr["indices"]]])
        print(
            f"Wrote {out} ({out.stat().st_size / 1048576:.2f} MB, {total_tris:,d} tris, {len(materials)} mats)",
            flush=True,
        )


def field_material(arena: Geometry, rgb, court: bool, deck: bool, assembly: str, center_x: float):
    part = assembly.rsplit("/", 1)[-1]
    # The blue wide step is a root component. Classify both sides by the step itself.
    if part in ("窄台阶", "宽台阶") and np.allclose(rgb, (0.053,) * 3, atol=0.002):
        label = "Printed platform deck" if part == "窄台阶" else "Road deck"
        return arena.material(label, "rubber", (0.62, 0.66, 0.72), 0.98)
    if part in ("防护网", "木质结构防护网", "木质结构防护网大"):
        return arena.material("Black powder coated grille", "metal", (0.018, 0.021, 0.026), 0.69, 0.38)
    if "50MM涵道装配" in assembly:
        if part.startswith("50MM"):
            return arena.material("Ducted fan", "robot", (0.28, 0.31, 0.34), 0.68, 0.14)
        if "玻纤" in part or "木质" in part:
            return arena.material("Fan support", "robot", (0.085, 0.094, 0.103), 0.82, 0.05)
        return arena.material("Fan cast housing", "metal", (0.015, 0.018, 0.022), 0.81, 0.22)
    if part == "顶板":
        return arena.material("Tunnel cover", "metal", (0.31, 0.32, 0.34), 0.74, 0.22)
    if part == "交换机座":
        return arena.material("Switch pedestal", "metal", (0.10, 0.11, 0.12), 0.81, 0.26)
    if ("带丝印" in assembly or "侧边隧道挡边" in assembly or "制高点_" in assembly) and min(rgb) > 0.95:
        return arena.material("Floor markings white", "rubber", (1.0, 1.0, 1.0), 0.88, 0, 0)
    if "风机铁网" in assembly or ("风机框" in assembly and np.allclose(rgb, (0, 1, 1), atol=0.001)):
        return arena.material("Black powder coated grille", "metal", (0.018, 0.021, 0.026), 0.69, 0.38)
    if assembly.endswith("/风机"):
        return arena.material("Fan cast housing", "metal", (0.015, 0.018, 0.022), 0.81, 0.22)
    if "KJHX_ASM" in assembly:
        if min(rgb) > 0.95 or rgb[0] > 0.95 or (rgb[1] > 0.29 and rgb[2] > 0.29):
            return arena.material("Tech core LED cover", "robot", (0.76, 0.78, 0.80), 0.38, 0)
        return arena.material("Tech core housing", "metal", (0.009, 0.011, 0.017), 0.71, 0.14)
    if "能量单元" in assembly:
        if np.allclose(rgb, (0.676, 0.606, 0.47), atol=0.02):
            return arena.material("Energy cell porcelain", "robot", (0.82, 0.84, 0.87), 0.72, 0.02)
        if max(rgb) < 0.2:
            return arena.material("Energy cell dark separators", "metal", (0.012, 0.015, 0.020), 0.82, 0.12)
    if court and max(rgb) < 0.15 and np.ptp(rgb) < 0.01:
        return arena.material("Matte PVC court", "rubber", (0.162, 0.168, 0.182), 0.98)
    if deck and max(rgb) < 0.15 and np.ptp(rgb) < 0.01:
        return arena.material("Printed platform deck", "rubber", (0.62, 0.66, 0.72), 0.98)
    red = rgb[0] > 0.85 and max(rgb[1:]) < 0.13
    blue = rgb[2] > 0.28 and max(rgb[:2]) < 0.1
    tower = "基地_261201" in assembly or "前哨站_261201" in assembly
    dart = "飞镖发射井" in assembly
    prop = tower or dart or any(tag in assembly for tag in ("能量机关", "KJHX_ASM", "兑换"))
    dart_lamp = "/飞镖发射井/" in assembly
    if (red or blue) and prop and (not dart or dart_lamp):
        if tower or dart_lamp:
            red = center_x > 0
        label = "Prop LEDs " + ("red" if red else "blue")
        color = (1.0, 0.006, 0.002) if red else (0.008, 0.055, 1.0)
        return arena.material(label, "rubber", color, 0.42, 0, 38.0)
    if prop and rgb[1] > 0.9 and rgb[0] < 0.33 and rgb[2] < 0.33:
        return arena.material("Prop LEDs green", "rubber", (0.025, 1.0, 0.035), 0.42, 0, 38.0)
    if assembly.endswith("飞镖发射井_木制结构") and min(rgb) > 0.95:
        return arena.material("Floor markings white", "rubber", (1.0, 1.0, 1.0), 0.88, 0, 0)
    if red or blue:
        if "堡垒" in assembly or dart or "公路" in assembly or "梯高" in assembly:
            red = "蓝" not in assembly
        label = "Floor markings " + ("red" if red else "blue")
        color = (1.0, 0.006, 0.002) if red else (0.008, 0.055, 1.0)
        return arena.material(label, "rubber", color, 0.88, 0, 0)
    if np.allclose(rgb, (0.578, 0.578, 0.456), atol=0.001) or ("底座" in assembly and 0.1 < max(rgb) < 0.55):
        return arena.material("Industrial field concrete", "concrete", (0.286, 0.293, 0.304), 0.98)
    if prop:
        if max(rgb) < 0.16:
            return arena.material("Official prop finish", "metal", (0.009, 0.011, 0.017), 0.72, 0.13)
        return arena.material("Official prop finish", "concrete", rgb, 0.79, 0.08)
    if any(part in assembly for part in ("公路", "制高点", "梯形高地")) and np.allclose(rgb, (0.053,) * 3, atol=0.002):
        return arena.material("Road deck", "rubber", (0.62, 0.66, 0.72), 0.98)
    if "堡垒" in assembly and max(rgb) < 0.10:
        return arena.material("Road deck", "rubber", (0.62, 0.66, 0.72), 0.98)
    return arena.material("CAD " + str(tuple(round(x, 3) for x in rgb)), "rubber", rgb, 0.94, 0.05)


def align4(buf: bytearray):
    rem = len(buf) % 4
    if rem:
        buf.extend(b"\x00" * (4 - rem))


def box_triplanar_uv(verts: np.ndarray, normals: np.ndarray, scale: float) -> np.ndarray:
    an = np.abs(normals)
    uv = np.zeros((len(verts), 2), dtype=np.float32)
    dom_y = (an[:, 1] >= an[:, 0]) & (an[:, 1] >= an[:, 2])
    dom_x = (~dom_y) & (an[:, 0] >= an[:, 2])
    dom_z = (~dom_y) & (~dom_x)
    uv[dom_y, 0] = verts[dom_y, 0] * scale
    uv[dom_y, 1] = verts[dom_y, 2] * scale
    uv[dom_x, 0] = verts[dom_x, 2] * scale
    uv[dom_x, 1] = verts[dom_x, 1] * scale
    uv[dom_z, 0] = verts[dom_z, 0] * scale
    uv[dom_z, 1] = verts[dom_z, 1] * scale
    return uv


def make_flat_shaded_tris(tris_v: np.ndarray, uv_scale: float = 1.4, flip_winding: bool = False):
    if len(tris_v) == 0:
        return None
    if flip_winding:
        tris_v = tris_v[:, [0, 2, 1], :]
    v0, v1, v2 = tris_v[:, 0, :], tris_v[:, 1, :], tris_v[:, 2, :]
    fn = np.cross(v1 - v0, v2 - v0)
    lens = np.linalg.norm(fn, axis=1)
    valid = lens > 1e-10
    if not np.any(valid):
        return None
    tris_v = tris_v[valid]
    fn = fn[valid] / lens[valid, None]
    positions = tris_v.reshape(-1, 3).astype(np.float32)
    normals = np.repeat(fn, 3, axis=0).astype(np.float32)
    uvs = box_triplanar_uv(positions, normals, uv_scale)
    indices = np.arange(len(tris_v) * 3, dtype=np.uint32)
    return positions, normals, uvs, indices


def write_simple_glb(out_path: Path, materials_spec: list, primitives_data: list, node_name: str, generator_note: str):
    """Write a compact single-mesh glTF 2.0 binary with optional external PBR textures."""
    out_path.parent.mkdir(parents=True, exist_ok=True)
    bin_buf = bytearray()
    buffer_views = []
    accessors = []

    def add_view(data_bytes: bytes, target: int):
        align4(bin_buf)
        offset = len(bin_buf)
        bin_buf.extend(data_bytes)
        idx = len(buffer_views)
        buffer_views.append(
            {"buffer": 0, "byteOffset": offset, "byteLength": len(data_bytes), "target": target}
        )
        return idx

    uri_to_tex = {}
    images = []
    textures = []

    def get_tex(uri: str) -> int:
        if uri not in uri_to_tex:
            img_idx = len(images)
            images.append(external_image(out_path, uri))
            tex_idx = len(textures)
            textures.append({"source": img_idx})
            uri_to_tex[uri] = tex_idx
        return uri_to_tex[uri]

    gltf_materials = []
    uses_emissive_ext = False
    for m in materials_spec:
        gm = {
            "name": m["name"],
            "pbrMetallicRoughness": {
                "baseColorFactor": [float(x) for x in m["baseColor"]],
                "metallicFactor": float(m["metallic"]),
                "roughnessFactor": float(m["roughness"]),
            },
            "doubleSided": True,
        }
        if "baseTex" in m:
            gm["pbrMetallicRoughness"]["baseColorTexture"] = {"index": get_tex(m["baseTex"])}
            gm["pbrMetallicRoughness"]["metallicRoughnessTexture"] = {"index": get_tex(m["mrTex"])}
            gm["normalTexture"] = {"index": get_tex(m["normalTex"]), "scale": float(m.get("normalScale", 1.0))}
        if "extras" in m:
            gm["extras"] = m["extras"]
        if m.get("emissive"):
            gm["emissiveFactor"] = [float(x) for x in m["emissive"]]
            if m.get("emissiveTex"):
                gm["emissiveTexture"] = {"index": get_tex(m["emissiveTex"])}
            if m.get("emissiveStrength", 1.0) != 1.0:
                uses_emissive_ext = True
                gm["extensions"] = {
                    "KHR_materials_emissive_strength": {"emissiveStrength": float(m["emissiveStrength"])}
                }
        gltf_materials.append(gm)

    gltf_prims = []
    for mat_idx, pos, norm, uv, idx_arr in primitives_data:
        if pos is None or len(pos) == 0 or len(idx_arr) == 0:
            continue
        pos = np.ascontiguousarray(pos, dtype=np.float32)
        norm = np.ascontiguousarray(norm, dtype=np.float32)
        uv = np.ascontiguousarray(uv, dtype=np.float32)
        idx_arr = np.ascontiguousarray(idx_arr, dtype=np.uint32)

        bv_pos = add_view(pos.tobytes(), 34962)
        acc_pos = len(accessors)
        accessors.append(
            {
                "bufferView": bv_pos,
                "componentType": 5126,
                "count": int(len(pos)),
                "type": "VEC3",
                "min": [float(x) for x in pos.min(axis=0)],
                "max": [float(x) for x in pos.max(axis=0)],
            }
        )
        bv_norm = add_view(norm.tobytes(), 34962)
        acc_norm = len(accessors)
        accessors.append({"bufferView": bv_norm, "componentType": 5126, "count": int(len(norm)), "type": "VEC3"})
        bv_uv = add_view(uv.tobytes(), 34962)
        acc_uv = len(accessors)
        accessors.append({"bufferView": bv_uv, "componentType": 5126, "count": int(len(uv)), "type": "VEC2"})
        bv_idx = add_view(idx_arr.tobytes(), 34963)
        acc_idx = len(accessors)
        accessors.append({"bufferView": bv_idx, "componentType": 5125, "count": int(len(idx_arr)), "type": "SCALAR"})

        gltf_prims.append(
            {
                "attributes": {"POSITION": acc_pos, "NORMAL": acc_norm, "TEXCOORD_0": acc_uv},
                "indices": acc_idx,
                "material": int(mat_idx),
                "mode": 4,
            }
        )

    align4(bin_buf)
    gltf = {
        "asset": {"version": "2.0", "generator": generator_note},
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": [{"name": node_name, "mesh": 0}],
        "meshes": [{"name": node_name, "primitives": gltf_prims}],
        "materials": gltf_materials,
        "accessors": accessors,
        "bufferViews": buffer_views,
        "buffers": [{"byteLength": len(bin_buf)}],
    }
    if textures:
        gltf.update(textures=textures, images=images)
    if uses_emissive_ext:
        gltf["extensionsUsed"] = ["KHR_materials_emissive_strength"]

    json_bytes = json.dumps(gltf, separators=(",", ":")).encode("utf-8")
    json_bytes += b" " * (-len(json_bytes) % 4)
    total_len = 12 + 8 + len(json_bytes) + 8 + len(bin_buf)
    tmp = out_path.with_suffix(".tmp")
    with tmp.open("wb") as f:
        f.write(struct.pack("<III", 0x46546C67, 2, total_len))
        f.write(struct.pack("<II", len(json_bytes), 0x4E4F534A))
        f.write(json_bytes)
        f.write(struct.pack("<II", len(bin_buf), 0x004E4942))
        f.write(bin_buf)
    tmp.replace(out_path)
    print(f"Wrote {out_path} ({total_len / 1024:.1f} KB, {len(gltf_prims)} primitives)", flush=True)
