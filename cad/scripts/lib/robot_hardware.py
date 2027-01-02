"""Identify purchased hardware before inferring the machining setup of structural parts.

The catalogue records measured envelopes in millimetres, not mesh, material or triangle
indices. Separate covers can be authored in a different material primitive from the
main assembly. Normalised dimensions allow axis swaps / mirrored installations.
"""
from dataclasses import dataclass
import numpy as np

STRUCTURAL = {
    'plate': ((.032, .036, .043), .38, .15),
    'cnc': ((.056, .065, .078), .48, .79),
}
ANODIZED = ((.036, .042, .050), .34, .78)
FINISHES = {
    'armor_body': ANODIZED, 'motor': ANODIZED, 'led_housing': ANODIZED, 'sensor_body': ANODIZED,
    'rubber': ((.015, .017, .021), .90, 0.),
    'friction_rubber': ((.80, .80, .80), .90, 0.),
}
WINDOWS = {'health_bar', 'aux_led'}

# Main envelopes include the casing only. Do not grow them over adjacent drive
# sprockets, pulleys, bearings, mounting brackets or LED diffusers.
ENVELOPES = {
    'cnc': {
        'controller': [(49.4, 26, 11.5), (60.4, 41.5, 16.3)],
    },
    'motor': {
        'joint drive': [(98, 98, 50.5), (98, 98, 60.3)],
        'wheel drive': [(42, 42, 38.4)],
        'diagonal drive': [(66, 66, 79), (43, 44, 58)],
        'hollow gimbal motor': [(66.7, 66.7, 37.8), (66.7, 66.7, 10.9), (66.7, 66.7, 23.5)],
        'feeder drive': [(47, 46, 44), (43.6, 41, 6.8)],
        'auxiliary drive': [(57, 57, 45)],
        'gimbal motor': [(69, 69, 46)],
    },
    'sensor_body': {
        'camera': [(82, 39, 39), (30, 58, 29), (39, 47, 39), (33, 28, 35)],
        'lidar': [(92, 63, 43), (52, 51, 35), (65, 63, 21), (65, 67, 46)],
        'sensor drum': [(76, 24, 75), (72, 41, 71)],
    },
    'armor_body': {
        'speed gate': [(43.4, 42.4, 109.8), (43.4, 15.2, 106.8), (45, 111, 37), (45, 108, 16)],
        'RFID reader': [(121.5, 105.5, 15.3), (121.7, 105.7, 5)],
        'video transmitter': [(48, 79, 34)],
        'power module': [(48, 70, 22.5)],
        'UWB module': [(45, 45, 30), (46, 46, 7), (46, 43, 13)],
        'equipment bay': [(118.5, 40.2, 87), (30.4, 44.3, 103.4), (37, 68, 112), (38, 55, 103)],
    },
}
SIZES = [(group, label, np.sort(dims)) for group, catalog in ENVELOPES.items()
         for label, sizes in catalog.items() for dims in sizes]


@dataclass
class Part:
    primitive: int
    faces: np.ndarray
    center: np.ndarray
    size: np.ndarray
    group: str = ''
    reason: str = ''

    def near(self, other, distance):
        return np.linalg.norm(self.center - other.center) < distance

    def inside(self, other, allowance=1.):
        return np.all(abs(self.center - other.center) + self.size * .5 <= other.size * .5 + allowance)


def tread(vertices, part, hint):
    """The outer tyre is an open annulus. Its rim and the pins inside rollers are metal."""
    axis = np.argmin(part.size)
    width, minor, diameter = np.sort(part.size)
    if 100 < diameter < 160 and minor >= .99 * diameter and .1 < width/diameter < .35:
        points = np.delete(vertices - part.center, axis, axis=1)
        radius = np.linalg.norm(points, axis=1)
        if radius.min() > .43 * diameter and radius.max() <= .51 * diameter:
            return 'rubber', 'outer tread'
    if hint == 'rubber' or diameter < 30:
        # CAD colour boundaries can collect the narrow metal axles with the rollers.
        xyz = vertices - part.center
        _, axes = np.linalg.eigh(xyz.T @ xyz)
        span = np.sort(np.ptp(xyz @ axes, axis=0))
        if span[1] < 4.5 and span[2] > 1.5 * span[1]:
            return 'cnc', 'axle'
        if hint == 'rubber':
            return 'rubber', 'roller'
    return '', ''


def auxiliary_cap(size):
    # Connector protrusions on a flange add up to 5 mm to one lateral dimension.
    return 10 < size[0] < 12.5 and 34 < size[1] < 36 and 34 < size[2] < 40


def cable_fits(points, body, plug):
    """A 3.5 mm circular lead runs from an outlet in the body to a matching plug mouth."""
    axis = np.argmax(body.size)
    sign = np.sign(plug.center[axis] - body.center[axis])
    height = points[:, axis] * sign
    outlet = sign * body.center[axis] + body.size[axis] * .5
    mouth = sign * plug.center[axis] - plug.size[axis] * .5
    if abs(height.min() - outlet) > 3.5 or abs(height.max() - mouth) > 1.5:
        return False
    plane = np.arange(3) != axis
    for limit, parent in [(height.min(), body), (height.max(), plug)]:
        end = points[abs(height - limit) < .15][:, plane]
        center = (end.min(axis=0) + end.max(axis=0)) * .5
        radius = np.linalg.norm(end - center, axis=1)
        if (radius > .1).sum() < 8 or np.max(abs(radius[radius > .1] - 1.75)) > .15:
            return False
        distance = abs(center - parent.center[plane])
        if parent is plug:
            if np.linalg.norm(distance) > 1.5:
                return False
        elif np.any(distance > body.size[plane] * .5):
            return False
    return True


def transmitter_parts(parts, housings, meshes):
    """Identify the transmitter's two plugs before considering any connecting leads."""
    for body in [p for p in housings if p.reason == 'video transmitter']:
        plugs = []
        axis = np.argmax(body.size)
        for part in parts:
            if part.group:
                continue
            size = np.sort(part.size)
            if (part.near(body, 44) and (np.max(abs(size - [5, 60, 79])) < 1.4
                                         or np.max(abs(size - [1, 25, 34])) < 1.4)):
                part.group, part.reason = 'armor_body', 'video transmitter'
                housings.append(part)
            if np.max(abs(size - [10, 11, 24])) < 1.4 and np.argmax(part.size) == axis:
                delta = abs(part.center - body.center)
                if 70 < delta[axis] < 250 and np.linalg.norm(np.delete(delta, axis)) < 35:
                    plugs.append(part)
        if len(plugs) == 2 and 8 < np.linalg.norm(plugs[0].center - plugs[1].center) < 13:
            for plug in plugs:
                plug.group, plug.reason = 'armor_body', 'transmitter cable plug'
                housings.append(plug)
            leads = [[], []]
            for part in parts:
                if part.group or part.size[axis] < 15 or np.sort(part.size)[1] > 10:
                    continue
                _, points, faces = meshes[part.primitive]
                vertices = points[np.unique(faces[part.faces])]
                for plug, matches in zip(plugs, leads):
                    if cable_fits(vertices, body, plug):
                        matches.append(part)
            if all(len(pair) == 1 for pair in leads):
                for pair in leads:
                    pair[0].group, pair[0].reason = 'armor_body', 'transmitter cable'


def armor_frames(mounts, link):
    """Map link coordinates (mm) into the impact face's depth, lateral and vertical axes."""
    for mount in mounts.get('armor', []):
        if mount['parentLink'] != link:
            continue
        normal = np.array(mount['outwardNormalMj'], dtype=float)
        normal /= np.linalg.norm(normal)
        lateral = np.cross([0, 0, 1], normal)
        length = np.linalg.norm(lateral)
        lateral = lateral / length if length > 1e-8 else np.array([1., 0., 0.])
        yield np.asarray(mount['localPosMj']) * 1000, np.column_stack(
            (normal, lateral, np.cross(normal, lateral)))


def rear_led_frame(mount):
    """Return the LI01 centre (mm) and its normal, right and up axes in the parent link."""
    from scipy.spatial.transform import Rotation

    if 'localPose' in mount:
        pose = mount['localPose']
        center = np.asarray(pose['xyz'], dtype=float) * 1000
        angles = np.deg2rad(pose.get('rpyDeg', [0, 0, 0]))
    else:
        center = np.asarray(mount['localPosMm'], dtype=float)
        angles = np.array([0., -np.arctan(float(mount.get('tilt', 0))), np.pi])
    clearance = float(mount.get('clearanceM', 0)) * 1000
    if (center.shape != (3,) or angles.shape != (3,) or not np.isfinite(center).all() or
            not np.isfinite(angles).all() or not np.isfinite(clearance) or clearance < 0):
        raise ValueError('Invalid mounts.rearLed pose or clearance')
    if mount.get('inverted', False):
        angles[0] += np.pi
    axes = Rotation.from_euler('xyz', angles).as_matrix()
    return center + axes[:, 0] * clearance, axes


def in_armor_module(part, points, faces, frames):
    # Recognise complete solids in the original module envelope. Keep external
    # supports and backing plates even if a fastening tip enters this volume.
    for origin, axes in frames:
        if np.any(np.abs((part.center - origin) @ axes + [9.5, 0, 0]) > [13, 72, 69]):
            continue
        local = (points[np.unique(faces[part.faces])] - origin) @ axes
        if np.all(abs(local + [9.5, 0, 0]) <= [10, 71, 68]):
            return True
        # A complete V1.1.0 housing includes the 2.5 mm lip and the 22.1 mm
        # rear bosses. Only expand the depth gate for a full-size casing.
        if (np.ptp(local[:, 1:], axis=0) > [135, 120]).all() and np.all(
            abs(local + [9.8, 0, 0]) <= [12.5, 71, 68]
        ):
            return True
    return False


def identify(parts, meshes, mounts, link, authored, wheel):
    """Recognise hardware in a whole rigid link, including across original material seams."""
    frames = list(armor_frames(mounts, link))
    rear = mounts.get('rearLed')
    rear_center = rear_led_frame(rear)[0] if rear and rear['mountLink'] == link else None
    launch = mounts.get('muzzle', {}).get('mountLink') == link
    rings, drives, housings = [], [], []
    for part in parts:
        hint, points, faces = meshes[part.primitive]
        if in_armor_module(part, points, faces, frames):
            part.group, part.reason = 'armor_body', 'armor module'
            continue
        if authored and hint in FINISHES:
            part.group, part.reason = hint, 'authored hardware'
            continue
        size = np.sort(part.size)
        if rear_center is not None:
            relative = np.abs(part.center - rear_center) + part.size * .5
            if np.all(relative < [34, 146, 39]):
                part.group, part.reason = 'led_housing', 'rear indicator'
                continue
        if launch and np.max(abs(size[1:] - 60)) < 1 and 12 < size[0] < 23:
            rings.append(part)
        if launch and (np.max(abs(size - [42, 42, 43])) < 1.5 or np.max(abs(size - [43, 44, 47])) < 1.5):
            drives.append(part)
        for group, label, nominal in SIZES:
            if np.max(abs(size - nominal)) < 1.4:
                if label == 'auxiliary drive' and not any(
                    part.near(cap, 25) and auxiliary_cap(np.sort(cap.size)) for cap in parts
                ):
                    continue
                if label == 'lidar' and not any(
                    lidar['mountLink'] == link and
                    np.linalg.norm(part.center - np.array(lidar['localPose']['xyz']) * 1000) < 56
                    for lidar in mounts.get('lidars', [])
                ):
                    continue
                part.group, part.reason = group, label
                housings.append(part)
                break
        if not part.group and (hint == 'rubber' or wheel):
            vertices = points[np.unique(faces[part.faces])]
            part.group, part.reason = tread(vertices, part, hint)

    transmitter_parts(parts, housings, meshes)

    # A diameter match alone would classify drive gears as white rubber. Require a
    # pair across the projectile path and an independently modelled motor in each hub.
    for ring in rings:
        if not any(68 < np.linalg.norm(ring.center - other.center) < 81 for other in rings):
            continue
        for motor in drives:
            if motor.near(ring, 14):
                ring.group, ring.reason = 'friction_rubber', 'launcher tyre'
                motor.group, motor.reason = 'motor', 'launcher motor'
                housings.append(motor)

    for part in parts:
        if part.group:
            continue
        size = np.sort(part.size)
        for parent in housings:
            if parent.reason == 'sensor drum' and part.near(parent, 22) and (
                np.max(abs(size - [11, 70, 70])) < 1.4 or np.max(abs(size - [4, 66, 66])) < 1.4
            ):
                part.group, part.reason = 'sensor_body', 'sensor cover'
                break
            if parent.reason == 'lidar' and part.near(parent, 43) and max(size) < 26:
                part.group, part.reason = 'sensor_body', 'lidar fittings'
                break
            if parent.reason == 'lidar' and part.near(parent, 60) and np.max(abs(size - [15, 15, 48])) < 1.4:
                part.group, part.reason = 'sensor_body', 'lidar connector'
                break
            if parent.reason == 'transmitter cable plug' and part.near(parent, 14) and max(size) < 21:
                part.group, part.reason = 'armor_body', 'transmitter cable terminal'
                break
            if parent.reason == 'feeder drive' and part.near(parent, 23) and size[1] < 6 and 8 < size[2] < 16:
                part.group, part.reason = 'motor', 'feeder cap fastener'
                break
            allowance = 5. if parent.reason == 'video transmitter' else 1.
            limit = 16 if parent.reason == 'controller' else max(parent.size) * .9
            if max(size) < limit and part.inside(parent, allowance):
                part.group, part.reason = parent.group, parent.reason + ' insert'
                break
            if parent.reason == 'auxiliary drive' and part.near(parent, 25) and auxiliary_cap(size):
                part.group, part.reason = 'motor', 'auxiliary drive cap'
                break
            if parent.reason == 'joint drive' and part.near(parent, 39) and np.max(abs(size - [11, 71, 71])) < 1.4:
                part.group, part.reason = 'motor', 'joint motor cover'
                break
            if parent.reason == 'UWB module' and part.near(parent, 45) and np.max(abs(size - [6, 6, 41])) < .7:
                part.group, part.reason = 'armor_body', 'UWB antenna'
                break
        hint = meshes[part.primitive][0]
        if not part.group and hint in ('armor_body', 'led_housing', 'sensor_body', 'friction_rubber'):
            part.group, part.reason = hint, 'hardware casing' if hint != 'friction_rubber' else 'launcher tyre'
