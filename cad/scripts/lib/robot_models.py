"""Regroup quantized CAD primitives without changing their encoded vertex attributes."""
from collections import defaultdict
from copy import deepcopy
from dataclasses import dataclass
from pathlib import Path
import json
import struct
import subprocess
import xml.etree.ElementTree as ET

import numpy as np

from .robot_hardware import FINISHES, STRUCTURAL, WINDOWS
from .robot_parts import classify_link
from .robot_layers import asset_path

MESHOPT = 'EXT_meshopt_compression'
DTYPES = {5122: '<i2', 5123: '<u2', 5125: '<u4'}
WIDTHS = {'VEC3': 3, 'VEC2': 2, 'SCALAR': 1}
ATTRIBUTES = {'POSITION': (5122, 'VEC3'), 'NORMAL': (5122, 'VEC3'), 'TEXCOORD_0': (5123, 'VEC2')}


def meshopt(views, data, encode=False):
    """Batch all buffer views in one call to the repository's JS/WASM Meshopt codec."""
    header = json.dumps(dict(views=views, encode=encode)).encode()
    header += b' ' * (-(len(header) + 1) % 4)  # The encoder reads aligned Uint32 index streams.
    script = Path(__file__).with_name('robot_meshopt.mjs')
    result = subprocess.run(['node', str(script)], input=header + b'\n' + data, stdout=subprocess.PIPE, check=True)
    header, body = result.stdout.split(b'\n', 1)
    offsets = np.cumsum([0, *json.loads(header)])
    if len(offsets) != len(views) + 1 or offsets[-1] != len(body):
        raise ValueError('Truncated Meshopt result')
    return [memoryview(body)[a:b] for a, b in zip(offsets, offsets[1:])]


@dataclass
class Primitive:
    name: str
    group: str
    attrs: dict
    faces: np.ndarray
    scale: np.ndarray
    offset: np.ndarray

    @property
    def points(self):
        """Return link-local coordinates in MJCF millimetres, including GLB quantization transforms."""
        xyz = self.attrs['POSITION'] * self.scale + self.offset
        return xyz[:, [0, 2, 1]] * [1., -1., 1.]


class Model:
    def __init__(self, directory, model_dir=None):
        self.root = Path(directory)
        self.profile = json.loads((self.root / 'robot.json').read_text(encoding='utf-8'))

        def visual(key):
            path = asset_path(self.root, self.profile[key])
            return asset_path(model_dir, path.name) if model_dir else path

        self.slots = json.loads(visual('materialsPath').read_text(encoding='utf-8'))
        raw = visual('visualPath').read_bytes()
        magic, version, length, json_size, kind = struct.unpack_from('<4sIII4s', raw)
        if (magic, version, length, kind) != (b'glTF', 2, len(raw), b'JSON'):
            raise ValueError('Not a binary glTF 2.0 file')
        self.doc = json.loads(raw[20:20 + json_size])
        size, kind = struct.unpack_from('<I4s', raw, 20 + json_size)
        if kind != b'BIN\0' or size + json_size + 28 != length:
            raise ValueError('Expected embedded BIN chunk')
        self.data = raw[-size:]
        views = self.doc['bufferViews']
        compressed = {i: v['extensions'][MESHOPT] for i, v in enumerate(views) if MESHOPT in v.get('extensions', {})}
        self.decoded = dict(zip(compressed, meshopt(list(compressed.values()), self.data), strict=True))
        physics = ET.parse(asset_path(self.root, self.profile['physicsPath']))
        self.link_pos = {b.get('name'): np.fromstring(b.get('pos', '0 0 0'), sep=' ') for b in physics.iter('body')}
        self.nodes = {n['mesh']: n for n in self.doc['nodes'] if 'mesh' in n}

    def array(self, index):
        item = self.doc['accessors'][index]
        view = self.doc['bufferViews'][item['bufferView']]
        dt = np.dtype(DTYPES[item['componentType']])
        size = WIDTHS[item['type']]
        return np.ndarray((item['count'], size), dt, self.decoded[item['bufferView']],
                          item.get('byteOffset', 0), (view.get('byteStride', size * dt.itemsize), dt.itemsize))

    def primitives(self, mesh_id):
        node = self.nodes[mesh_id]
        scale = np.array(node['scale']) * (1000. / 32767)
        # A named mesh node combines the link origin with the quantization offset.
        offset = np.array(node.get('translation', [0, 0, 0])) * 1000.
        if node.get('name') in self.link_pos:
            x, y, z = self.link_pos[node['name']]
            offset -= np.array([x, z, -y]) * 1000.
        for item in self.doc['meshes'][mesh_id]['primitives']:
            if item.get('mode', 4) != 4:
                raise ValueError('Expected indexed triangles')
            attrs = item['attributes']
            if attrs.keys() != ATTRIBUTES.keys():
                raise ValueError('Expected CAD positions, normals and UVs')
            for key, index in attrs.items():
                desc = self.doc['accessors'][index]
                if not desc.get('normalized') or (desc['componentType'], desc['type']) != ATTRIBUTES[key]:
                    raise ValueError(f'Expected quantized {key}')
            slot = self.slots['materials'][self.doc['materials'][item['material']]['name']]
            attrs = {key: self.array(value) for key, value in attrs.items()}
            faces = self.array(item['indices']).reshape(-1, 3)
            # Reopen merged CAD sections without welding two touching purchases.
            cuts = item.get('extras', {}).get('cadTriangleOffsets', [])
            first = vertex = 0
            for stop in [*cuts, len(faces)]:
                if not first < stop <= len(faces):
                    raise ValueError('Invalid CAD section boundary')
                selected = faces[first:stop]
                end = int(selected.max()) + 1
                if selected.min() < vertex or end > len(attrs['POSITION']):
                    raise ValueError('CAD sections must not share vertex indices')
                fields = {key: array[vertex:end] for key, array in attrs.items()}
                yield Primitive(slot['partId'], slot['materialGroup'], fields, selected - vertex, scale, offset)
                first, vertex = stop, end


class PackedModel:
    """Write a single indexed primitive per link and material, preserving quantized attributes."""
    def __init__(self, model):
        self.doc = deepcopy(model.doc)
        self.slots = {**model.slots, 'materials': {}}
        self.doc.update(bufferViews=[], accessors=[], materials=[])
        self.binary = bytearray()
        self.raw = bytearray()
        self.streams = []
        self.source_materials = {m['name']: m for m in model.doc['materials']}
        self.source_slots = model.slots['materials']
        for image in self.doc.get('images', []):
            view = model.doc['bufferViews'][image['bufferView']]
            if view['buffer'] != 0:
                raise ValueError('Expected an embedded image')
            offset, length = view.get('byteOffset', 0), view['byteLength']
            image['bufferView'] = len(self.doc['bufferViews'])
            self.doc['bufferViews'].append(self._embed(memoryview(model.data)[offset:offset + length]))

    def _embed(self, payload):
        ref = dict(buffer=0, byteOffset=len(self.binary), byteLength=len(payload))
        self.binary.extend(payload)
        self.binary.extend(bytes(-len(self.binary) % 4))
        return ref

    def accessor(self, data, key):
        indices = key == 'indices'
        count = len(data)
        item = dict(count=count, type='SCALAR' if indices else ('VEC2' if key == 'TEXCOORD_0' else 'VEC3'),
                    bufferView=len(self.doc['bufferViews']), normalized=not indices, byteOffset=0)
        if indices:
            data = data.astype('<u2' if data.max() < 65535 else '<u4')
            item['componentType'] = 5123 if data.itemsize == 2 else 5125
        else:
            if key == 'POSITION':
                item.update(min=data.min(axis=0).tolist(), max=data.max(axis=0).tolist())
            if key == 'TEXCOORD_0':
                item['componentType'] = 5123
            else:
                item['componentType'] = 5122
                data = np.pad(data, ((0, 0), (0, 1)))  # VEC3 vertex attributes need four-byte alignment.
        if np.dtype(DTYPES[item['componentType']]) != data.dtype:
            raise ValueError(f'Unsupported CAD attribute format: {key} {data.dtype}')
        stride = data.nbytes // count
        mode = 'TRIANGLES' if indices else 'ATTRIBUTES'
        view = dict(buffer=1, byteOffset=len(self.raw), byteLength=data.nbytes, target=34963 if indices else 34962)
        if not indices:
            view['byteStride'] = stride
        self.streams.append(dict(byteOffset=len(self.raw), byteLength=data.nbytes, count=count, byteStride=stride, mode=mode))
        self.raw.extend(data.tobytes())
        self.raw.extend(bytes(-len(self.raw) % 4))
        self.doc['bufferViews'].append(view)
        self.doc['accessors'].append(item)
        return len(self.doc['accessors']) - 1

    def material(self, link, group):
        name = f'{link}.{group}'
        materials = self.doc['materials']
        if name in self.slots['materials']:
            raise ValueError(f'Duplicate material {name}')
        slots = self.source_slots
        self.slots['materials'][name] = slots.get(name, dict(partId=link, materialGroup=group))
        if group in FINISHES or group in STRUCTURAL and name not in self.source_materials:
            color, roughness, metallic = {**STRUCTURAL, **FINISHES}[group]
            pbr = dict(baseColorFactor=[*color, 1], roughnessFactor=roughness, metallicFactor=metallic)
            material = dict(name=name, pbrMetallicRoughness=pbr)
        else:
            # Keep source UVs, texture slots, LED emission and structural surface finish.
            material = self.source_materials[name]
        materials.append(material)
        return len(materials) - 1

    def primitive(self, sections, material):
        collected = defaultdict(list)
        base, indices = 0, []
        for source, selected in sections:
            used, local = np.unique(source.faces[selected], return_inverse=True)
            indices.append(local.ravel() + base)
            base += len(used)
            for key, data in source.attrs.items():
                collected[key].append(data[used])
        attrs = {k: self.accessor(np.vstack(data), k) for k, data in collected.items()}
        element = self.accessor(np.concatenate(indices), 'indices')
        item = dict(attributes=attrs, mode=4, indices=element, material=material)
        if len(sections) > 1:
            # Preserve the original CAD seams for another offline pass. Sharing
            # one primitive per material avoids additional run-time draw calls.
            offsets = np.cumsum([len(ids) for _, ids in sections[:-1]]).tolist()
            item['extras'] = dict(cadTriangleOffsets=offsets)
        return item

    def mesh(self, index, primitives, assignments):
        chunks = defaultdict(list)
        for source, groups in zip(primitives, assignments, strict=True):
            for group, face_ids in groups.items():
                chunks[group].append((source, face_ids))

        output = []
        for group, sections in chunks.items():
            material = self.material(primitives[0].name, group)
            output.append(self.primitive(sections, material))
        self.doc['meshes'][index]['primitives'] = output

    def save(self, output, profile):
        payloads = meshopt(self.streams, self.raw, encode=True)
        views = [v for v in self.doc['bufferViews'] if v['buffer'] == 1]
        for view, desc, chunk in zip(views, self.streams, payloads, strict=True):
            view['extensions'] = {MESHOPT: {**desc, **self._embed(chunk)}}
        self.doc['buffers'] = [dict(byteLength=len(self.binary)),
                               dict(byteLength=len(self.raw), extensions={MESHOPT: dict(fallback=True)})]
        text = json.dumps(self.doc, separators=(',', ':')).encode()
        text += b' ' * (-len(text) % 4)
        output.mkdir(exist_ok=True, parents=True)
        target = asset_path(output, Path(profile['visualPath']).name)
        table = asset_path(output, Path(profile['materialsPath']).name)
        size = 28 + len(text) + len(self.binary)
        if size > 25 * 1024 * 1024:
            raise ValueError(f'Robot GLB exceeds the asset size limit: {target}')
        with target.open('wb') as stream:
            stream.write(struct.pack('<4sIII4s', b'glTF', 2, size, len(text), b'JSON'))
            stream.write(text)
            stream.write(struct.pack('<I4s', len(self.binary), b'BIN\0'))
            stream.write(self.binary)
        table.write_text(json.dumps(self.slots, indent=2) + '\n', encoding='utf-8', newline='\n')
        return target


def _surface(primitives):
    """Use the original 16-byte corner attributes as exact vertex identities."""
    attrs, indices, offset = [], [], 0
    for p in primitives:
        corners = np.column_stack([p.attrs['POSITION'], p.attrs['NORMAL'], p.attrs['TEXCOORD_0'].view('<i2')])
        attrs.append(corners.view('V16').ravel())
        indices.append(p.faces.astype(np.int64) + offset)
        offset += len(corners)
    return np.concatenate(attrs), np.vstack(indices)


def _oriented_faces(faces):
    # Meshopt may rotate a triangle, but must not reverse its winding. Use the
    # next corner to break ties for degenerate triangles with repeated vertices.
    shift = np.argmin((faces << 32) + np.roll(faces, -1, axis=1), axis=1)
    rotated = faces[np.arange(len(faces))[:, None], (shift[:, None] + [0, 1, 2]) % 3]
    return np.sort(np.ascontiguousarray(rotated, '<u4').view('V12').ravel())


def same_surface(a, b):
    if not a or not b:
        return not a and not b
    first, x = _surface(a)
    second, y = _surface(b)
    _, ids = np.unique(np.concatenate([first, second]), return_inverse=True)
    return np.array_equal(_oriented_faces(ids[:len(first)][x]), _oriented_faces(ids[len(first):][y]))


def verify_model(source, result, *, additions=None):
    """Reopen the exported model and compare its surfaces in each rigid link."""
    for key in ('nodes', 'scenes', 'samplers', 'textures', 'images', 'extensionsRequired', 'extensionsUsed'):
        if source.doc.get(key) != result.doc.get(key):
            raise ValueError(f'Changed scene metadata: {key}')
    for image in source.doc.get('images', []):
        def embedded(model):
            view = model.doc['bufferViews'][image['bufferView']]
            offset = view.get('byteOffset', 0)
            return model.data[offset:offset + view['byteLength']]
        if embedded(source) != embedded(result):
            raise ValueError('Changed embedded texture')
    if source.slots['links'] != result.slots['links']:
        raise ValueError('Changed joint bindings')
    if {m['name'] for m in result.doc['materials']} != result.slots['materials'].keys():
        raise ValueError('Material slots do not match the GLB')
    for index in source.nodes:
        a, b = list(source.primitives(index)), list(result.primitives(index))
        if additions and index in additions:
            a.append(additions[index])
        if not same_surface(a, b):
            raise ValueError(f'Changed geometry, normals or UV on {a[0].name}')
        for tag in WINDOWS:
            if not same_surface([p for p in a if p.group == tag], [p for p in b if p.group == tag]):
                raise ValueError(f'Changed {tag} geometry on {a[0].name}')


def regroup(directory, output, report=None, verify=False):
    model = Model(directory)
    packed = PackedModel(model)
    rows = []
    for i in range(len(model.doc['meshes'])):
        sources = list(model.primitives(i))
        if len({p.name for p in sources}) != 1:
            raise ValueError('Expected a single rigid link per mesh')
        meshes = [(p.group, p.points, p.faces) for p in sources]
        link = sources[0].name
        joint = model.slots['links'].get(link, {}).get('joint')
        wheel = joint in model.profile['kinematics'].get('wheelJoints', [])
        assigned = classify_link(meshes, model.profile, link, wheel=wheel, report=rows)
        packed.mesh(i, sources, assigned)

    destination = packed.save(output, model.profile)
    if verify:
        verify_model(model, Model(directory, output))
    if report:
        report.write_text(json.dumps(rows, indent=2) + '\n', encoding='utf-8')
    print(f'{destination}: {len(rows)} solids, {len(packed.slots["materials"])} materials')


if __name__ == '__main__':
    import argparse
    parser = argparse.ArgumentParser(description='Regroup the quantized Meshopt model of a CAD robot package.')
    parser.add_argument('package', type=Path)
    parser.add_argument('--output', type=Path, required=True, help='Destination model directory')
    parser.add_argument('--report', type=Path, help='Optional JSON audit of individual solid decisions')
    parser.add_argument('--verify', action='store_true', help='Reopen the GLB and compare exact triangles and overlays')
    args = parser.parse_args()
    regroup(args.package, args.output, args.report, args.verify)
