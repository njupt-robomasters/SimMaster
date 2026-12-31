'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const zlib = require('node:zlib');

const {
  DEFAULT_GITHUB_REPO,
  UPDATE_STAGING_DIRNAME,
  UPDATE_BACKUP_DIRNAME,
  resolveUpdateRepo,
  compareSemver,
  checkForReleaseUpdate,
  parseSha256Sums,
  computeFileSha256,
  verifyFileSha256,
  extractZipArchive,
  downloadAndStageUpdate,
  quoteWindowsArg,
  buildSwapScript,
  launchDetachedSwapUpdater,
  parseUpdatedFromArg,
  cleanupUpdateBackup,
} = require('../src/updater.cjs');

/**
 * Minimal pure-Node ZIP builder (supports DEFLATE method 8 and STORE method 0)
 * for deterministic, external-tool-free test fixture generation.
 */
function buildTestZipBuffer(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const isDir = Boolean(entry.isDir) || entry.name.endsWith('/');
    const rawData = isDir
      ? Buffer.alloc(0)
      : Buffer.isBuffer(entry.content)
        ? entry.content
        : Buffer.from(String(entry.content ?? ''), 'utf8');
    const method = !isDir && entry.store !== true && rawData.length > 0 ? 8 : 0;
    const compData = method === 8 ? zlib.deflateRawSync(rawData) : rawData;
    const crc = rawData.length > 0 ? zlib.crc32(rawData) >>> 0 : 0;

    // Local File Header (30 bytes + name)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4); // version needed
    lfh.writeUInt16LE(0x0800, 6); // UTF-8 flag
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compData.length, 18);
    lfh.writeUInt32LE(rawData.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    localParts.push(lfh, nameBuf, compData);

    // Central Directory Header (46 bytes + name)
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE((3 << 8) | 20, 4); // Unix made-by
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compData.length, 20);
    cd.writeUInt32LE(rawData.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    const unixMode = isDir ? 0o040755 : entry.mode ?? 0o100644;
    cd.writeUInt32LE((unixMode << 16) >>> 0, 38);
    cd.writeUInt32LE(offset, 42);

    cdParts.push(cd, nameBuf);
    offset += lfh.length + nameBuf.length + compData.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function createChunkedResponse(buf, { status = 200, chunkSize = 64, headers = {} } = {}) {
  const stream = new ReadableStream({
    start(controller) {
      for (let i = 0; i < buf.length; i += chunkSize) {
        controller.enqueue(new Uint8Array(buf.subarray(i, Math.min(buf.length, i + chunkSize))));
      }
      controller.close();
    },
  });
  const headerMap = new Map(
    Object.entries({
      'content-length': String(buf.length),
      ...headers,
    }).map(([k, v]) => [k.toLowerCase(), v]),
  );
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (k) => headerMap.get(String(k).toLowerCase()) ?? null,
    },
    body: stream,
    async text() {
      return buf.toString('utf8');
    },
    async arrayBuffer() {
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
  };
}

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
  assert.equal(compareSemver('0.13.0', '0.14.0'), -1);
  assert.equal(compareSemver('v0.13.0', 'v0.14.0'), -1);
  assert.equal(compareSemver('0.9.9', '0.10.0'), -1);
  assert.equal(compareSemver('0.14.0', '0.14.0'), 0);
  assert.equal(compareSemver('v0.14.0', '0.14.0'), 0);
  assert.equal(compareSemver('0.14.1', '0.14.0'), 1);
  assert.equal(compareSemver('1.0.0', '0.99.99'), 1);

  // Build metadata is ignored for SemVer precedence
  assert.equal(compareSemver('0.14.0+sha.abc123', '0.14.0'), 0);
  assert.equal(compareSemver('v0.14.0+build.1', '0.14.0+build.99'), 0);
  assert.equal(compareSemver('0.13.0+dirty', '0.14.0+clean'), -1);

  // Prerelease precedence
  assert.equal(compareSemver('0.14.0-rc.1', '0.14.0'), -1);
  assert.equal(compareSemver('0.14.0', '0.14.0-rc.1'), 1);
  assert.equal(compareSemver('0.14.0-alpha.2', '0.14.0-alpha.10'), -1);
  assert.equal(compareSemver('0.14.0-beta.1', '0.14.0-alpha.9'), 1);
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
    currentVersion: '0.13.0',
    platform: 'win32',
    arch: 'x64',
    fetchImpl: okFetch,
  });
  assert.equal(winRes.status, 'update-available');
  assert.equal(winRes.currentVersion, '0.13.0');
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
    currentVersion: '0.13.0',
    fetchImpl: async () => {
      throw new Error('ENOTFOUND api.github.com');
    },
  });
  assert.equal(offlineRes.status, 'offline');

  // HTTP 503 failure -> returns { status: 'offline' } without throwing
  const rateLimitedRes = await checkForReleaseUpdate({
    currentVersion: '0.13.0',
    fetchImpl: async () => ({ ok: false, status: 503 }),
  });
  assert.equal(rateLimitedRes.status, 'offline');
});

test('parseSha256Sums and verifyFileSha256 validate authentic files and reject tampering', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'simmaster-sha-test-'));
  try {
    const filePath = path.join(tmpDir, 'SimMaster-Desktop-v0.14.0-windows-x64.zip');
    const originalData = Buffer.from('SimMaster portable archive payload v0.14.0', 'utf8');
    await fsp.writeFile(filePath, originalData);

    const expectedHex = crypto.createHash('sha256').update(originalData).digest('hex');
    const sumsText = [
      '# SimMaster Release Checksums',
      `0000000000000000000000000000000000000000000000000000000000000000  SimMaster-Web-v0.14.0.zip`,
      `${expectedHex.toUpperCase()} *./dist/SimMaster-Desktop-v0.14.0-windows-x64.zip`,
    ].join('\n');

    assert.equal(parseSha256Sums(sumsText, 'SimMaster-Desktop-v0.14.0-windows-x64.zip'), expectedHex);
    assert.equal(parseSha256Sums(sumsText, 'missing.zip'), null);

    assert.equal(await computeFileSha256(filePath), expectedHex);
    assert.equal(await verifyFileSha256(filePath, expectedHex), true);
    assert.equal(await verifyFileSha256(filePath, expectedHex.toUpperCase()), true);
    assert.equal(await verifyFileSha256(filePath, 'not-a-sha'), false);

    // Tamper 1 byte -> strict mismatch
    const tampered = Buffer.from(originalData);
    tampered[0] ^= 0xff;
    await fsp.writeFile(filePath, tampered);
    assert.equal(await verifyFileSha256(filePath, expectedHex), false);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('downloadAndStageUpdate streams progress, verifies SHA-256, flattens single-root ZIP, and rejects tampered/malicious archives', async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'simmaster-stage-test-'));
  try {
    const installDir = path.join(tmpRoot, 'install');
    await fsp.mkdir(installDir, { recursive: true });

    // Create a single-top-level-folder ZIP (SimMaster-Desktop-v0.14.0-windows-x64/...)
    const zipBuf = buildTestZipBuffer([
      { name: 'SimMaster-Desktop-v0.14.0-windows-x64/', isDir: true },
      { name: 'SimMaster-Desktop-v0.14.0-windows-x64/SimMaster.exe', content: 'NEW-BINARY-V0.14.0' },
      {
        name: 'SimMaster-Desktop-v0.14.0-windows-x64/resources/app/package.json',
        content: JSON.stringify({ version: '0.14.0' }),
      },
      {
        name: 'SimMaster-Desktop-v0.14.0-windows-x64/empty.txt',
        content: '',
        store: true,
      },
    ]);
    const zipSha = crypto.createHash('sha256').update(zipBuf).digest('hex');
    const sumsText = `${zipSha}  SimMaster-Desktop-v0.14.0-windows-x64.zip\n`;

    const progressEvents = [];
    const mockFetch = async (url) => {
      if (url.endsWith('.zip')) {
        return createChunkedResponse(zipBuf, { chunkSize: 48 });
      }
      if (url.endsWith('SHA256SUMS.txt')) {
        return createChunkedResponse(Buffer.from(sumsText, 'utf8'));
      }
      return { ok: false, status: 404 };
    };

    const result = await downloadAndStageUpdate({
      assetUrl: 'https://example.invalid/SimMaster-Desktop-v0.14.0-windows-x64.zip',
      sha256Url: 'https://example.invalid/SHA256SUMS.txt',
      assetName: 'SimMaster-Desktop-v0.14.0-windows-x64.zip',
      installDir,
      onProgress: (ev) => progressEvents.push(ev),
      fetchImpl: mockFetch,
    });

    assert.equal(result.ok, true);
    assert.equal(result.writable, true);
    assert.equal(result.sha256Verified, true);
    assert.equal(result.sha256Hex, zipSha);
    assert.equal(result.flattenedRoot, 'SimMaster-Desktop-v0.14.0-windows-x64');
    assert.equal(result.extractedFiles, 3);

    // Flattened directly into <installDir>/.update/staged/
    assert.equal(
      await fsp.readFile(path.join(result.stagedDir, 'SimMaster.exe'), 'utf8'),
      'NEW-BINARY-V0.14.0',
    );
    assert.equal(
      JSON.parse(
        await fsp.readFile(path.join(result.stagedDir, 'resources', 'app', 'package.json'), 'utf8'),
      ).version,
      '0.14.0',
    );
    assert.equal(await fsp.readFile(path.join(result.stagedDir, 'empty.txt'), 'utf8'), '');

    // Progress phases reported in order
    const phases = progressEvents.map((e) => e.phase);
    assert.ok(phases.includes('downloading'));
    assert.ok(phases.includes('verifying'));
    assert.ok(phases.includes('extracting'));
    const dlEvents = progressEvents.filter((e) => e.phase === 'downloading');
    assert.equal(dlEvents[dlEvents.length - 1].downloadedBytes, zipBuf.length);
    assert.equal(dlEvents[dlEvents.length - 1].percent, 100);

    // Tampered SHA-256 must throw and clean up downloaded & staged files
    const badSumsFetch = async (url) => {
      if (url.endsWith('.zip')) return createChunkedResponse(zipBuf);
      return createChunkedResponse(
        Buffer.from(`${'a'.repeat(64)}  SimMaster-Desktop-v0.14.0-windows-x64.zip\n`, 'utf8'),
      );
    };
    await assert.rejects(
      () =>
        downloadAndStageUpdate({
          assetUrl: 'https://example.invalid/SimMaster-Desktop-v0.14.0-windows-x64.zip',
          sha256Url: 'https://example.invalid/SHA256SUMS.txt',
          assetName: 'SimMaster-Desktop-v0.14.0-windows-x64.zip',
          installDir,
          fetchImpl: badSumsFetch,
        }),
      /SHA-256 verification failed/i,
    );
    assert.equal(fs.existsSync(path.join(installDir, UPDATE_STAGING_DIRNAME, 'staged')), false);
    assert.equal(
      fs.existsSync(path.join(installDir, UPDATE_STAGING_DIRNAME, 'SimMaster-Desktop-v0.14.0-windows-x64.zip')),
      false,
    );

    // Zip-Slip path traversal archive must be rejected
    const evilZip = buildTestZipBuffer([{ name: '../escape.txt', content: 'pwned' }]);
    const evilZipPath = path.join(tmpRoot, 'evil.zip');
    await fsp.writeFile(evilZipPath, evilZip);
    await assert.rejects(
      () => extractZipArchive(evilZipPath, path.join(tmpRoot, 'evil-out')),
      /Unsafe ZIP entry path rejected/i,
    );
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('extractZipArchive preserves flat archives without stripping root files', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'simmaster-flat-zip-'));
  try {
    const flatZip = buildTestZipBuffer([
      { name: 'SimMaster.exe', content: 'FLAT-EXE' },
      { name: 'resources/manifest.json', content: '{"ok":true}' },
    ]);
    const zipPath = path.join(tmpDir, 'flat.zip');
    const outDir = path.join(tmpDir, 'out');
    await fsp.writeFile(zipPath, flatZip);

    const stats = await extractZipArchive(zipPath, outDir, { flattenSingleRoot: true });
    assert.equal(stats.flattenedRoot, null);
    assert.equal(stats.extractedFiles, 2);
    assert.equal(await fsp.readFile(path.join(outDir, 'SimMaster.exe'), 'utf8'), 'FLAT-EXE');
    assert.equal(
      await fsp.readFile(path.join(outDir, 'resources', 'manifest.json'), 'utf8'),
      '{"ok":true}',
    );
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('downloadAndStageUpdate returns clean read-only fallback when installDir is not writable', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'simmaster-ro-test-'));
  try {
    let fetchCalled = false;
    const res = await downloadAndStageUpdate({
      assetUrl: 'https://example.invalid/SimMaster-Desktop-v0.14.0-windows-x64.zip',
      releaseUrl: 'https://github.com/njupt-robomasters/SimMaster/releases/tag/v0.14.0',
      assetName: 'SimMaster-Desktop-v0.14.0-windows-x64.zip',
      installDir: tmpDir,
      fallbackDir: path.join(tmpDir, 'manual'),
      accessImpl: async () => {
        const err = new Error('EACCES: permission denied');
        err.code = 'EACCES';
        throw err;
      },
      fetchImpl: async () => {
        fetchCalled = true;
        throw new Error('fetch should not be called when installDir is read-only');
      },
    });

    assert.equal(res.ok, false);
    assert.equal(res.writable, false);
    assert.equal(fetchCalled, false);
    assert.ok(res.fallbackManualPath.endsWith('SimMaster-Desktop-v0.14.0-windows-x64.zip'));
    assert.equal(
      res.manualDownloadUrl,
      'https://github.com/njupt-robomasters/SimMaster/releases/tag/v0.14.0',
    );
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('downloadAndStageUpdate fails closed when SHA256SUMS.txt is absent unless allowUnverifiedForTest is enabled', async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'simmaster-failclosed-test-'));
  try {
    const installDir = path.join(tmpRoot, 'install');
    await fsp.mkdir(installDir, { recursive: true });

    const releaseUrl = 'https://github.com/njupt-robomasters/SimMaster/releases/tag/v0.14.0';
    const zipBuf = buildTestZipBuffer([
      { name: 'SimMaster-Desktop-v0.14.0-windows-x64/', isDir: true },
      { name: 'SimMaster-Desktop-v0.14.0-windows-x64/SimMaster.exe', content: 'UNVERIFIED-PAYLOAD' },
    ]);

    // 1. Missing sha256Url fails closed BEFORE downloading archive
    let fetchCalls = 0;
    const missingRes = await downloadAndStageUpdate({
      assetUrl: 'https://example.invalid/SimMaster-Desktop-v0.14.0-windows-x64.zip',
      sha256Url: null,
      releaseUrl,
      assetName: 'SimMaster-Desktop-v0.14.0-windows-x64.zip',
      installDir,
      fetchImpl: async () => {
        fetchCalls += 1;
        return createChunkedResponse(zipBuf);
      },
    });
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.sha256Verified, false);
    assert.equal(missingRes.fallbackManualUrl, releaseUrl);
    assert.match(missingRes.error, /SHA256SUMS\.txt/i);
    assert.equal(fetchCalls, 0);
    assert.equal(fs.existsSync(path.join(installDir, UPDATE_STAGING_DIRNAME, 'staged')), false);

    // 2. HTTP 404 on SHA256SUMS.txt fails closed and cleans up downloaded archive
    const notFoundRes = await downloadAndStageUpdate({
      assetUrl: 'https://example.invalid/SimMaster-Desktop-v0.14.0-windows-x64.zip',
      sha256Url: 'https://example.invalid/SHA256SUMS.txt',
      releaseUrl,
      assetName: 'SimMaster-Desktop-v0.14.0-windows-x64.zip',
      installDir,
      fetchImpl: async (url) => {
        if (url.endsWith('.zip')) return createChunkedResponse(zipBuf);
        return { ok: false, status: 404 };
      },
    });
    assert.equal(notFoundRes.ok, false);
    assert.equal(notFoundRes.sha256Verified, false);
    assert.equal(notFoundRes.fallbackManualUrl, releaseUrl);
    assert.match(notFoundRes.error, /SHA256SUMS\.txt/i);
    assert.equal(
      fs.existsSync(path.join(installDir, UPDATE_STAGING_DIRNAME, 'SimMaster-Desktop-v0.14.0-windows-x64.zip')),
      false,
    );
    assert.equal(fs.existsSync(path.join(installDir, UPDATE_STAGING_DIRNAME, 'staged')), false);

    // 3. Explicit test-only escape hatch allowUnverifiedForTest: true allows staging
    const allowedRes = await downloadAndStageUpdate({
      assetUrl: 'https://example.invalid/SimMaster-Desktop-v0.14.0-windows-x64.zip',
      sha256Url: null,
      releaseUrl,
      assetName: 'SimMaster-Desktop-v0.14.0-windows-x64.zip',
      installDir,
      allowUnverifiedForTest: true,
      fetchImpl: async () => createChunkedResponse(zipBuf),
    });
    assert.equal(allowedRes.ok, true);
    assert.equal(allowedRes.sha256Verified, false);
    assert.equal(
      await fsp.readFile(path.join(allowedRes.stagedDir, 'SimMaster.exe'), 'utf8'),
      'UNVERIFIED-PAYLOAD',
    );
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('quoteWindowsArg and buildSwapScript preserve Windows relaunch arguments with spaces and quotes', async () => {
  assert.equal(quoteWindowsArg('--updated-from=0.13.0'), '--updated-from=0.13.0');
  assert.equal(quoteWindowsArg(''), '""');
  assert.equal(quoteWindowsArg('C:\\Users\\John Doe\\cfg'), '"C:\\Users\\John Doe\\cfg"');
  assert.equal(quoteWindowsArg('C:\\Users\\John Doe\\cfg\\'), '"C:\\Users\\John Doe\\cfg\\\\"');
  assert.equal(quoteWindowsArg('--note=hello "world"'), '"--note=hello \\"world\\""');
  assert.equal(
    quoteWindowsArg('C:\\Program Files\\"quoted"'),
    '"C:\\Program Files\\\\\\"quoted\\""',
  );

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'simmaster-args-test-'));
  try {
    const installDir = path.join(tmpDir, 'install');
    const stagedDir = path.join(installDir, UPDATE_STAGING_DIRNAME, 'staged');
    const exePath = path.join(installDir, 'SimMaster.exe');
    const spacedConfigDir = "C:\\Users\\John Doe\\SimMaster's Config\\";
    const quotedFlag = '--note=hello "world" $HOME';

    const built = buildSwapScript({
      installDir,
      stagedDir,
      exePath,
      parentPid: 0,
      platform: 'win32',
      currentVersion: '0.13.0',
      relaunchArgs: ['--config-dir', spacedConfigDir, quotedFlag],
    });

    assert.match(built.scriptContent, /'"C:\\Users\\John Doe\\SimMaster''s Config\\\\"'/);
    assert.match(built.scriptContent, /'"--note=hello \\"world\\" \$HOME"'/);
    assert.match(built.scriptContent, /\$RelaunchArgumentLine = \$RelaunchArgs -join ' '/);
    assert.match(
      built.scriptContent,
      /Start-Process -FilePath \$ExePath -ArgumentList \$RelaunchArgumentLine -WorkingDirectory \$InstallDir/,
    );

    if (process.platform === 'win32') {
      // Execute the generated $RelaunchArgs + Start-Process logic against real node.exe
      const dumpScript = path.join(tmpDir, 'dump-argv.cjs');
      const outJson = path.join(tmpDir, 'argv-out.json');
      await fsp.writeFile(
        dumpScript,
        "require('node:fs').writeFileSync(process.argv[2], JSON.stringify(process.argv.slice(3)), 'utf8');\n",
        'utf8',
      );

      const liveBuilt = buildSwapScript({
        installDir,
        stagedDir,
        exePath: process.execPath,
        parentPid: 0,
        platform: 'win32',
        currentVersion: '0.13.0',
        relaunchArgs: ['--config-dir', spacedConfigDir, quotedFlag],
      });
      const psScript = path.join(tmpDir, 'verify-relaunch-args.ps1');
      // Extract the generated $RelaunchArgs line from buildSwapScript and test Start-Process with node.exe
      const relaunchLine = liveBuilt.scriptContent
        .split(/\r?\n/)
        .find((l) => l.startsWith('$RelaunchArgs = '));
      assert.ok(relaunchLine, 'expected $RelaunchArgs assignment in generated .ps1');
      const harness = [
        '$ErrorActionPreference = "Stop"',
        relaunchLine,
        `$Prefix = @('${quoteWindowsArg(dumpScript).replace(/'/g, "''")}', '${quoteWindowsArg(outJson).replace(/'/g, "''")}')`,
        "$ArgumentLine = ($Prefix + $RelaunchArgs) -join ' '",
        `Start-Process -FilePath '${process.execPath.replace(/'/g, "''")}' -ArgumentList $ArgumentLine -Wait -NoNewWindow`,
      ].join('\r\n');
      await fsp.writeFile(psScript, `\uFEFF${harness}`, 'utf8');
      execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', psScript],
        { stdio: 'pipe', windowsHide: true },
      );

      const received = JSON.parse(await fsp.readFile(outJson, 'utf8'));
      assert.deepEqual(received, [
        '--updated-from=0.13.0',
        '--config-dir',
        spacedConfigDir,
        quotedFlag,
      ]);
    }
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('buildSwapScript, launchDetachedSwapUpdater, parseUpdatedFromArg, and cleanupUpdateBackup work cleanly across Windows and Linux', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'simmaster-swap-test-'));
  try {
    const installDir = path.join(tmpDir, "SimMaster's App Dir");
    const stagedDir = path.join(installDir, UPDATE_STAGING_DIRNAME, 'staged');
    const exeWin = path.join(installDir, 'SimMaster.exe');
    const exeLinux = path.join(installDir, 'SimMaster');

    // 1. Windows PowerShell swap script generation & syntax validation
    const winBuilt = buildSwapScript({
      installDir,
      stagedDir,
      exePath: exeWin,
      parentPid: 4242,
      platform: 'win32',
      currentVersion: '0.13.0',
    });
    assert.equal(winBuilt.extension, '.ps1');
    assert.match(winBuilt.scriptContent, /\$ParentPid = 4242/);
    assert.match(winBuilt.scriptContent, /AddSeconds\(15\)/);
    assert.match(winBuilt.scriptContent, /'\.prev-backup'/);
    assert.match(winBuilt.scriptContent, /'\.update'/);
    assert.match(winBuilt.scriptContent, /--updated-from=0\.13\.0/);
    assert.match(winBuilt.scriptContent, /SimMaster''s App Dir/); // single quote safely escaped
    // P0-1 & P0-4: $step3Started guard, child-process wait, Move-Item retry backoff, updater log, and non-nesting Step-3 rollback
    assert.match(winBuilt.scriptContent, /\$step3Started = \$false/);
    assert.match(winBuilt.scriptContent, /if \(\$step3Started\)/);
    assert.match(winBuilt.scriptContent, /simmaster-updater\.log/);
    assert.match(winBuilt.scriptContent, /Win32_Process/);
    assert.match(winBuilt.scriptContent, /ExecutablePath/);
    assert.match(winBuilt.scriptContent, /function Move-ItemWithRetry/);
    assert.match(winBuilt.scriptContent, /function Restore-DirectoryContents/);
    assert.match(winBuilt.scriptContent, /Copy-Item -LiteralPath \$child\.FullName -Destination \$childDst -Force/);
    assert.ok(
      winBuilt.scriptContent.indexOf('$movedToBackup.Add($item.Name)') <
        winBuilt.scriptContent.indexOf('$step3Started = $true') &&
        winBuilt.scriptContent.indexOf('$step3Started = $true') <
          winBuilt.scriptContent.indexOf('$stagedItems = Get-ChildItem'),
      'Windows swap script must flip $step3Started = $true strictly after Step 2 and before Step 3',
    );

    // Spawn dry-run + mock spawn verification for Windows
    const spawnCalls = [];
    let unrefCalled = false;
    const winLaunch = launchDetachedSwapUpdater({
      installDir,
      stagedDir,
      exePath: exeWin,
      parentPid: 4242,
      platform: 'win32',
      currentVersion: '0.13.0',
      tempDir: tmpDir,
      spawnImpl: (cmd, args, opts) => {
        spawnCalls.push({ cmd, args, opts });
        return {
          pid: 9999,
          unref() {
            unrefCalled = true;
          },
        };
      },
    });
    assert.equal(winLaunch.spawned, true);
    assert.equal(winLaunch.pid, 9999);
    assert.equal(unrefCalled, true);
    assert.equal(spawnCalls[0].cmd, 'powershell.exe');
    assert.equal(spawnCalls[0].opts.detached, true);
    assert.equal(spawnCalls[0].opts.stdio, 'ignore');
    assert.ok(fs.existsSync(winLaunch.scriptPath));

    // On Windows host, validate generated .ps1 parses with ZERO PowerShell syntax errors!
    if (process.platform === 'win32') {
      const checkCmd = [
        '$errors = $null;',
        `[void][System.Management.Automation.Language.Parser]::ParseFile('${winLaunch.scriptPath.replace(/'/g, "''")}', [ref]$null, [ref]$errors);`,
        'if ($errors.Count -gt 0) { $errors | ForEach-Object { Write-Error $_.Message }; exit 1 }',
      ].join(' ');
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', checkCmd], {
        stdio: 'pipe',
      });
    }

    // 2. Linux POSIX sh swap script generation
    const linuxLaunch = launchDetachedSwapUpdater({
      installDir,
      stagedDir,
      exePath: exeLinux,
      parentPid: 7777,
      platform: 'linux',
      currentVersion: '0.13.0',
      tempDir: tmpDir,
      dryRun: true,
    });
    assert.equal(linuxLaunch.spawned, false);
    assert.equal(linuxLaunch.command, '/bin/sh');
    assert.ok(linuxLaunch.scriptPath.endsWith('.sh'));
    assert.match(linuxLaunch.scriptContent, /^#!\/usr\/bin\/env sh/);
    assert.match(linuxLaunch.scriptContent, /PARENT_PID=7777/);
    assert.match(linuxLaunch.scriptContent, /rollback\(\)/);
    assert.match(linuxLaunch.scriptContent, /--updated-from=0\.13\.0/);
    assert.match(linuxLaunch.scriptContent, /SimMaster'\\''s App Dir/);
    // P0-1 & P0-4: STEP3_STARTED guard, /tmp/simmaster-updater.log, non-nesting copy rollback, and rollback relaunch
    assert.match(linuxLaunch.scriptContent, /STEP3_STARTED=0/);
    assert.match(linuxLaunch.scriptContent, /if \[ "\$STEP3_STARTED" -eq 1 \]; then/);
    assert.match(linuxLaunch.scriptContent, /\/tmp\/simmaster-updater\.log/);
    assert.match(linuxLaunch.scriptContent, /cp -a "\$entry\/\." "\$target\/"/);
    assert.match(linuxLaunch.scriptContent, /ROLLBACK_OK/);
    assert.ok(
      linuxLaunch.scriptContent.indexOf('mv -f "$entry" "$BACKUP_DIR/" || rollback') <
        linuxLaunch.scriptContent.indexOf('STEP3_STARTED=1') &&
        linuxLaunch.scriptContent.indexOf('STEP3_STARTED=1') <
          linuxLaunch.scriptContent.indexOf('mv -f "$entry" "$INSTALL_DIR/" || rollback'),
      'Linux swap script must flip STEP3_STARTED=1 strictly after Step 2 and before Step 3',
    );

    // 3. parseUpdatedFromArg
    assert.equal(parseUpdatedFromArg(['--foo', '--updated-from=0.13.0']), '0.13.0');
    assert.equal(parseUpdatedFromArg(['--updated-from', '0.13.5']), '0.13.5');
    assert.equal(parseUpdatedFromArg(['--no-engine']), null);

    // 4. cleanupUpdateBackup cleans .prev-backup and .update while preserving live files
    const liveInstall = path.join(tmpDir, 'live-install');
    await fsp.mkdir(path.join(liveInstall, UPDATE_BACKUP_DIRNAME), { recursive: true });
    await fsp.mkdir(path.join(liveInstall, UPDATE_STAGING_DIRNAME, 'staged'), { recursive: true });
    await fsp.writeFile(path.join(liveInstall, 'SimMaster.exe'), 'CURRENT');
    await fsp.writeFile(path.join(liveInstall, UPDATE_BACKUP_DIRNAME, 'SimMaster.exe'), 'OLD');
    await fsp.writeFile(path.join(liveInstall, UPDATE_STAGING_DIRNAME, 'stale.zip'), 'STALE');

    const cleanup = await cleanupUpdateBackup(liveInstall);
    assert.equal(cleanup.cleanedBackup, true);
    assert.equal(cleanup.cleanedStaging, true);
    assert.deepEqual(cleanup.errors, []);
    assert.equal(fs.existsSync(path.join(liveInstall, UPDATE_BACKUP_DIRNAME)), false);
    assert.equal(fs.existsSync(path.join(liveInstall, UPDATE_STAGING_DIRNAME)), false);
    assert.equal(await fsp.readFile(path.join(liveInstall, 'SimMaster.exe'), 'utf8'), 'CURRENT');
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('generated Windows swap script executes end-to-end swap, backup, relaunch, and cleanup cleanly', { skip: process.platform !== 'win32' }, async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'simmaster-live-swap-'));
  try {
    const installDir = path.join(tmpDir, 'app');
    const stagedDir = path.join(installDir, UPDATE_STAGING_DIRNAME, 'staged');
    const markerFile = path.join(tmpDir, 'relaunched-args.txt');
    const exePath = path.join(installDir, 'SimMaster.cmd');

    await fsp.mkdir(stagedDir, { recursive: true });
    // Old installed files
    await fsp.writeFile(path.join(installDir, 'version.txt'), '0.13.0', 'utf8');
    await fsp.writeFile(path.join(installDir, 'obsolete-old.txt'), 'OLD', 'utf8');
    await fsp.writeFile(exePath, '@echo off\r\nexit /b 0\r\n', 'utf8');

    // New staged files
    await fsp.writeFile(path.join(stagedDir, 'version.txt'), '0.14.0', 'utf8');
    await fsp.writeFile(
      path.join(stagedDir, 'SimMaster.cmd'),
      `@echo off\r\necho %* > "${markerFile}"\r\nexit /b 0\r\n`,
      'utf8',
    );

    const launch = launchDetachedSwapUpdater({
      installDir,
      stagedDir,
      exePath,
      parentPid: 0, // no live parent to wait for
      platform: 'win32',
      currentVersion: '0.13.0',
      tempDir: tmpDir,
      dryRun: true,
    });

    execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', launch.scriptPath],
      { stdio: 'pipe', windowsHide: true },
    );

    // Wait briefly for detached cmd.exe relaunch to flush markerFile
    for (let i = 0; i < 40 && !fs.existsSync(markerFile); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }

    assert.equal(await fsp.readFile(path.join(installDir, 'version.txt'), 'utf8'), '0.14.0');
    assert.equal(fs.existsSync(path.join(installDir, 'obsolete-old.txt')), false);
    assert.equal(fs.existsSync(path.join(installDir, UPDATE_STAGING_DIRNAME)), false);
    assert.equal(
      await fsp.readFile(path.join(installDir, UPDATE_BACKUP_DIRNAME, 'version.txt'), 'utf8'),
      '0.13.0',
    );
    assert.ok(fs.existsSync(markerFile), 'updated executable should have relaunched');
    const relaunchedArgs = (await fsp.readFile(markerFile, 'utf8')).trim();
    assert.match(relaunchedArgs, /--updated-from=0\.13\.0/);

    // Healthy startup cleanup removes .prev-backup
    const cleanup = await cleanupUpdateBackup(installDir);
    assert.equal(cleanup.cleanedBackup, true);
    assert.equal(fs.existsSync(path.join(installDir, UPDATE_BACKUP_DIRNAME)), false);
    assert.equal(await fsp.readFile(path.join(installDir, 'version.txt'), 'utf8'), '0.14.0');
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('generated Windows swap script mid-Step-2 rollback preserves unbacked-up install files cleanly', { skip: process.platform !== 'win32' }, async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'simmaster-midstep2-rollback-'));
  let locker = null;
  try {
    const installDir = path.join(tmpDir, 'app');
    const lockedDir = path.join(installDir, 'm_locked');
    const stagedDir = path.join(installDir, UPDATE_STAGING_DIRNAME, 'staged');
    const exePath = path.join(installDir, 'SimMaster.exe');

    await fsp.mkdir(lockedDir, { recursive: true });
    await fsp.mkdir(stagedDir, { recursive: true });

    // Items before, at, and after the locked directory so Step 2 fails halfway
    await fsp.writeFile(path.join(installDir, 'a_first.txt'), 'OLD-A-BACKED-UP', 'utf8');
    await fsp.writeFile(path.join(lockedDir, 'keep.txt'), 'OLD-LOCKED-SUBDIR', 'utf8');
    await fsp.writeFile(path.join(installDir, 'z_untouched.txt'), 'OLD-Z-UNTOUCHED', 'utf8');

    // Staged update files that must NOT be installed when Step 2 fails
    await fsp.writeFile(path.join(stagedDir, 'new_only.txt'), 'NEW-STAGED', 'utf8');

    // Hold a live OS directory lock on m_locked by running a child process with cwd=lockedDir
    locker = spawn(
      process.execPath,
      ['-e', 'process.stdout.write("LOCKED\\n"); setInterval(() => {}, 1000);'],
      { cwd: lockedDir, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true },
    );
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for lock holder')), 5000);
      locker.stdout.on('data', (chunk) => {
        if (String(chunk).includes('LOCKED')) {
          clearTimeout(timer);
          resolve();
        }
      });
      locker.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    const launch = launchDetachedSwapUpdater({
      installDir,
      stagedDir,
      exePath,
      parentPid: 0,
      platform: 'win32',
      currentVersion: '0.13.0',
      moveRetrySeconds: 1,
      tempDir: tmpDir,
      dryRun: true,
    });

    let scriptFailed = false;
    try {
      execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', launch.scriptPath],
        { stdio: 'pipe', windowsHide: true },
      );
    } catch (err) {
      scriptFailed = err && err.status === 1;
    }
    assert.equal(scriptFailed, true, 'swap script should exit 1 when Step 2 hits a locked entry');

    // Release directory lock before verifying & cleaning up
    locker.kill();
    await new Promise((resolve) => locker.once('exit', resolve));
    locker = null;

    // 1. Items moved to .prev-backup before the failure MUST be restored
    assert.equal(
      await fsp.readFile(path.join(installDir, 'a_first.txt'), 'utf8'),
      'OLD-A-BACKED-UP',
    );
    // 2. Locked item MUST remain intact
    assert.equal(
      await fsp.readFile(path.join(lockedDir, 'keep.txt'), 'utf8'),
      'OLD-LOCKED-SUBDIR',
    );
    // 3. Untouched items AFTER the failing item MUST NEVER be deleted by rollback
    assert.equal(
      await fsp.readFile(path.join(installDir, 'z_untouched.txt'), 'utf8'),
      'OLD-Z-UNTOUCHED',
    );
    // 4. Staged files MUST NOT have been moved into installDir, and .prev-backup is cleaned up
    assert.equal(fs.existsSync(path.join(installDir, 'new_only.txt')), false);
    assert.equal(fs.existsSync(path.join(installDir, UPDATE_BACKUP_DIRNAME)), false);
    assert.equal(
      await fsp.readFile(path.join(stagedDir, 'new_only.txt'), 'utf8'),
      'NEW-STAGED',
    );

    // Also verify pre-Step-2 failure (missing $StagedDir) preserves live install files
    // and never overwrites them with a pre-existing stale .prev-backup
    const staleBackup = path.join(installDir, UPDATE_BACKUP_DIRNAME);
    await fsp.mkdir(staleBackup, { recursive: true });
    await fsp.writeFile(path.join(staleBackup, 'a_first.txt'), 'STALE-BACKUP-DO-NOT-RESTORE', 'utf8');
    const missingStageLaunch = launchDetachedSwapUpdater({
      installDir,
      stagedDir: path.join(installDir, UPDATE_STAGING_DIRNAME, 'does-not-exist'),
      exePath,
      parentPid: 0,
      platform: 'win32',
      currentVersion: '0.13.0',
      tempDir: tmpDir,
      dryRun: true,
    });
    let missingStageFailed = false;
    try {
      execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', missingStageLaunch.scriptPath],
        { stdio: 'pipe', windowsHide: true },
      );
    } catch (err) {
      missingStageFailed = err && err.status === 1;
    }
    assert.equal(missingStageFailed, true);
    assert.equal(
      await fsp.readFile(path.join(installDir, 'a_first.txt'), 'utf8'),
      'OLD-A-BACKED-UP',
    );
    assert.equal(
      await fsp.readFile(path.join(installDir, 'z_untouched.txt'), 'utf8'),
      'OLD-Z-UNTOUCHED',
    );
  } finally {
    if (locker && locker.exitCode === null) {
      locker.kill();
      await new Promise((resolve) => locker.once('exit', resolve));
    }
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('generated Windows swap script Step-3 rollback merges into surviving directory without nesting and relaunches previous executable', { skip: process.platform !== 'win32' }, async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'simmaster-step3-rollback-'));
  let locker = null;
  try {
    const installDir = path.join(tmpDir, 'app');
    const stagedDir = path.join(installDir, UPDATE_STAGING_DIRNAME, 'staged');
    const exePath = path.join(installDir, 'SimMaster.cmd');
    const rollbackMarker = path.join(tmpDir, 'rollback-relaunched.txt');

    // Existing installation with resources/app/version.txt and SimMaster.cmd
    await fsp.mkdir(path.join(installDir, 'resources', 'app'), { recursive: true });
    await fsp.writeFile(path.join(installDir, 'resources', 'app', 'version.txt'), 'OLD-0.13.0', 'utf8');
    await fsp.writeFile(
      exePath,
      `@echo off\r\necho ROLLBACK_OK > "${rollbackMarker}"\r\nexit /b 0\r\n`,
      'utf8',
    );

    // Staged update has a valid resources/ folder AND a second locked folder that forces Step 3 to fail halfway
    const stagedResources = path.join(stagedDir, 'resources', 'app');
    const stagedLocked = path.join(stagedDir, 'z_locked_stage');
    await fsp.mkdir(stagedResources, { recursive: true });
    await fsp.mkdir(stagedLocked, { recursive: true });
    await fsp.writeFile(path.join(stagedResources, 'version.txt'), 'NEW-0.14.0', 'utf8');
    await fsp.writeFile(path.join(stagedLocked, 'payload.txt'), 'STAGED-LOCKED', 'utf8');

    // Lock z_locked_stage so Step 3 moves resources/ into installDir, then fails on z_locked_stage;
    // simultaneously create a surviving dir in installDir by holding a lock on stagedResources? Wait:
    // we can inject a hook or pre-test surviving target dir by locking a directory inside staged/resources AFTER move?
    // Even cleaner: lock stagedLocked so Step 3 fails after moving resources/, AND verify Restore-DirectoryContents directly
    // when installDir\resources survives (e.g. hold cwd lock on staged\resources\surviving -> moves? No, cwd blocks Move-Item).
    // Instead, create a file inside installDir\resources via a tiny ReadOnly/surviving directory scenario or lock z_locked_stage:
    locker = spawn(
      process.execPath,
      ['-e', 'process.stdout.write("LOCKED\\n"); setInterval(() => {}, 1000);'],
      { cwd: stagedLocked, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true },
    );
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for stage locker')), 5000);
      locker.stdout.on('data', (chunk) => {
        if (String(chunk).includes('LOCKED')) {
          clearTimeout(timer);
          resolve();
        }
      });
      locker.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    const launch = launchDetachedSwapUpdater({
      installDir,
      stagedDir,
      exePath,
      parentPid: 0,
      platform: 'win32',
      currentVersion: '0.13.0',
      moveRetrySeconds: 1,
      tempDir: tmpDir,
      dryRun: true,
    });

    // Inject a pre-existing surviving directory at $InstallDir\resources right before backup restore
    // by simulating Remove-Item failing to remove resources\ (still present on disk) during Step-3 rollback.
    const patchedScript = launch.scriptContent.replace(
      '$rollbackOk = $true',
      'New-Item -ItemType Directory -Path (Join-Path $InstallDir \'resources\\app\') -Force | Out-Null\r\n  $rollbackOk = $true',
    );
    await fsp.writeFile(launch.scriptPath, `\uFEFF${patchedScript}`, 'utf8');

    let scriptFailed = false;
    try {
      execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', launch.scriptPath],
        { stdio: 'pipe', windowsHide: true },
      );
    } catch (err) {
      scriptFailed = err && err.status === 1;
    }
    assert.equal(scriptFailed, true, 'swap script should exit 1 when Step 3 fails');

    // Wait briefly for rollback relaunch of previous SimMaster.cmd
    for (let i = 0; i < 40 && !fs.existsSync(rollbackMarker); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }

    // 1. Old resources/app/version.txt restored at exact path (NO resources/resources nesting!)
    assert.equal(
      await fsp.readFile(path.join(installDir, 'resources', 'app', 'version.txt'), 'utf8'),
      'OLD-0.13.0',
    );
    assert.equal(
      fs.existsSync(path.join(installDir, 'resources', 'resources')),
      false,
      'Step-3 rollback must NEVER nest backup into resources/resources',
    );
    assert.equal(fs.existsSync(path.join(installDir, UPDATE_BACKUP_DIRNAME)), false);
    // 2. Previous executable was relaunched after clean rollback
    assert.ok(fs.existsSync(rollbackMarker), 'previous executable should be relaunched after rollback');
    assert.match(await fsp.readFile(rollbackMarker, 'utf8'), /ROLLBACK_OK/);
    // 3. Updater log written to %TEMP%\simmaster-updater.log
    assert.equal(fs.existsSync(path.join(os.tmpdir(), 'simmaster-updater.log')), true);
  } finally {
    if (locker && locker.exitCode === null) {
      locker.kill();
      await new Promise((resolve) => locker.once('exit', resolve));
    }
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('desktop/src/main.cjs and preload.cjs wire Magpie auto-updater, plain simmaster://launch, and drop silent background mode', () => {
  const mainPath = path.resolve(__dirname, '../src/main.cjs');
  const preloadPath = path.resolve(__dirname, '../src/preload.cjs');
  execFileSync(process.execPath, ['--check', mainPath], { stdio: 'pipe' });
  execFileSync(process.execPath, ['--check', preloadPath], { stdio: 'pipe' });

  const mainSrc = fs.readFileSync(mainPath, 'utf8');
  const preloadSrc = fs.readFileSync(preloadPath, 'utf8');

  // Updater wiring & startup cleanup / release check
  assert.match(mainSrc, /require\('\.\/updater\.cjs'\)/);
  assert.match(mainSrc, /cleanupUpdateBackup\(installDir\)/);
  assert.match(mainSrc, /checkForReleaseUpdate\(/);
  assert.match(mainSrc, /downloadAndStageUpdate\(/);
  assert.match(mainSrc, /launchDetachedSwapUpdater\(/);
  assert.match(mainSrc, /simmaster:get-update-state/);
  assert.match(mainSrc, /simmaster:check-for-updates/);
  assert.match(mainSrc, /simmaster:download-and-install-update/);
  assert.match(mainSrc, /simmaster:open-manual-download/);
  assert.match(mainSrc, /simmaster:update-state/);

  // Obsolete parameterized handoff IPCs removed in favor of plain zero-parameter simmaster://launch
  assert.doesNotMatch(mainSrc, /simmaster:incoming-handoff/);
  assert.doesNotMatch(mainSrc, /simmaster:handoff-ack/);
  assert.doesNotMatch(preloadSrc, /sendHandoffAck|onIncomingHandoff/);

  // Silent background-engine mode removed so waking Desktop always shows/focuses UI
  assert.doesNotMatch(mainSrc, /Launched in silent --background-engine mode/);
  assert.doesNotMatch(mainSrc, /let silentBg = args\.backgroundEngine/);
  assert.doesNotMatch(mainSrc, /const triggeredSilent/);
  assert.doesNotMatch(mainSrc, /launchedSilentBg/);
  assert.match(mainSrc, /if \(!staged\.ok\)/);

  // Preload exposes complete updater API on window.simmasterDesktop
  for (const method of [
    'getUpdateState',
    'checkForUpdates',
    'downloadAndInstallUpdate',
    'openManualDownload',
    'onUpdateState',
  ]) {
    assert.match(preloadSrc, new RegExp(`${method}:`), `preload should expose ${method}`);
  }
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
