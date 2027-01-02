'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const {
  MANAGED_GPU_ENV_KEYS,
  resolveInstallRoot,
  parseCliArgs,
  portableUserData,
  parseDeepLinkUrl,
  buildRelaunchArgs,
  parseEngineListeningPort,
  buildGpuEnv,
  applyGpuEnv,
  resolveWindowIconPath,
} = require('../src/config.cjs');

test('parseDeepLinkUrl handles zero-parameter simmaster://launch, join, and rejects unsupported actions/schemes', () => {
  const launch = parseDeepLinkUrl('simmaster://launch');
  assert.ok(launch);
  assert.equal(launch.url, 'simmaster://launch');
  assert.equal(launch.raw, 'simmaster://launch');
  assert.equal(launch.action, 'launch');
  assert.equal(launch.code, null);
  assert.deepEqual(launch.params, {});
  assert.equal('backgroundEngine' in launch, false);

  // Any stray query parameters on simmaster://launch are stripped so launch stays zero-parameter
  const launchWithStrayParams = parseDeepLinkUrl('simmaster://launch?foo=1&bar=2');
  assert.ok(launchWithStrayParams);
  assert.equal(launchWithStrayParams.url, 'simmaster://launch');
  assert.equal(launchWithStrayParams.action, 'launch');
  assert.deepEqual(launchWithStrayParams.params, {});

  const join = parseDeepLinkUrl('simmaster://join?code=ab12cd&arena=rmuc2027_7v7&bg=1');
  assert.ok(join);
  assert.equal(join.url, 'simmaster://join?code=ab12cd&arena=rmuc2027_7v7&bg=1');
  assert.equal(join.action, 'join');
  assert.equal(join.code, 'AB12CD');
  assert.equal(join.arena, 'rmuc2027_7v7');
  assert.equal('backgroundEngine' in join, false);

  assert.equal(parseDeepLinkUrl('simmaster://handoff?id=h-42&mode=local'), null);
  assert.equal(parseDeepLinkUrl('https://example.com/join?code=123456'), null);
  assert.equal(parseDeepLinkUrl('javascript:alert(1)'), null);
  assert.equal(parseDeepLinkUrl('not a url'), null);
});

test('parseEngineListeningPort and buildRelaunchArgs handle fallback ports and strip one-shot flags', () => {
  assert.equal(
    parseEngineListeningPort(
      'SimMaster.Engine v0.1.0 listening on http://127.0.0.1:18742 (WS: ws://127.0.0.1:18742/ws, PID: 42)',
    ),
    18742,
  );
  assert.equal(parseEngineListeningPort('[INFO] unrelated engine log'), null);
  assert.equal(parseEngineListeningPort('listening on http://127.0.0.1:99999'), null);

  assert.deepEqual(
    buildRelaunchArgs([
      '--config-dir',
      'C:\\tmp\\cfg',
      'simmaster://join?code=XYZ123',
      'simmaster://launch',
      '--no-engine',
    ]),
    ['--config-dir', 'C:\\tmp\\cfg', '--no-engine'],
  );
});

test('headless desktop sessions stay hidden and only smoke checks exit on load', () => {
  const session = parseCliArgs(['--headless=new', '--mute-audio']);
  assert.equal(session.headless, true);
  assert.equal(session.headlessCheck, false);
  assert.equal(parseCliArgs(['--headless-check']).headless, true);
  assert.equal(parseCliArgs([]).headless, false);
});

test('CLI arg parsing and GPU switch defaults', () => {
  const parsed = parseCliArgs([
    '--config-dir', 'tmp/cfg',
    '--log-dir=tmp/logs',
    'simmaster://join?code=XYZ999',
    'SIMMASTER://launch',
  ]);
  assert.ok(parsed.configDir.endsWith('cfg'));
  assert.ok(parsed.logDir.endsWith('logs'));
  assert.equal('backgroundEngine' in parsed, false);
  assert.deepEqual(parsed.deepLinks, ['simmaster://join?code=XYZ999', 'SIMMASTER://launch']);

  assert.deepEqual(buildGpuEnv('linux'), {});
});

test('applyGpuEnv clears stale driver overrides before applying the platform policy', () => {
  const winEnv = {
    KEEP_UNRELATED: 'preserved',
    SHIM_MCCOMPAT: 'stale',
    DRI_PRIME: '1',
    __NV_PRIME_RENDER_OFFLOAD: '1',
  };
  applyGpuEnv(winEnv, 'win32');
  assert.equal(winEnv.SHIM_MCCOMPAT, '0x800000001');
  assert.equal(winEnv.DXGI_GPU_PREFERENCE, 'high-performance');
  assert.equal('DRI_PRIME' in winEnv, false);
  assert.equal('__NV_PRIME_RENDER_OFFLOAD' in winEnv, false);
  assert.equal('__GLX_VENDOR_LIBRARY_NAME' in winEnv, false);
  assert.equal(winEnv.KEEP_UNRELATED, 'preserved');

  const linuxEnv = Object.fromEntries(MANAGED_GPU_ENV_KEYS.map(key => [key, 'stale']));
  linuxEnv.KEEP_UNRELATED = 'preserved';
  applyGpuEnv(linuxEnv, 'linux');
  assert.deepEqual(linuxEnv, { KEEP_UNRELATED: 'preserved' });
});

test('portable profile sits beside the executable, falls back on read-only install dirs across platforms, and resolveInstallRoot returns .app root on macOS', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop profile '));
  try {
    const appData = path.join(root, 'Library', 'Application Support');
    const data = path.join(root, 'user_data');
    for (const platform of ['win32', 'linux']) {
      assert.equal(portableUserData({ executable: path.join(root, 'SimMaster'), platform }), data);
    }
    const macExe = path.join(root, 'SimMaster.app', 'Contents', 'MacOS', 'SimMaster');
    assert.equal(
      resolveInstallRoot({ executable: macExe, platform: 'darwin', isPackaged: true, desktopRoot: root }),
      path.join(root, 'SimMaster.app'),
    );
    assert.equal(
      resolveInstallRoot({ executable: path.join(root, 'SimMaster.exe'), platform: 'win32', isPackaged: true, desktopRoot: root }),
      root,
    );

    const options = { platform: 'darwin', appData, version: 'v1.2.3', executable: macExe };
    assert.equal(portableUserData(options), data);
    fs.rmdirSync(data);
    fs.writeFileSync(data, 'occupied');
    assert.equal(portableUserData(options), path.join(appData, 'SimMaster', 'v1.2.3'));
    // Windows and Linux also fall back to appData instead of crashing when portable user_data is unwritable.
    for (const platform of ['win32', 'linux']) {
      assert.equal(
        portableUserData({ executable: path.join(root, 'SimMaster'), platform, appData, version: 'v1.2.3' }),
        path.join(appData, 'SimMaster', 'v1.2.3'),
      );
    }
    assert.equal(portableUserData({ ...options, override: root }), root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resolveWindowIconPath prefers packaged resources/app/icons over repo dev fallback resources/', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'simmaster-icon-test-'));
  try {
    // 1. Packaged layout: resources/app/icons/icon.ico & icon.png (zero resources/app/resources/)
    const resourcesPath = path.join(tmpRoot, 'packaged', 'resources');
    const appDir = path.join(resourcesPath, 'app');
    const iconsDir = path.join(appDir, 'icons');
    const srcDir = path.join(appDir, 'src');
    fs.mkdirSync(iconsDir, { recursive: true });
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(path.join(iconsDir, 'icon.ico'), 'ICO', 'utf8');
    fs.writeFileSync(path.join(iconsDir, 'icon.png'), 'PNG', 'utf8');

    assert.equal(
      resolveWindowIconPath({ resourcesPath, desktopRoot: appDir, srcDir, platform: 'win32' }),
      path.join(iconsDir, 'icon.ico'),
    );
    assert.equal(
      resolveWindowIconPath({ resourcesPath, desktopRoot: appDir, srcDir, platform: 'linux' }),
      path.join(iconsDir, 'icon.png'),
    );

    // 2. Repo dev fallback: desktop/resources/icon.* used when icons/ is absent
    const devDesktopRoot = path.join(tmpRoot, 'repo', 'desktop');
    const devResourcesDir = path.join(devDesktopRoot, 'resources');
    const devSrcDir = path.join(devDesktopRoot, 'src');
    fs.mkdirSync(devResourcesDir, { recursive: true });
    fs.mkdirSync(devSrcDir, { recursive: true });
    fs.writeFileSync(path.join(devResourcesDir, 'icon.ico'), 'DEV-ICO', 'utf8');
    fs.writeFileSync(path.join(devResourcesDir, 'icon.png'), 'DEV-PNG', 'utf8');

    assert.equal(
      resolveWindowIconPath({
        resourcesPath: path.join(tmpRoot, 'electron', 'resources'),
        desktopRoot: devDesktopRoot,
        srcDir: devSrcDir,
        platform: 'win32',
      }),
      path.join(devResourcesDir, 'icon.ico'),
    );
    assert.equal(
      resolveWindowIconPath({
        resourcesPath: path.join(tmpRoot, 'electron', 'resources'),
        desktopRoot: devDesktopRoot,
        srcDir: devSrcDir,
        platform: 'linux',
      }),
      path.join(devResourcesDir, 'icon.png'),
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
