"""Bake one watertight surface per printed plane and a separate filtered paint atlas."""
from collections import defaultdict
import hashlib
import json

import numpy as np
from PIL import Image
import shapely as sh
import trimesh


# All distances in metres. Keep disconnected decks in separate atlas regions.
PAINT = ('Floor markings red', 'Floor markings white', 'Floor markings blue')
DECK = ('Matte PVC court', 'Printed platform deck', 'Road deck', 'Industrial field concrete',
        'CAD (0.521, 0.521, 0.521)')
SCALE = 128
WIDTH, HEIGHT = 8192, 4096
PAD = 64
# The two V1.1.0 shield prints stand 4.81 and 4.82 mm above the PVC.
MAX_PRINT_HEIGHT = .005


def read_faces(path):
    field = trimesh.load(path, force='scene', process=False, merge_primitives=False)
    vertices, normals, materials, indices = [], [], [], []
    for mesh in field.geometry.values():
        name = mesh.visual.material.name
        if name not in DECK + PAINT:
            continue
        vertices.append(mesh.triangles)
        normals.append(mesh.vertex_normals[mesh.faces])
        materials.extend([name] * len(mesh.faces))
        indices.extend(range(len(mesh.faces)))
    return np.concatenate(vertices), np.concatenate(normals), np.array(materials), np.array(indices)


def ranges(indices):
    return [[int(group[0]), len(group)] for group in np.split(indices, np.where(np.diff(indices) != 1)[0] + 1)]


def polygons(geometry):
    for piece in sh.get_parts(geometry):
        if isinstance(piece, sh.Polygon) and piece.area > 1e-9:
            yield piece


def supports(points, normals, names):
    # Match analytic face normals and actual plane offsets, including small inclined faces.
    planar = (normals[:, :, 1].min(1) > .7) & (np.ptp(normals, axis=1).max(1) < 1e-5)
    ink = np.isin(names, PAINT)
    unit = normals[:, 0]
    normal = unit / np.where(planar[:, None], unit[:, 1:2], 1.)
    planes = np.column_stack((normal[:, 0], normal[:, 2], (normal * points[:, 0]).sum(1)))
    keys = planes.round(4)
    groups = defaultdict(list)
    for key in np.unique(keys[planar & ink], axis=0):
        # Pair raised ink with the nearest parallel support, including the deep shield reliefs.
        candidates = planar & ~ink & (keys[:, :2] == key[:2]).all(1)
        candidates &= (keys[:, 2] <= key[2]) & (keys[:, 2] >= key[2] - MAX_PRINT_HEIGHT)
        if not candidates.any():
            continue
        support = keys[candidates][np.argmax(keys[candidates, 2])]
        groups[tuple(support)].extend(np.flatnonzero(planar & ink & (keys == key).all(1)))
    for key, paint in groups.items():
        deck = np.flatnonzero(planar & ~ink & (keys == key).all(1))
        yield np.array(paint), deck, planes[deck].mean(axis=0)


def rebuild(points, normals, names):
    footprints = sh.polygons(points[:, :, [0, 2]])
    keep = np.ones(len(points), dtype=bool)
    layers = []
    for paint, deck, plane in supports(points, normals, names):
        geometry = sh.union_all(footprints[np.r_[deck, paint]], grid_size=.00001)
        # Eliminate micron-wide gaps between the extrusion and its recess before triangulating.
        geometry = geometry.buffer(.00035, join_style='mitre').buffer(-.00035, join_style='mitre').simplify(.00002)
        ink = [sh.union_all(footprints[paint[names[paint] == color]], grid_size=.00001) for color in PAINT]
        keep[paint] = keep[deck] = False
        # The underside of an embossed print may be assigned to the PVC or concrete body.
        # Only remove skins touching this plane. Keep tunnel ceilings and full-height walls.
        distance = points @ [plane[0], 1., plane[1]] - plane[2]
        thin = keep & (distance.min(1) > -.0002) & (distance.max(1) < MAX_PRINT_HEIGHT)
        thin &= normals[:, :, 1].max(1) < .7
        test = np.flatnonzero(thin)
        rim = geometry.buffer(.00055)
        keep[test[sh.covers(rim, sh.points(points[test].mean(1)[:, [0, 2]]))]] = False
        # A foundation bottom can straddle the boundary of a cutout.
        backs = test[normals[test, :, 1].max(1) < -.7]
        keep[backs[sh.intersects(rim, footprints[backs])]] = False
        # Preserve concrete and foundation finishes where they abut the rubber road.
        support = []
        for material in np.unique(names[deck]):
            same = deck[names[deck] == material]
            if material in ('Industrial field concrete', 'CAD (0.521, 0.521, 0.521)') and len(same) < len(deck):
                region = geometry.intersection(sh.union_all(footprints[same], grid_size=.00001))
                support.append((material, region))
                geometry = geometry.difference(region)
        base = max(np.unique(names[deck]), key=lambda m: sh.area(footprints[deck[names[deck] == m]]).sum())
        support.append((base, geometry))
        layers.append((ink, plane, support))
    align_ramp_edges(layers)
    return keep, layers


def align_ramp_edges(layers):
    # The deck extrusions share an edge in plan but their top faces can miss by
    # the thickness of a skin. This exposes a narrow concrete wall, sampled as a
    # dotted line at grazing angles. Fit each ramp between the adjoining decks,
    # preserving its footprint, upper edge, paint UVs and lateral crossfall.
    decks = [(plane, sh.union_all([region for _, region in support]).boundary)
             for _, plane, support in layers]
    for plane, outline in decks:
        slope = np.linalg.norm(plane[:2])
        if slope < .1:
            continue
        uphill = -plane[:2] / slope
        contacts = []
        for deck, rim in decks:
            if np.linalg.norm(deck[:2]) >= .1:
                continue
            edge = outline.intersection(rim)
            if edge.length < .1:
                continue
            ends = sh.get_coordinates(edge)
            distance = ends @ uphill
            error = deck[2] - plane[2] - ends @ (deck[:2] - plane[:2])
            if np.ptp(distance) < .0001 and np.max(np.abs(error)) < .003:
                contacts.append((distance.mean(), error.mean()))
        if len(contacts) >= 2:
            (start, low), (end, high) = min(contacts), max(contacts)
            if end - start > .1:
                gradient = (high - low) / (end - start)
                plane[:2] -= gradient * uphill
                plane[2] += low - gradient * start


def pack(layers):
    # Pack in decreasing height with a border wider than the coarsest sampled footprint.
    tiles = []
    for ink, plane, support in layers:
        box = sh.total_bounds([region for _, region in support])
        width, height = np.ceil((box[2:] - box[:2]) * SCALE).astype(int) + 2 * PAD
        tiles.append((height, width, box, ink, plane, support))
    free = [(0, 0, WIDTH, HEIGHT)]
    for height, width, box, ink, plane, support in sorted(tiles, key=lambda item: -item[0]):
        for k, (x, y, w, h) in enumerate(free):
            if w < width or h < height:
                continue
            offset = np.array([x + PAD, y + PAD]) - box[:2] * SCALE
            yield offset, ink, plane, support
            del free[k]
            free.extend([(x + width, y, w - width, height), (x, y + height, w, h - height)])
            break
        else:
            raise ValueError(f'Field paint atlas overflow at {width} × {height}')


def rasterize(atlas, offset, ink):
    # Evaluate signed distance to each vector outline and 8 × 8 coverage in boundary texels.
    sample = (np.arange(8) + .5) / 8 - .5
    dx, dy = np.meshgrid(sample, sample)
    for channel, region in enumerate(ink):
        for shape in polygons(region):
            shape = sh.transform(shape, lambda xy: xy * SCALE + offset)
            sh.prepare(shape)
            x0, y0, x1, y1 = np.array(shape.bounds).astype(int)
            yy, xx = np.mgrid[y0 - 3:y1 + 4, x0 - 3:x1 + 4]
            x, y = xx.ravel() + .5, yy.ravel() + .5
            outline = shape.boundary
            distance = sh.distance(sh.points(x, y), outline)
            inside = sh.contains_xy(shape, x, y)
            edge = distance < .71
            coverage = inside.astype(float)
            coverage[edge] = sh.contains_xy(shape, x[edge, None] + dx.ravel(), y[edge, None] + dy.ravel()).mean(1)
            signed = np.where(inside, distance, -distance)
            tile = atlas[y0 - 3:y1 + 4, x0 - 3:x1 + 4]
            for c, value in ((channel, coverage), (3, .5 + signed / 4)):
                encoded = np.rint(value.clip(0, 1) * 255).reshape(xx.shape).astype(np.uint8)
                np.maximum(tile[:, :, c], encoded, out=tile[:, :, c])


def export_floor_print(root):
    path = root / 'field.glb'
    points, normals, names, indices = read_faces(path)
    keep, layers = rebuild(points, normals, names)
    atlas = np.zeros((HEIGHT, WIDTH, 4), np.uint8)
    remove = {name: ranges(indices[(names == name) & ~keep]) for name in np.unique(names[~keep])}
    patches = []
    for offset, ink, plane, support in pack(layers):
        rasterize(atlas, offset, ink)
        for material, region in support:
            triangles = sh.constrained_delaunay_triangles(region)
            if abs(triangles.area - region.area) > 1.e-6:
                raise ValueError('Incomplete field triangulation')
            coords = [np.array(t.exterior.coords[:3]) for t in polygons(triangles)]
            if coords:
                patches.append(dict(material=material, plane=plane.tolist(), offset=offset.tolist(),
                                    vertices=np.vstack(coords).round(7).tolist()))
    image = root / 'floor-print.png'
    Image.fromarray(atlas).save(image)
    data = dict(version=1, field=hashlib.sha256(path.read_bytes()).hexdigest(),
                atlas=hashlib.sha256(image.read_bytes()).hexdigest(), pixelsPerMetre=SCALE,
                remove=remove, patches=patches)
    (root / 'floor-print.json').write_text(json.dumps(data, separators=(',', ':')) + '\n', encoding='utf8', newline='\n')
    print(f'[Step 3] Baked {len(layers)} paint layers, replaced {sum(~keep)} triangles with {sum(len(p["vertices"])//3 for p in patches)}')
