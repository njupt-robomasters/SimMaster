'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const zlib = require('node:zlib');
const {
  UPDATE_STAGING_DIRNAME, parseSha256Sums, computeFileSha256, verifyFileSha256,
  extractZipArchive, downloadAndStageUpdate,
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
    const crc = entry.crcOverride !== undefined
      ? entry.crcOverride >>> 0
      : (rawData.length > 0 ? zlib.crc32(rawData) >>> 0 : 0);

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

test('downloadAndStageUpdate always fails closed when SHA256SUMS.txt is absent', async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'simmaster-failclosed-test-'));
  try {
    const installDir = path.join(tmpRoot, 'install');
    await fsp.mkdir(installDir, { recursive: true });

    const releaseUrl = 'https://github.com/njupt-robomasters/SimMaster/releases/tag/v0.14.0';
    const zipBuf = buildTestZipBuffer([
      { name: 'SimMaster-Desktop-v0.14.0-windows-x64/', isDir: true },
      { name: 'SimMaster-Desktop-v0.14.0-windows-x64/SimMaster.exe', content: 'UNVERIFIED-PAYLOAD' },
    ]);

    // 1. Missing sha256Url fails closed BEFORE downloading archive (even if a caller passes legacy test flag)
    let fetchCalls = 0;
    const missingRes = await downloadAndStageUpdate({
      assetUrl: 'https://example.invalid/SimMaster-Desktop-v0.14.0-windows-x64.zip',
      sha256Url: null,
      releaseUrl,
      assetName: 'SimMaster-Desktop-v0.14.0-windows-x64.zip',
      installDir,
      allowUnverifiedForTest: true,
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
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('downloadAndStageUpdate preserves macOS .app bundle root without flattening Contents/', async t => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'simmaster-mac-stage-'));
  t.after(() => fsp.rm(tmpRoot, { recursive: true, force: true }));
  const installApp = path.join(tmpRoot, 'SimMaster.app');
  await fsp.mkdir(path.join(installApp, 'Contents', 'MacOS'), { recursive: true });

  const macZip = buildTestZipBuffer([
    { name: 'SimMaster.app/', isDir: true },
    { name: 'SimMaster.app/Contents/Info.plist', content: '<plist/>' },
    { name: 'SimMaster.app/Contents/MacOS/SimMaster', content: 'NEW-MAC-BIN', mode: 0o100755 },
  ]);
  const digest = crypto.createHash('sha256').update(macZip).digest('hex');

  const staged = await downloadAndStageUpdate({
    assetUrl: 'https://example.invalid/SimMaster-Desktop-v0.14.0-macos-arm64.zip',
    sha256Url: 'https://example.invalid/SHA256SUMS.txt',
    assetName: 'SimMaster-Desktop-v0.14.0-macos-arm64.zip',
    installDir: installApp,
    platform: 'darwin',
    fetchImpl: async (url) => url.endsWith('.zip')
      ? createChunkedResponse(macZip)
      : createChunkedResponse(Buffer.from(`${digest}  SimMaster-Desktop-v0.14.0-macos-arm64.zip\n`, 'utf8')),
  });

  assert.equal(staged.ok, true);
  assert.equal(staged.flattenedRoot, null);
  assert.equal(path.basename(staged.stagedDir), 'SimMaster.app');
  assert.equal(
    staged.updateDir,
    path.join(tmpRoot, `.SimMaster.app${UPDATE_STAGING_DIRNAME}`),
    'macOS staging must live beside SimMaster.app, never inside the bundle',
  );
  assert.equal(
    await fsp.readFile(path.join(staged.stagedDir, 'Contents', 'MacOS', 'SimMaster'), 'utf8'),
    'NEW-MAC-BIN',
  );
});

test('extractZipArchive rejects Windows drive/ADS paths, symlink parent traversal, and bad symlink CRC', async t => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'simmaster-zip-sec-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  for (const badName of ['C:evil.txt', 'dir/file.txt:ads', 'bad\x00name.txt']) {
    const zipPath = path.join(tmpDir, 'bad-name.zip');
    await fsp.writeFile(zipPath, buildTestZipBuffer([{ name: badName, content: 'x' }]));
    await assert.rejects(
      () => extractZipArchive(zipPath, path.join(tmpDir, 'out-bad')),
      /Unsafe ZIP entry path rejected/i,
    );
  }

  // Symlink with corrupted CRC-32 is rejected even on Windows
  const badCrcZip = path.join(tmpDir, 'bad-symlink-crc.zip');
  await fsp.writeFile(badCrcZip, buildTestZipBuffer([
    { name: 'link', content: 'target.txt', mode: 0o120777, store: true, crcOverride: 0xdeadbeef },
  ]));
  await assert.rejects(
    () => extractZipArchive(badCrcZip, path.join(tmpDir, 'out-crc')),
    /ZIP symlink CRC-32 mismatch/i,
  );

  // Chained symlink traversal (writing a file through a symlink parent) is rejected in memory
  const chainedZip = path.join(tmpDir, 'chained-symlink.zip');
  await fsp.writeFile(chainedZip, buildTestZipBuffer([
    { name: 'sub/ok.txt', content: 'ok' },
    { name: 'a/link', content: '../sub', mode: 0o120777, store: true },
    { name: 'a/link/payload.txt', content: 'escape' },
  ]));
  await assert.rejects(
    () => extractZipArchive(chainedZip, path.join(tmpDir, 'out-chain')),
    /traverses a symlink parent/i,
  );
});

test('slow continuous archive downloads succeed past idle timeout while stalled streams abort and cancel readers', async t => {
  const installDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'desktop 慢速流 '));
  t.after(() => fsp.rm(installDir, { recursive: true, force: true }));
  const zip = buildTestZipBuffer([{ name: 'SimMaster', content: 'slow-ok', store: true }]);
  const digest = crypto.createHash('sha256').update(zip).digest('hex');

  // 4 chunks spaced 30ms apart = ~120ms total > 65ms idle timeout -> MUST SUCCEED!
  const slowFetch = async (url) => {
    if (!url.endsWith('.zip')) {
      return { ok: true, text: async () => `${digest}  desktop.zip` };
    }
    const quarter = Math.ceil(zip.length / 4);
    let idx = 0;
    return {
      ok: true,
      headers: { get: (k) => (k.toLowerCase() === 'content-length' ? String(zip.length) : null) },
      body: new ReadableStream({
        async pull(controller) {
          if (idx >= zip.length) {
            controller.close();
            return;
          }
          await new Promise((r) => setTimeout(r, 30));
          const end = Math.min(zip.length, idx + quarter);
          controller.enqueue(new Uint8Array(zip.subarray(idx, end)));
          idx = end;
        },
      }),
    };
  };

  const staged = await downloadAndStageUpdate({
    assetUrl: 'https://example.invalid/desktop.zip',
    sha256Url: 'https://example.invalid/SHA256SUMS.txt',
    installDir,
    fetchImpl: slowFetch,
    timeoutMs: 80,
  });
  assert.equal(staged.ok, true);
  assert.equal(staged.sha256Hex, digest);
});

test('archive transfers preserve progress and checksums for Node streams and buffered responses', async t => {
  const installDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'desktop 流式下载 '));
  t.after(() => fsp.rm(installDir, { recursive: true, force: true }));
  const zip = buildTestZipBuffer([{ name: 'SimMaster', content: Buffer.alloc(128 * 1024, 1), store: true }]);
  const digest = crypto.createHash('sha256').update(zip).digest('hex');
  const response = {
    async *[Symbol.asyncIterator]() {
      yield zip.subarray(0, 100);
      yield zip.subarray(100);
    },
  };

  for (const body of [response, null]) {
    const events = [];
    const staged = await downloadAndStageUpdate({
      assetUrl: 'https://example.invalid/desktop.zip',
      sha256Url: 'https://example.invalid/SHA256SUMS.txt',
      installDir,
      onProgress: event => events.push(event),
      fetchImpl: async url => url.endsWith('.zip')
        ? { ok: true, body, arrayBuffer: async () => zip }
        : { ok: true, text: async () => digest + '  desktop.zip' },
    });
    assert.equal(staged.sha256Hex, digest);
    assert.equal(staged.downloadedBytes, zip.length);
    const downloads = events.filter(event => event.phase === 'downloading');
    assert.deepEqual(downloads.map(event => event.percent), body ? [null, null, 100] : [100]);
    assert.equal(downloads.at(-1).downloadedBytes, zip.length);
    assert.deepEqual(events.slice(-2).map(event => event.phase), ['verifying', 'extracting']);
  }
});

test('interrupted archive streams leave no partial download, archive or staged files', async t => {
  const installDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'desktop interrupted '));
  t.after(() => fsp.rm(installDir, { recursive: true, force: true }));
  const body = {
    async *[Symbol.asyncIterator]() {
      yield Buffer.from('partial data');
      throw new Error('connection interrupted');
    },
  };
  await assert.rejects(downloadAndStageUpdate({
    assetUrl: 'https://example.invalid/desktop.zip',
    sha256Url: 'https://example.invalid/SHA256SUMS.txt',
    installDir,
    fetchImpl: async () => ({ ok: true, body }),
  }), /connection interrupted/);
  assert.deepEqual(await fsp.readdir(path.join(installDir, UPDATE_STAGING_DIRNAME)), []);
});

test('a stalled body still times out after the download headers arrive', async t => {
  const installDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'desktop 网络超时 '));
  t.after(() => fsp.rm(installDir, { recursive: true, force: true }));
  const fetchImpl = async (_url, { signal }) => ({
    ok: true,
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from('partial'));
        const timer = setTimeout(() => controller.error(Error('abort never reached body')), 1000);
        signal.addEventListener('abort', () => {
          clearTimeout(timer);
          controller.error(signal.reason);
        }, { once: true });
      },
    }),
  });
  await assert.rejects(downloadAndStageUpdate({
    assetUrl: 'https://example.invalid/desktop.zip',
    sha256Url: 'https://example.invalid/SHA256SUMS.txt',
    installDir, fetchImpl, timeoutMs: 25,
  }), { name: 'AbortError' });
  assert.deepEqual(await fsp.readdir(path.join(installDir, UPDATE_STAGING_DIRNAME)), []);
});

test('a damaged deflate stream closes both handles before staging is discarded', async t => {
  const installDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'desktop 解压失败 '));
  t.after(() => fsp.rm(installDir, { recursive: true, force: true }));
  const zip = buildTestZipBuffer([{ name: 'app/data', content: 'broken stream' }]);
  zip[30 + Buffer.byteLength('app/data')] = 0x07; // invalid DEFLATE block type
  const digest = crypto.createHash('sha256').update(zip).digest('hex');
  await assert.rejects(downloadAndStageUpdate({
    assetUrl: 'https://example.invalid/desktop.zip',
    sha256Url: 'https://example.invalid/SHA256SUMS.txt',
    installDir,
    fetchImpl: async url => url.endsWith('.zip')
      ? createChunkedResponse(zip)
      : { ok: true, text: async () => digest + '  desktop.zip' },
  }), { code: 'Z_DATA_ERROR' });
  assert.deepEqual(await fsp.readdir(path.join(installDir, UPDATE_STAGING_DIRNAME)), []);
});
