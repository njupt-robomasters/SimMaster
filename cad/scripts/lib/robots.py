"""Offline CAD to articulated GLB. MJCF owns the joint hierarchy and physics."""
from collections import defaultdict
from io import BytesIO
from pathlib import Path
import json
import math
import shutil
import struct
import xml.etree.ElementTree as ET

import numpy as np
from PIL import Image, ImageDraw
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components

from .robot_hardware import FINISHES, STRUCTURAL
from .robot_parts import classify_link


ROOT = Path(__file__).resolve().parents[3] / 'assets' / 'robots'
# Linear sRGB, roughness and metallic. The renderer can override plate and cnc locally.
MATERIALS = {
    **STRUCTURAL,
    **FINISHES,
    'armor_led': ((1., .05, .04), .22, 0.),
    'health_bar': ((.085, .085, .09), .33, 0.),
    'aux_led': ((.085, .085, .09), .33, 0.),
    'sticker': ((1., 1., 1.), .65, 0.),
}


def asset_path(directory, name):
    if not name or '\\' in name or ':' in name or any(part in ('', '.', '..') for part in name.split('/')):
        raise ValueError(f'Invalid package path: {name}')
    file = directory / name
    if not file.resolve().is_relative_to(directory.resolve()):
        raise ValueError(f'Path escapes package: {file}')
    return file


def import_mjcf(source, xml, template, profile):
    """Retain calibrated inertias, rollers and contacts. Omit visual meshes."""
    root = ET.parse(source / (profile['profileId'] + '.xml')).getroot()
    # Keep the calibrated suspension stops, damping and friction when re-importing.
    settings = ET.parse(template)
    calibrated = {j.get('name'): j for j in settings.findall('worldbody//joint')}
    for joint in root.findall('worldbody//joint'):
        reference = calibrated.get(joint.get('name'))
        if reference is None:
            continue
        for key in ('range', 'armature', 'damping', 'stiffness', 'springref', 'solreflimit', 'solimplimit', 'frictionloss', 'solreffriction'):
            if key in reference.attrib:
                joint.set(key, reference.attrib[key])
    contacts = {g.get('name'): g for g in settings.findall('worldbody//geom') if g.get('name')}
    for geom in root.findall('worldbody//geom'):
        reference = contacts.get(geom.get('name'))
        if reference is None:
            continue
        for key in ('condim', 'friction', 'solref', 'solimp', 'margin'):
            if key in reference.attrib:
                geom.set(key, reference.attrib[key])
    fpv = profile['mounts']['fpv']
    for camera in root.findall('worldbody//camera'):
        if camera.get('name') == fpv.get('cameraName'):
            camera.set('pos', ' '.join(map(str, fpv['localPose']['xyz'])))
    out = xml.parent
    (out / 'collision').mkdir(parents=True, exist_ok=True)
    for body in root.iter('body'):
        for geom in body.findall('geom'):
            if geom.get('group') == '1':
                body.remove(geom)
    assets = root.find('asset')
    for item in list(assets):
        if item.tag == 'mesh' and item.get('file').startswith('meshes/collision/'):
            src = asset_path(source, item.get('file'))
            shutil.copyfile(src, out / 'collision' / src.name)
            item.set('file', 'collision/' + src.name)
        elif item.get('name') != 'collision_debug':
            assets.remove(item)
    # Some articulated links in the source MJCF carry only visual meshes.
    # Rebuild their declared hulls from the same link-local vertices as the GLB.
    for body in root.iter('body'):
        name = body.get('name')
        for geom in settings.findall(f"worldbody//body[@name='{name}']/geom"):
            if body.find(f"geom[@name='{geom.get('name')}']") is None:
                child = body.find('body')
                body.insert(list(body).index(child) if child is not None else len(body), geom)
        mesh_name = f'{name}_col'
        mesh = settings.find(f"asset/mesh[@name='{mesh_name}']")
        if mesh is None or assets.find(f"mesh[@name='{mesh_name}']") is not None:
            continue
        from trimesh.convex import convex_hull
        vertices = [points for _, points, _ in read_msh(source, name)]
        if not vertices:
            raise ValueError(f'Missing visual mesh for collision hull {name}')
        convex_hull(np.vstack(vertices)).export(asset_path(out, mesh.get('file')))
        assets.append(mesh)
    # Explicit contact pairs model mechanical stops even on a chassis whose
    # rolling elements have self-contact disabled.
    if settings.find('contact') is not None:
        if root.find('contact') is not None:
            root.remove(root.find('contact'))
        root.insert(list(root).index(root.find('worldbody')) + 1, settings.find('contact'))
    mass = sum(float(e.get('mass')) for e in root.iter('inertial'))
    if not math.isfinite(mass) or mass <= 0:
        raise ValueError(f'Invalid robot mass {mass} kg')
    ET.indent(root, space='  ')
    xml.write_bytes(ET.tostring(root, encoding='utf-8', xml_declaration=True))


def import_urdf(source, target, physics):
    """SolidWorks export with link-local DAE visuals and matching STL collisions."""
    import trimesh
    robot = ET.parse(next((source / 'urdf').glob('*.urdf')))
    visual = {}
    for link in robot.iter('link'):
        mesh = link.find('visual/geometry/mesh')
        if mesh is not None:
            visual[link.get('name')] = source / 'urdf' / mesh.get('filename')
    for mesh in physics.findall('asset/mesh'):
        link = mesh.get('name').removesuffix('_col')
        part = robot.find(f"link[@name='{link}']/collision/geometry/mesh")
        if part is None:
            raise ValueError(f'Missing collision mesh on {link}')
        path = asset_path(target, mesh.get('file'))
        path.parent.mkdir(parents=True, exist_ok=True)
        model = trimesh.load_mesh(source / 'urdf' / part.get('filename'), process=False)
        model.convex_hull.export(path)
    return visual


def read_dae(path, *, armor, wheel):
    root = ET.parse(path)
    if root.findtext('.//{*}up_axis') != 'Z_UP':
        raise ValueError(f'Expected Z-up source in {path}')
    # SolidWorks uses translucent materials for clearance/field-of-view envelopes.
    # Resolve instance symbols independently of the exporter's material numbering.
    envelopes = set()
    for effect in root.findall('.//{*}effect'):
        transparency = float(effect.findtext('.//{*}transparency/{*}float', '1'))
        diffuse = effect.findtext('.//{*}diffuse/{*}color', '').split()
        if transparency < .9 or (len(diffuse) == 4 and float(diffuse[3]) < .9):
            envelopes.add('#' + effect.attrib['id'])
    hidden = {'#' + material.attrib['id'] for material in root.findall('.//{*}material')
              if any(ref.get('url') in envelopes for ref in material.findall('{*}instance_effect'))}
    symbols = {ref.get('symbol') for ref in root.findall('.//{*}instance_material') if ref.get('target') in hidden}
    mesh = root.find('.//{*}geometry/{*}mesh')
    vertices = np.fromstring(mesh.find('{*}source/{*}float_array').text, dtype='<f4', sep=' ').reshape(-1, 3)
    for sub in mesh.findall('{*}triangles'):
        if sub.get('material') in symbols:
            continue
        material = int(sub.get('material').split('_')[1])
        stride = 1 + max(int(el.get('offset')) for el in sub.findall('{*}input'))
        indices = np.fromstring(sub.find('{*}p').text, dtype='<u4', sep=' ')
        faces = indices.reshape(-1, 3, stride)[:, :, 0]
        # Source colours identify the purchased sleeves. Structural materials
        # and motors are assigned later per connected solid across the whole link.
        hint = 'armor_body' if armor and material == 5 else 'rubber' if wheel and material == 1 else 'structural'
        yield hint, vertices, faces


def read_msh(source, name, *, armor=False, wheel=False):
    for path in sorted((source / 'meshes/visual').glob(name + '_vis_*.msh')):
        raw = path.read_bytes()
        nv, nn, nt, nf = struct.unpack_from('<4i', raw)
        pos = np.frombuffer(raw, '<f4', nv * 3, 16).reshape(-1, 3)
        faces = np.frombuffer(raw, '<u4', nf * 3, 16 + 12 * (nv + nn) + 8 * nt).reshape(-1, 3)
        index = int(path.stem.split('_')[-1])
        hint = 'armor_body' if armor and index == 0 else 'rubber' if wheel and index == 1 else 'structural'
        yield hint, pos, faces


def read_step(folder, link):
    """Named AP214 parts, in millimetres and in each link's local coordinate system."""
    from OCP.BRepMesh import BRepMesh_IncrementalMesh
    from OCP.IFSelect import IFSelect_RetDone
    from OCP.STEPControl import STEPControl_Reader
    from .occt_gltf import (BRep_Tool, TopAbs_FACE, TopAbs_REVERSED, TopLoc_Location,
                            TopoDS, explore, make_mesh_params)

    for path in sorted(folder.glob(f'{link}.*')):
        if path.suffix.lower() not in ('.stp', '.step'):
            continue
        group = path.stem.split('.')[-1]
        if group not in MATERIALS:
            raise ValueError(f'Expected <link>.<material group>.stp: {path.name}')
        reader = STEPControl_Reader()
        if reader.ReadFile(str(path)) != IFSelect_RetDone or not reader.TransferRoots():
            raise ValueError(f'Invalid STEP part: {path.name}')
        shape = reader.OneShape()
        BRepMesh_IncrementalMesh(shape, make_mesh_params(.1, .15, .15))
        vertices, triangles, offset = [], [], 0
        for element in explore(shape, TopAbs_FACE):
            face = TopoDS.Face(element)
            location = TopLoc_Location()
            mesh = BRep_Tool.Triangulation_s(face, location)
            if mesh is None or not mesh.NbTriangles():
                continue
            matrix = location.Transformation()
            vertices.extend(mesh.Node(i).Transformed(matrix).Coord() for i in range(1, mesh.NbNodes() + 1))
            local = np.array([mesh.Triangle(i).Get() for i in range(1, mesh.NbTriangles() + 1)])
            if face.Orientation() == TopAbs_REVERSED:
                local = local[:, ::-1]
            triangles.append(local - 1 + offset)
            offset += mesh.NbNodes()
        if not triangles:
            raise ValueError(f'No solid geometry: {path.name}')
        points, remap = np.unique(np.round(vertices, 5), axis=0, return_inverse=True)
        yield group, (points * .001).astype('<f4'), remap.ravel()[np.vstack(triangles)]


def smooth_corners(vertices, faces, group):
    """Split the corner graph at boundaries, nonmanifold edges and creases >= 30 degrees."""
    faces = np.ascontiguousarray(faces, dtype='<u4')
    if group not in ('armor_body', 'plate') and len(faces) > 4000:
        import meshoptimizer
        # A metric error limit protects the silhouette. Keep every material seam locked.
        buf = np.empty(faces.size, dtype='<u4')
        count = meshoptimizer.simplify(
            buf, faces.ravel(), np.ascontiguousarray(vertices), target_index_count=faces.size // 3,
            target_error=.00018, options=meshoptimizer.SIMPLIFY_LOCK_BORDER | meshoptimizer.SIMPLIFY_ERROR_ABSOLUTE)
        faces = buf[:count].reshape(-1, 3)
    triangles = vertices[faces].astype(float)
    normals = np.cross(triangles[:, 1] - triangles[:, 0], triangles[:, 2] - triangles[:, 0])
    lengths = np.linalg.norm(normals, axis=1)
    keep = lengths > 1.e-12
    faces, normals = faces[keep], normals[keep]
    unit = normals / lengths[keep, None]
    # Each directed edge is represented by its first corner. Match only opposite windings.
    starts = faces.ravel().astype(np.int64)
    ends = np.roll(faces, -1, axis=1).ravel()
    keys = np.minimum(starts, ends) * len(vertices) + np.maximum(starts, ends)
    order = keys.argsort()
    sorted_keys = keys[order]
    pair = sorted_keys[:-1] == sorted_keys[1:]
    pair[1:] &= sorted_keys[1:-1] != sorted_keys[:-2]
    pair[:-1] &= sorted_keys[1:-1] != sorted_keys[2:]
    a, b = order[:-1][pair], order[1:][pair]
    dots = np.einsum('ij,ij->i', unit[a // 3], unit[b // 3])
    smooth = (starts[a] == ends[b]) & (dots > math.cos(math.radians(30)))
    a, b = a[smooth], b[smooth]
    following = np.roll(np.arange(faces.size).reshape(-1, 3), -1, axis=1).ravel()
    rows, cols = np.r_[a, b], following[np.r_[b, a]]
    graph = coo_matrix((np.ones(len(rows), dtype=np.uint8), (rows, cols)), shape=(faces.size, faces.size))
    count, remap = connected_components(graph, directed=False)
    points = np.empty((count, 3), dtype='<f4')
    points[remap] = vertices[starts]
    weighted = np.zeros((count, 3))
    for k in range(3):
        np.add.at(weighted, remap[k::3], normals)
    weighted /= np.maximum(np.linalg.norm(weighted, axis=1, keepdims=True), 1.e-18)
    # Avoid wrapping a smooth fan back across a hard edge on thin sheet metal.
    dot = np.einsum('ijk,ik->ij', weighted[remap].reshape(-1, 3, 3), unit)
    flat = np.nonzero(dot.ravel() < math.cos(math.radians(15)))[0]
    if len(flat):
        points = np.vstack([points, points[remap[flat]]])
        weighted = np.vstack([weighted, unit[flat // 3]])
        remap[flat] = np.arange(len(flat)) + count
    return points, weighted, remap


# 2026 production manual, appendix 2, figures 1–5. Coordinates are in a 256 px
# square. Pairs end straight segments, six values specify a cubic Bézier segment.
# Each second contour cuts out the digit counter or the inside of an emblem part.
ARMOR_MARKS = {
    1: [
        [(72, 56), (94, 50, 118, 38, 135, 24), (163, 24), (163, 233),
         (120, 233), (120, 72), (107, 82, 88, 89, 72, 92)],
    ],
    2: [
        [(67, 40), (84, 28, 106, 21, 129, 21), (169, 21, 194, 42, 194, 81),
         (194, 119, 174, 137, 145, 158), (118, 178, 107, 186, 106, 200),
         (197, 200), (197, 235), (58, 235), (58, 219), (58, 183, 80, 162, 111, 140),
         (133, 124, 151, 110, 151, 84), (151, 65, 140, 56, 121, 56),
         (101, 56, 83, 64, 67, 77)],
    ],
    3: [
        [(70, 32), (83, 25, 104, 20, 122, 20), (162, 20, 187, 40, 187, 72),
         (187, 98, 174, 114, 147, 122), (178, 126, 195, 142, 195, 171),
         (195, 213, 164, 236, 117, 236), (94, 236, 75, 232, 61, 225),
         (61, 188), (74, 197, 92, 203, 111, 203), (137, 203, 152, 192, 152, 172),
         (152, 151, 135, 141, 108, 141), (85, 141), (85, 108), (106, 108),
         (132, 108, 145, 99, 145, 80), (145, 62, 133, 53, 111, 53),
         (96, 53, 82, 58, 70, 65)],
    ],
    4: [
        [(141, 23), (182, 23), (182, 156), (213, 156), (213, 186), (182, 186),
         (182, 233), (142, 233), (142, 186), (46, 186), (46, 155),
         (82, 114, 117, 68, 141, 23)],
        [(84, 156), (107, 129, 126, 103, 142, 78), (142, 156)],
    ],
    # Extend the same upright weight and rounded bowl to the extra infantry slot.
    5: [
        [(75, 23), (189, 23), (189, 59), (109, 59), (106, 103),
         (112, 101, 121, 100, 130, 100), (171, 100, 197, 125, 197, 164),
         (197, 209, 166, 236, 117, 236), (94, 236, 75, 232, 61, 225),
         (61, 187), (76, 197, 93, 202, 112, 202), (138, 202, 154, 189, 154, 166),
         (154, 144, 137, 132, 110, 132), (93, 132, 79, 135, 67, 139)],
    ],
    # Sentry: sight hood, stepped barrel and neck above a separate hollow plinth.
    7: [
        [(38, 62), (68, 55), (77, 46), (147, 38), (149, 51), (169, 56),
         (177, 71), (191, 69), (194, 66), (224, 63), (229, 105), (200, 108),
         (197, 107), (156, 113), (152, 121, 147, 127, 141, 132), (144, 148),
         (154, 148), (154, 167), (70, 167), (70, 148), (78, 148), (82, 130),
         (77, 125), (44, 123)],
        [(49, 70), (74, 64), (82, 56), (138, 49), (139, 60), (162, 65),
         (171, 83), (197, 80), (199, 77), (214, 75), (217, 96), (200, 97),
         (197, 96), (147, 104), (144, 114, 138, 122, 128, 127), (134, 157),
         (88, 157), (94, 126), (89, 123, 85, 119, 82, 115), (54, 113)],
        [(66, 172), (159, 172), (196, 218), (30, 218)],
        [(72, 182), (154, 182), (175, 208), (51, 208)],
    ],
}


def outline_points(path, scale):
    x, y = path[0]
    yield x * scale, y * scale
    for segment in path[1:]:
        if len(segment) == 2:
            x, y = segment
            yield x * scale, y * scale
            continue
        ax, ay, bx, by, end_x, end_y = segment
        for step in range(1, 49):
            t = step / 48
            u = 1 - t
            px = u**3 * x + 3 * u*u*t * ax + 3 * u*t*t * bx + t**3 * end_x
            py = u**3 * y + 3 * u*u*t * ay + 3 * u*t*t * by + t**3 * end_y
            yield round(px * scale), round(py * scale)
        x, y = end_x, end_y


def stickers(directory: Path) -> bytes:
    directory.mkdir(parents=True, exist_ok=True)
    size, scale = 256, 8
    atlas = Image.new('RGB', (len(ARMOR_MARKS) * size, size))
    for index, (number, contours) in enumerate(ARMOR_MARKS.items()):
        image = Image.new('L', (size * scale, size * scale), 8)
        draw = ImageDraw.Draw(image)
        for layer, path in enumerate(contours):
            draw.polygon(list(outline_points(path, scale)), fill=255 if layer % 2 == 0 else 8)
        image = image.resize((size, size), Image.Resampling.LANCZOS).convert('RGB')
        image.save(directory / f'{number}.png')
        atlas.paste(image, (index * size, 0))
    encoded = BytesIO()
    atlas.save(encoded, format='PNG')
    return encoded.getvalue()


def armor_overlays(mounts, lift):
    # 135 x 125 mm inclined face. Keep the number inside both 51 mm light strips.
    for group, width, height, offsets in [('sticker', .108, .108, (0,)), ('armor_led', .0084, .051, (-.066, .066))]:
        points, normals, uv, indices = [], [], [], []
        for mount in mounts:
            normal = np.array(mount['outwardNormalMj'])
            right = np.cross([0, 0, 1], normal)
            right /= np.linalg.norm(right)
            up = np.cross(normal, right)
            for x in offsets:
                center = mount['localPosMj'] + normal * lift + x * right
                base = len(points)
                for u, v in [(0, 1), (1, 1), (1, 0), (0, 0)]:
                    points.append(center + (u - .5) * width * right + (.5 - v) * height * up)
                    normals.append(normal)
                    uv.append([u, v])
                indices.extend(base + np.array([0, 1, 2, 0, 2, 3]))
        yield group, np.array(points), np.array(normals), np.array(indices), np.array(uv)


def li01_main_window():
    """Outline of the STEP diffuser face in mm, with +Y pointing at the auxiliary lights."""
    # One side in perimeter order. The long edge has a 15° bevel, the inner
    # shoulder a 45° step. Preserve all five blends instead of cutting corners.
    side = []
    for x, y, radius, start, end in [
        (117.465346, -11.756089, 1, -90, -15),
        (118.5, -.167301, 3, -15, 0),
        (121, 6.256089, .5, 0, 90),
        (80.121320, 9.256089, 2.5, -90, -135),
        (72.671573, 11.756089, 1, 45, 90),
    ]:
        angles = np.deg2rad(np.linspace(start, end, 1 + abs(end - start) // 5))
        side.extend(zip(x + radius * np.cos(angles), y + radius * np.sin(angles)))
    outline = np.array(side + [(-x, y) for x, y in reversed(side)])
    # The centre sees the entire outline, including both recessed shoulders.
    rim = np.arange(1, len(outline) + 1)
    faces = np.column_stack((np.zeros_like(rim), rim, np.roll(rim, -1)))
    xy = np.vstack(([0., 0.], outline))
    return xy, faces, np.zeros(len(xy)), np.zeros(len(xy))


def li01_edge_windows():
    """Two thin diffusers continuing over the raised outer lip of the LI01 shell."""
    # Cross sections (inner X, height, depth, normal angle). First the R0.5
    # blend on the flat face, then the measured trim of the R4, 60° crown.
    rows = []
    for angle in np.deg2rad(np.linspace(-90, -135, 10)):
        rows.append((82.828427 + .5 * math.cos(angle), 15.756089 + .5 * math.sin(angle), 0., 0.))
    crown_trim = (79.430721, 79.212841, 78.996597, 78.855927, 78.830591, 78.894183, 79.061870,
                  79.245799, 79.418853, 79.579654, 79.726930, 79.859716, 79.976983)
    for i, inner in enumerate(crown_trim):
        angle = math.radians(i * 5)
        rows.append((inner, 18.446688 + 4 * math.sin(angle), 4 * (math.cos(angle) - 1), angle))
    rows.append((80.718064, 22.377777, -2.808846, math.radians(60)))
    points, triangles = [], []
    for sign in (-1, 1):
        for i, (inner, y, depth, angle) in enumerate(rows):
            first = len(points)
            ends = (-128.5, -inner) if sign < 0 else (inner, 128.5)
            points.extend((x, y, depth, angle) for x in ends)
            if i:
                triangles.extend(((first - 2, first - 1, first + 1), (first - 2, first + 1, first)))
    xyz = np.array(points)
    return xyz[:, :2], np.array(triangles), xyz[:, 2], xyz[:, 3]


def rear_led_module(mount):
    """Fit the LI01 lenses over the original CAD housing, in link-local mm."""
    center = np.array(mount['localPosMm'], dtype=float)
    tilt = float(mount['tilt'])
    clearance = float(mount['clearanceM']) * 1000
    if (center.shape != (3,) or not np.isfinite(center).all() or not math.isfinite(tilt)
            or not math.isfinite(clearance) or clearance < 0):
        raise ValueError('Invalid mounts.rearLed position, tilt or clearance')
    length = math.hypot(1., tilt)
    normal = np.array([-1., 0., tilt]) / length
    up = np.array([tilt, 0., 1.]) / length
    right = np.array([0., -1., 0.])
    if mount.get('inverted', False):
        up, right = -up, -right
    # Keep the original shell and the 0.1 mm anti-coincidence allowance.
    anchor = center + normal * (clearance + .1)
    for group, window in [('health_bar', li01_main_window), ('aux_led', li01_edge_windows)]:
        xy, faces, depth, angle = window()
        points = anchor + xy[:, :1] * right + xy[:, 1:] * up + depth[:, None] * normal
        normals = np.cos(angle)[:, None] * normal + np.sin(angle)[:, None] * up
        uv = (xy - xy.min(axis=0)) / np.ptp(xy, axis=0)
        uv[:, 1] = 1 - uv[:, 1]
        yield group, points * .001, normals, faces.ravel(), uv


def gltf(vectors):
    return np.asarray(vectors)[..., [0, 2, 1]] * [1., 1., -1.]


class Model:
    def __init__(self):
        self.gltf = dict(asset=dict(version='2.0', generator='SimMaster CAD'), scene=0, scenes=[dict(nodes=[0])],
                         meshes=[], nodes=[], materials=[], bufferViews=[], accessors=[],
                         textures=[dict(source=0)],
                         extensionsUsed=['KHR_materials_emissive_strength', 'KHR_mesh_quantization'],
                         extensionsRequired=['KHR_mesh_quantization'])
        self.data = bytearray()
        self.slots = {}
        self.triangles = 0

    def accessor(self, array, component, kind, normalized=False):
        # glTF vertex attributes must be aligned to four bytes, including packed normal triples.
        dtype = {5122: '<i2', 5123: '<u2', 5125: '<u4', 5126: '<f4'}[component]
        data = np.ascontiguousarray(array, dtype=dtype)
        entry = dict(bufferView=len(self.gltf['bufferViews']), componentType=component, count=len(array), type=kind)
        if kind == 'VEC3' and component == 5126:
            entry.update(min=data.min(axis=0).tolist(), max=data.max(axis=0).tolist())
        if normalized:
            entry['normalized'] = True
        view = dict(buffer=0, byteOffset=len(self.data), target=34963 if kind == 'SCALAR' else 34962)
        if kind == 'VEC3' and component == 5122:
            view['byteStride'] = 8
            data = np.pad(data, ((0, 0), (0, 1)))
        view['byteLength'] = data.nbytes
        self.data.extend(data.tobytes())
        self.data.extend(bytes(-len(self.data) % 4))
        self.gltf['bufferViews'].append(view)
        self.gltf['accessors'].append(entry)
        return len(self.gltf['accessors']) - 1

    def primitive(self, link, group, points, normals, indices, uv=None):
        name = f'{link}.{group}'
        self.slots[name] = dict(partId=link, materialGroup=group)
        color, roughness, metallic = MATERIALS[group]
        pbr = dict(baseColorFactor=[*color, 1.], roughnessFactor=roughness, metallicFactor=metallic)
        material = dict(name=name, pbrMetallicRoughness=pbr)
        if group in ('armor_led', 'health_bar', 'aux_led'):
            material['emissiveFactor'] = [1, .04, .04]
            material['extensions'] = dict(KHR_materials_emissive_strength=dict(emissiveStrength=26))
        if group == 'sticker':
            pbr['baseColorTexture'] = dict(index=0)
        self.gltf['materials'].append(material)
        if uv is None:
            uv = np.zeros((len(points), 2))
        attrs = dict(POSITION=self.accessor(gltf(points), 5126, 'VEC3'),
                     NORMAL=self.accessor(np.rint(gltf(normals) * 32767), 5122, 'VEC3', True),
                     TEXCOORD_0=self.accessor(uv * 65535, 5123, 'VEC2', True))
        self.triangles += len(indices) // 3
        return dict(attributes=attrs, indices=self.accessor(indices, 5123 if len(points) < 65535 else 5125, 'SCALAR'),
                    material=len(self.gltf['materials']) - 1)

    def write(self, target, bindings, profile):
        profile_id = profile['profileId']
        glb = asset_path(target, profile['visualPath'])
        materials = asset_path(target, profile['materialsPath'])
        glb.parent.mkdir(parents=True, exist_ok=True)
        materials.parent.mkdir(parents=True, exist_ok=True)
        atlas = stickers(target.parents[1] / 'images/stickers')
        views = self.gltf['bufferViews']
        self.gltf['images'] = [dict(bufferView=len(views), mimeType='image/png')]
        views.append(dict(buffer=0, byteOffset=len(self.data), byteLength=len(atlas)))
        self.data.extend(atlas)
        self.data.extend(bytes(-len(self.data) % 4))
        self.gltf.update(buffers=[dict(byteLength=len(self.data))])
        text = json.dumps(self.gltf, separators=(',', ':')).encode()
        text += b' ' * (-len(text) % 4)
        with glb.open('wb') as stream:
            stream.write(struct.pack('<4sIII4s', b'glTF', 2, 28 + len(text) + len(self.data), len(text), b'JSON'))
            stream.write(text)
            stream.write(struct.pack('<I4s', len(self.data), b'BIN'))
            stream.write(self.data)
        manifest = dict(schemaVersion=2, profileId=profile_id, materials=self.slots, links=bindings)
        materials.write_text(json.dumps(manifest, indent=2) + '\n', encoding='utf-8', newline='\n')
        print(f"{profile_id}: {self.triangles:,} triangles, {len(self.gltf['nodes'])} links, {len(self.data):,} bytes")


def build_robot(source: Path, profile_id: str, output: Path | None = None):
    """Regenerate visual mesh, PBR slots and colliders from external authoring files."""
    if not 1 <= len(profile_id) <= 64 or not all(c.isascii() and (c.isalnum() or c in '_-') for c in profile_id):
        raise ValueError(f'Invalid profile ID: {profile_id!r}')
    target = asset_path((output or ROOT).resolve(), profile_id)
    template = asset_path(ROOT, profile_id)
    profile = json.loads((template / 'robot.json').read_bytes())
    if profile['profileId'] != profile_id or profile['schemaVersion'] != 4:
        raise ValueError(f'Expected robot.json v4 for {profile_id}')
    reference = asset_path(template, profile['physicsPath'])
    xml = asset_path(target, profile['physicsPath'])
    use_step = (source / 'step').is_dir()
    use_urdf = (source / 'urdf').is_dir()
    if use_step or use_urdf:
        if target != template:
            xml.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(reference, xml)
        if not use_step:
            visual = import_urdf(source, xml.parent, ET.parse(xml))
    else:
        import_mjcf(source, xml, reference, profile)
    if target != template:
        shutil.copyfile(template / 'robot.json', target / 'robot.json')
        ecu = template / 'ecu.json'
        if ecu.is_file():
            shutil.copyfile(ecu, target / 'ecu.json')
            for board in json.loads(ecu.read_bytes())['boards']:
                if path := board.get('firmwarePath'):
                    firmware = asset_path(target, path)
                    firmware.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copyfile(asset_path(template, path), firmware)
    physics = ET.parse(xml)
    mimic = {j.get('joint1'): (j.get('joint2'), float(j.get('polycoef').split()[1]))
             for j in physics.findall('equality/joint')}
    sync = profile['syncJoints']
    rest = profile['standingPose']['jointAnglesRad']
    model = Model()
    bindings = {}
    rear_led = profile['mounts'].get('rearLed')

    def build_link(body):
        name = body.get('name')
        joint = body.find('joint')
        if joint is not None:
            source_joint, ratio = mimic.get(joint.get('name'), (joint.get('name'), 1.0))
            if source_joint not in sync:
                return None  # passive collision rollers have no separate display mesh
            axis = gltf(np.fromstring(joint.get('axis'), sep=' '))
            bindings[name] = dict(joint=source_joint, axis=axis.tolist(), scale=ratio,
                                  slide=joint.get('type') == 'slide', rest=rest.get(source_joint, 0))
        pos = np.fromstring(body.get('pos', '0 0 0'), sep=' ')
        node = dict(name=name, translation=gltf(pos).tolist())
        node_index = len(model.gltf['nodes'])
        model.gltf['nodes'].append(node)
        sections = defaultdict(list)
        wheel = joint is not None and joint.get('name') in profile['kinematics'].get('wheelJoints', [])
        armor = any(m['parentLink'] == name for m in profile['mounts']['armor'])
        if use_step:
            meshes = list(read_step(source / 'step', name))
            if not meshes and not name.startswith('susp_'):
                raise ValueError(f'Missing STEP for {name}')
            collision = physics.find(f"asset/mesh[@name='{name}_col']")
            if collision is not None:
                from trimesh.convex import convex_hull
                path = asset_path(xml.parent, collision.get('file'))
                path.parent.mkdir(parents=True, exist_ok=True)
                convex_hull(np.vstack([points for _, points, _ in meshes])).export(path)
        elif use_urdf:
            meshes = list(read_dae(visual[name], armor=armor, wheel=wheel))
        else:
            indicator = rear_led and name == rear_led['mountLink']
            meshes = list(read_msh(source, name, armor=armor or indicator, wheel=wheel))
        # Split before simplifying: one SolidWorks material may contain a motor,
        # a plate with axial counterbores, and a bracket with transverse holes.
        millimetres = [(hint, points.astype(float) * 1000, faces) for hint, points, faces in meshes if faces.size]
        assigned = classify_link(millimetres, profile, name, authored=use_step, wheel=wheel)
        for (_, points, faces), groups in zip(millimetres, assigned, strict=True):
            vertices = (points * .001).astype('<f4')
            for group, indices in groups.items():
                sections[group].append(smooth_corners(vertices, faces[indices], group))
        primitives = []
        for group, chunks in sections.items():
            points, normals, indices = zip(*chunks)
            offsets = np.cumsum([0] + [len(p) for p in points[:-1]])
            combined = np.concatenate([i + base for i, base in zip(indices, offsets)])
            if combined.size:
                primitives.append(model.primitive(name, group, np.vstack(points), np.vstack(normals), combined))
        if name == 'base_link':
            for overlay in armor_overlays(profile['mounts']['armor'], profile.get('armorClearanceM', .00045)):
                primitives.append(model.primitive(name, *overlay))
        if rear_led is not None and name == rear_led['mountLink']:
            for part in rear_led_module(rear_led):
                primitives.append(model.primitive(name, *part))
        if primitives:
            node['mesh'] = len(model.gltf['meshes'])
            model.gltf['meshes'].append(dict(name=name, primitives=primitives))
        children = [build_link(child) for child in body.findall('body')]
        if any(child is not None for child in children):
            node['children'] = [child for child in children if child is not None]
        return node_index

    build_link(physics.find('worldbody/body'))
    if rear_led is not None and f"{rear_led['mountLink']}.health_bar" not in model.slots:
        raise ValueError(f"Unknown mounts.rearLed link: {rear_led['mountLink']}")
    used = {data['joint'] for data in bindings.values()}
    if used != set(sync) or len(sync) != len(used):
        raise ValueError(f'Joint mismatch: {set(sync) ^ used}')
    model.write(target, bindings, profile)
