"""Exercise CAD layer selection without the geometry toolkit or an external model."""
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from cad.scripts.lib.robot_layers import export_files, export_plan


class RobotLayersTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory(prefix='车体 导出-')
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.template = self.root / 'assets/robots/demo'
        self.target = self.root / 'published/robots/demo'
        self.template.mkdir(parents=True)
        (self.template / 'robot.json').write_text('{"profileId":"demo"}')

    def local(self, firmware='local/firmware/unit.elf'):
        config = self.template / 'local/ecu.json'
        config.parent.mkdir(parents=True, exist_ok=True)
        config.write_text(json.dumps({'schemaVersion': 2, 'boards': [{'firmwarePath': firmware}]}))
        return config

    def test_body_ignores_local_even_when_incomplete(self):
        self.local()
        export_files(export_plan(self.template, self.target, False))
        self.assertEqual(list(self.target.iterdir()), [self.target / 'robot.json'])
        self.assertEqual(export_plan(self.template, self.template, False), [])
        self.assertTrue((self.template / 'local/ecu.json').exists())

    def test_export_selected_electronics_and_published_settings(self):
        self.local()
        local = self.template / 'local'
        (local / 'firmware').mkdir()
        (local / 'firmware/unit.elf').write_bytes(b'\x7fELF\x00')
        (local / 'firmware/unused.elf').write_bytes(b'old')
        (local / 'motors.json').write_text('{}')
        (local / 'private.json').write_text('{}')
        (local / 'sensors').mkdir()
        (local / 'sensors/profile.bin').write_bytes(b'data')
        (self.root / 'assets/manifest.json').write_text(json.dumps({
            'bundles': {'test': {'kind': 'robot-local'}},
            'files': [{'path': 'robots/demo/local/sensors/profile.bin', 'bundleId': 'test'}],
        }))
        export_files(export_plan(self.template, self.target, True))
        files = sorted(file.relative_to(self.target).as_posix() for file in self.target.rglob('*') if file.is_file())
        self.assertEqual(files, ['local/ecu.json', 'local/firmware/unit.elf', 'local/motors.json',
                                 'local/sensors/profile.bin', 'robot.json'])
        self.assertEqual((self.target / 'local/firmware/unit.elf').read_bytes(), b'\x7fELF\x00')
        with self.assertRaisesRegex(ValueError, 'clean robot output'):
            export_plan(self.template, self.target, False)

    def test_reject_missing_or_out_of_layer_firmware_before_writing(self):
        with self.assertRaises(FileNotFoundError):
            export_plan(self.template, self.target, True)
        self.local()
        with self.assertRaises(FileNotFoundError):
            export_plan(self.template, self.target, True)
        for path in ['firmware/unit.elf', '../x.elf', 'local/firmware/../x.elf', 'local/firmware/AUX.elf',
                     'local/firmware/' + 'u' * 125 + '.elf']:
            with self.subTest(path=path):
                self.local(path)
                with self.assertRaisesRegex(ValueError, 'Invalid board firmware path'):
                    export_plan(self.template, self.target, True)
        self.assertFalse(self.target.exists())
