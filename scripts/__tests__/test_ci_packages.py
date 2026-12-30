"""Test the release manifest against real ZIPs before building large native products."""
from hashlib import sha256
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED, ZIP_STORED

ROOT = Path(__file__).resolve().parents[2]
VERIFIER = ROOT / 'scripts/ci/verify-packages.py'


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
        self.names = [f'SimMaster-{self.tag}-web.zip']
        for rid in ('linux-x64', 'win-x64', 'osx-arm64'):
            self.names.extend([
                f'SimMaster-{self.tag}-{rid}.zip',
                f'SimMaster-Engine-{self.tag}-{rid}.zip',
                f'SimMaster-{self.tag}-{rid}-qemu-source.zip',
            ])
        for name in self.names:
            with ZipFile(self.dist / name, 'w', ZIP_DEFLATED, compresslevel=6) as package:
                package.writestr('fixture', name)

    def verify(self):
        return subprocess.run([sys.executable, VERIFIER, '--release', self.tag],
                              cwd=self.base, capture_output=True, text=True, timeout=10)

    def test_checksums_match_all_ten_archives(self):
        result = self.verify()
        self.assertEqual(result.returncode, 0, result.stderr)
        expected = [f'{sha256((self.dist / name).read_bytes()).hexdigest()}  {name}' for name in sorted(self.names)]
        self.assertEqual((self.dist / 'SHA256SUMS.txt').read_text().splitlines(), expected)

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

    def fixture(self, rid, fault=None):
        platform, mujoco = {
            'linux-x64': ('linux', 'libmujoco.so'), 'win-x64': ('windows', 'mujoco.dll'),
            'osx-arm64': ('macos', 'libmujoco.dylib'),
        }[rid]
        mac = platform == 'macos'
        exe = '.exe' if platform == 'windows' else ''
        self.put('build/web/index.html')
        self.put('backend/SimMaster.Core/Boards/demo.board.json')
        self.put('backend/SimMaster.OpenOcd/scripts/interface/simmaster.cfg')
        self.put(f'build/backend/{rid}/publish/SimMaster.Engine.dll')
        self.put(f'build/render/{rid}/render{exe}')
        self.put(f'tools/{platform}/renode/.renode-root')
        self.put(f'tools/{platform}/renode/.nested/extra')
        if not exe and os.name != 'nt':
            alias = self.base / f'tools/{platform}/renode/alias'
            if not alias.is_symlink():
                alias.symlink_to('.nested', target_is_directory=True)
        notice = b'Source SHA-256 ' + b'0' * 64
        for standalone in [False, True]:
            product = 'Engine-' if standalone else ''
            stem = f'SimMaster-{product}{self.tag}-{rid}'
            resources = 'SimMaster.app/Contents/Resources/' if mac else 'resources/'
            metadata = '' if standalone else resources
            runtime = metadata + 'runtime/'
            proxy = (runtime if mac or standalone else '') + 'openocd_proxy/'
            legal = metadata if mac else ''
            engine = '' if standalone else runtime + 'engine/'
            renderer = '' if standalone else runtime + 'render/'
            manifest = dict(rid=rid, version='2.4.6', releaseVersion=self.tag, kind='standalone' if standalone else 'desktop')
            with ZipFile(self.dist / (stem + '.zip'), 'w', ZIP_DEFLATED, compresslevel=6) as archive:
                def add(name, data=b'content', compression=ZIP_DEFLATED):
                    item = ZipInfo(name)
                    item.external_attr = (0o100644 if fault == 'permission' and name == 'render' else 0o100755) << 16
                    archive.writestr(item, data, compress_type=compression, compresslevel=6)

                for name in ['LICENSE', 'THIRD-PARTY-LICENSES.md']:
                    add(legal + name)
                add(metadata + 'package-manifest.json', json.dumps(manifest))
                for name in ['scripts/interface/simmaster.cfg', 'scripts/target/stm32f4x.cfg',
                             'scripts/target/stm32h7x.cfg', 'bin/openocd' + exe]:
                    add(proxy + name)
                for name in ['SimMaster.Engine' + exe, 'SimMaster.Engine.dll', 'SimMaster.OpenOcd.dll',
                             'SimMaster.OpenOcd.deps.json', 'SimMaster.OpenOcd.runtimeconfig.json']:
                    add(engine + name)
                if platform == 'linux':
                    add(engine + 'sim-child')
                    add(runtime + 'renode/renode-test')
                if not mac or standalone:
                    add(runtime + 'scripts/usbip_attach.py')
                for name in ['renode' + exe, 'index.html', '.renode-root', 'tests/example.robot', 'f407.repl',
                             'tools/NativeInterface/example/.clang-format', 'SimMaster.RenodePlugins.dll',
                             'h723.repl', 'scripts/monitor.py']:
                    add(runtime + 'renode/' + name)
                if fault != 'trimmed':
                    add(runtime + 'renode/.nested/extra', b'changed' if fault == 'altered' else b'content')
                if not exe and os.name != 'nt':
                    link = ZipInfo(runtime + 'renode/alias')
                    link.external_attr = 0o120777 << 16
                    archive.writestr(link, 'broken' if fault == 'link' else '.nested', compress_type=ZIP_STORED)
                for name in ['qemu-system-arm' + exe, 'COPYING', 'COPYING.LIB', 'LICENSES/dtc.txt']:
                    add(runtime + 'qemu/' + name)
                add(runtime + 'qemu/NOTICE', b'wrong' if standalone and fault == 'notice' else notice)
                add(runtime + 'mujoco/' + mujoco)
                add(runtime + 'mujoco/VERSION')
                add(renderer + 'render' + exe)
                self.put('release/unpacked/' + stem + '/' + renderer + 'render' + exe)
                if exe:
                    add(renderer + 'dxcompiler.dll')
                    add(renderer + 'dxil.dll')
                if standalone:
                    add('openocd_proxy' + exe)
                    add('runtime/boards/demo.board.json')
                else:
                    add('SimMaster.app/Contents/MacOS/SimMaster' if mac else 'SimMaster' + exe)
                    add(legal + 'licenses/chromium.html')
                    add(legal + 'licenses/electron-LICENSE.txt')
                    add(resources + 'app/package.json', json.dumps({'version': '2.4.6'}))
                    add(resources + 'app/icons/icon.png')
                    if exe:
                        add(resources + 'app/icons/icon.ico')
                    add(resources + 'app/web/index.html', b'other' if fault == 'web' else b'content')
                    add(resources + 'app/assets/audio/sound.ogg', compression=ZIP_DEFLATED if fault == 'audio' else ZIP_STORED)
        with ZipFile(self.dist / f'SimMaster-{self.tag}-{rid}-qemu-source.zip', 'w', ZIP_DEFLATED, compresslevel=6) as archive:
            files = [{'name': 'machine.c', 'sha256': sha256(b'code').hexdigest()}]
            archive.writestr('machine.c', b'corrupt' if fault == 'source' else b'code')
            archive.writestr('SOURCES.json', json.dumps(dict(rid=rid, id='0' * 64, files=files)))
            archive.writestr('NOTICE', notice)
        env = {**os.environ, 'GITHUB_REF_TYPE': 'tag', 'GITHUB_REF_NAME': self.tag}
        return subprocess.run([sys.executable, VERIFIER, rid, self.tag], cwd=self.base,
                              capture_output=True, text=True, timeout=10, env=env)

    def test_native_products(self):
        for rid in ['win-x64', 'linux-x64', 'osx-arm64']:
            with self.subTest(rid=rid):
                result = self.fixture(rid)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout.count('Verified '), 2)
                for package in self.dist.glob('*.zip'):
                    package.unlink()

    @unittest.skipIf(os.name == 'nt', 'POSIX symbolic links')
    def test_changed_symbolic_link_is_rejected(self):
        result = self.fixture('linux-x64', 'link')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('incorrect portable Renode symlink', result.stderr)

    def test_broken_products_are_rejected(self):
        for fault, message in [
            ('trimmed', 'incomplete portable Renode'), ('altered', 'changed portable Renode'),
            ('permission', 'lacks executable permission'),
            ('audio', 'incorrect compression'), ('web', 'Web bundle differs'),
            ('notice', 'QEMU source archive does not match'), ('source', 'QEMU source checksum mismatch'),
        ]:
            with self.subTest(fault=fault):
                result = self.fixture('linux-x64', fault)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(message, result.stderr)


if __name__ == '__main__':
    unittest.main()
