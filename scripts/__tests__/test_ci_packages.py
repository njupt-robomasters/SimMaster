"""Test the release manifest against real ZIPs before building large native products."""
from hashlib import sha256
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from zipfile import ZipFile, ZIP_DEFLATED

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


if __name__ == '__main__':
    unittest.main()
