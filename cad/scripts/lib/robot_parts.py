"""Infer machining directions per solid, independently of link orientation and source material."""
import numpy as np
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components

QUANTIZATION_MM = .025


def components(points, faces):
    """Join CAD seams across normal/UV splits. A shared vertex alone is not a part connection."""
    _, weld = np.unique(np.ascontiguousarray(points).view('V' + str(points.dtype.itemsize * 3)), return_inverse=True)
    f = weld.ravel()[faces]
    a, b = f.ravel(), np.roll(f, -1, axis=1).ravel()
    keys = np.minimum(a, b) * len(points) + np.maximum(a, b)
    order = keys.argsort(kind='stable')
    same = np.diff(keys[order]) == 0
    shared = same & (a[order[:-1]] != b[order[:-1]])

    def groups(joins):
        rows, cols = order[:-1][joins] // 3, order[1:][joins] // 3
        graph = coo_matrix((np.ones(len(rows), dtype=np.uint8), (rows, cols)), shape=(len(faces), len(faces)))
        return connected_components(graph, directed=False)[1]

    # Two closed solids can touch along an entire edge. First weld only unambiguous
    # pairs, then reconnect open fragments of a simplified or duplicated mesh.
    # A triangle collapsed to a line after quantization contributes two
    # incidences, but no extra solid. Keep it attached to the original surface.
    collapsed = (a == b).reshape(-1, 3).any(axis=1)
    edge_id = np.cumsum(np.r_[False, ~same])
    degree = np.bincount(edge_id, weights=~collapsed[order // 3])
    junction = same & (degree[edge_id[:-1]] > 2)
    ordinary = shared & ~junction
    labels = groups(ordinary)
    if junction.any():
        pending = ~(np.r_[ordinary, False] | np.r_[False, ordinary])
        incident = order[pending & (a[order] != b[order])]
        _, edge = np.unique(keys[incident], return_inverse=True)
        balance = coo_matrix((np.where(a[incident] < b[incident], 1, -1),
                              (labels[incident // 3], edge))).tocsr()
        balance.eliminate_zeros()
        # A double-sided face can cancel every edge but encloses no material.
        xyz = points[faces].astype(np.float64, copy=False)
        cross = np.cross(xyz[:, 1] - xyz[:, 0], xyz[:, 2] - xyz[:, 0])
        volume6 = np.bincount(labels, np.einsum('ij,ij->i', xyz[:, 0], cross))
        area2 = np.bincount(labels, np.linalg.norm(cross, axis=1))
        open_part = (np.bincount(labels) < 4) | (np.abs(volume6) <= QUANTIZATION_MM * area2)
        open_part[:balance.shape[0]] |= np.diff(balance.indptr) != 0
        original = groups(shared)
        preserve = np.zeros(original.max() + 1, dtype=bool)
        preserve[original[open_part[labels]]] = True
        _, labels = np.unique(np.where(preserve[original], original, len(faces) + labels), return_inverse=True)
    return np.split(np.argsort(labels, kind='stable'), np.cumsum(np.bincount(labels))[:-1])


def stock_axis(unit, area):
    """Estimate the opposing stock faces from area-weighted normal clusters.

    CAD tessellation density varies drastically on bores and fillets, so never count facets.
    Choose one principal setup before looking for side operations.
    """
    # The dominant faces of a drilled plate can be broken into narrow triangles.
    _, basis = np.linalg.eigh(unit.T @ (unit * area[:, None]))
    seeds = list(basis.T)
    for index in np.argsort(-area)[:24]:
        direction = unit[index]
        if np.max(np.abs(seeds @ direction)) < .997:
            seeds.append(direction)
    projected = unit @ np.stack(seeds).T
    positive = area @ (projected > .998)
    negative = area @ (projected < -.998)
    k = np.argmax(np.minimum(positive, negative))
    coverage = 2 * min(positive[k], negative[k]) / area.sum()
    signed = projected[:, k]
    normal = unit.T @ (area * np.sign(signed) * (np.abs(signed) > .998))
    return normal / max(np.linalg.norm(normal), 1e-15), float(coverage)


def _cross(a, b):
    return a[:, 0] * b[:, 1] - a[:, 1] * b[:, 0]


def _layered(tree, uv, heights, sign, samples, tolerance):
    """Return the sample indices where a ray enters and leaves solid material twice."""
    import shapely
    ray, hit = tree.query(shapely.points(samples), predicate='within')
    if len(ray) < 4:
        return []
    # Interpolate depth, rather than counting coplanar triangles as separate hits.
    origin = uv[hit, 0]
    a, b = uv[hit, 1] - origin, uv[hit, 2] - origin
    p = samples[ray] - origin
    inv = 1 / _cross(a, b)
    h = heights[hit]
    depth = h[:, 0] + inv * (_cross(p, b) * (h[:, 1] - h[:, 0]) + _cross(a, p) * (h[:, 2] - h[:, 0]))
    order = np.lexsort((depth, ray))
    ids, facing = ray[order], sign[hit[order]]
    separated = np.diff(depth[order]) > 2 * tolerance
    pair = (facing[:-1] < 0) & (facing[1:] > 0) & separated
    # Sloping triangles that span the wall of a simplified counterbore may
    # cross a ray multiple times. A real undercut has separated inner surfaces.
    bounds = h[order]
    internal = bounds[1:-2].max(axis=1) + tolerance < bounds[2:-1].min(axis=1)
    layered = (ids[:-3] == ids[3:]) & pair[:-2] & separated[1:-1] & pair[2:] & internal
    return np.unique(ids[:-3][layered])


def side_cut(triangles, axis, facing, tolerance):
    """An edge-drilled hole or trapped side slot creates two layers along the stock axis.

    Axial counterbores, countersinks and blind pockets create at most one. A rotated
    cross of neighbouring rays excludes folds produced by CAD mesh simplification.
    """
    import shapely
    u = np.cross(axis, np.eye(3)[np.argmin(abs(axis))])
    u /= np.linalg.norm(u)
    plane = np.stack((u, np.cross(axis, u)), axis=1)
    keep = np.abs(facing) > .035
    uv = triangles[keep] @ plane
    a, b = uv[:, 1] - uv[:, 0], uv[:, 2] - uv[:, 0]
    # Remove slivers narrower than the quantization step.
    usable = abs(_cross(a, b)) > tolerance * np.maximum.reduce([np.linalg.norm(v, axis=1) for v in (a, b, a-b)])
    if np.count_nonzero(usable) < 4:
        return False
    uv, z, sign = uv[usable], triangles[keep][usable] @ axis, facing[keep][usable]
    tree = shapely.STRtree(shapely.polygons(uv))
    probes = uv.mean(axis=1)
    # Probe both sides of narrow rail grooves and transverse roller seats.
    # Six quantization steps reject isolated slivers without spanning a slot.
    radius = min(6 * tolerance, .2 * np.ptp(z))
    for dx, dy in ((0, 0), (1, 0), (0, 1), (-1, 0), (0, -1), (.7, .7), (-.7, .7), (-.7, -.7), (.7, -.7)):
        selected = _layered(tree, uv, z, sign, probes + radius * np.array([dx, dy]), tolerance)
        if not len(selected):
            return False
        probes = probes[selected]
    return True


def side_opening(triangles, normals, facing, tolerance):
    """Look for interior contours on side faces, even on very short mounting ears.

    A connected planar patch has V - E + F = 1 minus the number of openings.
    Exclude round inner walls of holes bored through the primary faces by testing
    coplanarity of each patch, not just adjacent triangle normals.
    """
    side = np.abs(facing) < .8
    if side.sum() < 6:
        return False
    geometry = triangles[side]
    points, corners = np.unique(geometry.reshape(-1, 3), axis=0, return_inverse=True)
    faces = corners.reshape(-1, 3)
    first, last = faces.ravel(), np.roll(faces, -1, axis=1).ravel()
    edges = np.minimum(first, last) * len(points) + np.maximum(first, last)
    order = edges.argsort()
    adjacent = np.flatnonzero(np.diff(edges[order]) == 0)
    i, j = order[adjacent] // 3, order[adjacent + 1] // 3
    unit = normals[side]
    planar = np.einsum('ij,ij->i', unit[i], unit[j]) > .999
    if planar.sum() < 5:
        return False
    graph = coo_matrix((np.ones(planar.sum(), dtype=np.uint8), (i[planar], j[planar])),
                       shape=(len(faces), len(faces)))
    _, labels = connected_components(graph, directed=False)
    # A planar hole requires a cycle in the dual graph.
    cycles = np.bincount(labels[i[planar]], minlength=labels.max()+1) >= np.bincount(labels)
    for label in np.flatnonzero(cycles):
        keep = labels == label
        if keep.sum() < 6:
            continue
        vertices = np.unique(faces[keep])
        edge_count = len(np.unique(edges.reshape(-1, 3)[keep]))
        if len(vertices) - edge_count + keep.sum() > 0:
            continue
        centred = points[vertices] - points[vertices].mean(axis=0)
        _, axes = np.linalg.eigh(centred.T @ centred)
        if np.ptp(centred @ axes[:, 0]) < 2 * tolerance:
            return True
    return False


def circular_contour(xy):
    if len(xy) < 5:
        return False
    angles = np.sort(np.arctan2(xy[:, 1], xy[:, 0]))
    return np.max(np.diff(np.r_[angles, angles[0] + 2 * np.pi])) <= np.deg2rad(78)


def stepped_bore(xy, radius, height, tolerance):
    """A small circular plate may resemble a washer until the bore changes diameter."""
    low, high = radius.min(), radius.max()
    if low <= tolerance or not circular_contour(xy[radius < low + tolerance]):
        return False
    stepped = False
    for end in (height.min(), height.max()):
        cap = abs(height - end) < tolerance
        if not circular_contour(xy[cap & (radius > high - tolerance)]):
            return False
        mouth = radius[cap].min()
        if mouth > high - tolerance or not circular_contour(xy[cap & (radius < mouth + tolerance)]):
            return False
        if mouth > low + 2 * tolerance:
            stepped = True
    return stepped


def turned_hardware(triangles, axis, tolerance):
    """Detect small coaxial hardware, including hex heads and annular washers.

    Look around the candidate shaft, not at its world-aligned bounding box. A
    regular outer contour needs at least five azimuths. A thin disk additionally
    needs an inner bore or a step, so a small rectangular plate stays a plate.
    """
    points = np.unique(triangles.reshape(-1, 3), axis=0)
    centre = points.mean(axis=0)
    _, basis = np.linalg.eigh((points - centre).T @ (points - centre))
    for direction in (axis, *basis.T):
        u = np.cross(direction, np.eye(3)[np.argmin(abs(direction))])
        u /= np.linalg.norm(u)
        xy = points @ np.stack([u, np.cross(direction, u)], axis=1)
        xy -= (xy.max(axis=0) + xy.min(axis=0)) / 2
        radius = np.linalg.norm(xy, axis=1)
        outer = radius.max()
        if not .8 < outer < 15:
            continue
        # A coarse screw can retain just three vertices on the shank and four
        # on its head. Distinguish that axial step from an unbroken flat strip.
        height = points @ direction
        length = np.ptp(height)
        # Check thin disks for an axial recess. A long bored sleeve keeps
        # its turned-metal finish even if its bore has a shoulder.
        if length <= outer and stepped_bore(xy, radius, height, 3 * tolerance):
            return False
        if outer < 7 and length > 2.1 * outer and np.ptp(xy, axis=0).min() > 1.22 * outer:
            caps = [radius[abs(height - v) < .13 * length] for v in (height.min(), height.max())]
            shaft = length > 5 * outer and len(points) > 8
            if min(map(len, caps)) >= 3 and (shaft or abs(caps[0].max() - caps[1].max()) > .16 * outer):
                return True
        if not circular_contour(xy[radius > outer * .83]):
            continue
        if length > .5 * outer or np.count_nonzero((radius > .1 * outer) & (radius < .8 * outer)) >= 3:
            return True
    return False


def machining(triangles, tolerance=QUANTIZATION_MM):
    """Classify one connected, outward-wound solid in millimetres."""
    # Multiple CAD exports can occupy exactly the same space. Deduplicate
    # solely in the analysis copy; every original face is retained on export.
    canonical = np.sort(np.ascontiguousarray(triangles).view('V' + str(triangles.itemsize * 3)).reshape(-1, 3), axis=1)
    _, first = np.unique(canonical.view('V' + str(triangles.itemsize * 9)), return_index=True)
    triangles = triangles[first]
    cross = np.cross(triangles[:, 1] - triangles[:, 0], triangles[:, 2] - triangles[:, 0])
    lengths = np.linalg.norm(cross, axis=1)
    valid = lengths > 1.e-10
    if not valid.any():
        return 'cnc', 'degenerate'
    triangles, area = triangles[valid], lengths[valid]
    normals = cross[valid] / area[:, None]
    axis, coverage = stock_axis(normals, area)
    if coverage < .14:
        return 'cnc', 'no opposing stock faces'
    if np.sort(np.ptp(triangles.reshape(-1, 3), axis=0))[1] < 34 and turned_hardware(triangles, axis, tolerance):
        return 'cnc', 'turned hardware'
    facing = normals @ axis
    heights = triangles @ axis
    thickness = np.ptp(heights)
    if thickness < tolerance:
        return 'plate', 'sheet'
    # Require an opposing stock pair, not just parallel faces on an internal rib.
    # On thin quantized sheets a simplified corner can leave one vertex off
    # the stock plane. Accept an edge only on a nearly parallel triangle.
    thin = thickness < .12 * np.sqrt(np.dot(area, np.abs(facing)) / 4)
    end = max(2 * tolerance, thickness * (.10 if thin else .07))
    for limit in (heights.min(), heights.max()):
        close = np.count_nonzero(abs(heights - limit) < end, axis=1)
        cap = (close == 3) | (thin & (close == 2) & (np.abs(facing) > .99))
        if area[cap].sum() < .012 * area.sum():
            return 'cnc', 'stepped profile'
    if side_opening(triangles, normals, facing, tolerance):
        return 'cnc', 'side opening'
    if side_cut(triangles, axis, facing, tolerance):
        return 'cnc', 'side bore or undercut'
    return 'plate', 'two-face stock'


def module_envelopes(mounts, link):
    """Oriented bounds in mm, ordered by depth, right, up in each mounting frame."""
    from .robot_hardware import armor_frames, rear_led_frame

    for origin, axes in armor_frames(mounts, link):
        # The deeper bosses of an intact casing are recognised by in_armor_module.
        # Stop short of separate support plates at -19.5 mm on fused CAD links.
        yield origin, axes, [-19.4, -71, -68], [2.8, 71, 68]
    rear = mounts.get('rearLed')
    if rear and rear['mountLink'] == link:
        origin, axes = rear_led_frame(rear)
        yield origin, axes, [-30.2, -143, -25], [1.4, 143, 31.5]


def strip_at_mounts(meshes, groups, mounts, link):
    # Test all three corners. Crossing triangles remain part of the original
    # bracket or frame, even when its tip enters the module's bounding box.
    boxes = list(module_envelopes(mounts, link))
    if not boxes:
        return
    for (_, points, faces), sections in zip(meshes, groups, strict=True):
        remove = np.zeros(len(faces), dtype=bool)
        for origin, axes, lo, hi in boxes:
            local = (points - origin) @ axes
            inside = np.all((lo <= local) & (local <= hi), axis=1)
            remove |= np.all(inside[faces], axis=1)
        for key in list(sections):
            indices = sections[key]
            remaining = indices[~remove[indices]]
            if remaining.size:
                sections[key] = remaining
            else:
                del sections[key]


def classify_link(meshes, profile, link, *, authored=False, wheel=False, report=None, omit_modules=False):
    """Return material -> triangle indices for each input primitive, all in link-local mm."""
    from collections import defaultdict
    from .robot_hardware import Part, WINDOWS, identify

    omit_modules = omit_modules and profile.get('stripOriginalAtMounts', True)
    result = [defaultdict(list) for _ in meshes]
    parts = []
    for index, (hint, points, faces) in enumerate(meshes):
        if hint in WINDOWS:
            result[index][hint].append(np.arange(len(faces)))
            continue
        for ids in components(points, faces):
            vertices = points[np.unique(faces[ids])]
            lo, hi = vertices.min(axis=0), vertices.max(axis=0)
            parts.append(Part(index, ids, (lo + hi) / 2, hi - lo))
    identify(parts, meshes, profile['mounts'], link, authored, wheel)
    for part in parts:
        # Runtime installs the shared armor mesh. Regrouping an existing package
        # remains lossless, whereas fresh imports omit the author's module.
        if omit_modules and part.reason == 'armor module':
            continue
        hint, points, faces = meshes[part.primitive]
        if not part.group:
            part.group, part.reason = machining(points[faces[part.faces]])
        result[part.primitive][part.group].append(part.faces)
        if report is not None:
            report.append(dict(link=link, section=part.primitive, source=hint, group=part.group, reason=part.reason,
                               center=part.center.round(3).tolist(), size=part.size.round(3).tolist(),
                               triangles=len(part.faces), first=int(part.faces[0])))
    selected = [{group: np.sort(np.concatenate(ids)) for group, ids in groups.items()} for groups in result]
    if omit_modules:
        strip_at_mounts(meshes, selected, profile['mounts'], link)
    return selected
