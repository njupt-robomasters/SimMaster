"""Y-up metre construction kit. Each layer has one indexed primitive per finish."""

from collections import defaultdict
from math import hypot

import numpy as np

from .gltf_mesh import write_meshes_glb
from .venue_art import ATLAS, SEATS, tile_uv
from .venue_layout import (EDGE_STRENGTH, FLAG_MAP, FLAG_WASH, FLOOR_LIGHT, TEAMS, TRIM_STRENGTH, WALL_STRENGTH)
from .venue_screens import SCREENS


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
    'wall': finish('Venue acoustic panels', (.014, .019, .028), glow=(.018, .019, .026)),
    'floor': finish('Venue stage surround', (.070, .078, .094), glow=FLOOR_LIGHT),
    'bounce': finish('Venue floor reflections', (.07, .078, .094), texture=ATLAS, glow=(1., 1., 1.)),
    'tiers': finish('Grandstand tiers', (.092, .092, .106), glow=(.017, .016, .021)),
    'seats': finish('Stadium seats', (.21, .082, .09), texture=SEATS, glow=(.083, .072, .082)),
    'aisle': finish('Venue stair nosing', (.20, .126, .073), glow=(.20, .126, .073), strength=.45),
    'steel': finish('Venue steel', (.071, .080, .106), .83, .34, glow=(.029, .031, .041)),
    'seam': finish('Venue roof joints', (.17, .19, .23), .58, .56, glow=(.085, .106, .143)),
    'glass': finish('Venue glass', (.040, .083, .13), .39, .12, opacity=.29, glow=(.043, .063, .079)),
    'booth': finish('Venue booth', (.038, .047, .068), .85, .24, glow=(.019, .021, .029)),
    'banner': finish('Venue banner', (.24, .24, .24), glow=(.99, .99, 1.), texture=FLAG_MAP, strength=FLAG_WASH),
    'print': finish('Venue fascia', (.06, .06, .06), glow=(.32, .32, .36), texture=ATLAS),
    'monitor': finish('Venue monitors', (.02, .02, .02), glow=(.64, .82, .93), texture=ATLAS),
    'thread': finish('Venue stitched hem', (.22, .16, .12), glow=(.22, .15, .08)),
    'front': finish('Venue lower seats', (.11, .04, .04), texture=SEATS, glow=(.156, .135, .148)),
    'sign': finish('Venue lit letters', (.04, .04, .04), glow=(.92, .93, 1.), texture=ATLAS),
    'rail': finish('Venue opal trim', (.07, .085, .09), glow=(.57, .65, .78)),
    'lamp': finish('Venue diffuser', (.15, .16, .17), glow=(.92, .96, 1.0), strength=4.6),
    'spot': finish('Venue warm spots', (.13, .102, .065), glow=(1., .60, .285), strength=4.2),
}


for display in SCREENS:
    material = finish(f'Venue LED {display}', (.015, .015, .015), glow=(1., 1., 1.))
    material['extras'] = {'screen': display}
    MATERIALS[display] = material


# The same baked falloff is sampled by the two team colours. All backends read glTF radiance.
for hue, palette in TEAMS.items():
    matte = (.032, .032, .035)
    MATERIALS[hue] = finish(f'Venue {hue} trim', matte, glow=palette['housing'], strength=TRIM_STRENGTH)
    MATERIALS[hue+'_edge'] = finish(f'Venue {hue} opal', matte, glow=palette['edge'], strength=EDGE_STRENGTH)
    MATERIALS[hue+'_wash'] = finish(f'Venue {hue} spill', matte, texture=ATLAS, glow=palette['wall'])
    MATERIALS[hue+'_window'] = finish(f'Venue {hue} glass', matte, .28, .12, opacity=.30, texture=ATLAS,
                                      glow=palette['edge'], strength=2.2)
    MATERIALS[hue+'_wall'] = finish(f'Venue {hue} backlight', matte, texture=ATLAS,
                                    glow=palette['wall'], strength=WALL_STRENGTH)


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
            # Rotate 180 deg around Y (det = +1) so Red booths/radar/flags sit at -X (left)
            # and Blue at +X (right), matching the unified +X Red -> Blue arena frame.
            p[:, :, 0] *= -1.0
            p[:, :, 2] *= -1.0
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
