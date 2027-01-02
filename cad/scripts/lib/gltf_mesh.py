"""Indexed glTF mesh export shared by the simple fields, robot parts and venues."""

import json
from pathlib import Path
import struct

import numpy as np


def external_image(glb: Path, uri: str) -> dict:
    """Use the original PNG when present, or the packed WebP from an existing asset tree."""
    source = (glb.parent / uri).resolve()
    if source.is_file():
        if source.suffix == ".webp":
            return {"uri": uri, "mimeType": "image/webp"}
        return {"uri": uri}
    if source.with_suffix(".webp").is_file():
        return {"uri": Path(uri).with_suffix(".webp").as_posix(), "mimeType": "image/webp"}
    raise FileNotFoundError(f"Missing texture {uri} for {glb}")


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
    write_meshes_glb(out_path, materials_spec, {node_name: primitives_data}, generator_note)


def write_meshes_glb(out_path: Path, materials_spec: list, layers: dict, generator_note: str, extras=None):
    """Emit one root node per named batch, sharing a single PBR material and texture table."""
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
            image = external_image(out_path, uri)
            images.append(image)
            tex_idx = len(textures)
            source = {"source": img_idx}
            if image.get("mimeType") == "image/webp":
                source = {"extensions": {"EXT_texture_webp": source}}
            textures.append(source)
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
        if "mrTex" in m:
            gm["pbrMetallicRoughness"]["metallicRoughnessTexture"] = {"index": get_tex(m["mrTex"])}
        if "normalTex" in m:
            gm["normalTexture"] = {"index": get_tex(m["normalTex"]), "scale": float(m.get("normalScale", 1.0))}
        if m["baseColor"][3] < 1:
            gm["alphaMode"] = "BLEND"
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

    def primitive(mat_idx, pos, norm, uv, idx_arr):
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

        return {
            "attributes": {"POSITION": acc_pos, "NORMAL": acc_norm, "TEXCOORD_0": acc_uv},
            "indices": acc_idx,
            "material": int(mat_idx),
            "mode": 4,
        }

    meshes = []
    nodes = []
    for name, data in layers.items():
        entries = [primitive(*row) for row in data if row[1] is not None and len(row[1]) and len(row[4])]
        nodes.append({"name": name, "mesh": len(meshes)})
        meshes.append({"name": name, "primitives": entries})

    align4(bin_buf)
    gltf = {
        "asset": {"version": "2.0", "generator": generator_note},
        "scene": 0,
        "scenes": [{"nodes": list(range(len(nodes)))}],
        "nodes": nodes,
        "meshes": meshes,
        "materials": gltf_materials,
        "accessors": accessors,
        "bufferViews": buffer_views,
        "buffers": [{"byteLength": len(bin_buf)}],
    }
    if extras:
        gltf["asset"]["extras"] = extras
    if textures:
        gltf.update(textures=textures, images=images)
    if uses_emissive_ext:
        gltf["extensionsUsed"] = ["KHR_materials_emissive_strength"]
    if any(image.get("mimeType") == "image/webp" for image in images):
        gltf.setdefault("extensionsUsed", []).append("EXT_texture_webp")
        gltf["extensionsRequired"] = ["EXT_texture_webp"]

    write_glb(out_path, gltf, bin_buf)
    print(f"Wrote {out_path} ({out_path.stat().st_size / 1024:.1f} KB, {len(meshes)} meshes)", flush=True)


def write_glb(out_path, gltf, bin_buf):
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
