import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extractMujocoFramework } from '../portable-dmg.mjs';
import { desktopLayout } from '../desktop-layout.mjs';

test('portable DMG extraction selects the MuJoCo SDK', t => {
  const volume = fs.mkdtempSync(path.join(os.tmpdir(), '模拟器 DMG-'));
  t.after(() => fs.rmSync(volume, { recursive: true, force: true }));
  const put = (file, data) => {
    const dest = path.join(volume, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, data);
  };
  const sdk = 'mujoco.framework/Versions/Current';
  put(sdk + '/libmujoco.3.17.0.dylib', 'sdk');
  put(sdk + '/Headers/mujoco.h', 'api');
  put(sdk + '/Headers/mjmodel.h', 'model');
  put('MuJoCo.app/Contents/Frameworks/' + sdk + '/libmujoco.3.17.0.dylib', 'viewer');
  put('LICENSE', 'license');
  put('THIRD_PARTY_NOTICES', 'notices');
  const destination = path.join(volume, 'mujoco');
  extractMujocoFramework(volume, destination, '3.17.0');
  assert.equal(fs.readFileSync(path.join(destination, 'libmujoco.dylib'), 'utf8'), 'sdk');
  assert.equal(fs.readFileSync(path.join(destination, 'include', 'mujoco', 'mjmodel.h'), 'utf8'), 'model');
  assert.equal(fs.readFileSync(path.join(destination, 'THIRD_PARTY_NOTICES'), 'utf8'), 'notices');
});

test('all desktop platforms embed engine under resources and place openocd_proxy at desktop root', () => {
  for (const platformDir of ['windows', 'linux', 'macos']) {
    const layout = desktopLayout('中文 目录', { platformDir });
    assert.equal(layout.engine, path.join(layout.resources, 'engine'));
    assert.equal(layout.runtime, path.join(layout.engine, 'runtime'));
    assert.equal(layout.proxy, path.join('中文 目录', 'openocd_proxy'));
    assert.equal(layout.firmware, path.join(layout.resources, 'firmware', 'original'));
  }
});
