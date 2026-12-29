"""Validate shipped archives and the release manifest, including architecture-specific QEMU sources."""
from hashlib import sha256
import json
import os
from pathlib import Path
import stat
import sys
from zipfile import ZipFile, ZIP_DEFLATED, ZIP_STORED

PLATFORMS = {
    'win-x64': ('windows', 'mujoco.dll'),
    'linux-x64': ('linux', 'libmujoco.so'),
    'osx-arm64': ('macos', 'libmujoco.dylib'),
}
DIST = Path('release/dist')


def filenames(rid, version):
    stem = f'SimMaster-{version}-{rid}'
    return (stem + '.zip', f'SimMaster-Engine-{version}-{rid}.zip', stem + '-qemu-source.zip')


def verify_names(expected):
    actual = {file.name for file in DIST.iterdir() if file.name != 'SHA256SUMS.txt'}
    if actual != expected:
        raise ValueError(f'Archive mismatch, missing {expected - actual}, unexpected {actual - expected}')
    for name in expected:
        with (DIST / name).open('rb') as stream:
            if stream.read(4) != b'PK\x03\x04':
                raise ValueError(f'Invalid ZIP local file header in {name}')
        with ZipFile(DIST / name) as archive:
            if not archive.namelist():
                raise ValueError(f'Empty ZIP in {name}')


def checksum(stream):
    digest = sha256()
    for chunk in iter(lambda: stream.read(1024 * 1024), b''):
        digest.update(chunk)
    return digest.hexdigest()


def release_checksums(tag):
    if not tag.startswith('v'):
        raise ValueError('Expected a release tag')
    expected = {f'SimMaster-{tag}-web.zip'}
    for rid in PLATFORMS:
        expected.update(filenames(rid, tag))
    verify_names(expected)
    rows = []
    for name in sorted(expected):
        with (DIST / name).open('rb') as stream:
            digest = checksum(stream)
        rows.append(f'{digest}  {name}\n')
    (DIST / 'SHA256SUMS.txt').write_text(''.join(rows), encoding='utf-8')


def verify_archive(archive, rid, version, standalone):
    platform, mujoco = PLATFORMS[rid]
    mac = platform == 'macos'
    ext = '.exe' if platform == 'windows' else ''
    resources = 'SimMaster.app/Contents/Resources/' if mac else 'resources/'
    legal = resources if mac and not standalone else ''
    runtime = 'runtime/' if standalone else resources + 'runtime/'
    engine = '' if standalone else runtime + 'engine/'
    render = '' if standalone else runtime + 'render/'
    proxy = (runtime if mac or standalone else '') + 'openocd_proxy/'
    attach = runtime + 'scripts/usbip_attach.py'
    should_attach = standalone or not mac
    required = [
        legal + 'LICENSE', legal + 'THIRD-PARTY-LICENSES.md',
        proxy + 'scripts/interface/simmaster.cfg',
        proxy + 'scripts/target/stm32f4x.cfg', proxy + 'scripts/target/stm32h7x.cfg',
        engine + 'SimMaster.Engine.dll', engine + 'SimMaster.OpenOcd.dll',
        engine + 'SimMaster.OpenOcd.deps.json', engine + 'SimMaster.OpenOcd.runtimeconfig.json',
        runtime + 'mujoco/' + mujoco, runtime + 'mujoco/VERSION',
        *[runtime + 'renode/' + name for name in [
            '.renode-root', 'index.html', 'tests/example.robot', 'tools/NativeInterface/example/.clang-format',
            'SimMaster.RenodePlugins.dll', 'f407.repl', 'h723.repl', 'scripts/monitor.py',
        ]],
        *[runtime + 'qemu/' + name for name in ['COPYING', 'COPYING.LIB', 'NOTICE', 'LICENSES/dtc.txt']],
    ]
    binaries = [
        engine + 'SimMaster.Engine' + ext, proxy + 'bin/openocd' + ext, render + 'render' + ext,
        runtime + 'qemu/qemu-system-arm' + ext, runtime + 'renode/renode' + ext,
    ]
    if should_attach:
        binaries.append(attach)
    if platform == 'linux':
        binaries.extend([engine + 'sim-child', runtime + 'renode/renode-test'])
    if ext:
        required.extend([render + 'dxcompiler.dll', render + 'dxil.dll'])
    forbidden = [
        'Launch-SimMaster.cmd', 'LICENSES.chromium.html',
        engine + 'SimMaster.OpenOcd.exe', engine + 'SimMaster.OpenOcd',
        *[legal + 'licenses/' + name for name in ['LICENSE', 'THIRD-PARTY-LICENSES.md', 'NOTICE.txt']],
    ]
    invalid_dirs = [runtime + 'sensors/', render + 'assets/', render + 'cmake/', render + 'out/']
    if standalone:
        required.append('package-manifest.json')
        binaries.append('openocd_proxy' + ext)
        invalid_dirs.extend(['resources/', 'desktop/', 'scripts/'])
        required.extend('runtime/boards/' + board.name for board in Path('backend/SimMaster.Core/Boards').glob('*.board.json'))
    else:
        forbidden.append('package-manifest.json')
        binaries.append('SimMaster.app/Contents/MacOS/SimMaster' if mac else 'SimMaster' + ext)
        invalid_dirs.extend([engine + 'runtime/', resources + 'app/resources/'])
        required.extend([
            legal + 'licenses/chromium.html', legal + 'licenses/electron-LICENSE.txt',
            resources + 'app/package.json', resources + 'package-manifest.json', resources + 'app/icons/icon.png',
        ])
        if ext:
            required.append(resources + 'app/icons/icon.ico')
    with ZipFile(archive) as zf:
        entries = {info.filename: info for info in zf.infolist()}
        if len(entries) != len(zf.infolist()):
            raise ValueError(f'{archive}: duplicate ZIP entries')
        missing = [name for name in required + binaries if name not in entries or entries[name].file_size == 0]
        if missing:
            raise ValueError(f'{archive}: missing or empty {missing}')
        forbidden.extend(name.rstrip('/') for name in invalid_dirs)
        invalid = [name for name in entries if name in forbidden or name.startswith(tuple(invalid_dirs))]
        if invalid:
            raise ValueError(f'{archive}: forbidden entries {invalid[:5]}')
        for name, info in entries.items():
            if name == render + 'CMakeCache.txt':
                raise ValueError(f'{archive}: CMake files leaked')
            mode = info.external_attr >> 16
            if not ext and name in binaries and not mode & 0o111:
                raise ValueError(f'{archive}: {name} lacks executable permission')
            compressed = ZIP_STORED if '/assets/audio/' in '/' + name or stat.S_ISLNK(mode) else ZIP_DEFLATED
            if info.compress_type != compressed:
                raise ValueError(f'{archive}: incorrect compression for {name}')
        attached = [name for name in entries if name.split('/')[-1].lower() == 'usbip_attach.py']
        if attached != ([attach] if should_attach else []):
            raise ValueError(f'{archive}: unexpected USB/IP layout {attached}')
        configs = Path('backend/SimMaster.OpenOcd/scripts')
        for source in configs.rglob('*'):
            if source.is_file():
                dest = proxy + 'scripts/' + source.relative_to(configs).as_posix()
                if zf.read(dest) != source.read_bytes():
                    raise ValueError(f'{archive}: stale OpenOCD file {dest}')
        portable = Path('tools') / platform / 'renode'
        if not (portable / '.renode-root').is_file():
            raise ValueError('Missing reference Renode distribution')
        for source in portable.rglob('*'):
            dest = runtime + 'renode/' + source.relative_to(portable).as_posix()
            if source.is_symlink():
                if (dest not in entries or not stat.S_ISLNK(entries[dest].external_attr >> 16)
                        or zf.read(dest).decode() != os.readlink(source)):
                    raise ValueError(f'{archive}: incorrect portable Renode symlink {dest}')
            elif source.is_file():
                if dest not in entries or entries[dest].file_size != source.stat().st_size:
                    raise ValueError(f'{archive}: incomplete portable Renode file {dest}')
                with zf.open(dest) as packaged, source.open('rb') as original:
                    if checksum(packaged) != checksum(original):
                        raise ValueError(f'{archive}: changed portable Renode file {dest}')
        manifest = json.loads(zf.read(('' if standalone else resources) + 'package-manifest.json'))
        if manifest['rid'] != rid or manifest['releaseVersion'] != version:
            raise ValueError(f'{archive}: unexpected build identity')
        if version.startswith('v') and manifest['version'] != version[1:]:
            raise ValueError(f'{archive}: tag and application versions differ')
        if standalone:
            if manifest['kind'] != 'standalone':
                raise ValueError(f'{archive}: invalid Engine manifest')
        else:
            app = json.loads(zf.read(resources + 'app/package.json'))
            if app['version'] != manifest['version']:
                raise ValueError(f'{archive}: inconsistent application version')
            web = Path('build/web')
            if not (web / 'index.html').is_file():
                raise ValueError('Missing tested Web bundle')
            for source in web.rglob('*'):
                if source.is_file() and source.read_bytes() != zf.read(resources + 'app/web/' + source.relative_to(web).as_posix()):
                    raise ValueError(f'{archive}: Web bundle differs from the tested artifact at {source}')
        publish = Path('build/backend') / rid / 'publish'
        if zf.read(engine + 'SimMaster.Engine.dll') != (publish / 'SimMaster.Engine.dll').read_bytes():
            raise ValueError(f'{archive}: unexpected Engine assembly')
        renderer = render + 'render' + ext
        unpacked = Path('release/unpacked') / archive.stem / renderer
        if zf.read(renderer) != unpacked.read_bytes():
            raise ValueError(f'{archive}: render differs from the unpacked product')
        if not mac and zf.read(renderer) != (Path('build/render') / rid / ('render' + ext)).read_bytes():
            raise ValueError(f'{archive}: unexpected render binary')
        print(f'Verified {archive} ({len(entries)} entries)')
        return zf.read(runtime + 'qemu/NOTICE')


def verify_platform(rid, version):
    if os.getenv('GITHUB_REF_TYPE') == 'tag' and os.getenv('GITHUB_REF_NAME') != version:
        raise ValueError('Package name does not match the tag')
    desktop, engine, source = filenames(rid, version)
    verify_names({desktop, engine, source})
    desktop_notice = verify_archive(DIST / desktop, rid, version, False)
    engine_notice = verify_archive(DIST / engine, rid, version, True)
    with ZipFile(DIST / source) as zf:
        manifest = json.loads(zf.read('SOURCES.json'))
        notice = zf.read('NOTICE')
        if (desktop_notice != notice or engine_notice != notice or manifest['rid'] != rid or
                ('Source SHA-256 ' + manifest['id']) not in notice.decode().splitlines()):
            raise ValueError('QEMU source archive does not match the packaged platform')
        if not manifest['files']:
            raise ValueError('Missing QEMU sources')
        for entry in manifest['files']:
            with zf.open(entry['name']) as stream:
                digest = checksum(stream)
            if digest != entry['sha256']:
                raise ValueError('QEMU source checksum mismatch for ' + entry['name'])


if __name__ == '__main__':
    if sys.argv[1] == '--release':
        release_checksums(sys.argv[2])
    else:
        verify_platform(*sys.argv[1:])
