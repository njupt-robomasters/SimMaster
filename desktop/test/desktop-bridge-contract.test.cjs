'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

function loadPreloadWithMocks({
  webGpuRecovery = null,
  webGpuAttemptImpl = () => true,
  usernameSync = 'os-user',
  getPathForFileImpl = (file) => file?.mockPath || '',
  env = { USER: 'env-user' },
} = {}) {
  let exposedName = null;
  let exposedBridge = null;
  let currentRecovery = webGpuRecovery;
  const preloadPath = path.resolve(__dirname, '../src/preload.cjs');
  const preloadSrc = fs.readFileSync(preloadPath, 'utf8');

  vm.runInNewContext(preloadSrc, {
    process: { platform: process.platform, env },
    require(id) {
      if (id === 'electron') {
        return {
          contextBridge: {
            exposeInMainWorld(name, api) {
              exposedName = name;
              exposedBridge = api;
            },
          },
          ipcRenderer: {
            sendSync(channel, ...args) {
              if (channel === 'simmaster:webgpu-state') return { recovery: currentRecovery };
              if (channel === 'simmaster:webgpu-attempt') {
                const ok = webGpuAttemptImpl(...args);
                if (args[0] === 'retry' && args[1] === 0 && ok) currentRecovery = null;
                return ok;
              }
              if (channel === 'simmaster:getSystemUsernameSync') return usernameSync;
              return null;
            },
            invoke: async () => null,
            send: () => {},
            on: () => {},
            removeListener: () => {},
          },
          webUtils: {
            getPathForFile: getPathForFileImpl,
          },
        };
      }
      if (id === './pose-shm-bridge.cjs') {
        return { McuPoseReader: class { open() { return false; } poll() { return null; } close() {} } };
      }
      if (id === './shm-bridge.cjs') {
        return { NativeSharedFramebufferReader: class { open() { return false; } tryReadLatestFrame() { return null; } close() {} } };
      }
      return require(id);
    },
  }, { filename: preloadPath });

  return { exposedName, exposedBridge };
}

function extractInterfaceKeys(tsSource, interfaceName) {
  const re = new RegExp(`export interface ${interfaceName}\\b[^{]*\\{([\\s\\S]*?)\\n\\}`, 'm');
  const match = tsSource.match(re);
  assert.ok(match, `Interface ${interfaceName} not found`);
  const body = match[1];
  const keys = [];
  for (const rawLine of body.split(/\r?\n/)) {
    // Only match top-level interface members (2-space indent, never nested parameter lines).
    const prop = rawLine.match(/^  (?:readonly\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\s*\??\s*[:(]/);
    if (prop) keys.push(prop[1]);
  }
  return keys;
}

test('preload.cjs, web/src/contracts/DesktopBridge.ts, and desktop/src/types.d.ts stay 100% key-symmetric', () => {
  const { exposedName, exposedBridge } = loadPreloadWithMocks();
  assert.equal(exposedName, 'simmasterDesktop');
  const preloadKeys = Object.keys(exposedBridge).sort();

  const repoRoot = path.resolve(__dirname, '../..');
  const desktopBridgeTs = fs.readFileSync(
    path.join(repoRoot, 'web', 'src', 'contracts', 'DesktopBridge.ts'),
    'utf8',
  );
  const mcuProtoTs = fs.readFileSync(
    path.join(repoRoot, 'web', 'src', 'contracts', 'McuProtocol.ts'),
    'utf8',
  );
  const desktopTypesDts = fs.readFileSync(
    path.resolve(__dirname, '../src/types.d.ts'),
    'utf8',
  );

  // desktop/src/types.d.ts re-exports directly from the single TS source of truth.
  assert.match(desktopTypesDts, /from '\.\.\/\.\.\/web\/src\/contracts\/DesktopBridge'/);
  assert.match(desktopTypesDts, /\bSimMasterDesktopBridge\b/);

  const tsKeys = Array.from(new Set([
    ...extractInterfaceKeys(mcuProtoTs, 'McuPoseBridge'),
    ...extractInterfaceKeys(desktopBridgeTs, 'DesktopRoomExitBridge'),
    ...extractInterfaceKeys(desktopBridgeTs, 'SimMasterDesktopBridge'),
  ])).sort();

  assert.deepEqual(preloadKeys, tsKeys);
  assert.ok(preloadKeys.includes('getPathForFile'), 'preload must expose webUtils.getPathForFile');
  assert.ok(!preloadKeys.includes('versions'), 'phantom versions property must not exist');
  assert.ok(!preloadKeys.includes('onKeyIntercept'), 'dead onKeyIntercept channel must not exist');
});

test('preload exposes webUtils.getPathForFile, live webGpuRecovery, OS-first username, and null-safe pollRenderFrame', () => {
  const { exposedBridge } = loadPreloadWithMocks({
    webGpuRecovery: 'gpu-crash',
    usernameSync: 'real-os-account',
    env: { USER: 'overridden-env-user' },
    getPathForFileImpl: (file) => file.nativePath,
  });

  // 1. Electron 32+ .elf file picker path resolution via webUtils
  assert.equal(exposedBridge.getPathForFile({ nativePath: 'C:\\firmware\\gimbal.elf' }), 'C:\\firmware\\gimbal.elf');
  assert.equal(exposedBridge.getPathForFile(null), '');

  // 2. OS account username via main IPC wins over env var
  assert.equal(exposedBridge.systemUsername, 'real-os-account');

  // 3. webGpuRecovery updates immediately when retry succeeds (never frozen stale)
  assert.equal(exposedBridge.webGpuRecovery, 'gpu-crash');
  assert.equal(exposedBridge.getWebGpuRecovery(), 'gpu-crash');
  assert.equal(exposedBridge.webGpuAttempt('retry', 0), true);
  assert.equal(exposedBridge.webGpuRecovery, null);
  assert.equal(exposedBridge.getWebGpuRecovery(), null);

  // 4. Null/empty options to pollRenderFrame never throw TypeError
  assert.equal(exposedBridge.pollRenderFrame('simmaster_fb_0123456789abcdef', null), null);
  assert.equal(exposedBridge.pollRenderFrame('simmaster_fb_0123456789abcdef', undefined), null);
});
