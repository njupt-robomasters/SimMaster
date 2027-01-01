import importlib.util
from pathlib import Path
import socket
import tempfile
import unittest
from unittest.mock import patch


script = Path(__file__).resolve().parents[2] / 'backend/engine/sensors/usbip_attach.py'
spec = importlib.util.spec_from_file_location('usbip_attach', script)
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)


class ReverseAttachTests(unittest.TestCase):
    def test_loopback_listener_uses_an_ephemeral_port(self):
        with patch.object(socket, 'socket') as create, patch('builtins.print'):
            listener = create.return_value.__enter__.return_value
            listener.getsockname.return_value = ('127.0.0.1', 43901)
            listener.accept.side_effect = TimeoutError
            with self.assertRaises(TimeoutError):
                helper.attach_reverse_sysfs('127.0.0.1', helper.CAMERA)
            listener.bind.assert_called_once_with(('127.0.0.1', 0))

    def test_nat_uses_interface_facing_the_host(self):
        with patch.object(socket, 'socket') as create:
            route = create.return_value.__enter__.return_value
            route.getsockname.return_value = ('172.18.2.34', 47533)
            self.assertEqual(helper.reverse_bind_address('172.18.0.1'), '172.18.2.34')
            route.connect.assert_called_once_with(('172.18.0.1', helper.PREFERRED_PORT))
            create.assert_called_once_with(socket.AF_INET, socket.SOCK_DGRAM)

    def test_find_sbin_tool_falls_back_when_path_omits_sbin(self):
        def fake_which(name, path=None):
            if path and '/usr/sbin' in path:
                return f'/usr/sbin/{name}'
            return None

        with patch.object(helper.shutil, 'which', side_effect=fake_which) as which:
            self.assertEqual(helper._find_sbin_tool('modprobe'), '/usr/sbin/modprobe')
            self.assertEqual(which.call_count, 2)


class MultiCdcAttachTests(unittest.TestCase):
    def test_parse_symlinks_json_validates_and_rejects_duplicates(self):
        parsed = helper.parse_symlinks_json('{"1-2": ["", "/dev/pnav_mcu"], "1-3": ["/dev/aim_mcu"]}')
        self.assertEqual(parsed, {'1-2': ['', '/dev/pnav_mcu'], '1-3': ['/dev/aim_mcu']})
        with self.assertRaises(ValueError):
            helper.parse_symlinks_json('{"1-2": ["/dev/pnav_mcu"], "1-3": ["/dev/pnav_mcu"]}')
        with self.assertRaises(ValueError):
            helper.parse_symlinks_json('{"1-9": ["/dev/pnav_mcu"]}')
        with self.assertRaises(ValueError):
            helper.parse_symlinks_json('{"1-2": ["/tmp/not_dev"]}')

    def test_create_symlinks_per_node_list_skips_empty_slots(self):
        with tempfile.TemporaryDirectory() as tmp:
            link_path = Path(tmp) / 'pnav_mcu'
            with patch.object(helper, 'validate_symlink_path', side_effect=lambda p: p.strip()):
                created = helper.create_symlinks(
                    ['/dev/ttyACM0', '/dev/ttyACM1'],
                    ['', str(link_path)],
                    is_uvc=False,
                )
            self.assertEqual(created, [{'link': str(link_path), 'target': '/dev/ttyACM1'}])
            self.assertTrue(link_path.is_symlink())
            self.assertEqual(str(link_path.readlink()), '/dev/ttyACM1')

    def test_parse_args_supports_multiple_serial_buses_and_detach_ports(self):
        args = helper.parse_args([
            '--host', '127.0.0.1', '--port', '3241',
            '--bus', '1-2', '--bus', '1-3', '--reverse', '--protocol', 'serial',
            '--symlinks-json', '{"1-2": ["/dev/aim_mcu"], "1-3": ["/dev/pnav_mcu"]}',
        ])
        self.assertEqual(args.bus, ['1-2', '1-3'])
        self.assertEqual(args.symlink_map, {'1-2': ['/dev/aim_mcu'], '1-3': ['/dev/pnav_mcu']})

        detach_args = helper.parse_args(['--detach-ports', '0, 2'])
        self.assertEqual(detach_args.detach_ports, [0, 2])

        detach_serial = helper.parse_args(['--detach-bus', 'serial'])
        self.assertEqual(detach_serial.detach_bus, 'serial')

    def test_attach_reverse_many_handles_two_serial_buses_in_one_call(self):
        with patch.object(helper, 'load_modules') as load_mod, \
             patch.object(helper, 'attach_reverse_sysfs', side_effect=[('127.0.0.1', 0), ('127.0.0.1', 1)]) as rev, \
             patch.object(helper, 'discover_nodes', side_effect=[
                 {'localBusId': '1-1', 'vidPid': '0483:5740', 'protocol': 'serial', 'nodes': ['/dev/ttyACM0']},
                 {'localBusId': '1-2', 'vidPid': '1a86:7523', 'protocol': 'serial', 'nodes': ['/dev/ttyACM1']},
             ]), \
             patch.object(helper, '_relax_node_permissions'), \
             patch.object(helper, 'create_symlinks', side_effect=[
                 [{'link': '/dev/aim_mcu', 'target': '/dev/ttyACM0'}],
                 [{'link': '/dev/pnav_mcu', 'target': '/dev/ttyACM1'}],
             ]) as mklinks, \
             patch.object(helper, 'check_dialout', return_value=(False, '')), \
             patch.object(helper, '_modify_state'):
            peer, attached = helper.attach_reverse_many(
                '127.0.0.1',
                ['1-2', '1-3'],
                'serial',
                symlink_map={'1-2': ['/dev/aim_mcu'], '1-3': ['/dev/pnav_mcu']},
            )
        self.assertEqual(peer, '127.0.0.1')
        self.assertEqual(len(attached), 2)
        self.assertEqual([item['bus'] for item in attached], ['1-2', '1-3'])
        self.assertEqual([item['rhport'] for item in attached], [0, 1])
        self.assertEqual(rev.call_count, 2)
        load_mod.assert_called_once()
        self.assertEqual(mklinks.call_args_list[0].args, (['/dev/ttyACM0'], ['/dev/aim_mcu']))
        self.assertEqual(mklinks.call_args_list[1].args, (['/dev/ttyACM1'], ['/dev/pnav_mcu']))


if __name__ == '__main__':
    unittest.main()
