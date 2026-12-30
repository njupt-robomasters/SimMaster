"""Fit a measured pair of visual transmitter leads to an existing quantized robot link."""
from pathlib import Path
import json

import numpy as np

from .robot_models import Model, PackedModel, Primitive, same_surface, verify_model
from .robot_parts import classify_link
from .robots import gltf


def cylinder(start, end, radius, segments=24):
    """Closed cylinder with a separate normal domain on each flat end."""
    direction = np.subtract(end, start, dtype=float)
    length = np.linalg.norm(direction)
    if not np.isfinite(length) or length < 1 or not 0 < radius < length:
        raise ValueError('Invalid cable dimensions')
    direction /= length
    u = np.cross(direction, np.eye(3)[np.argmin(abs(direction))])
    u /= np.linalg.norm(u)
    angle = (np.arange(segments) * (2 * np.pi / segments))[:, None]
    rim = np.cos(angle) * u + np.sin(angle) * np.cross(direction, u)
    a, b = start + radius * rim, end + radius * rim
    points = np.vstack([a, b, a, b, start, end])
    caps = np.tile(direction, (segments, 1))
    normals = np.vstack([rim, rim, -caps, caps, -direction, direction])
    i = np.arange(segments)
    j = np.roll(i, -1)
    center = np.full_like(i, 4 * segments)
    faces = np.vstack([np.column_stack(corners) for corners in (
        (i, j, j + segments), (i, j + segments, i + segments),
        (center, j + 2 * segments, i + 2 * segments),
        (center + 1, i + 3 * segments, j + 3 * segments),
    )])
    return points, normals, faces


def leads(reference, spec):
    if len(spec['leads']) != 2:
        raise ValueError('Expected two transmitter leads')
    points, normals, faces = [], [], []
    for lead in spec['leads']:
        a, b = (np.asarray(lead[key], dtype=float) for key in ('outletMm', 'mouthMm'))
        axis = b - a
        length = np.linalg.norm(axis)
        if not np.isfinite(length) or length <= 1:
            raise ValueError('Invalid outlet and plug positions')
        axis /= length
        start = a - axis * spec['bodyInsertionMm']
        end = b + axis * spec['plugInsertionMm']
        xyz, unit, triangles = cylinder(start, end, spec['diameterMm'] * .5)
        faces.append(triangles + sum(map(len, points)))
        points.append(xyz)
        normals.append(unit)
    scale = reference.scale
    quantized = np.rint((gltf(np.vstack(points)) - reference.offset) / scale)
    if not np.all(abs(quantized) <= 32767):
        raise ValueError('Cable leaves the original quantization bounds')
    # Account for the inverse-transpose normal transform of the existing node.
    unit = gltf(np.vstack(normals)) * scale
    unit /= np.linalg.norm(unit, axis=1, keepdims=True)
    attrs = dict(POSITION=quantized.astype('<i2'), NORMAL=np.rint(unit * 32767).astype('<i2'),
                 TEXCOORD_0=np.zeros((len(quantized), 2), dtype='<u2'))
    return Primitive(reference.name, 'armor_body', attrs, np.vstack(faces), scale, reference.offset)


def add_pair(sources, profile, spec):
    """Only add leads when both plugs and the matching transmitter body are present."""
    pair = leads(sources[0], spec)
    found = [p for p in sources if len(p.faces) == len(pair.faces) and same_surface([pair], [p])]
    if found:
        if len(found) != 1 or found[0].group != pair.group:
            raise ValueError('Duplicate or incorrectly assigned transmitter leads')
        pair = found[0]
    else:
        sources.append(pair)
    rows = []
    meshes = [(p.group, p.points, p.faces) for p in sources]
    classify_link(meshes, profile, pair.name, report=rows)
    index = next(i for i, p in enumerate(sources) if p is pair)
    labelled = [r for r in rows if r['section'] == index and r['reason'] == 'transmitter cable']
    if len(labelled) != 2:
        raise ValueError('The pair must connect both transmitter outlets to their matching cable plugs')
    return None if found else pair


def connect(directory, spec, output):
    source = Model(directory)
    packed = PackedModel(source)
    additions = {}
    matched = 0
    for index in range(len(source.doc['meshes'])):
        primitives = list(source.primitives(index))
        if primitives[0].name == spec['link']:
            matched += 1
            if pair := add_pair(primitives, source.profile, spec):
                additions[index] = pair
        packed.mesh(index, primitives, [{p.group: np.arange(len(p.faces))} for p in primitives])
    if matched != 1 or source.slots != packed.slots:
        raise ValueError('Expected one transmitter link with an existing armor_body slot')
    target = packed.save(output, source.profile)
    result = Model(directory, output)
    verify_model(source, result, additions=additions)
    print(f'{target}: {sum(len(p.faces) for p in additions.values())} added triangles, original surfaces verified')


if __name__ == '__main__':
    import argparse
    parser = argparse.ArgumentParser(description='Fit the two visual transmitter leads to a measured assembly.')
    parser.add_argument('package', type=Path)
    parser.add_argument('--spec', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    connect(args.package, json.loads(args.spec.read_text(encoding='utf-8')), args.output)
