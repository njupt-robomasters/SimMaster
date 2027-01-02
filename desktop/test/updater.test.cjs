'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  DEFAULT_GITHUB_REPO, resolveUpdateRepo, parseSemver, compareSemver, checkForReleaseUpdate,
} = require('../src/updater.cjs');

test('DEFAULT_GITHUB_REPO and resolveUpdateRepo respect env and explicit overrides', () => {
  assert.equal(DEFAULT_GITHUB_REPO, 'njupt-robomasters/SimMaster');

  const prev = process.env.SIMMASTER_UPDATE_REPO;
  try {
    delete process.env.SIMMASTER_UPDATE_REPO;
    assert.equal(resolveUpdateRepo(), 'njupt-robomasters/SimMaster');
    assert.equal(resolveUpdateRepo('custom-org/custom-repo'), 'custom-org/custom-repo');
    assert.equal(resolveUpdateRepo('https://github.com/custom-org/custom-repo/'), 'custom-org/custom-repo');

    process.env.SIMMASTER_UPDATE_REPO = 'env-org/env-repo';
    assert.equal(resolveUpdateRepo(), 'env-org/env-repo');
    assert.equal(resolveUpdateRepo('explicit/repo'), 'explicit/repo');

    // Invalid override falls back cleanly
    process.env.SIMMASTER_UPDATE_REPO = 'invalid repo with spaces';
    assert.equal(resolveUpdateRepo(), 'njupt-robomasters/SimMaster');
  } finally {
    if (prev === undefined) delete process.env.SIMMASTER_UPDATE_REPO;
    else process.env.SIMMASTER_UPDATE_REPO = prev;
  }
});

test('compareSemver handles v-prefix, major.minor.patch, build metadata, and prereleases', () => {
  assert.equal(compareSemver('0.1.0', '0.14.0'), -1);
  assert.equal(compareSemver('v0.1.0', 'v0.14.0'), -1);
  assert.equal(compareSemver('0.9.9', '0.10.0'), -1);
  assert.equal(compareSemver('0.14.0', '0.14.0'), 0);
  assert.equal(compareSemver('v0.14.0', '0.14.0'), 0);
  assert.equal(compareSemver('0.14.1', '0.14.0'), 1);
  assert.equal(compareSemver('1.0.0', '0.99.99'), 1);

  // Build metadata is ignored for SemVer precedence
  assert.equal(compareSemver('0.14.0+sha.abc123', '0.14.0'), 0);
  assert.equal(compareSemver('v0.14.0+build.1', '0.14.0+build.99'), 0);
  assert.equal(compareSemver('0.1.0+dirty', '0.14.0+clean'), -1);

  // Prerelease precedence
  assert.equal(compareSemver('0.14.0-rc.1', '0.14.0'), -1);
  assert.equal(compareSemver('0.14.0', '0.14.0-rc.1'), 1);
  assert.equal(compareSemver('0.14.0-alpha.2', '0.14.0-alpha.10'), -1);
  assert.equal(compareSemver('0.14.0-beta.1', '0.14.0-alpha.9'), 1);

  // Single-number date-prefixed dev versions must not parse as a huge SemVer major
  assert.equal(parseSemver('20260401-1200-c50706db'), null);
  assert.equal(parseSemver('1'), null);
});

test('checkForReleaseUpdate queries GitHub Releases, matches platform ZIP + SHA256SUMS, and handles offline cleanly', async () => {
  const seenRequests = [];
  const mockReleasePayload = {
    tag_name: 'v0.14.0',
    html_url: 'https://github.com/njupt-robomasters/SimMaster/releases/tag/v0.14.0',
    body: '## Highlights\n- Faster MuJoCo stepping\n- Portable auto-updater',
    assets: [
      {
        name: 'SimMaster-Web-v0.14.0.zip',
        browser_download_url: 'https://example.invalid/SimMaster-Web-v0.14.0.zip',
        size: 12_000_000,
      },
      {
        name: 'SimMaster-Desktop-v0.14.0-windows-x64.zip',
        browser_download_url: 'https://example.invalid/SimMaster-Desktop-v0.14.0-windows-x64.zip',
        size: 145_000_000,
      },
      {
        name: 'SimMaster-Desktop-v0.14.0-linux-x64.zip',
        browser_download_url: 'https://example.invalid/SimMaster-Desktop-v0.14.0-linux-x64.zip',
        size: 138_000_000,
      },
      {
        name: 'SHA256SUMS.txt',
        browser_download_url: 'https://example.invalid/SHA256SUMS.txt',
        size: 320,
      },
    ],
  };

  const okFetch = async (url, init) => {
    seenRequests.push({ url, headers: init.headers });
    return {
      ok: true,
      status: 200,
      async json() {
        return mockReleasePayload;
      },
    };
  };

  // Windows outdated -> always reports update-available
  const winRes = await checkForReleaseUpdate({
    currentVersion: '0.1.0',
    platform: 'win32',
    arch: 'x64',
    fetchImpl: okFetch,
  });
  assert.equal(winRes.status, 'update-available');
  assert.equal(winRes.currentVersion, '0.1.0');
  assert.equal(winRes.latestVersion, '0.14.0');
  assert.equal(winRes.tagName, 'v0.14.0');
  assert.equal(winRes.assetName, 'SimMaster-Desktop-v0.14.0-windows-x64.zip');
  assert.equal(winRes.assetUrl, 'https://example.invalid/SimMaster-Desktop-v0.14.0-windows-x64.zip');
  assert.equal(winRes.assetSizeBytes, 145_000_000);
  assert.equal(winRes.sha256Url, 'https://example.invalid/SHA256SUMS.txt');
  assert.match(winRes.releaseNotes, /Faster MuJoCo stepping/);

  assert.equal(
    seenRequests[0].url,
    'https://api.github.com/repos/njupt-robomasters/SimMaster/releases/latest',
  );
  assert.equal(seenRequests[0].headers['User-Agent'], 'SimMaster-Desktop');

  // Linux outdated -> selects linux-x64.zip
  const linuxRes = await checkForReleaseUpdate({
    currentVersion: 'v0.13.9',
    platform: 'linux',
    arch: 'x64',
    fetchImpl: okFetch,
  });
  assert.equal(linuxRes.status, 'update-available');
  assert.equal(linuxRes.assetName, 'SimMaster-Desktop-v0.14.0-linux-x64.zip');

  // Same or newer version -> up-to-date
  const upToDate = await checkForReleaseUpdate({
    currentVersion: '0.14.0',
    platform: 'win32',
    arch: 'x64',
    fetchImpl: okFetch,
  });
  assert.equal(upToDate.status, 'up-to-date');

  const localNewer = await checkForReleaseUpdate({
    currentVersion: '0.15.0',
    platform: 'win32',
    arch: 'x64',
    fetchImpl: okFetch,
  });
  assert.equal(localNewer.status, 'up-to-date');

  // Offline network failure -> returns { status: 'offline' } without throwing
  const offlineRes = await checkForReleaseUpdate({
    currentVersion: '0.1.0',
    fetchImpl: async () => {
      throw new Error('ENOTFOUND api.github.com');
    },
  });
  assert.equal(offlineRes.status, 'offline');

  // HTTP 503 failure -> returns { status: 'offline' } without throwing
  const rateLimitedRes = await checkForReleaseUpdate({
    currentVersion: '0.1.0',
    fetchImpl: async () => ({ ok: false, status: 503 }),
  });
  assert.equal(rateLimitedRes.status, 'offline');
});

test('stable release discovery distinguishes empty, throttled and missing desktop builds', async () => {
  const run = (fetchImpl) => checkForReleaseUpdate({
    currentVersion: '0.1.0-beta.1', platform: 'darwin', arch: 'arm64', fetchImpl,
  });
  const ok = (body) => ({ ok: true, json: async () => body });
  const probe = (result) => run(async (url) => {
    if (url.endsWith('/releases/latest')) return { ok: false, status: 404 };
    assert.match(url, /\/releases\?per_page=1$/);
    return result;
  });
  assert.equal((await probe(ok([{ prerelease: true }]))).status, 'no-stable-release');
  assert.equal((await probe({ status: 403 })).status, 'rate-limited');
  assert.equal((await probe({ status: 404 })).status, 'offline');
  assert.equal((await run(async () => ({ status: 429 }))).status, 'rate-limited');
  assert.equal((await run(async () => { throw new DOMException('', 'AbortError'); })).reason, 'timeout');
  const assets = [
    'SimMaster-Engine-v1.0.0-macos-arm64.zip',
    'SimMaster-QEMU-Source-v1.0.0-macos-arm64.zip',
    'SimMaster-Web-v1.0.0.zip',
    'SimMaster-Desktop-v1.0.0-linux-x64.zip',
    'SimMaster-Desktop-v0.9.0-macos-arm64.zip',
  ].map(name => ({ name, browser_download_url: 'https://example.invalid/' }));
  const check = () => run(async () => ok({ tag_name: 'v1.0.0', assets }));
  assert.equal((await check()).status, 'missing-platform');
  assets.push({ name: 'SimMaster-Desktop-v1.0.0-macos-arm64.zip', browser_download_url: 'https://example.invalid/app' });
  assert.equal((await check()).assetUrl, 'https://example.invalid/app');
});

test('the check timeout covers reading the GitHub response body', async () => {
  const result = await checkForReleaseUpdate({
    currentVersion: '0.1.0', timeoutMs: 25,
    fetchImpl: async (_url, { signal }) => ({
      ok: true,
      json: () => new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve({}), 500);
        signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); });
      }),
    }),
  });
  assert.equal(result.reason, 'timeout');
});
