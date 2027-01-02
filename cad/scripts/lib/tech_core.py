"""RMUC 2027 V1.1.0 KJHX_ASM. Ranks are local to each STEP representation."""

from collections import defaultdict

import numpy as np

from .occt_gltf import Geometry, SHARED_TEXTURES
from .props import CORE_CLEARANCE, NODES, PROP_REPS, _build_body_topology, axis_for

SOLID = 1920905
SHELL = 1920910

# The shell representation also contains entire motor cases. Each part is
# attached to the link that carries it, including its plugs and fasteners.
# Components not listed below belong to the spinning dial (12 / 15).
_LINKS = {
    SOLID: {
        0: range(12),
        29: (28,),
        10: (*range(12, 18), 24, 27),
        11: (18, 26),
        18: (19, 20, 25),
        31: (22, 23),
        33: (*range(68, 78), 99, 105, 106),
        35: (*range(87, 99), 109, 110, 111),
        16: (*range(78, 87), 107, 108),
    },
    SHELL: {
        0: (0,),
        29: (1,),
        10: (2, 3),
        18: (4, 5),
        31: range(6, 10),
        33: (*range(190, 223), *range(291, 296)),
        35: range(247, 264),
        16: range(223, 247),
    },
}


def joint_for(reference, rank, team):
    for group, ranks in _LINKS[reference].items():
        if rank in ranks:
            if group == 0:
                return 0
            return group + (3 if group in (10, 11) else 1) * team
    return 12 + 3 * team


# Drive axis, representation, body and measured shaft radius (mm).
_SHAFTS = (
    ("turn", SHELL, 1, 76),
    ("shoulder", SHELL, 3, 73.5),
    ("elbow", SHELL, 2, 59),
    ("wrist", SOLID, 18, 46),
    ("yaw", SHELL, 6, 37.5),
    ("spin", SOLID, 21, 37.5),
    ("pitch", SOLID, 77, 6),
)


def _axes(bodies, matrix, team, axes):
    side = 1 - 2 * team
    for joint, ref, rank, radius in _SHAFTS:
        if joint in ("turn", "yaw"):
            positive = np.array([0., 1., 0.])
        else:
            positive = np.array([side, 0., side if joint == "spin" else -side])
        axis, _ = axis_for(bodies[ref][rank], radius, matrix, positive)
        if joint == "pitch":
            axis[:3] = (axis[:3] + side * CORE_CLEARANCE).tolist()
        # Rigid transform to Red bottom-left glTF Y-up: (-x + 14, y, -z - 7.5), dir (-dx, dy, -dz).
        axes[joint + str(team)] = [
            -axis[0] + 14.0, axis[1], -axis[2] - 7.5,
            -axis[3], axis[4], -axis[5],
        ]
    axes["roll" + str(team)] = axes["spin" + str(team)]


# Segments 6 and 30 each wrap a corner and have two faces. The zero-degree
# target (logical tick 18) lights its two neighbours on the split apex.
_TICKS = {
    36: {10: 30, 11: 30, 38: 35, 43: 34, 48: 33, 53: 32, 58: 31, 63: 36},
    37: {40: 20, 45: 21, 50: 22, 55: 23, 60: 24, 65: 25, 70: 26, 75: 27, 80: 28, 85: 29, 90: 19},
    38: {30: 6, 31: 6, 36: 0, 41: 1, 46: 2, 51: 3, 56: 4, 61: 5},
    39: {36: 17, 41: 16, 46: 15, 48: 14, 55: 13, 60: 12, 65: 11, 70: 10, 75: 9, 80: 8, 85: 7},
}


def _light(ref, rank, face, material):
    if ref == SOLID:
        if rank in _TICKS and material == 1:
            return 7, _TICKS[rank][face]
        if rank in (40, 104) and material == 3:
            return 8, 0
        # White MARK windows and the three exposed longitudinal pin diffusers.
        if (rank == 86 and material == 1) or (rank, face) in ((81, 9), (107, 5), (108, 5)):
            return 9, 0
    return 0, 0


def _triangles(ref, rank, face):
    # OCCT 8 can emit one vertex at the assembly origin on two sub-40 mm
    # motor-cap slivers. Exclude only the invalid triangle, before collision
    # hulls and quantization see the otherwise metre-long spike.
    if (ref, rank) in ((SOLID, 20), (SHELL, 7)):
        delta = face.points - np.median(face.points, axis=0)
        valid = np.linalg.norm(delta, axis=1) < .05
        return face.indices[valid[face.indices].all(axis=1)]
    return face.indices


def export_core(scene, glb_path, digest, axes):
    bodies = _build_body_topology(scene.shapes, dict(PROP_REPS["core"]))
    if (len(bodies[SOLID]), len(bodies[SHELL])) != (113, 296):
        raise ValueError("Unexpected KJHX_ASM topology")
    geometry = Geometry(tex_prefix="../" + SHARED_TEXTURES)
    housing = geometry.material("Tech core housing", "metal", (.009, .011, .017), .71, .14)
    lights = {role: geometry.material(f"Tech core LED {role}", "robot", (.65, .68, .72), .38) for role in (7, 8, 9)}
    batches = defaultdict(list)
    for index, ref in NODES["core"]:
        node = scene.nodes[index]
        matrix = node.world
        team = int(matrix[0, 3] < 0)
        if ref == SOLID:
            _axes(bodies, matrix, team, axes)
        cursor = 0
        for rank, body in enumerate(bodies[ref]):
            group = joint_for(ref, rank, team)
            for ordinal in range(body["faceCount"]):
                face = node.faces[cursor]
                cursor += 1
                role, slot = _light(ref, rank, ordinal, face.material)
                key = (*lights.get(role, housing), f"joint_{group}", role, team, slot, group)
                indices = _triangles(ref, rank, face)
                batches[key].append((face.points, face.normals, indices))
        if cursor != len(node.faces):
            raise ValueError(f"Unmapped KJHX_ASM faces in node {index}")
        for key, chunk in batches.items():
            points, normals, indices = zip(*chunk)
            offset = np.cumsum([0] + [len(p) for p in points[:-1]])
            triangles = np.concatenate([f + start for f, start in zip(indices, offset, strict=True)])
            geometry.triangle_counts["official STEP"]["input"] += len(triangles)
            world = np.concatenate(points) @ matrix[:3, :3].T + matrix[:3, 3]
            if key[11] in (16, 17, 35, 36):
                world += CORE_CLEARANCE * (1 - 2 * team)
            geometry.triangles(world, np.concatenate(normals) @ matrix[:3, :3].T, triangles, key, category="official STEP")
        batches.clear()

    groups = sorted({key[11] for key in geometry.parts})
    geometry.nodes = [dict(name="core_root", children=[1])] + [
        dict(name=f"joint_{group}", mesh=index) for index, group in enumerate(groups)
    ]
    for team in (0, 1):
        ticks = {key[10] for key in geometry.parts if key[8] == 7 and key[9] == team}
        roles = {key[8] for key in geometry.parts if key[9] == team}
        if ticks != set(range(37)) - {18} or roles != {0, 7, 8, 9}:
            raise ValueError(f"Incomplete KJHX_ASM lamps for team {team}")
        arm = 10 + 3 * team
        parent = 0
        for group in (29+team, arm, arm+1, 18+team, 31+team, arm+2, 33+team, 35+team, 16+team):
            child = groups.index(group) + 1
            geometry.nodes[parent].setdefault("children", []).append(child)
            parent = child
    geometry.transform_to_red_bottom_left(28.0, 15.0)
    geometry.save(glb_path, digest)
    return dict(sizeMb=round(glb_path.stat().st_size / 1048576, 2),
                tris=geometry.triangle_counts["official STEP"]["output"])
