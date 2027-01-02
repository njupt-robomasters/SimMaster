import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { qemuSourcePlan } from '../build-qemu.mjs';
import { packageQemuSource, publishSourceArchive, sourceArchiveName } from '../package-qemu-source.mjs';

test('one source fingerprint covers the build inputs of every native platform', () => {
  const { id, manifest } = qemuSourcePlan('linux-x64');
  assert.equal(sourceArchiveName(id), 'SimMaster-QEMU-Source-' + id.slice(0, 8) + '.zip');
  assert.ok(manifest.files.some(f => f.name.includes('glib-')));
  for (const invalid of [id.slice(0, 8), '../' + id, 'v1.0.0', id.toUpperCase()]) {
    assert.throws(() => sourceArchiveName(invalid));
  }
});

for (const rid of ['linux-x64', 'macos-arm64', 'windows-x64']) {
  test('source companion includes complete inputs and excludes native artifacts for ' + rid, () => {
    const plan = qemuSourcePlan(rid);
    assert.match(plan.id, /^[0-9a-f]{64}$/);
    assert.equal(plan.id, qemuSourcePlan('linux-x64').id);
    const names = plan.files.map(f => f.name);
    assert.ok(names.includes('backend/qemu/machine.c'));
    assert.ok(names.includes('backend/qemu/clock-read.inc'));
    assert.ok(names.includes('backend/engine/manifests/board-stm32f407.json'));
    assert.ok(names.includes('backend/engine/manifests/board-stm32h723.json'));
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

test('a second QEMU source package replaces only the previous source companion before checksumming', async t => {
  const scratch = path.resolve(import.meta.dirname, '../../tmp/qemu-source');
  await fs.mkdir(scratch, { recursive: true });
  const root = await fs.mkdtemp(path.join(scratch, 'batch-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const staging = path.join(root, 'source');
  const dist = path.join(root, 'dist');
  await fs.mkdir(staging);
  await fs.writeFile(path.join(staging, 'NOTICE'), 'Test source');
  const first = await publishSourceArchive(staging, dist, 'a'.repeat(64));
  const app = 'SimMaster-Engine-20261230-0600-abcd123-macos-arm64.zip';
  await fs.copyFile(first, path.join(dist, app));
  const next = await publishSourceArchive(staging, dist, 'b'.repeat(64));

  const keep = [app, path.basename(next)].sort();
  assert.deepEqual((await fs.readdir(dist)).sort(), ['SHA256SUMS.txt', ...keep].sort());
  const sums = (await fs.readFile(path.join(dist, 'SHA256SUMS.txt'), 'utf8')).trim().split('\n');
  const expected = await Promise.all(keep.map(async file =>
    createHash('sha256').update(await fs.readFile(path.join(dist, file))).digest('hex') + '  ' + file));
  assert.deepEqual(sums.sort(), expected.sort());
});

test('packageQemuSource rejects an incomplete dist directory missing Desktop or Engine archive', async t => {
  const scratch = path.resolve(import.meta.dirname, '../../tmp/qemu-source');
  await fs.mkdir(scratch, { recursive: true });
  const root = await fs.mkdtemp(path.join(scratch, 'pair-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dist = path.join(root, 'dist');
  await fs.mkdir(dist, { recursive: true });
  await fs.writeFile(path.join(dist, 'SimMaster-Engine-abcd123-linux-x64.zip'), 'stub');
  await assert.rejects(
    packageQemuSource({ rid: 'linux-x64', output: root }),
    /matching Desktop and Engine archive pair/,
  );
});
