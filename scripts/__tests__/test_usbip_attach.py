import importlib.util
from pathlib import Path
import socket
import unittest
from unittest.mock import patch


script = Path(__file__).resolve().parents[2] / 'backend/SimMaster.Sensors/runtime/usbip_attach.py'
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


if __name__ == '__main__':
    unittest.main()
