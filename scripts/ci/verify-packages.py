"""Validate product archives and their common QEMU source distribution."""
from hashlib import sha256
import json
import os
from pathlib import Path
import plistlib
import re
import stat
import sys
from zipfile import ZipFile, ZIP_DEFLATED, ZIP_STORED

PLATFORMS = {
    'windows-x64': ('windows', 'mujoco.dll'),
    'linux-x64': ('linux', 'libmujoco.so.3.17.0'),
    'macos-arm64': ('macos', 'libmujoco.dylib'),
}
DIST = Path('release/dist')
SOURCE_URL = 'https://github.com/njupt-robomasters/SimMaster/releases/download/qemu-sources/'
SCRIPT = re.compile(r'\.(?:py[cdiowz]?|mjs|sh|bash|zsh|ps1|psm1|bat|cmd|vbs)$', re.I)
PYTHON = re.compile(r'__pycache__|pyvenv\.cfg|pyw?\.exe|(?:lib)?pythonw?(?:\d[\d.]*[td]?)?'
                    r'(?:\.(?:exe|dll|dylib|framework|zip|so[\d.]*))?', re.I)


def filenames(rid, version):
    return tuple(f'SimMaster-{component}-{version}-{rid}.zip' for component in ('Desktop', 'Engine'))


def source_name(source_id):
    return f'SimMaster-QEMU-Source-{source_id[:8]}.zip'


def notice_id(notice):
    lines = notice.decode().splitlines()
    ids = [line.removeprefix('Source SHA-256 ') for line in lines if line.startswith('Source SHA-256 ')]
    if len(ids) != 1 or not re.fullmatch(r'[0-9a-f]{64}', ids[0]):
        raise ValueError('Invalid QEMU source fingerprint')
    links = [line for line in lines if line.startswith('Corresponding source: ')]
    if links != ['Corresponding source: ' + SOURCE_URL + source_name(ids[0])]:
        raise ValueError('Incorrect QEMU source URL')
    return ids[0]


def verify_source(archive, source_id):
    with ZipFile(archive) as zf:
        manifest = json.loads(zf.read('SOURCES.json'))
        declared = manifest.pop('id')
        fingerprint = sha256(json.dumps(manifest, separators=(',', ':'), ensure_ascii=False).encode()).hexdigest()
        if (fingerprint != source_id or declared != source_id or notice_id(zf.read('NOTICE')) != source_id
                or set(manifest['platforms']) != set(PLATFORMS) or archive.name != source_name(source_id)):
            raise ValueError('QEMU source archive does not match the packaged products')
        names = zf.namelist()
        if len(names) != len(set(names)) or any(i.compress_type != ZIP_DEFLATED for i in zf.infolist()):
            raise ValueError('Duplicate or incorrectly compressed QEMU source entry')
        required = ['BUILDING.md', 'COPYING', 'COPYING.LIB', 'scripts/build-qemu.mjs',
                    *[f'LICENSES/{key}.txt' for key in ('dtc', 'ffi', 'glib', 'intl', 'pcre', 'pkgconf')],
                    'backend/qemu/machine.c', 'scripts/__tests__/qemu-harness.mjs']
        files = manifest['files']
        if (any(name not in names or not zf.getinfo(name).file_size for name in required)
                or {f['key'] for f in files if 'key' in f} != {'qemu', 'dtc', 'pcre', 'ffi', 'glib', 'intl', 'pkgconf'}
                or not any(Path(f['name']).name.startswith('board-') and f['name'].endswith('.json') for f in files)
                or not any(f['name'].endswith('.test.mjs') for f in files)):
            raise ValueError('Missing QEMU sources')
        for entry in files:
            with zf.open(entry['name']) as stream:
                if checksum(stream) != entry['sha256']:
                    raise ValueError('QEMU source checksum mismatch for ' + entry['name'])


def verify_runtime_paths(archive, entries):
    for file in entries:
        parent = ''
        for part in file.replace('\\', '/').split('/'):
            if (SCRIPT.search(part) or PYTHON.fullmatch(part) or
                    (part.lower() == 'scripts' and parent != 'openocd_proxy')):
                raise ValueError(f'{archive}: forbidden runtime script or interpreter {file}')
            parent = part


def verify_names(expected):
    actual = {file.name for file in DIST.iterdir() if file.name != 'SHA256SUMS.txt'}
    if actual != expected:
        raise ValueError(f'Archive mismatch, missing {expected - actual}, unexpected {actual - expected}')
    for name in expected:
        with (DIST / name).open('rb') as stream:
            if stream.read(4) != b'PK\x03\x04':
                raise ValueError(f'Invalid ZIP local file header in {name}')
        with ZipFile(DIST / name) as archive:
            entries = archive.namelist()
            if not entries:
                raise ValueError(f'Empty ZIP in {name}')
            # The upstream QEMU source distribution includes its own build tools.
            # Inspect every runnable product, including Web in release-only CI.
            if not name.startswith('SimMaster-QEMU-Source-'):
                verify_runtime_paths(name, entries)


def checksum(stream):
    digest = sha256()
    for chunk in iter(lambda: stream.read(1024 * 1024), b''):
        digest.update(chunk)
    return digest.hexdigest()


def release_checksums(tag, excluded=()):
    if not tag.startswith('v'):
        raise ValueError('Expected a release tag')
    unknown = set(excluded) - set(PLATFORMS)
    if unknown:
        raise ValueError(f'Unknown excluded platform(s): {sorted(unknown)}')
    platforms = [rid for rid in PLATFORMS if rid not in excluded]
    if not platforms:
        raise ValueError('At least one native platform must be included')
    expected = {f'SimMaster-Web-{tag}.zip'}
    for rid in platforms:
        expected.update(filenames(rid, tag))
    verify_names(expected)
    ids = set()
    for rid in platforms:
        for name in filenames(rid, tag):
            with ZipFile(DIST / name) as zf:
                [notice] = [file for file in zf.namelist() if ('/' + file).endswith('/licenses/qemu.txt')]
                ids.add(notice_id(zf.read(notice)))
    if len(ids) != 1:
        raise ValueError('Platforms have different QEMU source fingerprints')
    source_id = ids.pop()
    verify_source(Path('release/sources') / source_name(source_id), source_id)
    if os.getenv('GITHUB_OUTPUT'):
        with open(os.environ['GITHUB_OUTPUT'], 'a', encoding='utf-8') as output:
            output.write(f'source_id={source_id}\nsource_name={source_name(source_id)}\n')
    rows = []
    for name in sorted(expected):
        with (DIST / name).open('rb') as stream:
            digest = checksum(stream)
        rows.append(f'{digest}  {name}\n')
    (DIST / 'SHA256SUMS.txt').write_text(''.join(rows), encoding='utf-8')


def unpacked_file(archive, relative):
    # publishUnpackedArtifact preserves earlier copies and touches the new directory.
    pattern = re.compile(re.escape(archive.stem) + r'(?:-([2-9]|[1-9][0-9]))?')
    candidates = []
    for directory in Path('release/unpacked').iterdir():
        match = pattern.fullmatch(directory.name)
        if match and (directory / relative).is_file():
            candidates.append((directory.stat().st_mtime_ns, int(match[1] or 1), directory / relative))
    if not candidates:
        raise ValueError(f'{archive}: missing unpacked {relative}')
    return max(candidates)[2]


def verify_robot_layers(zf, root):
    """Check the staged desktop index, including any factory firmware overrides."""
    manifest = json.loads(zf.read(root + 'manifest.json'))
    entries = {f['path']: f for f in manifest['files'] if f['path'].startswith('robots/')}
    actual = {path.removeprefix(root) for path in zf.namelist() if path.startswith(root + 'robots/')}
    if actual != entries.keys():
        raise ValueError(f'Robot files differ from the asset index: {actual ^ entries.keys()}')
    scenarios = json.loads(Path('scripts/fixtures/mcu-scenarios.json').read_text(encoding='utf-8'))
    required = {item['profile']: sorted(item['rmppApps']) for item in scenarios}
    if not required or len(required) != len(scenarios):
        raise ValueError('Missing or duplicate official MCU scenarios')
    bodies, local, declared, images = set(), set(), set(), set()
    for path, entry in entries.items():
        _, profile, name = path.split('/', 2)
        body_id = 'robot_' + profile
        extension = name.startswith('local/')
        bundle = manifest['bundles'][entry['bundleId']]
        expected = ('robot-local:' + profile, 'robot-local', [body_id]) if extension else (body_id, 'robot', ['core'])
        if profile == 'shared':
            if not re.fullmatch(r'(armor-module\.glb|armor-matrix\.png|rear-led\.glb|(?:drivers|controllers)/[\w-][\w.-]*\.js)', name):
                raise ValueError(f'Unexpected shared file: {path}')
            expected = ('core', 'core', [])
        if (entry['bundleId'], bundle['kind'], bundle['dependencies']) != expected:
            raise ValueError(f'Wrong robot layer: {path}')
        info = zf.getinfo(root + path)
        if stat.S_ISLNK(info.external_attr >> 16) or info.file_size != entry['sizeBytes']:
            raise ValueError(f'Invalid indexed robot file: {path}')
        with zf.open(info) as stream:
            if checksum(stream) != entry['sha256']:
                raise ValueError(f'Robot SHA-256 mismatch: {path}')
        if name == 'robot.json':
            bodies.add(profile)
        if name == 'local/ecu.json':
            local.add(profile)
            ecu = json.loads(zf.read(info))
            if ecu['schemaVersion'] != 2 or not 1 <= len(ecu['boards']) <= 32:
                raise ValueError(f'Invalid local ECU: {path}')
            if profile in required and sorted(b['boardId'] for b in ecu['boards']) != required[profile]:
                raise ValueError(f'Incomplete official board set: {profile}')
            for board in ecu['boards']:
                firmware = board['firmwarePath']
                if not re.fullmatch(r'local/firmware/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,123}\.elf', firmware):
                    raise ValueError(f'Wrong factory firmware path: {firmware}')
                declared.add(f'robots/{profile}/{firmware}')
        elif not extension and (name.split('/')[-1].lower() in {'ecu.json', 'motors.json', 'supercaps.json'}
                                or {'local', 'firmware'} & set(name.lower().split('/'))
                                or name.lower().endswith('.board.json')):
            raise ValueError(f'Outdated ECU layout: {path}')
        if name.lower().endswith('.elf'):
            images.add(path)
            if (not 0 < info.file_size < 500000 or stat.S_IMODE(info.external_attr >> 16) != 0o444
                    or not info.external_attr & 1):
                raise ValueError(f'Invalid read-only factory image: {path}')
    for path in entries:
        _, profile, name = path.split('/', 2)
        if profile == 'shared':
            continue
        if profile not in bodies or (name.startswith('local/') and name != 'local/controller.js' and profile not in local):
            raise ValueError(f'Incomplete robot layer: {path}')
    if declared != images:
        raise ValueError(f'Firmware differs from the ECU: {declared ^ images}')
    if missing := required.keys() - local:
        raise ValueError(f'Missing official MCU profiles: {sorted(missing)}')


def verify_archive(archive, rid, version, standalone):
    platform, mujoco = PLATFORMS[rid]
    mac = platform == 'macos'
    ext = '.exe' if platform == 'windows' else ''
    resources = 'SimMaster.app/Contents/Resources/' if mac else 'resources/'
    legal = resources if mac and not standalone else ''
    engine = '' if standalone else resources + 'engine/'
    runtime = engine + 'runtime/'
    proxy = 'openocd_proxy/'
    launcher = engine + 'SimMaster Engine.app/Contents/'
    required = [
        legal + 'LICENSE', legal + 'THIRD-PARTY-LICENSES.md',
        proxy + 'scripts/interface/simmaster.cfg', proxy + 'scripts/target/stm32f4x.cfg',
        proxy + 'scripts/target/stm32h7x.cfg',
        runtime + 'manifests/camera-hikvision-u3v.xml', runtime + mujoco,
        engine + 'licenses/engine.txt', engine + 'licenses/qemu.txt', engine + 'licenses/render.txt',
        *[runtime + 'manifests/' + board.name for board in Path('backend/engine/manifests').glob('board-*.json')],
    ]
    binaries = [engine + 'SimMaster.Engine' + ext, proxy + 'bin/openocd' + ext,
                runtime + 'render' + ext, runtime + 'qemu' + ext]
    if mac:
        required.extend([launcher + 'Info.plist', launcher + '_CodeSignature/CodeResources'])
        binaries.append(launcher + 'MacOS/SimMaster Engine')
    if ext:
        required.extend([runtime + 'dxcompiler.dll', runtime + 'dxil.dll'])
    forbidden = ['Launch-SimMaster.cmd', 'LICENSES.chromium.html', 'package-manifest.json',
                 runtime + 'genicam.xml', runtime + 'mujoco/VERSION', runtime + 'mujoco/LICENSE',
                 runtime + 'qemu/NOTICE', runtime + 'qemu/COPYING', runtime + 'qemu/COPYING.LIB']
    invalid_dirs = ['user_data/', engine + 'user_data/', engine + 'cmake/', runtime + 'sensors/',
                    runtime + 'boards/', runtime + 'mujoco/', runtime + 'qemu/', runtime + 'render/',
                    runtime + 'assets/', runtime + 'cmake/', runtime + 'out/', 'scripts/']
    if standalone:
        invalid_dirs.extend(['resources/', 'desktop/'])
    else:
        binaries.append('SimMaster.app/Contents/MacOS/SimMaster' if mac else 'SimMaster' + ext)
        invalid_dirs.extend([resources + 'runtime/', resources + 'app/resources/', engine + 'openocd_proxy/'])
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
        forbidden.extend(name.rstrip('/') for name in invalid_dirs if name.rstrip('/') not in binaries)
        invalid = [name for name in entries if name in forbidden or name.startswith(tuple(invalid_dirs))]
        if invalid:
            raise ValueError(f'{archive}: forbidden entries {invalid[:5]}')
        for name, info in entries.items():
            if name == runtime + 'CMakeCache.txt':
                raise ValueError(f'{archive}: CMake files leaked')
            mode = info.external_attr >> 16
            if not ext and name in binaries and not mode & 0o111:
                raise ValueError(f'{archive}: {name} lacks executable permission')
            compressed = ZIP_STORED if '/assets/audio/' in '/' + name or stat.S_ISLNK(mode) else ZIP_DEFLATED
            if info.compress_type != compressed:
                raise ValueError(f'{archive}: incorrect compression for {name}')
        if mac:
            info = plistlib.loads(zf.read(launcher + 'Info.plist'))
            schemes = [scheme for item in info.get('CFBundleURLTypes', []) for scheme in item.get('CFBundleURLSchemes', [])]
            if info.get('CFBundleExecutable') != 'SimMaster Engine' or schemes != ['simmaster-engine']:
                raise ValueError(f'{archive}: invalid Engine launcher registration')
        configs = Path('backend/engine/openocd/scripts')
        scripts = json.loads((configs.parent / 'runtime.json').read_text(encoding='utf-8'))
        expected = {proxy + 'scripts/' + name for name in scripts}
        if expected != {name for name in entries if name.startswith(proxy + 'scripts/')}:
            raise ValueError(f'{archive}: unexpected OpenOCD files')
        for name in scripts:
            if zf.read(proxy + 'scripts/' + name) != (configs / name).read_bytes():
                raise ValueError(f'{archive}: stale OpenOCD file {name}')
        for name in ('LICENSE', 'THIRD-PARTY-LICENSES.md'):
            if zf.read(legal + name) != Path(name).read_bytes() or zf.read(engine + name) != Path(name).read_bytes():
                raise ValueError(f'{archive}: stale license {name}')
        if not standalone:
            verify_robot_layers(zf, resources + 'app/web/assets/')
            manifest = json.loads(zf.read(resources + 'package-manifest.json'))
            if manifest['rid'] != rid or manifest['releaseVersion'] != version:
                raise ValueError(f'{archive}: unexpected build identity')
            if version.startswith('v') and manifest['version'] != version[1:]:
                raise ValueError(f'{archive}: tag and application versions differ')
            app = json.loads(zf.read(resources + 'app/package.json'))
            if app['version'] != manifest['version']:
                raise ValueError(f'{archive}: inconsistent application version')
            web = Path('build/web')
            if not (web / 'index.html').is_file():
                raise ValueError('Missing tested Web bundle')
            for source in web.rglob('*'):
                if source.is_file() and source.read_bytes() != zf.read(resources + 'app/web/' + source.relative_to(web).as_posix()):
                    raise ValueError(f'{archive}: Web bundle differs from the tested artifact at {source}')
        publish = Path('build') / rid / 'engine' / 'engine'
        if zf.read(engine + 'SimMaster.Engine' + ext) != (publish / ('SimMaster.Engine' + ext)).read_bytes():
            raise ValueError(f'{archive}: unexpected Engine executable')
        if mac:
            launcher_binary = 'SimMaster Engine.app/Contents/MacOS/SimMaster Engine'
            if zf.read(engine + launcher_binary) != (publish / launcher_binary).read_bytes():
                raise ValueError(f'{archive}: unexpected Engine launcher executable')
        renderer = runtime + 'render' + ext
        unpacked = unpacked_file(archive, renderer)
        if zf.read(renderer) != unpacked.read_bytes():
            raise ValueError(f'{archive}: render differs from the unpacked product')
        if not mac and zf.read(renderer) != (Path('build') / rid / 'render' / ('render' + ext)).read_bytes():
            raise ValueError(f'{archive}: unexpected render binary')
        print(f'Verified {archive} ({len(entries)} entries)')
        engine_hashes = {}
        proxy_hashes = {}
        for name in entries:
            if name.startswith(proxy):
                with zf.open(name) as stream:
                    proxy_hashes[name[len(proxy):]] = checksum(stream)
            elif name.startswith(engine):
                with zf.open(name) as stream:
                    engine_hashes[name[len(engine):]] = checksum(stream)
        return zf.read(engine + 'licenses/qemu.txt'), engine_hashes, proxy_hashes


def verify_platform(rid, version, mode=None):
    if os.getenv('GITHUB_REF_TYPE') == 'tag' and os.getenv('GITHUB_REF_NAME') != version:
        raise ValueError('Package name does not match the tag')
    if mode not in (None, '--products-only'):
        raise ValueError(f'Unknown verification option: {mode}')
    desktop, engine = filenames(rid, version)
    expected = {desktop, engine}
    if not mode:
        [source] = DIST.glob('SimMaster-QEMU-Source-*.zip')
        expected.add(source.name)
    web = f'SimMaster-Web-{version}.zip'
    if (DIST / web).is_file():
        expected.add(web)  # Local build all includes the static Web package.
    verify_names(expected)
    desktop_notice, nested, desktop_proxy = verify_archive(DIST / desktop, rid, version, False)
    engine_notice, standalone, standalone_proxy = verify_archive(DIST / engine, rid, version, True)
    if nested != standalone:
        changed = sorted(name for name in set(nested) | set(standalone) if nested.get(name) != standalone.get(name))
        raise ValueError(f'Embedded engine differs from standalone at {changed[:5]}')
    if desktop_proxy != standalone_proxy:
        changed = sorted(name for name in set(desktop_proxy) | set(standalone_proxy)
                         if desktop_proxy.get(name) != standalone_proxy.get(name))
        raise ValueError(f'Desktop openocd_proxy differs from standalone at {changed[:5]}')
    source_id = notice_id(desktop_notice)
    if source_id != notice_id(engine_notice):
        raise ValueError('QEMU source fingerprints differ')
    if not mode:
        verify_source(source, source_id)


if __name__ == '__main__':
    if sys.argv[1] == '--source':
        verify_source(Path(sys.argv[2]), sys.argv[3])
    elif sys.argv[1] == '--release':
        excluded = []
        args = sys.argv[3:]
        index = 0
        while index < len(args):
            if args[index] == '--exclude' and index + 1 < len(args):
                excluded.extend(part for part in args[index + 1].split(',') if part)
                index += 2
            else:
                raise ValueError(f'Unexpected argument: {args[index]}')
        release_checksums(sys.argv[2], excluded)
    else:
        verify_platform(*sys.argv[1:])
