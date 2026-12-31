import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { qemuSourcePlan } from '../build-qemu.mjs';
import { publishSourceArchive, sourceArchiveName } from '../package-qemu-source.mjs';

for (const rid of ['linux-x64', 'macos-arm64', 'windows-x64']) {
  test('source companion matches the desktop build and excludes native artifacts for ' + rid, () => {
    const version = 'SimMaster-Desktop-20261227-1630-cafef00';
    const expected = 'SimMaster-QEMU-Source-20261227-1630-cafef00-' + rid + '.zip';
    assert.equal(sourceArchiveName(version + '-' + rid + '.zip', rid), expected);
    assert.equal(sourceArchiveName(version.replace('Desktop-', 'Engine-') + '-' + rid + '.zip', rid), expected);
    assert.equal(sourceArchiveName('SimMaster-Engine-v1.2.3-rc.1+beta-' + rid + '.zip', rid),
      'SimMaster-QEMU-Source-v1.2.3-rc.1+beta-' + rid + '.zip');
    assert.throws(() => sourceArchiveName('../' + version + '-' + rid + '.zip', rid));
    assert.throws(() => sourceArchiveName('SimMaster-Web-v1.zip', rid));
    assert.throws(() => sourceArchiveName(expected, rid));
    assert.throws(() => sourceArchiveName('SimMaster-v1-' + rid + '.zip', rid));
    const plan = qemuSourcePlan(rid);
    assert.match(plan.id, /^[0-9a-f]{64}$/);
    assert.equal(plan.id, qemuSourcePlan(rid).id);
    const names = plan.files.map(f => f.name);
    assert.ok(names.includes('backend/qemu-mcu/machine.c'));
    assert.ok(names.includes('backend/qemu-mcu/clock-read.inc'));
    assert.ok(names.includes('scripts/build-qemu.mjs'));
    assert.ok(names.includes('tools/cache/qemu/qemu-' + plan.version + '.tar.xz'));
    assert.ok(names.includes('tools/cache/qemu/dtc.tar.gz'));
    if (rid === 'macos-arm64') assert.ok(names.some(name => name.includes('glib-')));
    for (const file of plan.files) {
      assert.match(file.sha256, /^[0-9a-f]{64}$/);
      assert.doesNotMatch(file.name, /(^\/|\.\.|\.dll$|\.dylib$|\.exe$|\.o$|\.a$|\.so$)/);
      if (file.url) assert.match(file.url, /^https:\/\//);
    }
  });
}

test('a second QEMU source package replaces only the previous companion of that RID before checksumming', async t => {
  const scratch = path.resolve(import.meta.dirname, '../../tmp/qemu-source');
  await fs.mkdir(scratch, { recursive: true });
  const root = await fs.mkdtemp(path.join(scratch, 'batch-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const staging = path.join(root, 'source');
  const dist = path.join(root, 'dist');
  await fs.mkdir(staging);
  await fs.writeFile(path.join(staging, 'NOTICE'), 'Test source');
  const first = await publishSourceArchive(staging, dist, 'SimMaster-Desktop-v1.0.0-macos-arm64.zip', 'macos-arm64');
  const other = await publishSourceArchive(staging, dist, 'SimMaster-Desktop-v1.0.0-linux-x64.zip', 'linux-x64');
  const app = 'SimMaster-Engine-20261230-0600-abcd123-macos-arm64.zip';
  await fs.copyFile(first, path.join(dist, app));
  const next = await publishSourceArchive(staging, dist, app, 'macos-arm64');

  const keep = [app, path.basename(other), path.basename(next)].sort();
  assert.deepEqual((await fs.readdir(dist)).sort(), ['SHA256SUMS.txt', ...keep].sort());
  const sums = (await fs.readFile(path.join(dist, 'SHA256SUMS.txt'), 'utf8')).trim().split('\n');
  const expected = await Promise.all(keep.map(async file =>
    createHash('sha256').update(await fs.readFile(path.join(dist, file))).digest('hex') + '  ' + file));
  assert.deepEqual(sums.sort(), expected.sort());
});
