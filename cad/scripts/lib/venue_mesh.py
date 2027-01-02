"""Y-up metre construction kit. Each layer has one indexed primitive per finish."""

from collections import defaultdict
from math import hypot

import numpy as np

from .gltf_mesh import write_meshes_glb
from .venue_art import ATLAS, SEATS, tile_uv


FLOOR = -.32


def finish(name, rgb, roughness=.94, metal=0, *, opacity=1, glow=None, texture=None, strength=1):
    material = dict(name=name, baseColor=(*rgb, opacity), roughness=roughness, metallic=metal)
    if texture:
        material['baseTex'] = texture
    if glow:
        material.update(emissive=glow, emissiveStrength=strength)
        if texture:
            material['emissiveTex'] = texture
    return material


MATERIALS = {
    # The minute diffuse bounce from the arena is baked into the unshadowed hall.
    'wall': finish('Venue acoustic panels', (.014, .019, .028), glow=(.0081, .0083, .0091)),
    'floor': finish('Venue stage surround', (.070, .078, .094), glow=(.013, .014, .016)),
    'tiers': finish('Grandstand tiers', (.092, .092, .106), glow=(.008, .008, .0086)),
    'seats': finish('Stadium seats', (.21, .082, .09), texture=SEATS, glow=(.021, .013, .014)),
    'aisle': finish('Stadium aisle trim', (.20, .126, .073), glow=(.20, .126, .073), strength=.16),
    'ribbon': finish('Venue balcony edge', (.035, .061, .13), glow=(.14, .17, .37),
                     texture=ATLAS, strength=.72),
    'steel': finish('Venue steel', (.071, .080, .106), .83, .34, glow=(.012, .013, .014)),
    'glass': finish('Venue glass', (.040, .083, .13), .39, .12, opacity=.45, glow=(.012, .019, .027)),
    'booth': finish('Venue booth', (.038, .047, .068), .85, .24, glow=(.009, .010, .012)),
    'banner': finish('Venue banner', (.24, .24, .24), glow=(.36, .36, .36), texture=ATLAS),
    'screen': finish('Venue scoreboard', (.02, .02, .02), glow=(.48, .48, .48), texture=ATLAS),
    'print': finish('Venue fascia', (.06, .06, .06), glow=(.104, .104, .104), texture=ATLAS),
    'monitor': finish('Venue monitors', (.02, .02, .02), glow=(.070, .108, .155), texture=ATLAS),
    'red': finish('Venue red trim', (.13, .012, .007), glow=(.24, .025, .012)),
    'blue': finish('Venue blue trim', (.008, .067, .19), glow=(.009, .132, .29)),
    'rail': finish('Venue opal trim', (.07, .085, .09), glow=(.088, .097, .12)),
    'lamp': finish('Venue diffuser', (.15, .16, .17), glow=(.92, .96, 1.0)),
    'seal': finish('Venue printed diffuser', (.02, .02, .02), glow=(.56, .56, .56), texture=ATLAS),
    'spot': finish('Venue warm spots', (.13, .102, .065), glow=(.62, .41, .196)),
}


def lift(p, h):
    return (p[0], h, p[1])


class Layer:
    def __init__(self):
        self.faces = defaultdict(list)

    def quad(self, mat, a, b, c, d, uv=(0, 0, 1, 1)):
        """Bottom left first. UVs use glTF's upper-left origin."""
        u0, v0, u1, v1 = tile_uv(uv) if isinstance(uv, str) else uv
        self.faces[mat].append(((a, b, c, d), ((u0, v1), (u1, v1), (u1, v0), (u0, v0))))

    def wall(self, mat, a, b, low, high, uv=(0, 0, 1, 1)):
        self.quad(mat, lift(a, low), lift(b, low), lift(b, high), lift(a, high), uv)

    def deck(self, mat, a, b, c, d, h, uv=(0, 0, 1, 1)):
        self.quad(mat, lift(a, h), lift(b, h), lift(c, h), lift(d, h), uv)

    def box(self, mat, center, size):
        x, y, z = center
        w, h, d = (s/2 for s in size)
        corners = [(x-w, z-d), (x+w, z-d), (x+w, z+d), (x-w, z+d)]
        for a, b in zip(corners, corners[1:] + corners[:1]):
            self.wall(mat, b, a, y-h, y+h)
        self.deck(mat, *corners, y-h)
        self.deck(mat, *reversed(corners), y+h)

    def beam(self, mat, a, b, width, depth=None):
        """Open-ended rectangular tube, capped by the members at either end."""
        dx, dy, dz = (q-p for p, q in zip(a, b))
        span = hypot(dx, dz)
        length = hypot(span, dy)
        ux, uz = (dz/span, -dx/span) if span else (1, 0)
        vx, vy, vz = (-uz*dy/length, -span/length, ux*dy/length)
        half = width/2
        height = (depth or width)/2
        def loop(p):
            x, y, z = p
            return [(x+i*ux+j*vx, y+j*vy, z+i*uz+j*vz)
                    for i, j in ((half, height), (-half, height), (-half, -height), (half, -height))]
        start, end = loop(a), loop(b)
        for i in range(4):
            self.quad(mat, start[i-1], start[i], end[i], end[i-1])

    def primitives(self, indices):
        for material, faces in self.faces.items():
            vertices, uvs = zip(*faces)
            p = np.array(vertices, dtype=np.float32)
            normals = np.cross(p[:, 1]-p[:, 0], p[:, 3]-p[:, 0])
            lengths = np.linalg.norm(normals, axis=1, keepdims=True)
            if np.any(lengths < 1e-8):
                raise ValueError(f'Degenerate quad in {material}')
            n = np.repeat(normals / lengths, 4, axis=0)
            triangles = np.arange(len(faces))[:, None]*4 + [0, 1, 2, 0, 2, 3]
            yield indices[material], p.reshape(-1, 3), n, np.reshape(uvs, (-1, 2)), triangles.ravel()


def save_layers(output, layers):
    indices = {mat: i for i, mat in enumerate(MATERIALS)}
    meshes = {name: list(layer.primitives(indices)) for name, layer in layers.items()}
    counts = {name: sum(len(row[4]) // 3 for row in mesh) for name, mesh in meshes.items()}
    total = sum(counts.values())
    print(f'Spring Cocoon: {total:,} tris, {counts}')
    if not 20_000 <= total <= 55_000:
        raise ValueError('Venue outside the triangle budget')
    extras = {'triangleCounts': {'venue': {'output': total}}, 'layers': counts}
    write_meshes_glb(output / 'stadium.glb', list(MATERIALS.values()), meshes, 'SimMaster Spring Cocoon', extras)
