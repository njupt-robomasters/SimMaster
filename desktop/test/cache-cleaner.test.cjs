'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const { parseCliArgs } = require('../src/config.cjs');
const {
  ELECTRON_SAFE_CLEAR_STORAGES,
  resolveDesktopCachePaths,
  clearDerivedCacheDirectory,
  clearDesktopCaches,
} = require('../src/cache-cleaner.cjs');

test('parseCliArgs parses --cache-dir and --cache-dir= forms', () => {
  const fromPair = parseCliArgs(['--config-dir', './tmp-cfg', '--cache-dir', './tmp-cache']);
  assert.equal(fromPair.configDir, path.resolve('./tmp-cfg'));
  assert.equal(fromPair.cacheDir, path.resolve('./tmp-cache'));

  const fromInline = parseCliArgs(['--cache-dir=./inline-cache']);
  assert.equal(fromInline.cacheDir, path.resolve('./inline-cache'));
});

test('ELECTRON_SAFE_CLEAR_STORAGES excludes localstorage and indexdb to protect Ed25519 identity', () => {
  assert.deepEqual([...ELECTRON_SAFE_CLEAR_STORAGES], [
    'cachestorage',
    'shadercache',
    'serviceworkers',
  ]);
  assert.equal(ELECTRON_SAFE_CLEAR_STORAGES.includes('localstorage'), false);
  assert.equal(ELECTRON_SAFE_CLEAR_STORAGES.includes('indexdb'), false);
});

test('clearDesktopCaches deletes Cache/shaders/* and MuJoCo physics cache while strictly preserving settings.json, desktop-config.json, logs, and Chromium Cache_Data', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'simmaster-desktop-cache-'));
  try {
    const configDir = path.join(tmpRoot, 'userData');
    const cacheDir = path.join(configDir, 'Cache');
    const shadersDir = path.join(cacheDir, 'shaders');
    const nestedShaderDir = path.join(shadersDir, 'd3d12');
    const physicsDir = path.join(cacheDir, 'physics');
    const logsDir = path.join(configDir, 'logs');
    const chromiumCacheDataDir = path.join(cacheDir, 'Cache_Data');

    fs.mkdirSync(nestedShaderDir, { recursive: true });
    fs.mkdirSync(physicsDir, { recursive: true });
    fs.mkdirSync(logsDir, { recursive: true });
    fs.mkdirSync(chromiumCacheDataDir, { recursive: true });

    // Protected files that MUST NEVER be deleted
    const settingsPath = path.join(configDir, 'settings.json');
    const desktopCfgPath = path.join(configDir, 'desktop-config.json');
    const desktopLogPath = path.join(logsDir, 'desktop.log');
    const chromiumDataPath = path.join(chromiumCacheDataDir, 'data_0');
    fs.writeFileSync(settingsPath, JSON.stringify({ language: 'zh-CN', audio: { muted: false } }), 'utf8');
    fs.writeFileSync(desktopCfgPath, JSON.stringify({ version: 1, webGpuRecovery: null }), 'utf8');
    fs.writeFileSync(desktopLogPath, '2026-12-26 INFO [DESKTOP] keep\n', 'utf8');
    fs.writeFileSync(chromiumDataPath, Buffer.alloc(128, 0xaa));

    // Derived caches to delete
    const psoPath = path.join(shadersDir, 'pso_d3d12.bin');
    const dxilPath = path.join(shadersDir, 'pbr_main_a1b2c3d4.dxil');
    const nestedDxilPath = path.join(nestedShaderDir, 'rt_ao.dxil');
    const mjbPath = path.join(physicsDir, 'hil-rmuc2027_7v7-wheel_leg-1234567890abcdef.mjb');
    const manifestPath = path.join(cacheDir, 'manifest.json');
    const lockPath = path.join(cacheDir, '.manifest.lock');
    const strayTmpPath = path.join(cacheDir, 'manifest.json.4321.tmp');

    fs.writeFileSync(psoPath, Buffer.alloc(4096, 1));
    fs.writeFileSync(dxilPath, Buffer.alloc(2048, 2));
    fs.writeFileSync(nestedDxilPath, Buffer.alloc(1024, 3));
    fs.writeFileSync(mjbPath, Buffer.alloc(8192, 4));
    fs.writeFileSync(manifestPath, '{"schemaVersion":1,"entries":{}}', 'utf8');
    fs.writeFileSync(lockPath, '', 'utf8');
    fs.writeFileSync(strayTmpPath, Buffer.alloc(256, 5));

    const expectedBytes =
      4096 + 2048 + 1024 + 8192 + fs.statSync(manifestPath).size + 256;

    let clearedStorages = null;
    const result = await clearDesktopCaches({
      configDir,
      userDataDir: configDir,
      clearSessionCaches: async (storages) => {
        clearedStorages = [...storages];
      },
    });

    assert.deepEqual(clearedStorages, ['cachestorage', 'shadercache', 'serviceworkers']);
    assert.equal(result.ok, true);
    assert.equal(result.shaderCacheCleared, true);
    assert.equal(result.physicsCacheCleared, true);
    assert.equal(result.browserCacheCleared, true);
    assert.equal(result.lockedFilesCount, 0);
    assert.equal(result.restartRequired, false);
    assert.equal(result.deletedFiles, 6);
    assert.equal(result.clearedBytes, expectedBytes);

    // Shaders, physics, manifest, lock, and stray tmp are all gone
    assert.equal(fs.existsSync(shadersDir), false);
    assert.equal(fs.existsSync(physicsDir), false);
    assert.equal(fs.existsSync(manifestPath), false);
    assert.equal(fs.existsSync(lockPath), false);
    assert.equal(fs.existsSync(strayTmpPath), false);

    // Protected user files & logs remain 100% intact
    assert.equal(fs.existsSync(settingsPath), true);
    assert.equal(JSON.parse(fs.readFileSync(settingsPath, 'utf8')).language, 'zh-CN');
    assert.equal(fs.existsSync(desktopCfgPath), true);
    assert.equal(fs.existsSync(desktopLogPath), true);
    assert.equal(fs.existsSync(chromiumDataPath), true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('clearDesktopCaches merges Engine /api/cache/clear results without double-counting and clears portable installDir cache', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'simmaster-desktop-engine-cache-'));
  try {
    const configDir = path.join(tmpRoot, 'cfg');
    const customCacheDir = path.join(tmpRoot, 'custom-cache');
    const installDir = path.join(tmpRoot, 'install');
    const engineShadersDir = path.join(customCacheDir, 'shaders');
    const portableShadersDir = path.join(installDir, 'cache', 'shaders');

    fs.mkdirSync(configDir, { recursive: true });
    fs.mkdirSync(engineShadersDir, { recursive: true });
    fs.mkdirSync(portableShadersDir, { recursive: true });

    const enginePso = path.join(engineShadersDir, 'pso_vulkan.bin');
    const portablePso = path.join(portableShadersDir, 'pso_d3d12.bin');
    fs.writeFileSync(enginePso, Buffer.alloc(3000, 7));
    fs.writeFileSync(portablePso, Buffer.alloc(1500, 8));

    const result = await clearDesktopCaches({
      configDir,
      cacheDir: customCacheDir,
      installDir,
      requestEngineCacheClear: async () => {
        // Simulate Engine stopping render.exe and deleting customCacheDir/shaders
        fs.rmSync(engineShadersDir, { recursive: true, force: true });
        return {
          ok: true,
          clearedBytes: 3000,
          deletedFiles: 1,
          renderShaderCacheCleared: true,
          physicsCacheCleared: true,
          cacheDir: customCacheDir,
          shaderCachePath: engineShadersDir,
          lockedFilesCount: 0,
          renderStopped: true,
          restartRequired: false,
        };
      },
      clearSessionCaches: async () => {},
    });

    assert.equal(result.ok, true);
    assert.equal(result.renderStopped, true);
    assert.equal(result.shaderCacheCleared, true);
    assert.equal(result.deletedFiles, 2);
    assert.equal(result.clearedBytes, 4500);
    assert.equal(result.shaderCachePath, engineShadersDir);
    assert.equal(fs.existsSync(enginePso), false);
    assert.equal(fs.existsSync(portablePso), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('clearDerivedCacheDirectory handles locked files gracefully and reports lockedFilesCount & shaderCacheCleared=false', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'simmaster-desktop-locked-'));
  try {
    const cacheDir = path.join(tmpRoot, 'cache');
    const shadersDir = path.join(cacheDir, 'shaders');
    fs.mkdirSync(shadersDir, { recursive: true });

    const lockedFile = path.join(shadersDir, 'pso_d3d12.bin');
    const unlockedFile = path.join(shadersDir, 'sky_pass.dxil');
    fs.writeFileSync(lockedFile, Buffer.alloc(2048, 1));
    fs.writeFileSync(unlockedFile, Buffer.alloc(512, 2));

    const simulatedFs = {
      lstatSync: fs.lstatSync,
      readdirSync: fs.readdirSync,
      rmdirSync: fs.rmdirSync,
      unlinkSync: (target) => {
        if (path.resolve(target) === path.resolve(lockedFile)) {
          const err = new Error('EBUSY: resource busy or locked');
          err.code = 'EBUSY';
          throw err;
        }
        return fs.unlinkSync(target);
      },
    };

    const res = clearDerivedCacheDirectory(cacheDir, { fsModule: simulatedFs });
    assert.equal(res.deletedFiles, 1);
    assert.equal(res.clearedBytes, 512);
    assert.equal(res.lockedFilesCount, 1);
    assert.equal(res.shaderCacheCleared, false);
    assert.equal(fs.existsSync(unlockedFile), false);
    assert.equal(fs.existsSync(lockedFile), true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('resolveDesktopCachePaths deduplicates case-variants on win32 and retains both Cache/ and cache/ on linux', () => {
  const winPaths = resolveDesktopCachePaths({
    configDir: path.join(os.tmpdir(), 'sm-win-cfg'),
    platform: 'win32',
  });
  const winCacheCandidates = winPaths.candidates.map((c) => path.basename(c.dir).toLowerCase());
  assert.equal(winCacheCandidates.filter((n) => n === 'cache').length, 1);

  const linuxPaths = resolveDesktopCachePaths({
    configDir: path.join(os.tmpdir(), 'sm-linux-cfg'),
    platform: 'linux',
  });
  const linuxNames = linuxPaths.candidates.map((c) => path.basename(c.dir));
  assert.ok(linuxNames.includes('cache'));
  assert.ok(linuxNames.includes('Cache'));

  // macOS .app installDir scans sibling parent/cache, NEVER inside SimMaster.app!
  const macBase = path.join(os.tmpdir(), 'sm-mac-install');
  const macPaths = resolveDesktopCachePaths({
    configDir: path.join(macBase, 'user_data'),
    installDir: path.join(macBase, 'SimMaster.app'),
    platform: 'darwin',
  });
  assert.ok(
    macPaths.candidates.every((c) => !c.dir.includes('SimMaster.app')),
    'macOS cache cleanup must never target paths inside SimMaster.app',
  );
  assert.ok(macPaths.candidates.some((c) => c.dir === path.join(macBase, 'cache')));
});

test('clearDesktopCaches propagates Engine failure, lockedFilesCount, and restartRequired accurately', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'simmaster-desktop-engine-fail-'));
  try {
    const configDir = path.join(tmpRoot, 'cfg');
    fs.mkdirSync(configDir, { recursive: true });
    const result = await clearDesktopCaches({
      configDir,
      requestEngineCacheClear: async () => ({
        ok: false,
        clearedBytes: 0,
        deletedFiles: 0,
        renderShaderCacheCleared: false,
        lockedFilesCount: 2,
        restartRequired: true,
        error: 'Shader cache busy',
      }),
      clearSessionCaches: async () => {},
    });
    assert.equal(result.ok, false);
    assert.equal(result.lockedFilesCount, 2);
    assert.equal(result.restartRequired, true);
    assert.equal(result.shaderCacheCleared, false);
    assert.match(result.error, /Shader cache busy/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
