"""Test the release manifest against real ZIPs before building large native products."""
from hashlib import sha256
import json
import os
from pathlib import Path
import plistlib
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED, ZIP_STORED

ROOT = Path(__file__).resolve().parents[2]
VERIFIER = ROOT / 'scripts/ci/verify-packages.py'


def source_fixture(directory, fault=None):
    directory.mkdir(parents=True, exist_ok=True)
    files = [{'name': name, 'sha256': sha256(b'code').hexdigest()} for name in (
        'backend/qemu/machine.c', 'scripts/build-qemu.mjs', 'scripts/__tests__/qemu-harness.mjs',
        'scripts/__tests__/qemu-machine.test.mjs', 'backend/engine/manifests/board-demo.json')]
    files.extend(dict(name='upstream/' + key, key=key, sha256=sha256(b'code').hexdigest())
                 for key in ('qemu', 'dtc', 'pcre', 'ffi', 'glib', 'intl', 'pkgconf'))
    plan = dict(version='9.2.4', platforms=['macos-arm64', 'linux-x64', 'windows-x64'], files=files)
    source_id = sha256(json.dumps(plan, separators=(',', ':')).encode()).hexdigest()
    name = f'SimMaster-QEMU-Source-{source_id[:8]}.zip'
    link = 'https://github.com/njupt-robomasters/SimMaster/releases/download/qemu-sources/' + name
    notice = f'Corresponding source: {link}\nSource SHA-256 {source_id}\n'.encode()
    with ZipFile(directory / name, 'w', ZIP_DEFLATED, compresslevel=6) as archive:
        for file in files:
            archive.writestr(file['name'], b'corrupt' if fault == 'source' else b'code')
        for key in ('dtc', 'ffi', 'glib', 'intl', 'pcre', 'pkgconf'):
            archive.writestr(f'LICENSES/{key}.txt', 'fixture')
        for file in ('COPYING', 'COPYING.LIB', 'BUILDING.md'):
            archive.writestr(file, 'fixture')
        if fault == 'fingerprint':
            plan['version'] = 'other'
        archive.writestr('SOURCES.json', json.dumps(dict(plan, id=source_id)))
        archive.writestr('NOTICE', notice)
    return notice.replace(b'qemu-sources/', b'other/') if fault == 'link' else notice


class ReleaseTest(unittest.TestCase):
    def setUp(self):
        work = ROOT / 'tmp' / 'ci'
        work.mkdir(parents=True, exist_ok=True)
        scratch = TemporaryDirectory(prefix='发布 验收-', dir=work)
        self.addCleanup(scratch.cleanup)
        self.base = Path(scratch.name)
        self.dist = self.base / 'release' / 'dist'
        self.dist.mkdir(parents=True)
        self.tag = 'v1.2.3-rc.1'
        self.sources = self.base / 'release' / 'sources'
        self.notice = source_fixture(self.sources)
        self.names = [f'SimMaster-Web-{self.tag}.zip']
        for rid in ('linux-x64', 'windows-x64', 'macos-arm64'):
            self.names.extend([
                f'SimMaster-Desktop-{self.tag}-{rid}.zip',
                f'SimMaster-Engine-{self.tag}-{rid}.zip',
            ])
        for name in self.names:
            with ZipFile(self.dist / name, 'w', ZIP_DEFLATED, compresslevel=6) as package:
                package.writestr('fixture', name)
                if not name.startswith('SimMaster-Web-'):
                    package.writestr('licenses/qemu.txt', self.notice)

    def verify(self, *extra):
        env = {**os.environ, 'GITHUB_OUTPUT': str(self.base / 'outputs')}
        return subprocess.run([sys.executable, VERIFIER, '--release', self.tag, *extra], env=env,
                              cwd=self.base, capture_output=True, text=True, timeout=10)

    def test_checksums_match_seven_products_and_exclude_shared_source(self):
        result = self.verify()
        self.assertEqual(result.returncode, 0, result.stderr)
        expected = [f'{sha256((self.dist / name).read_bytes()).hexdigest()}  {name}' for name in sorted(self.names)]
        self.assertEqual((self.dist / 'SHA256SUMS.txt').read_text().splitlines(), expected)
        [source] = self.sources.glob('*.zip')
        self.assertIn('source_name=' + source.name, (self.base / 'outputs').read_text())
        source.rename(self.dist / source.name)
        self.assertIn('Archive mismatch', self.verify().stderr)

    def test_release_rejects_platform_with_same_prefix_and_another_full_fingerprint(self):
        altered = self.notice[:-3] + (b'ff\n' if self.notice[-3:] != b'ff\n' else b'00\n')
        with ZipFile(self.dist / self.names[-1], 'w', ZIP_DEFLATED) as package:
            package.writestr('licenses/qemu.txt', altered)
        self.assertIn('different QEMU source fingerprints', self.verify().stderr)

    def test_checksums_can_exclude_optional_platform(self):
        kept = []
        for name in self.names:
            if name.endswith('-macos-arm64.zip'):
                (self.dist / name).unlink()
            else:
                kept.append(name)
        result = self.verify('--exclude', 'macos-arm64')
        self.assertEqual(result.returncode, 0, result.stderr)
        expected = [f'{sha256((self.dist / name).read_bytes()).hexdigest()}  {name}' for name in sorted(kept)]
        self.assertEqual((self.dist / 'SHA256SUMS.txt').read_text().splitlines(), expected)
        # Reject unexpected excluded platform archive or unknown RID.
        with ZipFile(self.dist / f'SimMaster-Desktop-{self.tag}-macos-arm64.zip', 'w', ZIP_DEFLATED) as pkg:
            pkg.writestr('fixture', 'extra')
        self.assertNotEqual(self.verify('--exclude', 'macos-arm64').returncode, 0)
        self.assertNotEqual(self.verify('--exclude', 'unknown-rid').returncode, 0)

    def test_wrong_platform_or_version_is_rejected_even_with_the_same_count(self):
        (self.dist / self.names[2]).rename(self.dist / 'SimMaster-Engine-v1.2.0-linux-x64.zip')
        result = self.verify()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Archive mismatch', result.stderr)

    def test_invalid_header_or_truncated_zip_is_rejected(self):
        for payload in [b'not a ZIP', b'PK\x03\x04incomplete']:
            with self.subTest(payload=payload):
                (self.dist / self.names[0]).write_bytes(payload)
                self.assertNotEqual(self.verify().returncode, 0)
                self.assertFalse((self.dist / 'SHA256SUMS.txt').exists())

    def test_python_allowed_only_in_upstream_source_archive(self):
        with ZipFile(next(self.sources.glob('*.zip')), 'a', ZIP_DEFLATED) as package:
            package.writestr('upstream/meson.py', 'source')
        self.assertEqual(self.verify().returncode, 0)
        for name, file in [
            (self.names[0], 'assets/tool.Py'),
            (self.names[1], 'resources/app/modules/__pycache__/index.pyc'),
            (self.names[2], 'runtime/libpython3.12.so.1.0'),
            (self.names[5], 'runtime/python312.dll'),
            (self.names[5], 'runtime/py.exe'),
            (self.names[6], 'Python.framework/Versions/Current/Python'),
        ]:
            with self.subTest(file=file):
                with ZipFile(self.dist / name, 'w', ZIP_DEFLATED) as package:
                    package.writestr(file, 'unexpected')
                self.assertIn('forbidden runtime script or interpreter', self.verify().stderr)
                with ZipFile(self.dist / name, 'w', ZIP_DEFLATED) as package:
                    package.writestr('fixture', name)
                    if name != self.names[0]:
                        package.writestr('licenses/qemu.txt', self.notice)


class ProductTest(unittest.TestCase):
    """Exercise the same CLI as the three native runners with tiny, portable fixtures."""

    def setUp(self):
        work = ROOT / 'tmp' / 'ci'
        work.mkdir(parents=True, exist_ok=True)
        scratch = TemporaryDirectory(prefix='平台 验收-', dir=work)
        self.addCleanup(scratch.cleanup)
        self.base = Path(scratch.name)
        self.tag = 'v2.4.6'
        self.dist = self.base / 'release' / 'dist'
        self.dist.mkdir(parents=True)

    def put(self, target, data=b'content'):
        file = self.base / target
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_bytes(data)

    @staticmethod
    def robot_assets(archive, root, fault):
        body, local = 'robot_demo', 'robot-local:demo'
        index = {
            'files': [], 'bundles': {
                body: {'kind': 'robot', 'dependencies': ['core']},
                local: {'kind': 'robot-local', 'dependencies': [body]},
                'robot_pure': {'kind': 'robot', 'dependencies': ['core']},
            },
        }
        firmware = 'local/firmware/ctrl.elf'
        config = {'schemaVersion': 2, 'boards': [{'boardId': 'ctrl', 'firmwarePath': firmware}]}
        if fault == 'firmware-path':
            config['boards'][0]['firmwarePath'] = 'firmware/ctrl.elf'
        for path, bundle, data in [
            ('robots/pure/robot.json', 'robot_pure', b'{}'),
            ('robots/demo/robot.json', body, b'{}'),
            ('robots/demo/local/ecu.json', local, json.dumps(config).encode()),
            ('robots/demo/' + firmware, local, b'firmware'),
        ]:
            elf = path.endswith('.elf')
            info = ZipInfo(root + path)
            info.external_attr = (0o100444 if elf and fault != 'firmware-mode' else 0o100644) << 16
            if elf and fault != 'firmware-dos':
                info.external_attr |= 1
            archive.writestr(info, data, compress_type=ZIP_DEFLATED, compresslevel=6)
            if elf and fault == 'firmware-layer':
                bundle = body
            if elf and fault == 'firmware-sha':
                data = b'corrupt!'
            index['files'].append(dict(path=path, bundleId=bundle, sizeBytes=len(data), sha256=sha256(data).hexdigest()))
        if fault == 'loose-file':
            archive.writestr(root + 'robots/pure/local/firmware/private.elf', b'private')
        archive.writestr(root + 'manifest.json', json.dumps(index))

    def fixture(self, rid, fault=None):
        platform, mujoco = {
            'linux-x64': ('linux', 'libmujoco.so.3.17.0'), 'windows-x64': ('windows', 'mujoco.dll'),
            'macos-arm64': ('macos', 'libmujoco.dylib'),
        }[rid]
        mac = platform == 'macos'
        exe = '.exe' if platform == 'windows' else ''
        self.put('build/web/index.html')
        expected = [{'profile': 'demo', 'rmppApps': {'ctrl': 'demo/app'}}]
        if fault == 'missing-profile':
            expected.append({'profile': 'other', 'rmppApps': {'ctrl': 'other/app'}})
        if fault == 'missing-board':
            expected[0]['rmppApps']['another'] = 'demo/extra'
        self.put('scripts/fixtures/mcu-scenarios.json', json.dumps(expected).encode())
        self.put('backend/engine/manifests/board-demo.json')
        scripts = ['interface/simmaster.cfg', 'target/stm32f4x.cfg', 'target/stm32h7x.cfg']
        self.put('backend/engine/openocd/runtime.json', json.dumps(scripts).encode())
        for name in scripts:
            self.put('backend/engine/openocd/scripts/' + name)
        self.put('LICENSE')
        self.put('THIRD-PARTY-LICENSES.md')
        self.put(f'build/{rid}/engine/engine/SimMaster.Engine{exe}')
        if mac:
            self.put(f'build/{rid}/engine/engine/SimMaster Engine.app/Contents/MacOS/SimMaster Engine')
        self.put(f'build/{rid}/render/render{exe}')
        notice = source_fixture(self.dist, fault)
        for standalone in [False, True]:
            product = 'Engine-' if standalone else 'Desktop-'
            stem = f'SimMaster-{product}{self.tag}-{rid}'
            resources = 'SimMaster.app/Contents/Resources/' if mac else 'resources/'
            engine = '' if standalone else resources + 'engine/'
            runtime = engine + 'runtime/'
            proxy = 'openocd_proxy/'
            legal = resources if mac else ''
            manifest = dict(rid=rid, version='2.4.6', releaseVersion=self.tag, kind='standalone' if standalone else 'desktop')
            with ZipFile(self.dist / (stem + '.zip'), 'w', ZIP_DEFLATED, compresslevel=6) as archive:
                def add(name, data=b'content', compression=ZIP_DEFLATED):
                    item = ZipInfo(name)
                    no_exec = (fault == 'permission' and name == runtime + 'render' or
                               fault == 'launcher-permission' and name.endswith('/MacOS/SimMaster Engine'))
                    item.external_attr = (0o100644 if no_exec else 0o100755) << 16
                    archive.writestr(item, data, compress_type=compression, compresslevel=6)

                for name in ['LICENSE', 'THIRD-PARTY-LICENSES.md']:
                    add(engine + name)
                    if not standalone:
                        add(legal + name, b'outdated' if fault == 'license' else b'content')
                if not standalone:
                    add(resources + 'package-manifest.json', json.dumps(manifest))
                for name in ['scripts/interface/simmaster.cfg', 'scripts/target/stm32f4x.cfg',
                             'scripts/target/stm32h7x.cfg', 'bin/openocd' + exe]:
                    add(proxy + name)
                if fault == 'openocd':
                    add(proxy + 'scripts/target/unrelated.cfg')
                add(engine + 'SimMaster.Engine' + exe)
                if mac and fault != 'missing-launcher':
                    prefix = engine + 'SimMaster Engine.app/Contents/'
                    add(prefix + 'MacOS/SimMaster Engine', b'other' if fault == 'launcher-binary' else b'content')
                    add(prefix + '_CodeSignature/CodeResources')
                    scheme = 'simmaster' if fault == 'launcher-scheme' else 'simmaster-engine'
                    add(prefix + 'Info.plist', plistlib.dumps({
                        'CFBundleExecutable': 'SimMaster Engine',
                        'CFBundleURLTypes': [{'CFBundleURLSchemes': [scheme]}],
                    }))
                if fault == 'external-helper':
                    add(runtime + 'scripts/attach')
                if fault == 'python':
                    add(runtime + 'sensors/attach.py')
                add(runtime + 'manifests/camera-hikvision-u3v.xml')
                add(runtime + 'manifests/board-demo.json')
                add(engine + 'licenses/engine.txt')
                add(engine + 'licenses/qemu.txt', b'wrong' if standalone and fault == 'notice' else notice)
                add(engine + 'licenses/render.txt')
                if standalone or fault != 'trimmed':
                    add(runtime + 'optional.data', b'changed' if not standalone and fault == 'altered' else b'content')
                add(runtime + 'qemu' + exe)
                add(runtime + mujoco)
                add(runtime + 'render' + exe)
                self.put('release/unpacked/' + stem + '/' + runtime + 'render' + exe)
                if exe:
                    add(runtime + 'dxcompiler.dll')
                    add(runtime + 'dxil.dll')
                if not standalone:
                    add('SimMaster.app/Contents/MacOS/SimMaster' if mac else 'SimMaster' + exe)
                    add(legal + 'licenses/chromium.html')
                    add(legal + 'licenses/electron-LICENSE.txt')
                    add(resources + 'app/package.json', json.dumps({'version': '2.4.6'}))
                    add(resources + 'app/icons/icon.png')
                    if exe:
                        add(resources + 'app/icons/icon.ico')
                    add(resources + 'app/web/index.html', b'other' if fault == 'web' else b'content')
                    self.robot_assets(archive, resources + 'app/web/assets/', fault)
                    add(resources + 'app/assets/audio/sound.ogg', compression=ZIP_DEFLATED if fault == 'audio' else ZIP_STORED)
        return self.verify(rid)

    def verify(self, rid):
        env = {**os.environ, 'GITHUB_REF_TYPE': 'tag', 'GITHUB_REF_NAME': self.tag}
        return subprocess.run([sys.executable, VERIFIER, rid, self.tag], cwd=self.base,
                              capture_output=True, text=True, timeout=10, env=env)

    def test_windows_engine_version_resources(self):
        source = (ROOT / 'backend/engine/engine.rc').read_text(encoding='utf-8')
        for field in ('FILEVERSION', 'PRODUCTVERSION'):
            self.assertIn(field + ' ENGINE_VERSION_NUMERIC', source)
        pkg_ver = json.loads((ROOT / 'package.json').read_text(encoding='utf-8'))['version']
        pkg_numeric = ','.join(pkg_ver.split('.')[:3]) + ',0'
        target = self.base / 'engine_version.hpp'
        for version, numeric in [
            ('v1.2.3-rc.1', '1,2,3,0'),
            ('abcdef0-dirty', pkg_numeric),
            ('abcdef0', pkg_numeric),
            ('unknown', '0,0,0,0'),
        ]:
            with self.subTest(version=version):
                subprocess.run(['node', ROOT / 'backend/common/build_version.mjs', target],
                               check=True, timeout=10, env={**os.environ, 'SIMMASTER_BUILD_VERSION': version})
                lines = target.read_text(encoding='utf-8').splitlines()
                self.assertIn(f'#define ENGINE_VERSION "{version}"', lines)
                self.assertIn(f'#define ENGINE_VERSION_NUMERIC {numeric}', lines)

    def test_native_products(self):
        for rid in ['windows-x64', 'linux-x64', 'macos-arm64']:
            with self.subTest(rid=rid):
                result = self.fixture(rid)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout.count('Verified '), 2)
                for package in self.dist.glob('*.zip'):
                    package.unlink()

    def test_repack_checks_latest_complete_unpacked_copy(self):
        rid = 'linux-x64'
        self.assertEqual(self.fixture(rid).returncode, 0)
        original = self.base / 'release/unpacked' / f'SimMaster-Engine-{self.tag}-{rid}'
        current = original.with_name(original.name + '-2')
        renderer = 'runtime/render'
        original.rename(current)
        self.put(original / renderer, b'old')
        os.utime(original, (100, 100))
        os.utime(current, (200, 200))
        original.with_name(original.name + '-3').mkdir()
        self.put(original.with_name(original.name + '-other') / renderer, b'unrelated')

        result = self.verify(rid)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.put(original / renderer)
        self.put(current / renderer, b'altered')
        self.assertIn('differs from the unpacked product', self.verify(rid).stderr)

    def test_broken_products_are_rejected(self):
        for fault, message in [
            ('external-helper', 'forbidden runtime script'), ('python', 'forbidden runtime script'),
            ('trimmed', 'Embedded engine differs'), ('altered', 'Embedded engine differs'),
            ('openocd', 'unexpected OpenOCD files'), ('license', 'stale license'),
            ('permission', 'lacks executable permission'),
            ('audio', 'incorrect compression'), ('web', 'Web bundle differs'),
            ('notice', 'Embedded engine differs'), ('source', 'QEMU source checksum mismatch'),
            ('fingerprint', 'QEMU source archive does not match'), ('link', 'Incorrect QEMU source URL'),
            ('firmware-path', 'Wrong factory firmware path'), ('firmware-mode', 'Invalid read-only factory image'),
            ('firmware-dos', 'Invalid read-only factory image'),
            ('firmware-layer', 'Wrong robot layer'), ('firmware-sha', 'Robot SHA-256 mismatch'),
            ('loose-file', 'Robot files differ from the asset index'),
            ('missing-profile', 'Missing official MCU profiles'), ('missing-board', 'Incomplete official board set'),
        ]:
            with self.subTest(fault=fault):
                result = self.fixture('linux-x64', fault)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(message, result.stderr)

    def test_broken_mac_launchers_are_rejected(self):
        for fault, message in [
            ('missing-launcher', 'missing or empty'), ('launcher-scheme', 'invalid Engine launcher registration'),
            ('launcher-permission', 'lacks executable permission'), ('launcher-binary', 'unexpected Engine launcher executable'),
        ]:
            with self.subTest(fault=fault):
                result = self.fixture('macos-arm64', fault)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(message, result.stderr)


if __name__ == '__main__':
    unittest.main()
