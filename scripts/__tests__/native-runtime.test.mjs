import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extractMujocoFramework, extractRenodeBundle } from '../portable-dmg.mjs';
import { desktopLayout, desktopProxyAssembly } from '../desktop-layout.mjs';

test('portable DMG extraction preserves every Renode payload file and selects the MuJoCo SDK', t => {
  const volume = fs.mkdtempSync(path.join(os.tmpdir(), '模拟器 DMG-'));
  t.after(() => fs.rmSync(volume, { recursive: true, force: true }));
  const put = (file, data) => {
    const dest = path.join(volume, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, data);
  };
  put('Renode.app/Contents/MacOS/.renode-root', 'root');
  put('Renode.app/Contents/MacOS/renode', 'exe');
  put('Renode.app/Contents/MacOS/plugins/extra/device', 'device');
  put('Renode.app/Contents/Info.plist', 'plist');
  put('Renode.app/Contents/Resources/renode.icns', 'icon');
  const renode = path.join(volume, 'portable');
  extractRenodeBundle(volume, renode);
  for (const rel of ['.renode-root', 'renode', 'plugins/extra/device', 'Info.plist', 'Resources/renode.icns']) {
    assert.ok(fs.statSync(path.join(renode, rel)).size > 0, rel);
  }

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

test('native apphost relative paths point at the same self-contained runtime in every package', () => {
  for (const platformDir of ['windows', 'linux', 'macos']) {
    const spec = { platformDir };
    const layout = desktopLayout('中文 目录', spec);
    const managed = path.resolve(layout.proxy, 'bin', desktopProxyAssembly(spec));
    assert.equal(managed, path.resolve(layout.engine, 'SimMaster.OpenOcd.dll'));
    assert.equal(layout.usbip, platformDir !== 'macos');
    assert.equal(layout.nativeRender, platformDir !== 'macos');
  }
});
