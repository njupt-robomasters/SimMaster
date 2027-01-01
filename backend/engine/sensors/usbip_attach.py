#!/usr/bin/env python3
"""Attach or detach SimMaster virtual USB devices (camera 1-1 / serial 1-2) on Linux or WSL2."""
from __future__ import annotations

import argparse
from contextlib import contextmanager, suppress
try:
    import fcntl
except ImportError:
    fcntl = None  # type: ignore[assignment]
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import signal
import socket
import struct
import subprocess
import sys
import time

VERSION = 0x0111
CAMERA = '1-1'
SERIAL = '1-2'
SERIAL_BUSES = tuple(f'1-{i}' for i in range(2, 9))
ALL_BUSES = (CAMERA, *SERIAL_BUSES)
VHCI = Path('/sys/devices/platform/vhci_hcd.0')


def is_serial_bus(bus: str) -> bool:
    return bus in SERIAL_BUSES
USB_SYSFS = Path('/sys/bus/usb/devices')
STATE_PATHS = (Path('/run/simmaster-usbip.json'), Path('/tmp/simmaster-usbip.json'))
_STATE_LOCK_DEPTH = 0
_STATE_LOCK_FILE = None
PREFERRED_PORT = 3241
SAFE_DEV_LINK = re.compile(r'^/dev/[A-Za-z0-9._-]+$')
DETACH_WAIT_TIMEOUT = 3.0
DETACH_POLL_INTERVAL = 0.025
DETACH_SETTLE_SECONDS = 0.12


def is_root() -> bool:
    geteuid = getattr(os, 'geteuid', None)
    return True if geteuid is None else geteuid() == 0


def hosts(host: str | None):
    if host:
        yield host
        return
    yield '127.0.0.1'
    uname = getattr(os, 'uname', None)
    if uname is None or 'microsoft' not in uname().release.lower():
        return
    if shutil.which('wslinfo'):
        mode = subprocess.run(['wslinfo', '--networking-mode'], capture_output=True, text=True)
        if mode.stdout.strip().lower() == 'mirrored':
            return
    route_file = Path('/proc/net/route')
    if not route_file.is_file():
        return
    for line in route_file.read_text(encoding='utf-8', errors='ignore').splitlines()[1:]:
        fields = line.split()
        if len(fields) >= 4 and fields[1] == '00000000' and int(fields[3], 16) & 2:
            yield socket.inet_ntoa(bytes.fromhex(fields[2])[::-1])
            return


def receive(sock, length: int) -> bytes:
    result = bytearray()
    while len(result) < length:
        block = sock.recv(length - len(result))
        if not block:
            raise ConnectionError('SimMaster 已断开连接')
        result.extend(block)
    return bytes(result)


def request(sock, code: int, data: bytes = b'') -> None:
    sock.sendall(struct.pack('!HHI', VERSION, 0x8000 | code, 0) + data)
    version, reply, status = struct.unpack('!HHI', receive(sock, 8))
    if version != VERSION or reply != code or status:
        raise ConnectionError(f'USB/IP 请求 {code} 失败，状态 {status}，请检查外设开关和占用情况')


def devices(host: str | None, port: int) -> tuple[str, dict[str, set[int]]]:
    attempts = []
    for address in hosts(host):
        try:
            with socket.create_connection((address, port), timeout=2) as sock:
                request(sock, 5)  # OP_REQ_DEVLIST
                count, = struct.unpack('!I', receive(sock, 4))
                if count > 64:
                    raise ConnectionError('USB/IP 设备数量异常')
                found: dict[str, set[int]] = {}
                for _ in range(count):
                    device = receive(sock, 312)
                    bus = device[256:288].split(b'\0', 1)[0].decode('ascii')
                    interfaces = receive(sock, 4 * device[-1])
                    if bus in ALL_BUSES:
                        found[bus] = set(interfaces[::4])
                if found:
                    return address, found
                attempts.append(f'{address} 尚未开启 USB 外设')
        except OSError as error:
            attempts.append(f'{address} {error}')
    raise ConnectionError(f'请核对 SimMaster 的主机地址与端口 {port}（{"，".join(attempts)}）')


def _find_sbin_tool(name: str) -> str | None:
    return shutil.which(name) or shutil.which(name, path='/usr/sbin:/sbin:/usr/bin:/bin')


def load_modules(found: dict[str, set[int]]) -> None:
    modules = ['vhci-hcd']
    if any(is_serial_bus(bus) for bus in found):
        modules.append('cdc-acm')
    if 14 in found.get(CAMERA, set()):
        modules.append('uvcvideo')
    missing = [m for m in modules if not Path('/sys/module', m.replace('-', '_')).exists()]
    if not missing:
        return
    command = _find_sbin_tool('modprobe')
    if command is None:
        raise RuntimeError(f'缺少 modprobe，请安装 kmod 后加载 {", ".join(missing)}')
    for module in missing:
        loaded = subprocess.run([command, module], capture_output=True, text=True)
        if loaded.returncode:
            reason = ' '.join(loaded.stderr.split())
            if 'not found' in reason.lower():
                raise RuntimeError(f'当前内核缺少模块 {module}，请安装对应内核模块或使用支持 USB/IP 的内核')
            if not is_root():
                raise PermissionError(f'挂载需要内核权限，请运行 {shlex.join(["sudo", "python3", *sys.argv])}')
            raise RuntimeError(f'加载 {module} 失败，请检查当前内核模块与权限（{reason}）')


def usbip_cli() -> str | None:
    command = _find_sbin_tool('usbip')
    if command and subprocess.run([command, 'version'], capture_output=True).returncode == 0:
        return command
    return None


def import_device(sock, bus: str) -> tuple[int, int]:
    sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
    request(sock, 3, struct.pack('32s', bus.encode('ascii')))  # OP_REQ_IMPORT
    device = receive(sock, 312)
    busnum, devnum, speed = struct.unpack_from('!III', device, 288)
    if (device[256:288].split(b'\0', 1)[0] != bus.encode('ascii') or
            not 0 < busnum <= 0xffff or not 0 < devnum <= 0xffff or speed not in (1, 2, 3, 5, 6)):
        raise ConnectionError(f'USB/IP 设备 {bus} 的地址或速度异常')
    return (busnum << 16) | devnum, speed


def parse_vhci_status(status: str) -> dict[int, dict[str, object]]:
    ports: dict[int, dict[str, object]] = {}
    for line in status.splitlines():
        parts = line.split()
        if len(parts) >= 7 and parts[0] in ('hs', 'ss') and parts[1].isdecimal() and parts[2].isdecimal():
            ports[int(parts[1])] = {
                'hub': parts[0],
                'status': int(parts[2]),
                'speed': int(parts[3]) if parts[3].isdecimal() else 0,
                'devid': parts[4],
                'local_busid': parts[6],
            }
    return ports


def free_port(status: str, speed: int, avoid_ports: set[int] | None = None) -> int:
    hub = 'ss' if speed >= 5 else 'hs'
    avoid = avoid_ports or set()
    candidates: list[int] = []
    # Linux exports zero-padded decimal root-hub ports. 004 is VDEV_ST_NULL.
    for line in status.splitlines():
        parts = line.split()
        if (len(parts) >= 3 and parts[0] == hub and parts[1].isdecimal()
                and parts[2].isdecimal() and int(parts[2]) == 4):
            candidates.append(int(parts[1]))
    if not candidates:
        raise RuntimeError(f'vhci-hcd 没有空闲的 {hub} 端口，请先卸载闲置设备')
    for port in candidates:
        if port not in avoid:
            return port
    return candidates[0]


def attach_sysfs(host: str, port: int, bus: str, avoid_ports: set[int] | None = None) -> int:
    with socket.create_connection((host, port), timeout=5) as sock:
        return _attach_connected_sock(sock, bus, avoid_ports=avoid_ports)


def _attach_connected_sock(sock, bus: str, avoid_ports: set[int] | None = None) -> int:
    device, speed = import_device(sock, bus)
    rhport = free_port((VHCI / 'status').read_text(encoding='utf-8'), speed, avoid_ports=avoid_ports)
    # vhci takes its own reference to this blocking fd. A shutdown() here would disconnect it.
    sock.setblocking(True)
    try:
        (VHCI / 'attach').write_text(f'{rhport} {sock.fileno()} {device} {speed}\n', encoding='utf-8')
    except PermissionError:
        raise PermissionError(f'挂载需要内核权限，请运行 {shlex.join(["sudo", "python3", *sys.argv])}') from None
    return rhport


def reverse_bind_address(expected_host: str | None) -> str:
    # Match the return route to the engine. Mirrored WSL uses loopback, NAT uses
    # the guest address facing the Windows gateway. UDP connect sends no packet.
    if not expected_host or expected_host == '127.0.0.1':
        return '127.0.0.1'
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as route:
        route.connect((expected_host, PREFERRED_PORT))
        return route.getsockname()[0]


def attach_reverse_sysfs(expected_host: str | None, bus: str, timeout: float = 15.0,
                         avoid_ports: set[int] | None = None) -> tuple[str, int]:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        listener.bind((reverse_bind_address(expected_host), 0))
        listener.listen(2)
        listener.settimeout(timeout)
        listen_port = listener.getsockname()[1]
        print(json.dumps({'ready': True, 'listenPort': listen_port}, ensure_ascii=False), flush=True)
        deadline = time.monotonic() + timeout
        while True:
            remain = deadline - time.monotonic()
            if remain <= 0:
                raise ConnectionError('等待 SimMaster 反向连接超时')
            listener.settimeout(remain)
            sock, peer = listener.accept()
            peer_ip = peer[0]
            if expected_host and peer_ip != expected_host and not (expected_host == '127.0.0.1' and peer_ip.startswith('127.')):
                sock.close()
                continue
            with sock:
                sock.settimeout(5)
                rhport = _attach_connected_sock(sock, bus, avoid_ports=avoid_ports)
            return peer_ip, rhport


def validate_symlink_path(path: str) -> str:
    cleaned = path.strip()
    if not cleaned:
        return ''
    if not SAFE_DEV_LINK.fullmatch(cleaned) or cleaned in ('/dev/.', '/dev/..') or '..' in cleaned:
        raise ValueError(f'非法软链路径 {path!r}（仅允许 /dev/<安全名称>）')
    return cleaned


def symlink_targets(base_link: str, count: int) -> list[str]:
    if not base_link or count <= 0:
        return []
    if count == 1:
        return [base_link]
    match = re.match(r'^(/dev/.*?)(\d+)$', base_link)
    if match:
        stem, start = match.group(1), int(match.group(2))
        return [f'{stem}{start + i}' for i in range(count)]
    return [f'{base_link}{i}' for i in range(count)]


def create_symlinks(nodes: list[str], symlink_spec: str | list[str], *, is_uvc: bool) -> list[dict[str, str]]:
    if not nodes:
        return []
    targets = [nodes[0]] if is_uvc else list(nodes)
    if isinstance(symlink_spec, str):
        base = validate_symlink_path(symlink_spec)
        if not base:
            return []
        links = symlink_targets(base, len(targets))
    else:
        links = [validate_symlink_path(item) if item else '' for item in symlink_spec[:len(targets)]]
        seen: set[str] = set()
        for link_str in links:
            if link_str:
                if link_str in seen:
                    raise ValueError(f'多个串口不能使用相同的符号链接 {link_str}')
                seen.add(link_str)
    created: list[dict[str, str]] = []
    for link_str, target in zip(links, targets):
        if not link_str or link_str == target:
            # No symlink requested, or already assigned to the requested kernel node.
            continue
        link = Path(link_str)
        if link.exists() and not link.is_symlink():
            raise RuntimeError(f'路径 {link_str} 已存在且不是符号链接，拒绝覆盖')
        if link.is_symlink():
            link.unlink()
        link.symlink_to(target)
        created.append({'link': link_str, 'target': target})
    return created


def parse_symlinks_json(raw: str) -> dict[str, list[str]]:
    if not raw.strip():
        return {}
    parsed = json.loads(raw)
    if not isinstance(parsed, dict):
        raise ValueError('--symlinks-json 必须为 JSON 对象')
    result: dict[str, list[str]] = {}
    seen: set[str] = set()
    for bus, entries in parsed.items():
        if bus not in ALL_BUSES:
            raise ValueError(f'非法总线编号 {bus!r}')
        if not isinstance(entries, list) or not all(isinstance(item, str) for item in entries):
            raise ValueError(f'总线 {bus} 的软链列表格式无效')
        cleaned: list[str] = []
        for item in entries:
            safe = validate_symlink_path(item) if item.strip() else ''
            if safe:
                if safe in seen:
                    raise ValueError(f'多个串口不能使用相同的符号链接 {safe}')
                seen.add(safe)
            cleaned.append(safe)
        result[bus] = cleaned
    return result


def remove_symlinks(paths: list[str]) -> list[str]:
    removed: list[str] = []
    for raw in paths:
        try:
            safe = validate_symlink_path(raw)
        except ValueError:
            continue
        if not safe:
            continue
        link = Path(safe)
        if link.is_symlink():
            with suppress(OSError):
                link.unlink()
                removed.append(safe)
    return removed


def _state_file(for_write: bool = False) -> Path:
    for candidate in STATE_PATHS:
        if not for_write and candidate.is_file():
            return candidate
        if for_write and candidate.parent.is_dir() and os.access(candidate.parent, os.W_OK):
            return candidate
    return STATE_PATHS[-1]


def _lock_file() -> Path:
    return _state_file(for_write=True).with_suffix('.lock')


@contextmanager
def _state_lock():
    global _STATE_LOCK_DEPTH, _STATE_LOCK_FILE
    if fcntl is None:
        yield
        return
    if _STATE_LOCK_DEPTH > 0:
        _STATE_LOCK_DEPTH += 1
        try:
            yield
        finally:
            _STATE_LOCK_DEPTH -= 1
        return
    lock_handle = None
    with suppress(OSError):
        lock_handle = open(_lock_file(), 'a+', encoding='utf-8')
        fcntl.flock(lock_handle.fileno(), fcntl.LOCK_EX)
    _STATE_LOCK_FILE = lock_handle
    _STATE_LOCK_DEPTH = 1
    try:
        yield
    finally:
        _STATE_LOCK_DEPTH = 0
        _STATE_LOCK_FILE = None
        if lock_handle is not None:
            with suppress(OSError):
                fcntl.flock(lock_handle.fileno(), fcntl.LOCK_UN)
            with suppress(OSError):
                lock_handle.close()


def _load_state_unlocked() -> dict[str, dict[str, object]]:
    path = _state_file(for_write=False)
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding='utf-8'))
        ports = data.get('ports', {})
        return ports if isinstance(ports, dict) else {}
    except (OSError, ValueError):
        return {}


def _save_state_unlocked(ports: dict[str, dict[str, object]]) -> None:
    path = _state_file(for_write=True)
    content = json.dumps({'ports': ports}, ensure_ascii=False, indent=2)
    tmp = path.with_name(f'.{path.name}.{os.getpid()}.tmp')
    try:
        tmp.write_text(content, encoding='utf-8')
        os.replace(tmp, path)
    except OSError:
        with suppress(OSError):
            tmp.unlink()
        with suppress(OSError):
            path.write_text(content, encoding='utf-8')


def load_state() -> dict[str, dict[str, object]]:
    with _state_lock():
        return _load_state_unlocked()


def save_state(ports: dict[str, dict[str, object]]) -> None:
    with _state_lock():
        _save_state_unlocked(ports)


def _modify_state(mutator) -> None:
    with _state_lock():
        state = _load_state_unlocked()
        mutator(state)
        _save_state_unlocked(state)


def _relax_node_permissions(nodes: list[str], wait_timeout: float = 0.5) -> None:
    if os.name != 'posix' or not nodes:
        return
    geteuid = getattr(os, 'geteuid', None)
    if geteuid is None or geteuid() != 0:
        return
    for node in nodes:
        if not node:
            continue
        path = Path(node)
        if not path.exists() and wait_timeout > 0:
            deadline = time.monotonic() + wait_timeout
            while not path.exists() and time.monotonic() < deadline:
                time.sleep(0.02)
        with suppress(OSError):
            os.chmod(node, 0o666)


def _read_text_or(path: Path, default: str = '') -> str:
    try:
        return path.read_text(encoding='utf-8').strip()
    except OSError:
        return default


def _interface_sort_key(path: Path) -> tuple[int, str]:
    for part in path.parts:
        if ':' in part and '.' in part:
            with suppress(ValueError):
                return int(part.rsplit('.', 1)[1]), path.name
    return 999, path.name


def wait_port_disconnected(rhport: int, old_local_busid: str,
                           timeout: float = DETACH_WAIT_TIMEOUT,
                           settle: float = DETACH_SETTLE_SECONDS) -> bool:
    """Wait until vhci_hcd reports port idle (004 / 0-0) and sysfs device disappears."""
    status_file = VHCI / 'status'
    deadline = time.monotonic() + max(0.0, timeout)
    disconnected = False
    while True:
        status_ok = True
        if status_file.is_file():
            info = parse_vhci_status(_read_text_or(status_file)).get(rhport)
            if info is not None:
                bus_id = str(info.get('local_busid', ''))
                status_ok = (info.get('status') == 4) and (bus_id in ('', '0-0'))
        sysfs_gone = True
        if old_local_busid and old_local_busid != '0-0':
            sysfs_gone = not (USB_SYSFS / old_local_busid).exists()
        if status_ok and sysfs_gone:
            disconnected = True
            break
        if time.monotonic() >= deadline:
            break
        time.sleep(DETACH_POLL_INTERVAL)
    if settle > 0:
        time.sleep(settle)
    return disconnected


def discover_nodes(rhport: int, bus: str, interfaces: set[int], timeout: float = 2.5) -> dict[str, object]:
    deadline = time.monotonic() + timeout
    local_busid = ''
    vid_pid = ''
    nodes: list[str] = []
    is_serial = is_serial_bus(bus)
    is_uvc = bus == CAMERA and 14 in interfaces
    protocol = 'serial' if is_serial else ('uvc' if is_uvc else 'u3v')

    while time.monotonic() < deadline:
        status_file = VHCI / 'status'
        if not status_file.is_file():
            break
        info = parse_vhci_status(_read_text_or(status_file)).get(rhport)
        if info and info['status'] == 6 and info['local_busid'] not in ('', '0-0'):
            local_busid = str(info['local_busid'])
            dev_dir = USB_SYSFS / local_busid
            if dev_dir.is_dir():
                vid = _read_text_or(dev_dir / 'idVendor')
                pid = _read_text_or(dev_dir / 'idProduct')
                if vid and pid:
                    vid_pid = f'{vid.lower()}:{pid.lower()}'
                if is_serial:
                    found = sorted(dev_dir.glob(f'{local_busid}:*/tty/ttyACM*'), key=_interface_sort_key)
                    if found:
                        nodes = [f'/dev/{p.name}' for p in found]
                        break
                elif is_uvc:
                    found = sorted(
                        dev_dir.glob(f'{local_busid}:*/video4linux/video*'),
                        key=lambda p: (int(_read_text_or(p / 'index', '99') or '99'),
                                       int(p.name.removeprefix('video')) if p.name.removeprefix('video').isdecimal() else 999),
                    )
                    if found:
                        nodes = [f'/dev/{p.name}' for p in found]
                        break
                else:
                    busnum = _read_text_or(dev_dir / 'busnum')
                    devnum = _read_text_or(dev_dir / 'devnum')
                    if busnum.isdecimal() and devnum.isdecimal():
                        nodes = [f'/dev/bus/usb/{int(busnum):03d}/{int(devnum):03d}']
                        break
        time.sleep(0.05)

    return {
        'localBusId': local_busid,
        'vidPid': vid_pid,
        'protocol': protocol,
        'nodes': nodes,
    }


def check_dialout(nodes: list[str], user_hint: str | None = None) -> tuple[bool, str]:
    if os.name != 'posix' or not nodes:
        return False, ''
    import grp
    import pwd

    node = Path(nodes[0])
    if not node.exists():
        return False, ''
    st = os.stat(node)
    if (st.st_mode & 0o006) == 0o006:
        return False, ''
    try:
        group = grp.getgrgid(st.st_gid)
    except KeyError:
        return False, ''

    target_user = user_hint if user_hint and user_hint != 'root' else None
    if not target_user:
        sudo_user = os.environ.get('SUDO_USER')
        if sudo_user and sudo_user != 'root':
            target_user = sudo_user
    if not target_user and os.environ.get('PKEXEC_UID'):
        with suppress(ValueError, KeyError):
            pw = pwd.getpwuid(int(os.environ['PKEXEC_UID']))
            if pw.pw_uid != 0:
                target_user = pw.pw_name
    if not target_user:
        euid = os.geteuid()
        if euid != 0:
            with suppress(KeyError):
                target_user = pwd.getpwuid(euid).pw_name
        else:
            candidates = sorted(
                (p for p in pwd.getpwall() if 1000 <= p.pw_uid < 60000
                 and not p.pw_shell.endswith(('nologin', 'false'))),
                key=lambda p: p.pw_uid,
            )
            if candidates:
                target_user = candidates[0].pw_name
    if not target_user:
        return False, ''
    try:
        pw = pwd.getpwnam(target_user)
    except KeyError:
        return False, ''
    if pw.pw_gid == st.st_gid or target_user in group.gr_mem:
        return False, ''
    return True, f'sudo usermod -aG {group.gr_name} $USER'


def detach_port(rhport: int, extra_unlinks: list[str] | None = None, *,
                ignore_missing: bool = False,
                wait_disconnect: bool = True) -> list[str]:
    if rhport < 0:
        raise ValueError('端口号必须为非负整数')
    state = load_state()
    record = state.pop(str(rhport), None)
    unlinks = list(extra_unlinks or [])
    old_local_busid = ''
    if isinstance(record, dict):
        saved_links = record.get('symlinks', [])
        if isinstance(saved_links, list):
            unlinks.extend(str(item) for item in saved_links)
        if isinstance(record.get('localBusId'), str):
            old_local_busid = str(record['localBusId'])

    status_file = VHCI / 'status'
    already_free = False
    if status_file.is_file():
        port_info = parse_vhci_status(_read_text_or(status_file)).get(rhport)
        if port_info:
            live_busid = str(port_info.get('local_busid', ''))
            if old_local_busid and live_busid not in ('', '0-0', old_local_busid):
                # A stale instance record cannot own a newly enumerated USB device.
                _modify_state(lambda current: current.pop(str(rhport), None))
                return []
            if live_busid and live_busid != '0-0':
                old_local_busid = live_busid
            if port_info['status'] == 4 and live_busid in ('', '0-0'):
                already_free = True

    did_detach = False
    if not already_free:
        detach_file = VHCI / 'detach'
        if detach_file.exists():
            try:
                detach_file.write_text(f'{rhport}\n', encoding='utf-8')
                did_detach = True
            except PermissionError:
                raise PermissionError(f'卸载需要内核权限，请运行 {shlex.join(["sudo", "python3", *sys.argv])}') from None
        else:
            command = usbip_cli()
            if command:
                if subprocess.run([command, 'detach', '-p', str(rhport)]).returncode and not ignore_missing:
                    raise RuntimeError(f'卸载端口 {rhport} 失败，请检查本地端口号和权限')
                did_detach = True
            elif not ignore_missing:
                raise RuntimeError('当前未加载 vhci-hcd，无需卸载或请检查内核模块')

    if wait_disconnect and (did_detach or (old_local_busid and (USB_SYSFS / old_local_busid).exists())):
        wait_port_disconnected(rhport, old_local_busid)

    removed = remove_symlinks(unlinks)
    _modify_state(lambda current: current.pop(str(rhport), None))
    return removed


def detach_ports(rhports: list[int], extra_unlinks: list[str] | None = None, *,
                 ignore_missing: bool = False,
                 wait_disconnect: bool = True) -> tuple[list[int], list[str]]:
    detached: list[int] = []
    unlinked: list[str] = []
    for port in rhports:
        unlinked.extend(detach_port(port, ignore_missing=ignore_missing, wait_disconnect=wait_disconnect))
        detached.append(port)
    if extra_unlinks:
        unlinked.extend(remove_symlinks(extra_unlinks))
    return detached, sorted(set(unlinked))


def detach_bus(bus: str, extra_unlinks: list[str] | None = None, *,
               wait_disconnect: bool = True) -> tuple[list[int], list[str]]:
    state = load_state()
    if bus == 'serial':
        matching = [int(port) for port, info in state.items()
                    if port.isdecimal() and isinstance(info, dict) and is_serial_bus(str(info.get('bus', '')))]
    else:
        matching = [int(port) for port, info in state.items()
                    if port.isdecimal() and isinstance(info, dict) and info.get('bus') == bus]
    return detach_ports(matching, extra_unlinks, ignore_missing=True, wait_disconnect=wait_disconnect)


def attach(host: str, port: int, found: dict[str, set[int]], *,
           bus_filter: str | list[str] | None = None,
           symlink: str = '',
           symlink_map: dict[str, list[str]] | None = None,
           replace: bool = False,
           user_hint: str | None = None,
           discover: bool = True) -> list[dict[str, object]]:
    selected = found
    if bus_filter:
        requested = [bus_filter] if isinstance(bus_filter, str) else list(bus_filter)
        selected = {}
        for bus in requested:
            if bus not in found:
                raise ConnectionError(f'SimMaster 当前未导出总线 {bus}，请确认对应外设开关已打开')
            selected[bus] = found[bus]
    load_modules(selected)
    results: list[dict[str, object]] = []
    attached_ports: list[int] = []
    try:
        for bus, interfaces in selected.items():
            avoid_ports: set[int] = set()
            if replace:
                detached_ports, _ = detach_bus(bus, wait_disconnect=True)
                avoid_ports.update(detached_ports)
            rhport = attach_sysfs(host, port, bus, avoid_ports=avoid_ports)
            attached_ports.append(rhport)
            is_serial = is_serial_bus(bus)
            is_uvc = bus == CAMERA and 14 in interfaces
            discovered = discover_nodes(rhport, bus, interfaces) if discover else {
                'localBusId': '', 'vidPid': '', 'protocol': 'serial' if is_serial else ('uvc' if is_uvc else 'u3v'), 'nodes': []
            }
            nodes = list(discovered['nodes']) if isinstance(discovered['nodes'], list) else []
            _relax_node_permissions(nodes)
            bus_links: str | list[str] = symlink_map[bus] if symlink_map and bus in symlink_map else symlink
            created_links = create_symlinks(nodes, bus_links, is_uvc=is_uvc) if bus_links and (is_serial or is_uvc) else []
            dialout_warn, dialout_hint = check_dialout(nodes, user_hint) if is_serial else (False, '')
            entry = {
                'bus': bus,
                'host': host,
                'port': port,
                'localBusId': discovered['localBusId'],
                'symlinks': [item['link'] for item in created_links],
            }
            _modify_state(lambda current, k=str(rhport), v=entry: current.__setitem__(k, v))
            results.append({
                'bus': bus,
                'rhport': rhport,
                'localBusId': discovered['localBusId'],
                'vidPid': discovered['vidPid'],
                'protocol': discovered['protocol'],
                'nodes': nodes,
                'symlinks': created_links,
                'dialoutWarning': dialout_warn,
                'dialoutHint': dialout_hint,
            })
    except Exception:
        for attached_port in reversed(attached_ports):
            with suppress(Exception):
                detach_port(attached_port, ignore_missing=True, wait_disconnect=False)
        raise
    return results


def attach_reverse_many(expected_host: str | None, buses: list[str], protocol: str, *,
                        symlink: str = '',
                        symlink_map: dict[str, list[str]] | None = None,
                        replace: bool = False, user_hint: str | None = None,
                        discover: bool = True) -> tuple[str, list[dict[str, object]]]:
    bus_interfaces = {
        bus: ({2, 10} if is_serial_bus(bus) else ({14} if protocol == 'uvc' else {239}))
        for bus in buses
    }
    load_modules(bus_interfaces)
    results: list[dict[str, object]] = []
    attached_ports: list[int] = []
    peer_ip = expected_host or '127.0.0.1'
    try:
        for bus in buses:
            interfaces = bus_interfaces[bus]
            is_serial = is_serial_bus(bus)
            is_uvc = bus == CAMERA and 14 in interfaces
            bus_protocol = 'serial' if is_serial else protocol
            avoid_ports: set[int] = set()
            if replace:
                detached_ports, _ = detach_bus(bus, wait_disconnect=True)
                avoid_ports.update(detached_ports)
            peer_ip, rhport = attach_reverse_sysfs(expected_host, bus, avoid_ports=avoid_ports)
            attached_ports.append(rhport)
            discovered = discover_nodes(rhport, bus, interfaces) if discover else {
                'localBusId': '', 'vidPid': '', 'protocol': bus_protocol, 'nodes': []
            }
            nodes = list(discovered['nodes']) if isinstance(discovered['nodes'], list) else []
            _relax_node_permissions(nodes)
            bus_links: str | list[str] = symlink_map[bus] if symlink_map and bus in symlink_map else symlink
            created_links = create_symlinks(nodes, bus_links, is_uvc=is_uvc) if bus_links and (is_serial or is_uvc) else []
            dialout_warn, dialout_hint = check_dialout(nodes, user_hint) if is_serial else (False, '')
            entry = {
                'bus': bus,
                'host': peer_ip,
                'port': 0,
                'localBusId': discovered['localBusId'],
                'symlinks': [item['link'] for item in created_links],
            }
            _modify_state(lambda current, k=str(rhport), v=entry: current.__setitem__(k, v))
            results.append({
                'bus': bus,
                'rhport': rhport,
                'localBusId': discovered['localBusId'],
                'vidPid': discovered['vidPid'],
                'protocol': discovered['protocol'],
                'nodes': nodes,
                'symlinks': created_links,
                'dialoutWarning': dialout_warn,
                'dialoutHint': dialout_hint,
            })
    except Exception:
        for attached_port in reversed(attached_ports):
            with suppress(Exception):
                detach_port(attached_port, ignore_missing=True, wait_disconnect=False)
        raise
    return peer_ip, results


def attach_reverse(expected_host: str | None, bus: str, protocol: str, *,
                   symlink: str = '', replace: bool = False, user_hint: str | None = None,
                   discover: bool = True) -> tuple[str, list[dict[str, object]]]:
    return attach_reverse_many(
        expected_host,
        [bus],
        protocol,
        symlink=symlink,
        replace=replace,
        user_hint=user_hint,
        discover=discover,
    )


def parse_args(argv: list[str]):
    parser = argparse.ArgumentParser(description='连接或卸载 SimMaster 虚拟 USB 外设（Linux / WSL2）')
    parser.add_argument('--host', help='宿主机地址，默认探测本机或 WSL 网关')
    parser.add_argument('--port', type=int, default=PREFERRED_PORT, help='SimMaster USB/IP 端口')
    parser.add_argument('--bus', action='append', choices=ALL_BUSES, help='仅挂载指定总线（1-1 相机 / 1-2..1-8 串口，可重复）')
    parser.add_argument('--reverse', action='store_true', help='反向监听并等待 SimMaster 主动连入')
    parser.add_argument('--protocol', choices=('uvc', 'u3v', 'serial'), default='uvc', help='反向挂载时的设备协议类型')
    parser.add_argument('--symlink', default='', help='可选固定符号链接路径（如 /dev/ttySIM0 或 /dev/video_sim0）')
    parser.add_argument('--symlinks-json', default='', help='按总线与接口指定的固定符号链接映射 JSON')
    parser.add_argument('--replace', action='store_true', help='挂载前先安全卸载同一总线已挂载的端口')
    parser.add_argument('--user', help='用于检查 dialout 组权限的 Linux 用户名')
    parser.add_argument('--unlink', action='append', default=[], help='卸载时额外清理的 /dev/ 符号链接')
    parser.add_argument('--json', action='store_true', help='输出机器可读 JSON 结果')
    parser.add_argument('--state-file', type=Path, help='引擎实例的挂载记录')
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--detach', type=int, metavar='PORT', help='卸载指定的本地 vhci 端口')
    mode.add_argument('--detach-ports', default='', help='批量卸载逗号分隔的本地 vhci 端口（如 0,1）')
    mode.add_argument('--detach-bus', choices=(*ALL_BUSES, 'serial'), help='按总线卸载已记录的本地 vhci 端口并清理软链')
    args = parser.parse_args(argv)
    if not 1 <= args.port <= 65535:
        parser.error('端口范围 1–65535')
    if args.detach is not None and args.detach < 0:
        parser.error('本地端口号必须为非负整数')
    if args.detach_ports:
        try:
            ports = [int(p.strip()) for p in args.detach_ports.split(',') if p.strip()]
            if not ports or any(p < 0 for p in ports):
                raise ValueError
            args.detach_ports = ports
        except ValueError:
            parser.error('--detach-ports 必须为逗号分隔的非负整数')
    else:
        args.detach_ports = None
    if args.reverse and not args.bus:
        parser.error('--reverse 必须同时指定 --bus')
    if args.symlink:
        try:
            args.symlink = validate_symlink_path(args.symlink)
        except ValueError as error:
            parser.error(str(error))
    try:
        args.symlink_map = parse_symlinks_json(args.symlinks_json)
    except (ValueError, json.JSONDecodeError) as error:
        parser.error(str(error))
    return args


def _print_human_attach(host: str, port: int, items: list[dict[str, object]]) -> None:
    for item in items:
        bus = item['bus']
        rhport = item['rhport']
        nodes = item['nodes']
        links = item['symlinks']
        if links:
            mapping = '，'.join(f"{x['target']} -> {x['link']}" for x in links)
            detail = f'（{mapping}）'
        elif nodes:
            detail = f'（{", ".join(nodes)}）'
        elif item['vidPid']:
            detail = f'（{item["protocol"].upper()} {item["vidPid"]}）'
        else:
            detail = ''
        print(f'已挂载 {host}:{port} {bus} 至本地端口 {rhport}{detail}，卸载用 --detach {rhport}')
        if item['dialoutWarning'] and item['dialoutHint']:
            print(f'提示：当前普通用户无串口读写权限，请执行：{item["dialoutHint"]}（重新登录后生效）')


def main(argv: list[str] | None = None) -> None:
    global STATE_PATHS
    args = parse_args(sys.argv[1:] if argv is None else argv)
    if args.state_file:
        STATE_PATHS = (args.state_file,)
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    if hasattr(signal, 'SIGHUP'):
        signal.signal(signal.SIGHUP, signal.default_int_handler)
    try:
        if args.detach is not None:
            unlinked = detach_port(args.detach, args.unlink)
            if args.json:
                print(json.dumps({'ok': True, 'detached': [args.detach], 'unlinked': unlinked}, ensure_ascii=False))
            else:
                print(f'已卸载本地端口 {args.detach}')
            return
        if args.detach_ports is not None:
            detached, unlinked = detach_ports(args.detach_ports, args.unlink, ignore_missing=True)
            if args.json:
                print(json.dumps({'ok': True, 'detached': detached, 'unlinked': unlinked}, ensure_ascii=False))
            else:
                print(f'已卸载本地端口 {detached}')
            return
        if args.detach_bus is not None:
            detached, unlinked = detach_bus(args.detach_bus, args.unlink)
            if args.json:
                print(json.dumps({'ok': True, 'bus': args.detach_bus, 'detached': detached, 'unlinked': unlinked}, ensure_ascii=False))
            else:
                print(f'已卸载总线 {args.detach_bus}（端口 {detached or "无"}）')
            return
        if args.reverse:
            peer_ip, attached = attach_reverse_many(
                args.host,
                args.bus,
                args.protocol,
                symlink=args.symlink,
                symlink_map=args.symlink_map,
                replace=args.replace,
                user_hint=args.user,
            )
            if args.json:
                print(json.dumps({'ok': True, 'host': peer_ip, 'port': args.port, 'attached': attached}, ensure_ascii=False))
            else:
                _print_human_attach(peer_ip, args.port, attached)
            return
        host, found = devices(args.host, args.port)
        attached = attach(
            host,
            args.port,
            found,
            bus_filter=args.bus,
            symlink=args.symlink,
            symlink_map=args.symlink_map,
            replace=args.replace,
            user_hint=args.user,
        )
        if args.json:
            print(json.dumps({'ok': True, 'host': host, 'port': args.port, 'attached': attached}, ensure_ascii=False))
        else:
            _print_human_attach(host, args.port, attached)
    except KeyboardInterrupt:
        pass
    except (OSError, RuntimeError, ValueError) as error:
        if args.json:
            print(json.dumps({'ok': False, 'error': str(error)}, ensure_ascii=False))
            sys.exit(1)
        sys.exit(str(error))


if __name__ == '__main__':
    main()
