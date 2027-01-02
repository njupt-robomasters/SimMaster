"""Run from the repository root with python -m unittest discover -s cad/scripts/tests."""
from io import BytesIO
from pathlib import Path
import struct
from tempfile import TemporaryDirectory
import unittest

import numpy as np
from scipy.spatial.transform import Rotation

from cad.scripts.lib.robot_cables import cylinder
from cad.scripts.lib.robot_parts import classify_link, components, machining
from cad.scripts.lib.robots import read_dae, read_msh


def box(size):
    corners = np.array([[-1, -1, -1], [1, -1, -1], [1, 1, -1], [-1, 1, -1],
                        [-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]]) * (.5 * np.array(size))
    quads = np.array([[3, 2, 1, 0], [4, 5, 6, 7], [0, 1, 5, 4],
                      [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7]])
    return corners[quads[:, [0, 1, 2, 0, 2, 3]].reshape(-1, 3)]


def revolution(profile, count=48):
    # Outward-wound triangles around the z-axis. Split the vertices at every seam.
    angle = np.arange(count) * (2 * np.pi / count)
    vertices = np.array([np.column_stack([r*np.cos(angle), r*np.sin(angle), np.full(count, z)]) for r, z in profile])
    return skin(vertices)


def skin(vertices):
    next_angle = np.roll(vertices, -1, axis=1)
    opposite = np.roll(next_angle, -1, axis=0)
    next_layer = np.roll(vertices, -1, axis=0)
    faces = [np.stack([vertices, next_angle, opposite], axis=2),
             np.stack([vertices, opposite, next_layer], axis=2)]
    return np.concatenate(faces).reshape(-1, 3, 3)


def side_bore():
    # A rectangular blank with a 4-mm through hole across the narrow edge.
    corner = np.arctan2(5, 40)
    theta = np.sort(np.r_[np.arange(40)*np.pi/20, corner, np.pi-corner, np.pi+corner, 2*np.pi-corner])
    directions = np.column_stack([np.cos(theta), np.sin(theta)])
    outside = directions / np.max(abs(directions)/[40, 5], axis=1)[:, None]
    inside = directions * 2
    vertices = [np.column_stack([np.full(len(theta), x), yz]) for x, yz in
                [(-45, inside), (-45, outside), (45, outside), (45, inside)]]
    return skin(np.array(vertices))


def mesh(hint, *parts):
    points = np.concatenate(parts).reshape(-1, 3)
    return hint, points, np.arange(len(points)).reshape(-1, 3)


PLATE = revolution([(4, -5), (40, -5), (40, 5), (7, 5), (7, 2), (4, 2)])
CNC = side_bore()


class MachiningTest(unittest.TestCase):
    def test_counterbore_and_countersink_are_axial_even_after_rotation(self):
        sink = revolution([(4, -5), (40, -5), (40, 5), (7, 5), (4, 2)])
        both = revolution([(8, -5), (40, -5), (40, 5), (7, 5), (7, 2), (4, 2), (4, -2), (8, -2)])
        rotation = Rotation.from_euler('xyz', [37, 53, 14], degrees=True).as_matrix()
        for shape in (PLATE, sink, both):
            for scale in (1., .25):
                self.assertEqual('plate', machining((shape * scale) @ rotation)[0])

    def test_transverse_hole_is_cnc_even_on_a_thin_sheet(self):
        rotate = Rotation.from_rotvec([.3, -.75, 1.1]).as_matrix()
        for shape in (CNC, CNC @ rotate, CNC[:, [1, 2, 0]], np.vstack([CNC, CNC])):
            self.assertEqual('cnc', machining(shape)[0])

    def test_one_source_material_can_contain_both_parts(self):
        source = mesh('motor', PLATE, CNC + [100, 0, 0])
        groups, = classify_link([source], {'mounts': {}}, 'anonymous')
        np.testing.assert_array_equal(groups['plate'], np.arange(len(PLATE)))
        np.testing.assert_array_equal(groups['cnc'], np.arange(len(PLATE), len(PLATE)+len(CNC)))

    def test_shared_vertex_is_not_a_welded_edge(self):
        cube = box([10, 10, 10])
        _, points, faces = mesh('cnc', cube, cube + [10, 10, 10])
        self.assertEqual(2, len(components(points, faces)))

    def test_closed_solids_sharing_only_an_edge_keep_separate_finishes(self):
        cube = box([10, 10, 10])
        _, points, faces = mesh('plate', cube, cube + [10, 10, 0])
        self.assertEqual([12, 12], sorted(map(len, components(points, faces))))

    def test_collapsed_triangle_does_not_join_the_neighboring_solid(self):
        cube = box([10, 10, 10])
        collapsed = cube[:1, [0, 1, 1]]
        _, points, faces = mesh('plate', cube, cube + [10, 10, 0], collapsed)
        groups = components(points, faces)
        self.assertEqual([12, 13], sorted(map(len, groups)))
        np.testing.assert_array_equal(np.sort(np.concatenate(groups)), np.arange(25))

    def test_shared_seam_with_a_flat_duplicate_does_not_create_a_new_solid(self):
        cube = box([12, 9, 2])
        _, points, faces = mesh('plate', cube, cube[:1], cube[:1, ::-1])
        self.assertEqual([14], list(map(len, components(points, faces))))

    def test_narrow_external_groove_is_not_an_axial_counterbore(self):
        shaft = revolution([(8, -18), (19, -18), (19, -5), (18.1, -5),
                            (18.1, -3), (19, -3), (19, 18), (8, 18)], count=64)
        rotate = Rotation.from_rotvec([.35, -.65, 1.1]).as_matrix()
        for shape in (shaft, shaft @ rotate, shaft[:, ::-1] * [1, -1, 1]):
            self.assertEqual('cnc', machining(shape)[0])

    def test_sheet_with_one_outlying_corner_still_has_two_stock_faces(self):
        sheet = revolution([(4, -.75), (40, -.75), (40, .75), (4, .75)])
        sheet[(sheet == [40, 0, .75]).all(axis=2)] = [40, 0, .89]
        self.assertEqual('plate', machining(sheet)[0])

    def test_side_slot_and_small_hardware(self):
        slot = revolution([(3, -6), (40, -6), (40, -3), (35, -3), (35, 3), (40, 3), (40, 6), (3, 6)])
        self.assertEqual('cnc', machining(slot)[0])
        washer = revolution([(2, -1), (5, -1), (5, 1), (2, 1)])
        nut = revolution([(2, -3), (5, -3), (5, 3), (2, 3)], count=6)
        sleeve = revolution([(1.7, 0), (4, 0), (4, 5), (2.9, 5), (2.9, 2), (1.7, 2)])
        for part in (washer, nut, sleeve):
            self.assertEqual(('cnc', 'turned hardware'), machining(part))
        self.assertEqual('plate', machining(box([12, 12, 2]))[0])
        self.assertEqual('plate', machining(box([6, 7, 80]))[0])

    def test_armor_inserts_follow_the_mount_but_the_backing_plate_does_not(self):
        # Normal along Y, tilted up 15 degrees. The housing extends behind the front face.
        rot = Rotation.from_euler('x', 15, degrees=True).as_matrix()
        front = np.array([0., 275., 4.])
        mount = dict(parentLink='base', localPosMj=front / 1000, outwardNormalMj=rot[:, 1])
        profile = {'mounts': {'armor': [mount]}}
        insert = box([34, 2.8, 44]) + [47.5, -12, 38]
        backing = box([44, 1, 100]) + [47.5, -20, 0]
        source = mesh('plate', insert @ rot.T + front, backing @ rot.T + front)
        groups, = classify_link([source], profile, 'base')
        np.testing.assert_array_equal(groups['armor_body'], np.arange(12))
        np.testing.assert_array_equal(groups['plate'], np.arange(12, 24))
        imported, = classify_link([source], profile, 'base', omit_modules=True)
        self.assertEqual(set(imported), {'plate'})
        np.testing.assert_array_equal(imported['plate'], np.arange(12, 24))
        shell = box([141, 24.6, 125]) + [0, -9.8, 0]
        full = mesh('armor_body', shell @ rot.T + front, backing @ rot.T + front)
        cleaned, = classify_link([full], profile, 'base', authored=True, omit_modules=True)
        np.testing.assert_array_equal(cleaned['armor_body'], np.arange(12, 24))
        other, = classify_link([source], profile, 'turret')
        self.assertNotIn('armor_body', other)

    def test_strip_fused_legacy_parts_only_within_oriented_mounts(self):
        # One mesh and one source finish, with a triangle spanning the window and bracket.
        triangles = np.array([[[-2., -10, 2], [-2, 10, 2], [-2, 0, 12]],
                        [[-2., -10, 2], [-2, 10, 2], [-2, 160, 2]]])
        center = np.array([150., 30, 50])
        angles = [16., -25., 78.]
        rot = Rotation.from_euler('xyz', angles, degrees=True).as_matrix()
        rear = dict(mountLink='turret', localPose=dict(xyz=center * .001, rpyDeg=angles))
        profile = {'mounts': {'rearLed': rear}}
        source = mesh('aux_led', triangles @ rot.T + center)
        cleaned, = classify_link([source], profile, 'turret', omit_modules=True)
        np.testing.assert_array_equal(cleaned['aux_led'], [1])
        other, = classify_link([source], profile, 'base', omit_modules=True)
        np.testing.assert_array_equal(other['aux_led'], [0, 1])
        profile['stripOriginalAtMounts'] = False
        kept, = classify_link([source], profile, 'turret', omit_modules=True)
        np.testing.assert_array_equal(kept['aux_led'], [0, 1])

    def test_controller_sockets_belong_to_their_device_only(self):
        socket = box([7.5, 7.3, 1.6])
        source = mesh('plate', box([60, 41, 16]), socket + [25, 14, 4], socket + [50, 14, 4])
        groups, = classify_link([source], {'mounts': {}}, 'custom')
        np.testing.assert_array_equal(groups['cnc'], np.arange(24))
        np.testing.assert_array_equal(groups['plate'], np.arange(24, 36))

    def test_lidar_needs_matching_mount_and_step_hardware_is_explicit(self):
        housing = mesh('plate', box([92, 63, 43]))
        profile = {'mounts': {'lidars': [{'mountLink': 'turret', 'localPose': {'xyz': [0, 0, .01]}}]}}
        linked, = classify_link([housing], profile, 'turret')
        separate, = classify_link([housing], profile, 'bracket')
        self.assertIn('sensor_body', linked)
        self.assertNotIn('sensor_body', separate)
        fixed, = classify_link([mesh('motor', PLATE)], profile, 'custom', authored=True)
        self.assertIn('motor', fixed)

    def test_source_material_is_only_a_hint_for_dae_and_msh(self):
        dae = BytesIO(b'<COLLADA><asset><up_axis>Z_UP</up_axis></asset><geometry><mesh>'
                      b'<source><float_array>0 0 0 1 0 0 0 1 0</float_array></source>'
                      b'<triangles material="material_3"><input offset="0"/><p>0 1 2</p></triangles>'
                      b'</mesh></geometry></COLLADA>')
        (hint, points, faces), = read_dae(dae, armor=False, wheel=False)
        self.assertEqual(hint, 'structural')
        root = Path('tmp/cad-robot-tests')
        root.mkdir(parents=True, exist_ok=True)
        with TemporaryDirectory(dir=root) as work:
            visual = Path(work) / 'meshes/visual'
            visual.mkdir(parents=True)
            body = struct.pack('<4i', 3, 0, 0, 1) + points.tobytes() + faces.tobytes()
            (visual / 'custom_vis_4.msh').write_bytes(body)
            (label, actual, triangles), = read_msh(Path(work), 'custom')
            self.assertEqual(label, hint)
            np.testing.assert_array_equal(actual, points)
            np.testing.assert_array_equal(triangles, faces)

    def test_launch_wheels_require_pairs_and_motors(self):
        tyre = revolution([(24, -7), (30, -7), (30, 7), (24, 7)])
        motor = revolution([(2, -21.5), (21, -21.5), (21, 21.5), (2, 21.5)])
        launch = {'mounts': {'muzzle': {'mountLink': 'barrel'}}}
        source = mesh('cnc', tyre, tyre + [74, 0, 0], motor + [0, 0, 7], motor + [74, 0, 7])
        groups, = classify_link([source], launch, 'barrel')
        self.assertEqual(len(groups['friction_rubber']), 2 * len(tyre))
        self.assertEqual(len(groups['motor']), 2 * len(motor))
        other, = classify_link([source], launch, 'gearbox')
        self.assertNotIn('friction_rubber', other)

    def test_tyre_pin_and_protected_overlays(self):
        tyre = revolution([(55, -12.5), (60, -12.5), (60, 12.5), (55, 12.5)])
        pin = revolution([(.5, -5), (1.25, -5), (1.25, 5), (.5, 5)])
        entries = [mesh('plate', tyre), mesh('rubber', pin)]
        windows = ('aux_led', 'health_bar')
        entries.extend(mesh(tag, PLATE) for tag in windows)
        selected = classify_link(entries, {'mounts': {}}, 'bracket', wheel=True)
        self.assertEqual([next(iter(group)) for group in selected], ['rubber', 'cnc', *windows])


class CableTest(unittest.TestCase):
    def test_closed_cylinder_winding_and_normals(self):
        points, normals, faces = cylinder(np.array([5, -127, 16]), np.array([7, -4, 16]), 1.75)
        a, b, c = points[faces].transpose(1, 0, 2)
        outward = np.cross(b - a, c - a)
        outward /= np.linalg.norm(outward, axis=1, keepdims=True)
        self.assertEqual(len(faces), 96)
        self.assertTrue((np.einsum('ij,ikj->ik', outward, normals[faces]) > .99).all())
        _, ids = np.unique(points, axis=0, return_inverse=True)
        indices = ids[faces]
        edges = np.stack([indices, np.roll(indices, -1, axis=1)], axis=2).reshape(-1, 2)
        _, counts = np.unique(np.sort(edges, axis=1), axis=0, return_counts=True)
        self.assertTrue((counts == 2).all())

    def test_require_housing_both_plugs_and_both_matched_leads(self):
        body = mesh('cnc', box([48, 79, 34]) + [0, -40, 0])
        plugs, cables = [], []
        for x in (-5., 5.):
            plugs.append(mesh('cnc', box([10, 24, 10]) + [x, 132, 0]))
            points, _, faces = cylinder(np.array([x, -2, 0]), np.array([x, 120.8, 0]), 1.75)
            cables.append(('cnc', points, faces))

        def count(inputs):
            report = []
            classify_link(inputs, {'mounts': {}}, 'custom', report=report)
            return sum(r['reason'] == 'transmitter cable' and r['group'] == 'armor_body' for r in report)

        self.assertEqual(count([body, *plugs, *cables]), 2)
        self.assertEqual(count([*plugs, *cables]), 0)
        self.assertEqual(count([body, plugs[0], *cables]), 0)
        self.assertEqual(count([body, *plugs, cables[0]]), 0)
        shifted = ('cnc', cables[1][1] + [3, 0, 0], cables[1][2])
        self.assertEqual(count([body, *plugs, cables[0], shifted]), 0)
