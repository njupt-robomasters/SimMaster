'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createDesktopUpdates } = require('../src/desktop-updates.cjs');
const { parseUpdatedFromArg, DEFAULT_GITHUB_REPO } = require('../src/updater.cjs');

const release = {
  status: 'update-available',
  latestVersion: '0.14.0',
  assetUrl: 'https://github.com/njupt-robomasters/SimMaster/releases/download/v0.14.0/desktop.zip',
  assetName: 'desktop.zip',
  assetSizeBytes: 150,
  sha256Url: 'https://github.com/njupt-robomasters/SimMaster/releases/download/v0.14.0/SHA256SUMS.txt',
  releaseUrl: 'https://github.com/njupt-robomasters/SimMaster/releases/tag/v0.14.0',
};

function fixture({ headless = false, request = async () => true, ...overrides } = {}) {
  const history = [];
  const calls = [];
  const logs = [];
  const updater = {
    parseUpdatedFromArg,
    async cleanupUpdateBackup(dir) {
      calls.push(['cleanup', dir]);
      return { cleanedBackup: true, cleanedStaging: false, errors: [] };
    },
    async checkForReleaseUpdate({ currentVersion }) {
      calls.push(['check', currentVersion]);
      return release;
    },
    async downloadAndStageUpdate({ installDir, assetUrl, sha256Url, onProgress }) {
      calls.push(['download', assetUrl, sha256Url]);
      onProgress({ phase: 'verifying', downloadedBytes: 150, totalBytes: 150, percent: 100, bytesPerSec: 0 });
      onProgress({ phase: 'extracting', downloadedBytes: 150, totalBytes: 150, percent: 100, bytesPerSec: 0 });
      return { ok: true, installDir, stagedDir: 'staged' };
    },
    async launchDetachedSwapUpdater({ installDir, stagedDir, currentVersion, relaunchArgs }) {
      calls.push(['swap', installDir, stagedDir, currentVersion, relaunchArgs]);
      return { pid: 42, scriptPath: 'swap.sh' };
    },
    ...overrides,
  };
  const updates = createDesktopUpdates({
    app: { getVersion: () => '0.1.0' },
    argv: [
      '--updated-from=0.12.0', 'simmaster://join?code=123456', '--config-dir', '中文 配置',
      'simmaster://launch', '--updated-from', '0.11.0',
    ],
    installDir: 'install',
    headless,
    roomExit: {
      request(reason) {
        calls.push(['request', reason]);
        return request();
      },
      abortRestart: reason => calls.push(['abort', reason]),
    },
    publish: state => history.push(state),
    onRestart: () => calls.push(['restart']),
    openExternal: async url => calls.push(['open', url]),
    log: (level, message) => logs.push([level, message]),
    updater,
  });
  return { updates, history, calls, logs };
}

test('startup cleanup and the single automatic update check stay disabled in headless sessions', async () => {
  const headless = fixture({ headless: true });
  await headless.updates.cleanup();
  await headless.updates.checkAtStartup();
  assert.deepEqual(headless.calls, []);
  assert.equal(headless.updates.state.status, 'idle');

  const { updates, history, calls } = fixture();
  await updates.cleanup();
  await Promise.all([updates.checkAtStartup(), updates.checkAtStartup()]);
  assert.deepEqual(calls, [['cleanup', 'install'], ['check', '0.1.0']]);
  assert.deepEqual(history.map(state => state.status), ['checking', 'update-available']);
  assert.equal(updates.state.updatedFromVersion, '0.12.0');
  assert.equal(updates.state.totalBytes, 150);
  await updates.openManualDownload();
  await updates.openManualDownload('file:///private');
  await updates.openManualDownload('http://github.com/njupt-robomasters/SimMaster/releases');
  await updates.openManualDownload('https://attacker.invalid/fake.exe');
  await updates.openManualDownload('https://github.com/other-org/evil/releases');
  await updates.openManualDownload('https://objects.githubusercontent.com/github-production-release-asset/asset.zip');
  assert.deepEqual(calls.slice(-6), [
    ['open', release.releaseUrl],
    ['open', release.releaseUrl],
    ['open', release.releaseUrl],
    ['open', release.releaseUrl],
    ['open', release.releaseUrl],
    ['open', 'https://objects.githubusercontent.com/github-production-release-asset/asset.zip'],
  ]);
});

test('concurrent checkForUpdates calls deduplicate into a single in-flight request', async () => {
  const deferred = Promise.withResolvers();
  let checkCount = 0;
  const { updates } = fixture({
    async checkForReleaseUpdate() {
      checkCount += 1;
      return deferred.promise;
    },
  });
  const first = updates.check();
  const second = updates.check();
  assert.equal(checkCount, 1);
  deferred.resolve(release);
  const [r1, r2] = await Promise.all([first, second]);
  assert.equal(r1.status, 'update-available');
  assert.equal(r2.status, 'update-available');
  assert.equal(checkCount, 1);
});

test('a staged update waits for room exit, excludes concurrent actions and drops one-shot relaunch flags', async () => {
  const room = Promise.withResolvers();
  const requested = Promise.withResolvers();
  const { updates, history, calls } = fixture({
    request() {
      requested.resolve();
      return room.promise;
    },
  });
  await updates.check();
  const pending = updates.install();
  await requested.promise;
  assert.deepEqual(calls, [
    ['check', '0.1.0'],
    ['download', release.assetUrl, release.sha256Url],
    ['request', 'update'],
  ]);
  assert.equal((await updates.install()).error, 'Update already in progress');
  assert.equal(await updates.check(), updates.state);
  room.resolve(true);
  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(result.restarting, true);
  assert.equal(result.swapPid, 42);
  assert.deepEqual(history.slice(2).map(state => state.stage), [
    'downloading', 'verifying', 'extracting', 'restarting',
  ]);
  assert.deepEqual(calls.slice(3), [
    ['swap', 'install', 'staged', '0.1.0', ['--config-dir', '中文 配置']],
    ['restart'],
  ]);
});

test('cancelled room exits and failed swap launches release the install lock for a retry', async () => {
  let accepted = false;
  const { updates, calls } = fixture({
    request: async () => accepted,
    launchDetachedSwapUpdater() { throw new Error('swap failed'); },
  });
  await updates.check();
  assert.equal((await updates.install()).cancelled, true);
  assert.equal(updates.state.stage, 'idle');
  accepted = true;
  const result = await updates.install();
  assert.equal(result.error, 'swap failed');
  assert.equal(result.state.stage, 'error');
  assert.deepEqual(calls.at(-1), ['abort', 'update']);
  assert.equal((await updates.check()).status, 'update-available');
  assert.ok(!calls.some(([name]) => name === 'restart'));
});

test('read-only installations and unverified releases never request a room exit', async () => {
  const failures = [
    { ok: false, writable: false, fallbackManualPath: 'manual.zip' },
    { ok: false, writable: true, sha256Verified: false, error: 'missing digest', fallbackManualUrl: release.releaseUrl },
  ];
  const { updates, calls } = fixture({ downloadAndStageUpdate: async () => failures.shift() });
  await updates.check();
  const readonly = await updates.install();
  assert.equal(readonly.state.stage, 'readonly-fallback');
  assert.equal(readonly.fallbackManualPath, 'manual.zip');
  const refused = await updates.install();
  assert.equal(refused.state.stage, 'error');
  assert.equal(refused.sha256Verified, false);
  assert.equal(refused.fallbackManualUrl, release.releaseUrl);
  assert.deepEqual(calls, [['check', '0.1.0']]);
});
