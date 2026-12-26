#!/usr/bin/env python3
"""SimSensors — Linux / WSL2 peripheral check and debug CLI."""
from __future__ import annotations

import argparse
from contextlib import suppress
import glob
import os
from pathlib import Path
import re
import select
import shlex
import shutil
import signal
import socket
import struct
import subprocess
import sys
import time

if os.name == 'posix':
    import fcntl
    import grp
    import pwd
    import termios
    import tty

APT_PACKAGES = (
    'v4l-utils',
    'ffmpeg',
    'gstreamer1.0-plugins-base',
    'gstreamer1.0-plugins-good',
    'gstreamer1.0-plugins-bad',
    'gstreamer1.0-gtk3',
    'gstreamer1.0-tools',
    'usbutils',
)
ARAVIS_GST_RANK = 'gtkglsink:NONE,glimagesink:NONE,xvimagesink:NONE'
DEFAULT_MVS_ROOT = Path('/opt/MVS')
DEFAULT_MVS_CONFIG = DEFAULT_MVS_ROOT / 'bin/Cfg/LocalConfig.ini'
HIK_VID_PID = '2bdf:0001'
LIVOX_DISCOVERY_PORT = 56000


def _use_color() -> bool:
    return sys.stdout.isatty() and not os.environ.get('NO_COLOR')


def style(text: str, code: str) -> str:
    return f'\033[{code}m{text}\033[0m' if _use_color() else text


def heading(text: str) -> None:
    print(f'\n{style(f"=== {text} ===", "1;34")}')


def show_cmd(command: str | list[str], note: str = '') -> None:
    rendered = command if isinstance(command, str) else shlex.join(str(part) for part in command)
    if note:
        print(style(f'# {note}', '2'))
    print(style(f'$ {rendered}', '1;36'), flush=True)


def run_visible(command: list[str], note: str = '', *, check: bool = False) -> int:
    show_cmd(command, note)
    result = subprocess.run(command)
    if check and result.returncode != 0:
        raise RuntimeError(f'命令退出码 {result.returncode}: {shlex.join(command)}')
    return result.returncode


def current_username() -> str:
    if os.name != 'posix':
        return os.environ.get('USERNAME', '')
    return os.environ.get('SUDO_USER') or pwd.getpwuid(os.geteuid()).pw_name


def user_groups(username: str) -> set[str]:
    if os.name != 'posix' or not username:
        return set()
    groups: set[str] = set()
    with suppress(KeyError):
        pw = pwd.getpwnam(username)
        with suppress(KeyError):
            groups.add(grp.getgrgid(pw.pw_gid).gr_name)
    for entry in grp.getgrall():
        if username in entry.gr_mem:
            groups.add(entry.gr_name)
    return groups


def is_dpkg_installed(package: str) -> bool:
    if not shutil.which('dpkg-query'):
        return False
    res = subprocess.run(
        ['dpkg-query', '-W', '-f=${Status}', package],
        capture_output=True,
        text=True,
    )
    return res.returncode == 0 and 'install ok installed' in res.stdout


# ── MVS LocalConfig.ini helper ───────────────────────────────────────────────

def patch_mvs_guide_config(text: str) -> str:
    lines = text.splitlines()
    out: list[str] = []
    in_guide = False
    guide_found = False
    show_written = False
    for line in lines:
        stripped = line.strip()
        if stripped.startswith('[') and stripped.endswith(']'):
            if in_guide and not show_written:
                out.append('ShowPage=false')
                show_written = True
            in_guide = stripped.lower() == '[guidepage]'
            if in_guide:
                guide_found = True
            out.append(line)
            continue
        if in_guide and re.match(r'^showpage\s*=', stripped, re.IGNORECASE):
            if not show_written:
                out.append('ShowPage=false')
                show_written = True
            continue
        out.append(line)
    if in_guide and not show_written:
        out.append('ShowPage=false')
        show_written = True
    if not guide_found:
        if out and out[-1].strip() != '':
            out.append('')
        out.append('[GuidePage]')
        out.append('ShowPage=false')
    return '\n'.join(out) + '\n'


def fix_mvs_config(config_path: Path = DEFAULT_MVS_CONFIG, *, dry_run: bool = False) -> bool:
    cfg_q = shlex.quote(str(config_path))
    parent_q = shlex.quote(str(config_path.parent))
    show_cmd(
        f'mkdir -p {parent_q} && '
        f'(grep -qi "^\\[GuidePage\\]" {cfg_q} 2>/dev/null '
        f'&& sed -i -E "/^\\[GuidePage\\]/I,/^\\[/ s/^ShowPage=.*/ShowPage=false/I" {cfg_q} '
        f'|| printf "\\n[GuidePage]\\nShowPage=false\\n" >> {cfg_q})',
        '非破坏性更新 MVS 配置以关闭新版功能引导弹窗（保留其他配置段）',
    )
    if dry_run:
        print(f'[dry-run] 将更新 {config_path}')
        return True
    existing = config_path.read_text(encoding='utf-8', errors='ignore') if config_path.is_file() else ''
    updated = patch_mvs_guide_config(existing)
    try:
        config_path.parent.mkdir(parents=True, exist_ok=True)
        config_path.write_text(updated, encoding='utf-8')
        print(style(f'已写入 {config_path}（ShowPage=false）', '32'))
        return True
    except PermissionError:
        if os.name == 'posix' and shutil.which('sudo'):
            user = current_username()
            script = (
                f'mkdir -p {shlex.quote(str(config_path.parent))} && '
                f'cat > {shlex.quote(str(config_path))}'
            )
            if user and user != 'root':
                script += f' && chown -R {shlex.quote(user)}: {shlex.quote(str(config_path.parent))}'
            show_cmd(['sudo', 'sh', '-c', script], '需要管理员权限写入 /opt/MVS 目录')
            proc = subprocess.run(['sudo', 'sh', '-c', script], input=updated, text=True)
            if proc.returncode == 0:
                print(style(f'已写入 {config_path}（ShowPage=false）', '32'))
                return True
        print(style(f'无权限写入 {config_path}，请使用 sudo 手动执行上方命令', '33'))
        return False


# ── Subcommand 1: install-deps ───────────────────────────────────────────────

def cmd_install_deps(args) -> int:
    heading('Linux / WSL2 外设调试依赖检查')

    missing = [pkg for pkg in APT_PACKAGES if not is_dpkg_installed(pkg)]
    if missing:
        print(f'缺失系统包：{", ".join(missing)}')
        sudo = ['sudo'] if (os.name == 'posix' and os.geteuid() != 0) else []
        apt_cmd = [*sudo, 'apt-get', 'install', '-y', *missing]
        show_cmd([*sudo, 'apt-get', 'update'], '刷新软件源索引')
        show_cmd(apt_cmd, '安装 UVC / GStreamer / USB 调试工具')
        if not args.dry_run:
            if shutil.which('apt-get'):
                subprocess.run([*sudo, 'apt-get', 'update'], check=True)
                subprocess.run(apt_cmd, check=True)
            else:
                print(style('非 apt 发行版，请使用系统包管理器安装上述软件包。', '33'))
    else:
        print(style('常用系统调试包均已就绪：' + ', '.join(APT_PACKAGES), '32'))

    heading('串口 / 视频用户组检查')
    user = current_username()
    groups = user_groups(user)
    missing_groups = [g for g in ('dialout', 'video') if g not in groups]
    if missing_groups:
        grp_str = ','.join(missing_groups)
        join_cmd = f'sudo usermod -aG {grp_str} {user or "$USER"}'
        show_cmd(join_cmd, '加入标准串口/视频用户组（重新登录后生效）')
        if not args.dry_run and user and os.name == 'posix':
            sudo = ['sudo'] if os.geteuid() != 0 else []
            subprocess.run([*sudo, 'usermod', '-aG', grp_str, user], check=False)
            print(style('已加入用户组，请重新打开终端或重启 WSL 会话使其生效。', '33'))
    else:
        print(style(f'用户 {user} 已在 dialout / video 组中。', '32'))

    heading('海康 MVS / Aravis 检查')
    mvs_sh = DEFAULT_MVS_ROOT / 'bin/MVS.sh'
    if mvs_sh.is_file():
        print(style(f'检测到海康 MVS：{mvs_sh}', '32'))
        fix_mvs_config(DEFAULT_MVS_CONFIG, dry_run=args.dry_run)
    else:
        print('未检测到 /opt/MVS。如需使用海康 MVS，请从海康机器人官网下载 MVS Linux 客户端安装至 /opt/MVS。')

    arv = shutil.which('arv-viewer-0.8') or shutil.which('arv-viewer')
    print(f'Aravis 查看器：{arv or "未安装（可选安装：sudo apt-get install -y aravis-tools）"}')
    return 0


# ── Subcommand 2: uvc ────────────────────────────────────────────────────────

def list_video_devices() -> list[str]:
    return sorted(
        glob.glob('/dev/video*'),
        key=lambda p: (int(Path(p).name.removeprefix('video')) if Path(p).name.removeprefix('video').isdecimal() else 999, p),
    )


def pick_video_device(explicit: str | None) -> str:
    if explicit:
        return explicit
    devs = list_video_devices()
    return devs[0] if devs else '/dev/video0'


def cmd_uvc(args) -> int:
    action = args.uvc_action or 'check'
    if action == 'check':
        heading('UVC 相机检查')
        devs = list_video_devices()
        symlinks = [p for p in sorted(glob.glob('/dev/video*')) if Path(p).is_symlink()]
        if not devs:
            print(style('未发现 /dev/video* 设备。请先在 SimMaster 桌面端 / 本地引擎外设面板中开启「工业相机（UVC）」。', '33'))
            return 1
        show_cmd('ls -la /dev/video*', '查看内核视频节点与固定软链')
        subprocess.run(['ls', '-la', *devs], check=False)
        if symlinks:
            print(f'固定符号链接：{", ".join(symlinks)}')
        if shutil.which('v4l2-ctl'):
            run_visible(['v4l2-ctl', '--list-devices'], '列出 V4L2 设备树')
            dev = pick_video_device(args.device)
            run_visible(['v4l2-ctl', '-d', dev, '--list-formats-ext'], f'查询 {dev} 支持的像素格式、分辨率与帧率')
        else:
            print(style('未安装 v4l2-ctl，请运行 python3 SimSensors.py install-deps', '33'))
        return 0

    dev = pick_video_device(args.device)
    if action == 'config':
        heading(f'UVC 参数配置 ({dev})')
        if not shutil.which('v4l2-ctl'):
            print(style('缺少 v4l2-ctl，请先运行 python3 SimSensors.py install-deps', '31'))
            return 1
        width, height, fps, fmt = args.width, args.height, args.fps, args.format
        exposure, gain = args.exposure, args.gain
        if sys.stdin.isatty() and not any(v is not None for v in (width, height, fps, exposure, gain)):
            print('直接回车使用默认值（1440x1080 @ 120 FPS, MJPG, 曝光 20 (2ms), 增益 0）：')
            width = int((input('宽度 [1440]: ').strip() or '1440'))
            height = int((input('高度 [1080]: ').strip() or '1080'))
            fps = int((input('帧率 [120]: ').strip() or '120'))
            fmt = (input('像素格式 MJPG/YUYV [MJPG]: ').strip() or 'MJPG').upper()
            exp_in = input('手动曝光 (100us 单位，如 20=2ms，留空跳过): ').strip()
            exposure = int(exp_in) if exp_in else None
            gain_in = input('增益 (0.1dB 单位，如 60=6dB，留空跳过): ').strip()
            gain = int(gain_in) if gain_in else None
        width = width or 1440
        height = height or 1080
        fps = fps or 120
        fmt = (fmt or 'MJPG').upper()
        rc = run_visible(
            ['v4l2-ctl', '-d', dev, f'--set-fmt-video=width={width},height={height},pixelformat={fmt}', f'--set-parm={fps}'],
            '设置分辨率、像素格式与帧率',
        )
        ctrls = []
        if exposure is not None:
            ctrls.append(f'exposure_time_absolute={exposure}')
        if gain is not None:
            ctrls.append(f'gain={gain}')
        if ctrls:
            rc2 = run_visible(['v4l2-ctl', '-d', dev, f'--set-ctrl={",".join(ctrls)}'], '设置曝光与增益')
            rc = rc or rc2
        return rc

    if action == 'view':
        heading(f'UVC 实时预览 ({dev})')
        width = args.width or 1440
        height = args.height or 1080
        fps = args.fps or 60
        fmt = (args.format or 'MJPG').upper()
        if shutil.which('ffplay'):
            ff_fmt = 'yuyv422' if fmt == 'YUYV' else 'mjpeg'
            return run_visible(
                ['ffplay', '-f', 'v4l2', '-input_format', ff_fmt,
                 '-video_size', f'{width}x{height}', '-framerate', str(fps), dev],
                f'使用 ffplay 实时预览 UVC 画面（{fmt}，按 q 退出）',
            )
        if shutil.which('gst-launch-1.0'):
            if fmt == 'YUYV':
                gst_cmd = [
                    'gst-launch-1.0', 'v4l2src', f'device={dev}', '!',
                    f'video/x-raw,format=YUY2,width={width},height={height},framerate={fps}/1', '!',
                    'videoconvert', '!', 'autovideosink',
                ]
            else:
                gst_cmd = [
                    'gst-launch-1.0', 'v4l2src', f'device={dev}', '!',
                    f'image/jpeg,width={width},height={height},framerate={fps}/1', '!',
                    'jpegdec', '!', 'videoconvert', '!', 'autovideosink',
                ]
            return run_visible(
                gst_cmd,
                f'使用 GStreamer 实时预览 UVC 画面（{fmt}，Ctrl+C 退出）',
            )
        print(style('未找到 ffplay 或 gst-launch-1.0，请运行 python3 SimSensors.py install-deps', '31'))
        return 1
    return 0


# ── Subcommand 3: hik ────────────────────────────────────────────────────────

def has_gst_plugin(name: str) -> bool:
    if not shutil.which('gst-inspect-1.0'):
        return False
    return subprocess.run(['gst-inspect-1.0', name], capture_output=True).returncode == 0


def build_aravis_launch_env(base_env: dict[str, str], *, has_gtksink: bool) -> tuple[dict[str, str], list[str]]:
    env = dict(base_env)
    existing_rank = env.get('GST_PLUGIN_FEATURE_RANK', '').strip()
    rank = f'{ARAVIS_GST_RANK},{existing_rank}' if existing_rank else ARAVIS_GST_RANK
    env['GST_PLUGIN_FEATURE_RANK'] = rank
    prefix = [f'GST_PLUGIN_FEATURE_RANK={rank}']
    if not has_gtksink and env.get('DISPLAY') and not env.get('GDK_BACKEND'):
        env['GDK_BACKEND'] = 'x11'
        prefix.append('GDK_BACKEND=x11')
    return env, prefix


def cmd_hik(args) -> int:
    action = args.hik_action or 'check'
    config_path = Path(args.config) if getattr(args, 'config', None) else DEFAULT_MVS_CONFIG

    if action == 'fix-mvs':
        heading('配置海康 MVS 关闭启动引导窗')
        return 0 if fix_mvs_config(config_path, dry_run=args.dry_run) else 1

    if action == 'check':
        heading('海康 USB3 Vision (2bdf:0001) 检查')
        if shutil.which('lsusb'):
            show_cmd(['lsusb', '-d', HIK_VID_PID], '检查海康相机是否已挂载到 USB 总线')
            res = subprocess.run(['lsusb', '-d', HIK_VID_PID], capture_output=True, text=True)
            if res.stdout.strip():
                print(style(res.stdout.strip(), '32'))
                m = re.search(r'Bus\s+(\d+)\s+Device\s+(\d+)', res.stdout)
                if m:
                    usb_node = Path(f'/dev/bus/usb/{int(m.group(1)):03d}/{int(m.group(2)):03d}')
                    if usb_node.exists():
                        rw = os.access(usb_node, os.R_OK | os.W_OK)
                        print(f'usbfs 节点：{usb_node}（当前用户可读写：{"是" if rw else "否"}）')
                        if not rw:
                            print(style('提示：若普通用户无法打开 U3V 设备，请检查 usbfs 权限或使用 sudo 启动查看器。', '33'))
            else:
                print(style(f'未发现 USB 设备 {HIK_VID_PID}。请在 SimMaster 桌面端 / 本地引擎外设面板中切至「海康 USB3 Vision」并开启。', '33'))
        else:
            print(style('缺少 lsusb，请运行 python3 SimSensors.py install-deps', '33'))

        mvs_sh = DEFAULT_MVS_ROOT / 'bin/MVS.sh'
        print(f'海康官方 MVS：{"已安装 " + str(mvs_sh) if mvs_sh.is_file() else "未安装 (/opt/MVS/bin/MVS.sh)"}')
        if config_path.is_file() and 'showpage=false' in config_path.read_text(encoding='utf-8', errors='ignore').lower():
            print(style(f'MVS 引导页配置：{config_path} 已设置 ShowPage=false', '32'))
        elif mvs_sh.is_file():
            print(style('MVS 引导页配置：尚未设置 ShowPage=false，可运行 python3 SimSensors.py hik fix-mvs', '33'))

        arv = shutil.which('arv-viewer-0.8') or shutil.which('arv-viewer')
        print(f'开源 Aravis 查看器：{arv or "未安装（sudo apt-get install -y aravis-tools）"}')
        arv_tool = shutil.which('arv-tool-0.8') or shutil.which('arv-tool')
        if arv_tool:
            run_visible([arv_tool], '通过 Aravis 枚举已挂载的 USB3 Vision 相机')
        if arv and shutil.which('gst-inspect-1.0'):
            if not has_gst_plugin('gtksink'):
                print(style('提示：缺少 GStreamer gtksink 插件，建议运行 python3 SimSensors.py install-deps 安装 gstreamer1.0-gtk3。', '33'))
            if not has_gst_plugin('bayer2rgb'):
                print(style('提示：缺少 GStreamer bayer2rgb 插件，Aravis 预览 BayerRG8 需安装 gstreamer1.0-plugins-bad（或改选 RGB8）。', '33'))
        return 0

    if action == 'view':
        heading('启动海康官方 MVS')
        mvs_sh = DEFAULT_MVS_ROOT / 'bin/MVS.sh'
        if not mvs_sh.is_file():
            print(style(f'未找到 {mvs_sh}，请先安装海康官方 Linux MVS。', '31'))
            return 1
        fix_mvs_config(config_path)
        return run_visible([str(mvs_sh)], '启动海康 MVS 客户端')

    if action == 'aravis':
        heading('启动 Aravis 开源工业相机查看器')
        arv_tool = shutil.which('arv-tool-0.8') or shutil.which('arv-tool')
        if arv_tool:
            show_cmd([arv_tool, 'control', 'Width', 'Height', 'ExposureTime', 'Gain'], '命令行读写曝光/增益/分辨率示例')
        arv = shutil.which('arv-viewer-0.8') or shutil.which('arv-viewer')
        if not arv:
            print(style('未找到 arv-viewer-0.8，请执行：sudo apt-get install -y aravis-tools', '31'))
            return 1
        has_gtk = has_gst_plugin('gtksink')
        if shutil.which('gst-inspect-1.0'):
            if not has_gtk:
                print(style('提示：未检测到 GStreamer gtksink 插件，当前使用 X11 软件输出；推荐运行 python3 SimSensors.py install-deps 安装 gstreamer1.0-gtk3。', '33'))
            if not has_gst_plugin('bayer2rgb'):
                print(style('提示：未检测到 GStreamer bayer2rgb 插件，若预览 BayerRG8 黑屏请安装 gstreamer1.0-plugins-bad 或改选 RGB8：', '33'))
                show_cmd('sudo apt-get install -y gstreamer1.0-plugins-bad', '安装 Bayer 转换插件')
        env, env_prefix = build_aravis_launch_env(dict(os.environ), has_gtksink=has_gtk)
        note = '优先使用原生软件 gtksink 嵌入视频预览' if has_gtk else '以 X11 软件 sink 启动 Aravis 图形预览'
        show_cmd(' '.join([*env_prefix, Path(arv).name]), note)
        return subprocess.run([arv], env=env, check=False).returncode
    return 0


# ── Subcommand 4: serial ─────────────────────────────────────────────────────

BAUD_MAP = {
    9600: 'B9600',
    19200: 'B19200',
    38400: 'B38400',
    57600: 'B57600',
    115200: 'B115200',
    230400: 'B230400',
    460800: 'B460800',
    921600: 'B921600',
}


def find_serial_devices() -> tuple[list[str], list[tuple[str, str]]]:
    acms = sorted(
        glob.glob('/dev/ttyACM*'),
        key=lambda p: (int(Path(p).name.removeprefix('ttyACM')) if Path(p).name.removeprefix('ttyACM').isdecimal() else 999, p),
    )
    links: list[tuple[str, str]] = []
    for entry in sorted(Path('/dev').iterdir()) if Path('/dev').is_dir() else []:
        if entry.is_symlink():
            with suppress(OSError):
                target = os.readlink(entry)
                if 'ttyACM' in target:
                    links.append((str(entry), target))
    return acms, links


def parse_hex_input(text: str) -> bytes:
    cleaned = re.sub(r'0[xX]', '', text).replace(',', ' ').replace(';', ' ').strip()
    if not cleaned:
        return b''
    tokens = cleaned.split()
    if len(tokens) == 1 and len(tokens[0]) > 2:
        raw = tokens[0]
        if len(raw) % 2 != 0:
            raise ValueError('连续十六进制字符串长度必须为偶数')
        return bytes.fromhex(raw)
    out = bytearray()
    for token in tokens:
        if not 1 <= len(token) <= 2:
            raise ValueError(f'无效字节 {token!r}，请输入如 AA 55 01 02')
        out.append(int(token, 16))
    return bytes(out)


def format_hex_ascii(data: bytes) -> str:
    hex_part = ' '.join(f'{b:02X}' for b in data)
    ascii_part = ''.join(chr(b) if 32 <= b <= 126 else '.' for b in data)
    return f'{hex_part}  |  {ascii_part}'


def configure_raw_serial(fd: int, baud: int) -> None:
    if os.name != 'posix':
        raise RuntimeError('串口终端仅支持 Linux / WSL2')
    attr_name = BAUD_MAP.get(baud)
    if not attr_name or not hasattr(termios, attr_name):
        raise ValueError(f'不支持的波特率 {baud}，支持：{sorted(BAUD_MAP)}')
    speed = getattr(termios, attr_name)
    tty.setraw(fd)
    attrs = termios.tcgetattr(fd)
    attrs[4] = speed  # ispeed
    attrs[5] = speed  # ospeed
    attrs[2] = (attrs[2] & ~(termios.CSIZE | termios.PARENB | termios.CSTOPB)) | termios.CS8 | termios.CREAD | termios.CLOCAL
    attrs[6][termios.VMIN] = 0
    attrs[6][termios.VTIME] = 0
    termios.tcsetattr(fd, termios.TCSANOW, attrs)
    with suppress(OSError):
        TIOCM_DTR, TIOCM_RTS = 0x002, 0x004
        TIOCMBIS = 0x5416
        fcntl.ioctl(fd, TIOCMBIS, struct.pack('I', TIOCM_DTR | TIOCM_RTS))


def write_all_nonblocking(fd: int, data: bytes, timeout: float = 2.0) -> int:
    view = memoryview(data)
    written = 0
    deadline = time.monotonic() + timeout
    while written < len(view):
        try:
            n = os.write(fd, view[written:])
        except BlockingIOError:
            remain = deadline - time.monotonic()
            if remain <= 0:
                raise TimeoutError(f'串口写入超时（已写入 {written}/{len(view)} 字节）')
            select.select([], [fd], [], min(0.1, remain))
            continue
        if n == 0:
            raise OSError('串口写入返回 0 字节（设备可能已断开）')
        written += n
    return written


def cmd_serial(args) -> int:
    action = args.serial_action or 'check'
    acms, links = find_serial_devices()

    if action == 'check':
        heading('USB 虚拟串口 (/dev/ttyACM*) 检查')
        if not acms:
            print(style('未发现 /dev/ttyACM*。请在 SimMaster 桌面端 / 本地引擎外设面板中开启「虚拟串口（CDC-ACM）」。', '33'))
            return 1
        show_cmd(['ls', '-la', *acms], '列出串口设备节点及属组权限')
        subprocess.run(['ls', '-la', *acms], check=False)
        if links:
            print('固定符号链接：')
            for link, target in links:
                print(f'  {link} -> {target}')
        if shutil.which('lsusb'):
            show_cmd('lsusb', '检查 USB 虚拟串口设备标识')
            out = subprocess.run(['lsusb'], capture_output=True, text=True).stdout
            for line in out.splitlines():
                if 'linux foundation' not in line.lower() and '2bdf:0001' not in line.lower():
                    print('  ' + line)
        denied = [dev for dev in acms if not os.access(dev, os.R_OK | os.W_OK)]
        if denied:
            print(style(f'当前用户无权读写 {", ".join(denied)}！', '33'))
            show_cmd('sudo usermod -aG dialout $USER', '加入 dialout 组后重新登录生效')
            return 1
        print(style('串口节点与读写权限均正常。', '32'))
        return 0

    if action == 'hex':
        device = args.device or (links[0][0] if links else (acms[0] if acms else '/dev/ttyACM0'))
        baud = args.baud
        heading(f'16 进制串口收发终端 ({device} @ {baud})')
        show_cmd(f'stty -F {shlex.quote(device)} {baud} raw -echo && cat {shlex.quote(device)} | xxd',
                 '等效底层命令（当前终端支持交互式 HEX 收发与分帧计数）')
        if not os.path.exists(device):
            print(style(f'设备不存在：{device}', '31'))
            return 1
        if not os.access(device, os.R_OK | os.W_OK):
            print(style(f'无权打开 {device}，请执行：sudo usermod -aG dialout $USER（重新登录生效）', '31'))
            return 1

        fd = os.open(device, os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)
        rx_bytes = tx_bytes = rx_frames = tx_frames = 0
        start = time.monotonic()
        try:
            configure_raw_serial(fd, baud)
            if args.send:
                payload = parse_hex_input(args.send)
                if payload:
                    write_all_nonblocking(fd, payload)
                    tx_bytes += len(payload)
                    tx_frames += 1
                    print(style(f'[TX #{tx_frames} +0.000s {len(payload)}B] {format_hex_ascii(payload)}', '33'), flush=True)
            interactive = sys.stdin.isatty() and args.duration is None
            if interactive:
                print('输入十六进制字节按回车发送（如 AA 55 01 02），输入 :stats 查看计数，:quit 或 Ctrl+C 退出。', flush=True)
            deadline = None if args.duration is None else (time.monotonic() + args.duration)
            watch_fds = [fd, sys.stdin.fileno()] if interactive else [fd]
            while True:
                if deadline is not None:
                    remain = deadline - time.monotonic()
                    if remain <= 0:
                        break
                    timeout = min(0.1, remain)
                else:
                    timeout = 0.2
                readable, _, _ = select.select(watch_fds, [], [], timeout)
                if fd in readable:
                    try:
                        chunk = os.read(fd, 4096)
                    except BlockingIOError:
                        chunk = None
                    except OSError as err:
                        print(style(f'串口设备已断开（{err}），退出收发终端。', '33'), flush=True)
                        break
                    if chunk is not None:
                        if chunk == b'':
                            print(style('串口设备已断开（EOF），退出收发终端。', '33'), flush=True)
                            break
                        rx_bytes += len(chunk)
                        rx_frames += 1
                        elapsed = time.monotonic() - start
                        print(f'[RX #{rx_frames} +{elapsed:.3f}s {len(chunk)}B] {format_hex_ascii(chunk)}', flush=True)
                if interactive and sys.stdin.fileno() in readable:
                    line = sys.stdin.readline()
                    if not line:
                        break
                    cmd = line.strip()
                    if not cmd:
                        continue
                    if cmd in (':q', ':quit', 'quit', 'exit'):
                        break
                    if cmd == ':stats':
                        print(f'统计：RX {rx_frames} 帧 / {rx_bytes} B，TX {tx_frames} 帧 / {tx_bytes} B', flush=True)
                        continue
                    try:
                        payload = parse_hex_input(cmd)
                        if payload:
                            write_all_nonblocking(fd, payload)
                            tx_bytes += len(payload)
                            tx_frames += 1
                            elapsed = time.monotonic() - start
                            print(style(f'[TX #{tx_frames} +{elapsed:.3f}s {len(payload)}B] {format_hex_ascii(payload)}', '33'), flush=True)
                    except ValueError as err:
                        print(style(f'格式错误：{err}', '31'), flush=True)
                    except (OSError, TimeoutError) as err:
                        print(style(f'发送失败（{err}），退出收发终端。', '31'), flush=True)
                        break
        except KeyboardInterrupt:
            pass
        finally:
            os.close(fd)
        print(f'\n结束：RX {rx_frames} 帧 / {rx_bytes} B，TX {tx_frames} 帧 / {tx_bytes} B')
        return 0
    return 0


# ── Subcommand 5: lidar (MID-360 protocol diagnostics) ───────────────────────

def _crc16(data: bytes) -> int:
    crc = 0xFFFF
    for byte in data:
        crc ^= byte << 8
        for _ in range(8):
            crc = ((crc << 1) ^ (0x1021 if (crc & 0x8000) else 0)) & 0xFFFF
    return crc


_CRC32_TABLE = []
for _i in range(256):
    _v = _i
    for _ in range(8):
        _v = (_v >> 1) ^ (0xEDB88320 if (_v & 1) else 0)
    _CRC32_TABLE.append(_v)


def _crc32(data: bytes) -> int:
    crc = 0xFFFFFFFF
    for byte in data:
        crc = (crc >> 8) ^ _CRC32_TABLE[(crc ^ byte) & 0xFF]
    return (~crc) & 0xFFFFFFFF


def build_livox_request(cmd_id: int, payload: bytes = b'', seq: int = 1) -> bytes:
    total = 24 + len(payload)
    header = struct.pack('<BBHIHBB6s', 0xAA, 0, total, seq, cmd_id, 0, 0, bytes(6))
    return header + struct.pack('<HI', _crc16(header), _crc32(payload)) + payload


def parse_livox_ack(packet: bytes) -> tuple[int, bytes] | None:
    if len(packet) < 24 or packet[0] != 0xAA or packet[1] != 0 or packet[10] != 1:
        return None
    length = struct.unpack_from('<H', packet, 2)[0]
    if length != len(packet):
        return None
    if struct.unpack_from('<H', packet, 18)[0] != _crc16(packet[:18]):
        return None
    payload = packet[24:]
    if struct.unpack_from('<I', packet, 20)[0] != _crc32(payload):
        return None
    return struct.unpack_from('<H', packet, 8)[0], payload


def wsl_gateway_ip() -> str | None:
    route_file = Path('/proc/net/route')
    if not route_file.is_file():
        return None
    for line in route_file.read_text(encoding='utf-8', errors='ignore').splitlines()[1:]:
        fields = line.split()
        if len(fields) >= 4 and fields[1] == '00000000' and int(fields[3], 16) & 2:
            return socket.inet_ntoa(bytes.fromhex(fields[2])[::-1])
    return None


def local_ip_for(remote_ip: str, port: int) -> str:
    if remote_ip.startswith('127.'):
        return '127.0.0.1'
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        s.connect((remote_ip, port))
        return s.getsockname()[0]


def same_slash24(ip_a: str, ip_b: str) -> bool:
    a, b = ip_a.split('.'), ip_b.split('.')
    return len(a) == 4 and len(b) == 4 and a[:3] == b[:3]


def suggest_slash24_ip(lidar_ip: str) -> str:
    parts = lidar_ip.split('.')
    if len(parts) != 4:
        return ''
    last = int(parts[3])
    candidate = 2 if last != 2 else 3
    return f'{parts[0]}.{parts[1]}.{parts[2]}.{candidate}'


def list_local_ipv4s() -> list[str]:
    if not shutil.which('ip'):
        return []
    res = subprocess.run(['ip', '-o', '-4', 'addr', 'show'], capture_output=True, text=True)
    if res.returncode != 0:
        return []
    ips: list[str] = []
    for line in res.stdout.splitlines():
        parts = line.split()
        if len(parts) >= 4 and parts[2] == 'inet':
            ip_str = parts[3].split('/', 1)[0]
            if ip_str and ip_str not in ips:
                ips.append(ip_str)
    return ips


def find_same_slash24_local_ip(lidar_ip: str, local_ips: list[str] | None = None) -> str | None:
    candidates = local_ips if local_ips is not None else list_local_ipv4s()
    for ip in candidates:
        if ip != lidar_ip and same_slash24(lidar_ip, ip):
            return ip
    return None


def detect_active_interface(remote_ip: str = '', local_ip: str = '') -> str:
    if not shutil.which('ip'):
        return 'eth0'
    if local_ip and not local_ip.startswith('127.'):
        res = subprocess.run(['ip', '-o', '-4', 'addr', 'show'], capture_output=True, text=True)
        if res.returncode == 0:
            for line in res.stdout.splitlines():
                parts = line.split()
                if len(parts) >= 4 and parts[2] == 'inet' and parts[3].split('/', 1)[0] == local_ip:
                    if parts[1] != 'lo':
                        return parts[1]
    if remote_ip and not remote_ip.startswith('127.'):
        res = subprocess.run(['ip', '-o', '-4', 'route', 'get', remote_ip], capture_output=True, text=True)
        if res.returncode == 0:
            m = re.search(r'\bdev\s+(\S+)', res.stdout)
            if m and m.group(1) != 'lo':
                return m.group(1)
    res = subprocess.run(['ip', '-o', '-4', 'route', 'show', 'default'], capture_output=True, text=True)
    if res.returncode == 0:
        m = re.search(r'\bdev\s+(\S+)', res.stdout)
        if m and m.group(1) != 'lo':
            return m.group(1)
    res = subprocess.run(['ip', '-o', '-4', 'addr', 'show'], capture_output=True, text=True)
    if res.returncode == 0:
        for line in res.stdout.splitlines():
            parts = line.split()
            if len(parts) >= 4 and parts[2] == 'inet' and parts[1] != 'lo':
                return parts[1]
    return 'eth0'


def print_lidar_subnet_hint(lidar_ip: str, my_ip: str) -> None:
    matched = find_same_slash24_local_ip(lidar_ip) or (my_ip if same_slash24(lidar_ip, my_ip) else None)
    if matched:
        print(style(f'检测到同 /24 网卡地址 {matched}（雷达 IP {lidar_ip}），在 Livox SDK2 / ROS2 MID-360 驱动中绑定 {matched} 即可发现雷达并接收点云。', '32'))
        return
    peer = suggest_slash24_ip(lidar_ip)
    iface = detect_active_interface(lidar_ip, my_ip)
    print(style(f'提示：当前未检测到与雷达 IP {lidar_ip} 同 /24 的本地网卡地址。', '33'))
    print('请先在 SimMaster 桌面端 / 本地引擎外设面板中开启「MID-360 激光雷达」（开启后会自动为 WSL2 网卡配置同 /24 副地址），或手动临时添加：')
    show_cmd(f'sudo ip addr replace {peer}/24 dev {shlex.quote(iface)}', '添加同 /24 副地址并在 SimMaster「主机 IP」留空或填入该地址')


def discover_mid360(host: str | None, port: int, timeout: float = 2.5) -> list[dict[str, object]]:
    targets: list[str] = []
    if host:
        targets.append(host)
    else:
        targets.append('255.255.255.255')
        gw = wsl_gateway_ip()
        if gw:
            targets.append(gw)
        targets.extend(['127.0.0.1', '127.0.0.101'])
    unique_targets = list(dict.fromkeys(targets))
    req = build_livox_request(0x0000, b'', seq=1)
    found: dict[tuple[str, int], dict[str, object]] = {}

    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe_sock:
        probe_sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        probe_sock.bind(('0.0.0.0', 0))
        listen_sock: socket.socket | None = None
        try:
            listen_sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            listen_sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            listen_sock.bind(('0.0.0.0', port))
        except OSError:
            if listen_sock is not None:
                listen_sock.close()
                listen_sock = None
        try:
            for target in unique_targets:
                with suppress(OSError):
                    probe_sock.sendto(req, (target, port))
            watch = [s for s in (probe_sock, listen_sock) if s is not None]
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline:
                remain = max(0.05, min(0.25, deadline - time.monotonic()))
                readable, _, _ = select.select(watch, [], [], remain)
                if not readable:
                    if found:
                        break
                    continue
                for sock in readable:
                    data, sender = sock.recvfrom(2048)
                    parsed = parse_livox_ack(data)
                    if not parsed or parsed[0] != 0x0000 or len(parsed[1]) < 24:
                        continue
                    payload = parsed[1]
                    ret_code, dev_type = payload[0], payload[1]
                    if ret_code != 0:
                        continue
                    sn = payload[2:18].split(b'\0', 1)[0].decode('ascii', errors='replace')
                    lidar_ip = socket.inet_ntoa(payload[18:22])
                    cmd_port = struct.unpack_from('<H', payload, 22)[0]
                    found[(lidar_ip, cmd_port)] = {
                        'sn': sn,
                        'devType': dev_type,
                        'ip': lidar_ip,
                        'cmdPort': cmd_port,
                        'sender': f'{sender[0]}:{sender[1]}',
                    }
        finally:
            if listen_sock is not None:
                listen_sock.close()
    return list(found.values())


def cmd_lidar(args) -> int:
    heading('MID-360 广播发现与实时点云 / IMU 协议诊断')
    port = args.port
    duration = max(0.5, args.duration)
    target_desc = args.host or '255.255.255.255 / WSL网关 / 127.0.0.1'
    show_cmd(
        f'python3 SimSensors.py lidar check --port {port} --duration {duration:g}'
        + (f' --host {args.host}' if args.host else ''),
        f'向 {target_desc}:{port} 发送 Livox v0 0x0000 广播发现包并监听 1Hz 主动通告',
    )

    devices = discover_mid360(args.host, port)
    if not devices:
        print(style(f'未收到 MID-360 发现响应（UDP {port}）。请确认 SimMaster 桌面端 / 本地引擎外设面板中已开启 MID-360 激光雷达。', '31'))
        return 1

    for idx, dev in enumerate(devices):
        print(style(f'发现雷达 #{idx + 1}：SN={dev["sn"]}  IP={dev["ip"]}  CmdPort={dev["cmdPort"]}  DevType={dev["devType"]}', '32'))

    primary = devices[0]
    lidar_ip = str(primary['ip'])
    cmd_port = int(primary['cmdPort'])
    my_ip = local_ip_for(lidar_ip, cmd_port)
    print_lidar_subnet_hint(lidar_ip, my_ip)
    my_ip_bytes = socket.inet_aton(my_ip)
    port_offset = cmd_port - 56100

    with (socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as cmd_sock,
          socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as pt_sock,
          socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as imu_sock):
        pt_sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 2 * 1024 * 1024)
        cmd_sock.bind(('0.0.0.0', 0))
        pt_sock.bind((my_ip if my_ip.startswith('127.') else '0.0.0.0', 0))
        imu_sock.bind((my_ip if my_ip.startswith('127.') else '0.0.0.0', 0))
        pt_port = pt_sock.getsockname()[1]
        imu_port = imu_sock.getsockname()[1]

        kv = bytearray(struct.pack('<HH', 5, 0))
        kv += struct.pack('<HH4sHH', 6, 8, my_ip_bytes, pt_port, 0)
        kv += struct.pack('<HH4sHH', 7, 8, my_ip_bytes, imu_port, 0)
        kv += struct.pack('<HHB', 0, 1, 1)
        kv += struct.pack('<HHB', 0x1A, 1, 1)
        kv += struct.pack('<HHB', 0x1C, 1, 1)
        cmd_sock.settimeout(1.2)
        cmd_sock.sendto(build_livox_request(0x0100, bytes(kv), seq=2), (lidar_ip, cmd_port))
        redirected = False
        try:
            ack_raw, _ = cmd_sock.recvfrom(2048)
            ack = parse_livox_ack(ack_raw)
            if ack and ack[0] == 0x0100 and ack[1] and ack[1][0] == 0:
                redirected = True
                print(f'已通过 SetParameters (key 6/7) 切换推流目标至 {my_ip} (点云:{pt_port}, IMU:{imu_port})')
        except socket.timeout:
            pass

        extra_sockets: list[socket.socket] = []
        watch_pt = [pt_sock]
        watch_imu = [imu_sock]
        if not redirected:
            default_pt = 56301 + port_offset
            default_imu = 56401 + port_offset
            print(style(f'提示：控制口 {lidar_ip}:{cmd_port} 未应答，自动监听默认推流口 {default_pt}/{default_imu}。', '33'))
            for target_port, bucket in ((default_pt, watch_pt), (default_imu, watch_imu)):
                try:
                    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
                    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                    s.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 2 * 1024 * 1024)
                    s.bind(('0.0.0.0', target_port))
                    extra_sockets.append(s)
                    bucket.append(s)
                except OSError:
                    pass

        pt_pkts = pt_crc_ok = pt_points = 0
        imu_pkts = imu_crc_ok = 0
        frame_counts: dict[int, int] = {}
        start = time.monotonic()
        end = start + duration
        all_socks = [*watch_pt, *watch_imu]
        try:
            while time.monotonic() < end:
                remain = max(0.01, end - time.monotonic())
                readable, _, _ = select.select(all_socks, [], [], min(0.1, remain))
                for sock in readable:
                    data, _ = sock.recvfrom(4096)
                    if len(data) < 36:
                        continue
                    crc_ok = struct.unpack_from('<I', data, 24)[0] == _crc32(data[28:])
                    data_type = data[10]
                    if sock in watch_pt and data_type in (1, 2):
                        pt_pkts += 1
                        if crc_ok:
                            pt_crc_ok += 1
                        dot_num = struct.unpack_from('<H', data, 5)[0]
                        frame_id = data[9]
                        pt_points += dot_num
                        frame_counts[frame_id] = frame_counts.get(frame_id, 0) + dot_num
                    elif sock in watch_imu and data_type == 0:
                        imu_pkts += 1
                        if crc_ok:
                            imu_crc_ok += 1
        finally:
            for s in extra_sockets:
                s.close()

    elapsed = max(0.001, time.monotonic() - start)
    total_pkts = pt_pkts + imu_pkts
    total_ok = pt_crc_ok + imu_crc_ok
    crc_pct = (100.0 * total_ok / total_pkts) if total_pkts else 0.0
    avg_frame_pts = (sum(frame_counts.values()) / len(frame_counts)) if frame_counts else 0.0
    print(f'采样时长：{elapsed:.2f} s')
    print(f'点云流：{pt_pkts} 包（{pt_pkts / elapsed:.1f} Hz），累计 {pt_points:,} 点，单帧均点数 {avg_frame_pts:,.0f}')
    print(f'IMU 流：{imu_pkts} 包（{imu_pkts / elapsed:.1f} Hz）')
    print(f'CRC32 校验：{total_ok}/{total_pkts}（{crc_pct:.1f}%）')
    if pt_pkts == 0 and imu_pkts == 0:
        print(style('未收到点云或 IMU 数据包，请确认 SimMaster 仿真正在运行且 UDP 端口未被防火墙拦截。', '31'))
        return 1
    if total_ok != total_pkts:
        print(style('存在 CRC32 校验失败的数据包！', '31'))
        return 1
    print(style('MID-360 发现、推流与 CRC32 校验全部通过。', '32'))
    return 0


# ── Interactive menu & CLI parser ────────────────────────────────────────────

def interactive_menu() -> int:
    while True:
        heading('SimSensors 外设联调菜单 (Linux / WSL2)')
        print('  1. install-deps --dry-run   检查依赖、用户组与 MVS / Aravis')
        print('  2. install-deps             安装常用调试工具并配置 MVS 引导页')
        print('  3. uvc check                检查标准 UVC 相机节点与分辨率/帧率')
        print('  4. uvc view                 实时预览标准 UVC 相机')
        print('  5. hik check                检查海康 U3V (2bdf:0001) 与 MVS / Aravis')
        print('  6. hik view                 配置 MVS 引导页并启动海康官方 MVS')
        print('  7. hik aravis               启动 Aravis 开源查看器预览海康 U3V')
        print('  8. serial check             检查 /dev/ttyACM* 与 dialout 权限')
        print('  9. serial hex               打开 16 进制串口收发终端')
        print(' 10. lidar check              MID-360 广播发现与实时点云/IMU 诊断')
        print('  0. 退出')
        try:
            choice = input('\n请选择编号 [0-10]: ').strip()
        except (EOFError, KeyboardInterrupt):
            print()
            return 0
        mapping = {
            '1': ['install-deps', '--dry-run'],
            '2': ['install-deps'],
            '3': ['uvc', 'check'],
            '4': ['uvc', 'view'],
            '5': ['hik', 'check'],
            '6': ['hik', 'view'],
            '7': ['hik', 'aravis'],
            '8': ['serial', 'check'],
            '9': ['serial', 'hex'],
            '10': ['lidar', 'check'],
        }
        if choice == '0':
            return 0
        if choice in mapping:
            main(mapping[choice])
        else:
            print('无效编号，请重试。')


def build_parser() -> argparse.ArgumentParser:
    overview = (
        'SimMaster Linux / WSL2 外设检查与调试工具\n'
        '每次执行会先打印等效底层命令，方便日常直接在终端复现。'
    )
    parser = argparse.ArgumentParser(
        prog='python3 SimSensors.py',
        description=overview,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    sub = parser.add_subparsers(dest='command')

    p_deps = sub.add_parser('install-deps', help='检查或安装常用外设调试依赖')
    p_deps.add_argument('--dry-run', action='store_true', help='仅检查并打印将执行的命令，不做修改')

    p_uvc = sub.add_parser('uvc', help='标准 USB (UVC) 相机检查、配置与预览')
    p_uvc.add_argument('uvc_action', nargs='?', choices=('check', 'config', 'view'), default='check')
    p_uvc.add_argument('-d', '--device', help='指定设备节点（如 /dev/video0 或 /dev/video_sim0）')
    p_uvc.add_argument('--width', type=int)
    p_uvc.add_argument('--height', type=int)
    p_uvc.add_argument('--fps', type=int)
    p_uvc.add_argument('--format', choices=('MJPG', 'YUYV', 'mjpg', 'yuyv'))
    p_uvc.add_argument('--exposure', type=int, help='手动曝光（100us 单位，如 20 = 2ms）')
    p_uvc.add_argument('--gain', type=int, help='手动增益（0.1dB 单位，如 60 = 6dB）')

    p_hik = sub.add_parser('hik', help='海康 USB3 Vision 相机检查、MVS 引导页配置与 MVS/Aravis 预览')
    p_hik.add_argument('hik_action', nargs='?', choices=('check', 'fix-mvs', 'view', 'aravis'), default='check')
    p_hik.add_argument('--config', help='自定义 MVS LocalConfig.ini 路径')
    p_hik.add_argument('--dry-run', action='store_true', help='仅打印将执行的 fix-mvs 命令')

    p_ser = sub.add_parser('serial', help='USB 虚拟串口 (/dev/ttyACM*) 诊断与 16 进制终端')
    p_ser.add_argument('serial_action', nargs='?', choices=('check', 'hex'), default='check')
    p_ser.add_argument('-d', '--device', help='指定串口节点（如 /dev/ttyACM0 或 /dev/ttySIM0）')
    p_ser.add_argument('-b', '--baud', type=int, default=115200, help='波特率（默认 115200）')
    p_ser.add_argument('--send', help='连接后立即发送一帧十六进制数据（如 "AA 55 01 02"）')
    p_ser.add_argument('--duration', type=float, help='非交互采样时长（秒），到达后自动退出')

    p_lidar = sub.add_parser('lidar', help='MID-360 广播发现与实时点云 / IMU 流校验')
    p_lidar.add_argument('lidar_action', nargs='?', choices=('check',), default='check')
    p_lidar.add_argument('--host', help='指定雷达 IP 或广播地址（默认自动探测广播+WSL网关+本机）')
    p_lidar.add_argument('--port', type=int, default=LIVOX_DISCOVERY_PORT, help='MID-360 发现端口（默认 56000）')
    p_lidar.add_argument('--duration', type=float, default=2.5, help='点云与 IMU 采样时长（秒，默认 2.5）')
    return parser


def main(argv: list[str] | None = None) -> int:
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    parser = build_parser()
    raw = sys.argv[1:] if argv is None else argv
    if not raw:
        if sys.stdin.isatty() and sys.stdout.isatty():
            return interactive_menu()
        parser.print_help()
        return 0
    args = parser.parse_args(raw)
    try:
        if args.command == 'install-deps':
            return cmd_install_deps(args)
        if args.command == 'uvc':
            return cmd_uvc(args)
        if args.command == 'hik':
            return cmd_hik(args)
        if args.command == 'serial':
            return cmd_serial(args)
        if args.command == 'lidar':
            return cmd_lidar(args)
        parser.print_help()
        return 0
    except KeyboardInterrupt:
        return 130
    except (OSError, RuntimeError, ValueError) as error:
        print(style(f'错误：{error}', '31'), file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
