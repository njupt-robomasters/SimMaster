import assert from 'node:assert/strict';
import { test } from 'node:test';
import { qemuSourcePlan } from '../build-qemu.mjs';
import { sourceArchiveName } from '../package-qemu-source.mjs';

for (const rid of ['linux-x64', 'osx-arm64', 'win-x64']) {
  test('source companion matches the desktop build and excludes native artifacts for ' + rid, () => {
    const version = 'SimMaster-20261227-1630-cafef00';
    const expected = version + '-' + rid + '-qemu-source.zip';
    assert.equal(sourceArchiveName(version + '-' + rid + '.zip', rid), expected);
    assert.equal(sourceArchiveName(version.replace('SimMaster-', 'SimMaster-Engine-') + '-' + rid + '.zip', rid), expected);
    assert.equal(sourceArchiveName('SimMaster-Engine-v1.2.3-rc.1+beta-' + rid + '.zip', rid),
      'SimMaster-v1.2.3-rc.1+beta-' + rid + '-qemu-source.zip');
    assert.throws(() => sourceArchiveName('../' + version + '-' + rid + '.zip', rid));
    assert.throws(() => sourceArchiveName(version + '-web.zip', rid));
    const plan = qemuSourcePlan(rid);
    assert.match(plan.id, /^[0-9a-f]{64}$/);
    assert.equal(plan.id, qemuSourcePlan(rid).id);
    const names = plan.files.map(f => f.name);
    assert.ok(names.includes('backend/qemu-mcu/machine.c'));
    assert.ok(names.includes('backend/qemu-mcu/clock-read.inc'));
    assert.ok(names.includes('scripts/build-qemu.mjs'));
    assert.ok(names.includes('tools/cache/qemu/qemu-' + plan.version + '.tar.xz'));
    assert.ok(names.includes('tools/cache/qemu/dtc.tar.gz'));
    if (rid === 'osx-arm64') assert.ok(names.some(name => name.includes('glib-')));
    for (const file of plan.files) {
      assert.match(file.sha256, /^[0-9a-f]{64}$/);
      assert.doesNotMatch(file.name, /(^\/|\.\.|\.dll$|\.dylib$|\.exe$|\.o$|\.a$|\.so$)/);
      if (file.url) assert.match(file.url, /^https:\/\//);
    }
  });
}
