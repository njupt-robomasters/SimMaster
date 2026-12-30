import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import {
  MUJOCO_DOWNLOADS,
  MUJOCO_VERSION,
  RENODE_DOWNLOADS,
  engineCommands,
  isPortableMujocoInstalled,
  parseArgs as parseBuildEngineArgs,
  resolveMujocoDownloadSpec,
  resolvePortableMujocoDir,
  stageExtractedMujoco,
} from '../build-engine.mjs';
import {
  ALL_STEPS as CI_CHECK_STEPS,
  PROFILES as CI_CHECK_PROFILES,
  detectHostRid as detectCiHostRid,
  parseArgs as parseCiCheckArgs,
  resolveDotnetExecutable as resolveCiDotnetExecutable,
  selectSteps as selectCiSteps,
} from '../ci-check.mjs';
import { inspectEnvironment as inspectDoctorEnv } from '../doctor.mjs';
import {
  isX64DeveloperPrompt,
} from '../build-render.mjs';
import {
  formatLocalBuildTimestamp,
  isReleaseTagString,
  parseArgs as parsePackagerArgs,
  pruneOldDistArchives,
  publishUnpackedArtifact,
  resolveEffectiveAppVersion,
  resolveReleaseVersion,
  resolveReleaseVersionInfo,
} from '../package-desktop.mjs';
import {
  createPreviewServer,
  findNewestUnpackedWebDir,
  parseArgs as parsePreviewArgs,
} from '../preview-server.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

/**
 * Pure-Node minimal ZIP builder (DEFLATE/STORE) for deterministic fixture archives.
 */
function buildZipBuffer(entries) {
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
    const method = !isDir && rawData.length > 0 ? 8 : 0;
    const compData = method === 8 ? zlib.deflateRawSync(rawData) : rawData;
    const crc = rawData.length > 0 ? zlib.crc32(rawData) >>> 0 : 0;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compData.length, 18);
    lfh.writeUInt32LE(rawData.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lfh, nameBuf, compData);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE((3 << 8) | 20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compData.length, 20);
    cd.writeUInt32LE(rawData.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    const unixMode = isDir ? 0o040755 : entry.mode ?? 0o100644;
    cd.writeUInt32LE((unixMode << 16) >>> 0, 38);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nameBuf);

    offset += lfh.length + nameBuf.length + compData.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function getHostWinRid() {
  return process.env.PROCESSOR_ARCHITECTURE === 'ARM64' || process.env.PROCESSOR_ARCHITEW6432 === 'ARM64'
    ? 'win-arm64'
    : 'win-x64';
}

function resolveGitBashOnWindows() {
  if (process.platform !== 'win32') return null;
  const candidates = [];
  try {
    const gitLines = execFileSync('where.exe', ['git'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    })
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const gitExe of gitLines) {
      const gitRoot = path.resolve(path.dirname(gitExe), '..');
      candidates.push(path.join(gitRoot, 'bin', 'bash.exe'));
      candidates.push(path.join(gitRoot, 'usr', 'bin', 'bash.exe'));
    }
  } catch {
    // ignore if git is not on PATH
  }
  candidates.push(
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
  );
  for (const cand of candidates) {
    if (fs.existsSync(cand)) return cand;
  }
  return null;
}

function normalizePathForAssert(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

test('resolveReleaseVersion formats non-tag dev builds as YYYYMMDD-HHmm-<shortSha> and keeps tag builds clean', () => {
  const fixedNow = new Date(2026, 11, 26, 20, 40, 0); // 2026-12-26 20:40 local time
  assert.equal(formatLocalBuildTimestamp(fixedNow), '20261226-2040');
  assert.equal(isReleaseTagString('v0.13.0'), true);
  assert.equal(isReleaseTagString('v0.14.0-rc.1'), true);
  assert.equal(isReleaseTagString('70383e4'), false);
  assert.equal(isReleaseTagString(''), false);

  // 1. Clean non-tag dev build -> YYYYMMDD-HHmm-<shortSha>
  const devInfo = resolveReleaseVersionInfo('0.13.0', {
    env: {},
    now: fixedNow,
    gitInfo: { isDirty: false, exactVTag: null, shortSha: '70383e4' },
  });
  assert.equal(devInfo.isTagBuild, false);
  assert.equal(devInfo.releaseVersion, '20261226-2040-70383e4');
  assert.match(devInfo.releaseVersion, /^\d{8}-\d{4}-[0-9a-f]{7,}$/);
  assert.equal(devInfo.expectedWebStampVersion, '70383e4');

  // 2. Dirty non-tag dev build -> appends -dirty, keeps expectedWebStampVersion matching vite stamp
  const dirtyDevInfo = resolveReleaseVersionInfo('0.13.0', {
    env: {},
    now: fixedNow,
    gitInfo: { isDirty: true, exactVTag: null, shortSha: '70383e4' },
  });
  assert.equal(dirtyDevInfo.isTagBuild, false);
  assert.equal(dirtyDevInfo.releaseVersion, '20261226-2040-70383e4-dirty');
  assert.equal(dirtyDevInfo.expectedWebStampVersion, '70383e4-dirty');

  // 3. Tag release via --version v0.13.0 -> omits timestamp
  const parsed = parsePackagerArgs(['--version', 'v0.13.0', '--web-only']);
  assert.equal(parsed.versionOverride, 'v0.13.0');
  assert.equal(parsed.webOnly, true);
  assert.equal(
    resolveReleaseVersion('0.13.0', {
      versionOverride: parsed.versionOverride,
      env: {},
      now: fixedNow,
      gitInfo: { isDirty: true, exactVTag: null, shortSha: '70383e4' },
    }),
    'v0.13.0',
  );

  // 4. Tag release via SIMMASTER_RELEASE_TAG -> omits timestamp
  assert.equal(
    resolveReleaseVersion('0.13.0', {
      env: { SIMMASTER_RELEASE_TAG: 'v0.13.0' },
      now: fixedNow,
      gitInfo: { isDirty: false, exactVTag: null, shortSha: '70383e4' },
    }),
    'v0.13.0',
  );

  // 5. Tag release via GITHUB_REF_NAME starting with v -> omits timestamp
  assert.equal(
    resolveReleaseVersion('0.13.0', {
      env: { GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: 'v0.14.0-rc.1' },
      now: fixedNow,
      gitInfo: { isDirty: false, exactVTag: null, shortSha: '70383e4' },
    }),
    'v0.14.0-rc.1',
  );

  // 6. Branch named v2-dev with GITHUB_REF_TYPE=branch is NOT a tag build
  assert.equal(
    resolveReleaseVersion('0.13.0', {
      env: { GITHUB_REF_TYPE: 'branch', GITHUB_REF_NAME: 'v2-dev' },
      now: fixedNow,
      gitInfo: { isDirty: false, exactVTag: null, shortSha: '70383e4' },
    }),
    '20261226-2040-70383e4',
  );

  // 7. Exact v* git tag on clean HEAD -> omits timestamp
  assert.equal(
    resolveReleaseVersion('0.13.0', {
      env: {},
      now: fixedNow,
      gitInfo: { isDirty: false, exactVTag: 'v0.13.0', shortSha: '70383e4' },
    }),
    'v0.13.0',
  );

  // 8. Exact v* git tag on DIRTY HEAD -> gets timestamp (not clean tag build)
  assert.equal(
    resolveReleaseVersion('0.13.0', {
      env: {},
      now: fixedNow,
      gitInfo: { isDirty: true, exactVTag: 'v0.13.0', shortSha: '70383e4' },
    }),
    '20261226-2040-70383e4-dirty',
  );

  // 9. resolveEffectiveAppVersion stamps release tag SemVer on tag builds (avoiding auto-update loops)
  const tagInfo = resolveReleaseVersionInfo('0.1.0', {
    env: { GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: 'v0.14.0' },
    now: fixedNow,
    gitInfo: { isDirty: false, exactVTag: null, shortSha: '70383e4' },
  });
  assert.equal(resolveEffectiveAppVersion('0.1.0', tagInfo), '0.14.0');
  const preTagInfo = resolveReleaseVersionInfo('0.1.0', {
    env: { GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: 'v0.14.0-rc.1' },
    now: fixedNow,
    gitInfo: { isDirty: false, exactVTag: null, shortSha: '70383e4' },
  });
  assert.equal(resolveEffectiveAppVersion('0.1.0', preTagInfo), '0.14.0-rc.1');
  assert.equal(resolveEffectiveAppVersion('0.1.0', devInfo), '0.1.0');
});

test('publishUnpackedArtifact preserves history with -2/-3 suffix and pruneOldDistArchives removes only same-kind zips', async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'simmaster-unpacked-test-'));
  try {
    const unpackedRoot = path.join(tmpRoot, 'unpacked');
    const stage1 = path.join(tmpRoot, 'stage-1');
    const stage2 = path.join(tmpRoot, 'stage-2');
    const stage3 = path.join(tmpRoot, 'stage-3');
    for (const [dir, label] of [
      [stage1, 'v1'],
      [stage2, 'v2'],
      [stage3, 'v3'],
    ]) {
      await fsp.mkdir(dir, { recursive: true });
      await fsp.writeFile(path.join(dir, 'index.html'), label, 'utf8');
    }

    const baseName = 'SimMaster-20261226-2040-70383e4-web';
    const r1 = await publishUnpackedArtifact(stage1, unpackedRoot, baseName, 'web');
    const r2 = await publishUnpackedArtifact(stage2, unpackedRoot, baseName, 'web');
    const r3 = await publishUnpackedArtifact(stage3, unpackedRoot, baseName, 'web');

    assert.equal(path.basename(r1.targetDir), baseName);
    assert.equal(path.basename(r2.targetDir), `${baseName}-2`);
    assert.equal(path.basename(r3.targetDir), `${baseName}-3`);
    // All historical unpacked builds remain intact!
    assert.equal(await fsp.readFile(path.join(r1.targetDir, 'index.html'), 'utf8'), 'v1');
    assert.equal(await fsp.readFile(path.join(r2.targetDir, 'index.html'), 'utf8'), 'v2');
    assert.equal(await fsp.readFile(path.join(r3.targetDir, 'index.html'), 'utf8'), 'v3');

    // Dist purity: remove older web zip while keeping latest web zip & desktop zip
    const distDir = path.join(tmpRoot, 'dist');
    await fsp.mkdir(distDir, { recursive: true });
    await fsp.writeFile(path.join(distDir, 'SimMaster-20261226-2039-aaaaaaa-web.zip'), 'old-web');
    await fsp.writeFile(path.join(distDir, 'SimMaster-20261226-2040-70383e4-web.zip'), 'new-web');
    await fsp.writeFile(path.join(distDir, 'SimMaster-20261226-2039-aaaaaaa-win-x64.zip'), 'desktop');
    await fsp.writeFile(path.join(distDir, 'SHA256SUMS.txt'), 'sums');

    await pruneOldDistArchives(distDir, /^SimMaster-.+-web\.zip$/i, 'SimMaster-20261226-2040-70383e4-web.zip');
    const remaining = (await fsp.readdir(distDir)).sort();
    assert.deepEqual(remaining, [
      'SHA256SUMS.txt',
      'SimMaster-20261226-2039-aaaaaaa-win-x64.zip',
      'SimMaster-20261226-2040-70383e4-web.zip',
    ]);
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('preview-server defaults to 127.0.0.1, supports --open/--no-open/--dir, and serves /__health', async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'simmaster-preview-test-'));
  try {
    const unpackedRoot = path.join(tmpRoot, 'release', 'unpacked');
    const olderDir = path.join(unpackedRoot, 'SimMaster-20261226-2030-aaaaaaa-web');
    const newerDir = path.join(unpackedRoot, 'SimMaster-20261226-2040-70383e4-web');
    const incompleteDir = path.join(unpackedRoot, 'SimMaster-20261226-2050-fffffff-web');
    await fsp.mkdir(olderDir, { recursive: true });
    await fsp.mkdir(newerDir, { recursive: true });
    await fsp.mkdir(incompleteDir, { recursive: true });
    await fsp.writeFile(path.join(olderDir, 'index.html'), '<h1>older</h1>', 'utf8');
    await fsp.writeFile(path.join(newerDir, 'index.html'), '<h1>newer</h1>', 'utf8');
    // Match mtime on olderDir and newerDir to test lexicographical name tie-break as well
    const sameTime = new Date(2026, 11, 26, 20, 40, 0);
    await fsp.utimes(olderDir, sameTime, sameTime);
    await fsp.utimes(path.join(olderDir, 'index.html'), sameTime, sameTime);
    await fsp.utimes(newerDir, sameTime, sameTime);
    await fsp.utimes(path.join(newerDir, 'index.html'), sameTime, sameTime);

    assert.equal(findNewestUnpackedWebDir(tmpRoot), newerDir);

    const parsedDefault = parsePreviewArgs(['--dir', newerDir, '--open'], { env: {}, repoRoot: tmpRoot });
    assert.equal(parsedDefault.host, '127.0.0.1');
    assert.equal(parsedDefault.openBrowser, true);
    assert.equal(parsedDefault.webDir, newerDir);

    const parsedNoOpen = parsePreviewArgs(['--open', '--no-open'], { env: {}, repoRoot: tmpRoot });
    assert.equal(parsedNoOpen.openBrowser, false);

    // Live loopback HTTP check on port 0 (never binds 0.0.0.0)
    const server = createPreviewServer({ webDir: newerDir });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address();
      const healthRes = await fetch(`http://127.0.0.1:${port}/__health`);
      assert.equal(healthRes.status, 200);
      const health = await healthRes.json();
      assert.equal(health.ok, true);
      assert.equal(health.webDir, newerDir);

      const indexRes = await fetch(`http://127.0.0.1:${port}/`);
      assert.equal(indexRes.status, 200);
      assert.equal(await indexRes.text(), '<h1>newer</h1>');

      // Malformed percent-encoding returns HTTP 400 without crashing the server
      const badRes1 = await fetch(`http://127.0.0.1:${port}/%ZZ`);
      assert.equal(badRes1.status, 400);
      const badRes2 = await fetch(`http://127.0.0.1:${port}/%E0%A4%A`);
      assert.equal(badRes2.status, 400);
      const stillAlive = await fetch(`http://127.0.0.1:${port}/__health`);
      assert.equal(stillAlive.status, 200);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('SimMaster.ps1 starts with UTF-8 BOM and SimMaster.sh has no UTF-8 BOM', async () => {
  const ps1Buf = await fsp.readFile(path.join(REPO_ROOT, 'SimMaster.ps1'));
  assert.equal(
    ps1Buf.length >= 3 && ps1Buf[0] === 0xef && ps1Buf[1] === 0xbb && ps1Buf[2] === 0xbf,
    true,
    'SimMaster.ps1 must start with UTF-8 BOM (EF BB BF) for Windows PowerShell 5.1',
  );

  const shBuf = await fsp.readFile(path.join(REPO_ROOT, 'SimMaster.sh'));
  assert.equal(
    shBuf.length >= 3 && shBuf[0] === 0xef && shBuf[1] === 0xbb && shBuf[2] === 0xbf,
    false,
    'SimMaster.sh must NOT contain a UTF-8 BOM',
  );
});

test('SimMaster.ps1 parses cleanly and resolves/auto-extracts latest unpacked web & desktop without serving build/web', { skip: process.platform !== 'win32' }, async () => {
  const ps1Path = path.join(REPO_ROOT, 'SimMaster.ps1');
  const parseCmd = [
    '$errors = $null;',
    `[void][System.Management.Automation.Language.Parser]::ParseFile('${ps1Path.replace(/'/g, "''")}', [ref]$null, [ref]$errors);`,
    'if ($errors.Count -gt 0) { $errors | ForEach-Object { Write-Error $_.Message }; exit 1 }',
  ].join(' ');
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', parseCmd], {
    stdio: 'pipe',
    windowsHide: true,
  });

  // End-to-end sandboxed launcher verification in a temp repo copy
  const tmpRepo = await fsp.mkdtemp(path.join(os.tmpdir(), 'simmaster-ps1-test-'));
  try {
    await fsp.copyFile(ps1Path, path.join(tmpRepo, 'SimMaster.ps1'));
    await fsp.mkdir(path.join(tmpRepo, 'scripts'), { recursive: true });
    const recordFile = path.join(tmpRepo, 'preview-args.json');
    await fsp.writeFile(
      path.join(tmpRepo, 'scripts', 'preview-server.mjs'),
      `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(recordFile)}, JSON.stringify(process.argv.slice(2)), 'utf8');\n`,
      'utf8',
    );

    // Place a decoy build/web/index.html with NEWER mtime — SimMaster.ps1 web MUST ignore it!
    await fsp.mkdir(path.join(tmpRepo, 'build', 'web'), { recursive: true });
    await fsp.writeFile(path.join(tmpRepo, 'build', 'web', 'index.html'), '<h1>BUILD-WEB-DECOY</h1>', 'utf8');

    // Case 1: unpacked/ is empty, dist/ has two timestamped web zips -> must auto-extract newest into unpacked/
    const distDir = path.join(tmpRepo, 'release', 'dist');
    await fsp.mkdir(distDir, { recursive: true });
    const oldZipName = 'SimMaster-20261226-2030-aaaaaaa-web.zip';
    const newZipName = 'SimMaster-20261226-2040-70383e4-web.zip';
    await fsp.writeFile(
      path.join(distDir, oldZipName),
      buildZipBuffer([{ name: 'index.html', content: '<h1>OLD-ZIP</h1>' }]),
    );
    await fsp.writeFile(
      path.join(distDir, newZipName),
      buildZipBuffer([{ name: 'index.html', content: '<h1>NEW-ZIP</h1>' }]),
    );
    const tOld = new Date(2026, 11, 26, 20, 30, 0);
    const tNew = new Date(2026, 11, 26, 20, 40, 0);
    await fsp.utimes(path.join(distDir, oldZipName), tOld, tOld);
    await fsp.utimes(path.join(distDir, newZipName), tNew, tNew);

    execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(tmpRepo, 'SimMaster.ps1'), 'web'],
      { stdio: 'pipe', windowsHide: true },
    );

    const expectedUnpackedWeb = path.join(tmpRepo, 'release', 'unpacked', 'SimMaster-20261226-2040-70383e4-web');
    assert.equal(fs.existsSync(path.join(expectedUnpackedWeb, 'index.html')), true);
    assert.equal(await fsp.readFile(path.join(expectedUnpackedWeb, 'index.html'), 'utf8'), '<h1>NEW-ZIP</h1>');
    const capturedArgs1 = JSON.parse(await fsp.readFile(recordFile, 'utf8'));
    assert.deepEqual(capturedArgs1, ['--dir', expectedUnpackedWeb, '--open']);

    // Case 2: Add an even newer unpacked web dir -> must select the newest unpacked dir directly
    const newerUnpackedWeb = path.join(tmpRepo, 'release', 'unpacked', 'SimMaster-20261226-2045-bbbbbbb-web');
    await fsp.mkdir(newerUnpackedWeb, { recursive: true });
    await fsp.writeFile(path.join(newerUnpackedWeb, 'index.html'), '<h1>NEWER-UNPACKED</h1>', 'utf8');
    const tFuture = new Date(Date.now() + 60_000);
    await fsp.utimes(newerUnpackedWeb, tFuture, tFuture);

    execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(tmpRepo, 'SimMaster.ps1'), 'web', '--no-open'],
      { stdio: 'pipe', windowsHide: true },
    );
    const capturedArgs2 = JSON.parse(await fsp.readFile(recordFile, 'utf8'));
    assert.deepEqual(capturedArgs2, ['--dir', newerUnpackedWeb, '--no-open']);

    // Case 3: Desktop auto-extract from dist/<rid>.zip when unpacked desktop is absent
    const rid = getHostWinRid();
    const desktopBase = `SimMaster-20261226-2040-70383e4-${rid}`;
    const desktopZipPath = path.join(distDir, `${desktopBase}.zip`);
    await fsp.writeFile(
      desktopZipPath,
      buildZipBuffer([{ name: 'SimMaster.exe', content: 'FAKE-EXE-MARKER' }]),
    );
    const engineZip = path.join(distDir, `SimMaster-Engine-v1-${rid}.zip`);
    await fsp.writeFile(engineZip, buildZipBuffer([{ name: 'SimMaster.Engine.exe', content: 'ENGINE' }]));
    await fsp.utimes(engineZip, tFuture, tFuture);

    // Dot-source helper functions from SimMaster.ps1 without executing top-level launcher
    const desktopCheckScript = path.join(tmpRepo, 'check-desktop-resolver.ps1');
    const ps1Text = await fsp.readFile(path.join(tmpRepo, 'SimMaster.ps1'), 'utf8');
    const fnOnly = ps1Text.slice(0, ps1Text.indexOf('if ($args.Count -eq 0)'));
    await fsp.writeFile(
      desktopCheckScript,
      [
        fnOnly,
        `$RepoRoot = '${tmpRepo.replace(/'/g, "''")}'`,
        '$resolved = Resolve-OrExtractDesktopExe',
        'if (-not ($resolved -is [string])) { throw "Expected string return value" }',
        `Set-Content -LiteralPath '${path.join(tmpRepo, 'resolved-desktop.txt').replace(/'/g, "''")}' -Value $resolved -NoNewline`,
      ].join('\n'),
      'utf8',
    );
    execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', desktopCheckScript],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );
    const resolvedExe = (await fsp.readFile(path.join(tmpRepo, 'resolved-desktop.txt'), 'utf8')).trim();

    const expectedDesktopExe = path.join(tmpRepo, 'release', 'unpacked', desktopBase, 'SimMaster.exe');
    assert.equal(resolvedExe, expectedDesktopExe);
    assert.equal(await fsp.readFile(expectedDesktopExe, 'utf8'), 'FAKE-EXE-MARKER');
  } finally {
    await fsp.rm(tmpRepo, { recursive: true, force: true });
  }
});

test('SimMaster.ps1 no-arg opens numbered interactive menu, handles EOF/invalid input, dispatches web, and preserves CLI exit codes', { skip: process.platform !== 'win32' }, async () => {
  const ps1Path = path.join(REPO_ROOT, 'SimMaster.ps1');
  const tmpRepo = await fsp.mkdtemp(path.join(os.tmpdir(), 'simmaster-ps1-menu-'));
  try {
    await fsp.copyFile(ps1Path, path.join(tmpRepo, 'SimMaster.ps1'));
    await fsp.mkdir(path.join(tmpRepo, 'scripts'), { recursive: true });
    const recordFile = path.join(tmpRepo, 'preview-args.json');
    const previewScriptPath = path.join(tmpRepo, 'scripts', 'preview-server.mjs');
    await fsp.writeFile(
      previewScriptPath,
      `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(recordFile)}, JSON.stringify(process.argv.slice(2)), 'utf8');\n`,
      'utf8',
    );

    const unpackedWeb = path.join(tmpRepo, 'release', 'unpacked', 'SimMaster-20261226-2045-bbbbbbb-web');
    await fsp.mkdir(unpackedWeb, { recursive: true });
    await fsp.writeFile(path.join(unpackedWeb, 'index.html'), '<h1>MENU-WEB</h1>', 'utf8');

    // Also place a fake desktop exe so any accidental auto-launch would fail loudly
    const rid = getHostWinRid();
    const unpackedDesktop = path.join(tmpRepo, 'release', 'unpacked', `SimMaster-20261226-2045-bbbbbbb-${rid}`);
    await fsp.mkdir(unpackedDesktop, { recursive: true });
    await fsp.writeFile(path.join(unpackedDesktop, 'SimMaster.exe'), 'NOT-A-VALID-PE-BINARY', 'utf8');

    const runPs1 = (args, input) => execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(tmpRepo, 'SimMaster.ps1'), ...args],
      { encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, timeout: 15_000 },
    );

    // 1. No args + "0\n" prints Chinese numbered menu and exits 0 without launching desktop or web
    const outZero = runPs1([], '0\n');
    assert.match(outZero, /=== SimMaster 2027 操作菜单 \(Windows\) ===/);
    assert.match(outZero, /1\. web\s+启动最新解包网页版/);
    assert.match(outZero, /2\. desktop\s+启动最新解包桌面客户端/);
    assert.match(outZero, /10\. setup web\s+安装 Web 依赖并生成 Proto3 描述符/);
    assert.match(outZero, /11\. ci --fast\s+本地预跑 CI 检查/);
    assert.match(outZero, /12\. doctor\s+检查本机工具链与可开发范围/);
    assert.match(outZero, /0\. 退出/);
    assert.match(outZero, /请选择编号 \[0-12\]:/);
    assert.equal(fs.existsSync(recordFile), false, 'Entering 0 must not launch web preview');

    // 1b. setup without arguments prints non-interactive CLI usage guide and exits 1; --help exits 0
    assert.throws(
      () => runPs1(['setup'], ''),
      (err) => err && err.status === 1 && /Usage: \.\\SimMaster\.ps1 setup <web \| desktop \| engine \| all>/.test(String(err.stderr)),
      'setup without target must print usage guide and exit 1 without interactive prompt',
    );
    const outSetupHelp = runPs1(['setup', '--help'], '');
    assert.match(outSetupHelp, /Usage: \.\\SimMaster\.ps1 setup <web \| desktop \| engine \| all>/);

    // 2. No args + empty EOF stdin exits 0 cleanly without hanging or launching anything
    const outEof = runPs1([], '');
    assert.match(outEof, /SimMaster 2027 操作菜单/);
    assert.equal(fs.existsSync(recordFile), false, 'EOF must not launch web preview');

    // 3. No args + invalid choice "99\n0\n" prints error and re-prompts cleanly
    const outInvalid = runPs1([], '99\n0\n');
    assert.match(outInvalid, /无效编号，请重试。/);
    assert.equal(fs.existsSync(recordFile), false, 'Invalid choice must not launch web preview');

    // 4. No args + "1\n" (then EOF) dispatches web to newest unpacked web dir
    const outWeb = runPs1([], '1\n');
    assert.match(outWeb, /> \.\\SimMaster\.ps1 web/);
    assert.equal(fs.existsSync(recordFile), true, 'Choice 1 must invoke preview-server.mjs');
    assert.deepEqual(JSON.parse(await fsp.readFile(recordFile, 'utf8')), ['--dir', unpackedWeb, '--open']);

    // 5. Failing subcommand inside menu prints failure code and returns to menu; explicit CLI exits with exact code
    await fsp.writeFile(previewScriptPath, 'process.exit(7);\n', 'utf8');
    const outMenuFail = runPs1([], '1\n0\n');
    assert.match(outMenuFail, /\[失败\] 命令退出码: 7/);

    assert.throws(
      () => runPs1(['web'], ''),
      (err) => err && err.status === 7,
      'Explicit CLI mode must preserve non-zero exit code 7',
    );
  } finally {
    await fsp.rm(tmpRepo, { recursive: true, force: true });
  }
});

test('SimMaster.sh passes bash -n syntax validation, menu dispatch, and LF check on POSIX', async () => {
  const shPath = path.join(REPO_ROOT, 'SimMaster.sh');
  const raw = await fsp.readFile(shPath, 'utf8');
  if (process.platform !== 'win32') {
    assert.equal(raw.includes('\r\n'), false, 'SimMaster.sh must use LF line endings on POSIX');
  }

  // On Windows with core.autocrlf=true, validate syntax on an LF-normalized temp copy if needed
  const tmpCheckDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'simmaster-sh-syntax-'));
  const normalizedSh = raw.replace(/\r\n/g, '\n');
  const checkPath = raw.includes('\r\n') ? path.join(tmpCheckDir, 'SimMaster.sh') : shPath;
  try {
    if (checkPath !== shPath) {
      await fsp.writeFile(checkPath, normalizedSh, 'utf8');
    }

    // Validate syntax using native bash (Linux/macOS), Git Bash (Windows), or WSL bash (Windows fallback)
    let runner = null;
    let bashExe = 'bash';
    const toWslPath = (p) => p.replace(/^([A-Za-z]):\\/, (_, d) => `/mnt/${d.toLowerCase()}/`).replace(/\\/g, '/');

    if (process.platform !== 'win32') {
      execFileSync('bash', ['-n', checkPath], { stdio: 'pipe' });
      runner = 'native';
    } else {
      const gitBash = resolveGitBashOnWindows();
      if (gitBash) {
        execFileSync(gitBash, ['-n', checkPath.replace(/\\/g, '/')], { stdio: 'pipe', windowsHide: true });
        runner = 'git-bash';
        bashExe = gitBash;
      } else {
        try {
          execFileSync('wsl.exe', ['bash', '-n', toWslPath(checkPath)], { stdio: 'pipe', windowsHide: true });
          runner = 'wsl';
        } catch {
          // WSL not available
        }
      }
    }
    assert.ok(runner, 'Expected bash, Git Bash, or wsl bash to validate SimMaster.sh syntax');

    // End-to-end interactive menu and web dispatch verification whenever native bash or Git Bash is available
    if (runner === 'native' || runner === 'git-bash') {
      const tmpRepo = await fsp.mkdtemp(path.join(os.tmpdir(), 'simmaster-sh-test-'));
      try {
        const tmpShPath = path.join(tmpRepo, 'SimMaster.sh');
        await fsp.writeFile(tmpShPath, normalizedSh, 'utf8');
        if (process.platform !== 'win32') {
          await fsp.chmod(tmpShPath, 0o755);
        }

        await fsp.mkdir(path.join(tmpRepo, 'scripts'), { recursive: true });
        const recordFile = path.join(tmpRepo, 'preview-args.json');
        const previewScriptPath = path.join(tmpRepo, 'scripts', 'preview-server.mjs');
        await fsp.writeFile(
          previewScriptPath,
          `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(recordFile)}, JSON.stringify(process.argv.slice(2)), 'utf8');\n`,
          'utf8',
        );

        const unpackedWeb = path.join(tmpRepo, 'release', 'unpacked', 'SimMaster-20261226-2045-bbbbbbb-web');
        await fsp.mkdir(unpackedWeb, { recursive: true });
        await fsp.writeFile(path.join(unpackedWeb, 'index.html'), '<h1>SH-MENU-WEB</h1>', 'utf8');

        const shArgPath = runner === 'git-bash' ? tmpShPath.replace(/\\/g, '/') : tmpShPath;
        const runSh = (args, input) => execFileSync(
          bashExe,
          [shArgPath, ...args],
          { encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, timeout: 15_000 },
        );

        // 1. No args + "0\n" prints menu and exits 0 without launching web
        const outZero = runSh([], '0\n');
        assert.match(outZero, /=== SimMaster 2027 操作菜单 \(Linux \/ macOS\) ===/);
        assert.match(outZero, /1\. web\s+启动最新解包网页版/);
        assert.match(outZero, /2\. desktop\s+启动最新解包桌面客户端/);
        assert.match(outZero, /10\. setup web\s+安装 Web 依赖并生成 Proto3 描述符/);
        assert.match(outZero, /11\. ci --fast\s+本地预跑 CI 检查/);
        assert.match(outZero, /12\. doctor\s+检查本机工具链与可开发范围/);
        assert.match(outZero, /0\. 退出/);
        assert.match(outZero, /请选择编号 \[0-12\]:/);
        assert.equal(fs.existsSync(recordFile), false, 'Entering 0 must not launch web preview');

        // 1b. setup without arguments prints non-interactive CLI usage guide and exits 1; --help exits 0
        assert.throws(
          () => runSh(['setup'], ''),
          (err) => err && err.status === 1 && /Usage: \.\/SimMaster\.sh setup <web \| desktop \| engine \| all>/.test(String(err.stderr)),
          'setup without target must print usage guide and exit 1 without interactive prompt',
        );
        const outSetupHelp = runSh(['setup', '--help'], '');
        assert.match(outSetupHelp, /Usage: \.\/SimMaster\.sh setup <web \| desktop \| engine \| all>/);

        // 2. No args + empty EOF stdin exits 0 cleanly without launching anything
        const outEof = runSh([], '');
        assert.match(outEof, /SimMaster 2027 操作菜单/);
        assert.equal(fs.existsSync(recordFile), false, 'EOF must not launch web preview');

        // 3. No args + invalid input "99\n0\n" prints invalid notice and exits 0
        const outInvalid = runSh([], '99\n0\n');
        assert.match(outInvalid, /无效编号，请重试。/);
        assert.equal(fs.existsSync(recordFile), false);

        // 4. No args + "1\n" (then EOF) dispatches web to newest unpacked web dir
        const outWeb = runSh([], '1\n');
        assert.match(outWeb, /\$ \.\/SimMaster\.sh web/);
        assert.equal(fs.existsSync(recordFile), true, 'Choice 1 must invoke preview-server.mjs');
        const captured = JSON.parse(await fsp.readFile(recordFile, 'utf8'));
        assert.equal(captured[0], '--dir');
        assert.equal(normalizePathForAssert(captured[1]), normalizePathForAssert(unpackedWeb));
        assert.equal(captured[2], '--open');

        // 5. Failing subcommand inside menu prints failure code and returns to menu; explicit CLI exits with exact code
        await fsp.writeFile(previewScriptPath, 'process.exit(7);\n', 'utf8');
        const outMenuFail = runSh([], '1\n0\n');
        assert.match(outMenuFail, /\[失败\] 命令退出码: 7/);

        assert.throws(
          () => runSh(['web'], ''),
          (err) => err && err.status === 7,
          'Explicit CLI mode must preserve non-zero exit code 7',
        );

        // 6. Exercise actual CLI auto-extraction. Bash 3.2 on macOS cannot source a process substitution.
        if (runner === 'native') {
          await fsp.rm(unpackedWeb, { recursive: true, force: true });
          await fsp.mkdir(path.join(tmpRepo, 'release', 'dist'), { recursive: true });
          await fsp.writeFile(
            path.join(tmpRepo, 'release', 'dist', 'SimMaster-20261226-2040-70383e4-web.zip'),
            buildZipBuffer([{ name: 'index.html', content: '<h1>SH-WEB</h1>' }]),
          );
          await fsp.writeFile(previewScriptPath, 'console.log(JSON.stringify(process.argv.slice(2)));\n', 'utf8');
          const [flag, outDir, openFlag] = JSON.parse(runSh(['web', '--no-open'], ''));
          assert.equal(flag, '--dir');
          assert.equal(openFlag, '--no-open');
          assert.equal(outDir, path.join(tmpRepo, 'release', 'unpacked', 'SimMaster-20261226-2040-70383e4-web'));
          assert.equal(await fsp.readFile(path.join(outDir, 'index.html'), 'utf8'), '<h1>SH-WEB</h1>');

          // Resolve only. Running the extracted file would start the desktop.
          const rid = parseBuildEngineArgs([]).rid;
          const desktop = `SimMaster-v1-${rid}`;
          const engine = `SimMaster-Engine-v1-${rid}`;
          const dist = path.join(tmpRepo, 'release', 'dist');
          const unpacked = path.join(tmpRepo, 'release', 'unpacked');
          await fsp.writeFile(path.join(dist, desktop + '.zip'), buildZipBuffer([
            { name: 'SimMaster', content: 'desktop', mode: 0o100755 },
          ]));
          const engineZip = path.join(dist, engine + '.zip');
          await fsp.writeFile(engineZip, buildZipBuffer([{ name: 'SimMaster.Engine', content: 'engine' }]));
          const future = new Date(Date.now() + 60000);
          await fsp.utimes(engineZip, future, future);
          const helper = normalizedSh.slice(0, normalizedSh.indexOf('dispatch_command()'));
          await fsp.writeFile(tmpShPath, helper + '\nresolve_or_extract_desktop_bin\n');
          const expected = path.join(unpacked, desktop, 'SimMaster');
          assert.equal(runSh([], '').trim(), expected);
          await fsp.mkdir(path.join(unpacked, engine));
          await fsp.writeFile(path.join(unpacked, engine, 'SimMaster'), 'unrelated', { mode: 0o755 });
          await fsp.utimes(path.join(unpacked, engine), future, future);
          assert.equal(runSh([], '').trim(), expected);
        }
      } finally {
        await fsp.rm(tmpRepo, { recursive: true, force: true });
      }
    }
  } finally {
    await fsp.rm(tmpCheckDir, { recursive: true, force: true });
  }
});

test('portable MuJoCo 3.17.0 and Renode download metadata, CLI flags and staging for Windows, Linux and macOS', async () => {
  assert.equal(MUJOCO_VERSION, '3.17.0');
  for (const rid of ['win-x64', 'linux-x64', 'linux-arm64']) {
    const spec = MUJOCO_DOWNLOADS[rid];
    assert.ok(spec, `Expected MuJoCo download spec for ${rid}`);
    assert.match(spec.url, /^https:\/\/github\.com\/google-deepmind\/mujoco\/releases\/download\/3\.17\.0\/mujoco-3\.17\.0-/);
    assert.match(spec.sha256, /^[0-9a-f]{64}$/);
  }
  assert.equal(resolveMujocoDownloadSpec('windows')?.fileName, 'mujoco-3.17.0-windows-x86_64.zip');
  assert.equal(resolveMujocoDownloadSpec('linux')?.fileName, 'mujoco-3.17.0-linux-x86_64.tar.gz');
  assert.equal(resolveMujocoDownloadSpec('linux-arm64')?.fileName, 'mujoco-3.17.0-linux-aarch64.tar.gz');
  const mac = resolveMujocoDownloadSpec('osx-arm64');
  assert.equal(mac.fileName, 'mujoco-3.17.0-macos-universal2.dmg');
  assert.equal(mac.sha256, 'f719172d3ee09012840812b2e06524c7e66cd46d9952fae26f5fcd3658f52833');
  assert.equal(resolveMujocoDownloadSpec('macos'), mac);
  assert.equal(RENODE_DOWNLOADS.macos.fileName, 'renode-1.17.1.osx-arm64-portable.dmg');
  assert.equal(RENODE_DOWNLOADS.macos.sha256, '4582bf2e2e7b9e413559dac9c87839cd4067c7da37890765011c692e44561e60');

  const parsedArgs = parseBuildEngineArgs(['--rid', 'linux-x64', '--ensure-mujoco', '--no-download-mujoco']);
  assert.equal(parsedArgs.ensureMujocoOnly, true);
  assert.equal(parsedArgs.noDownloadMujoco, true);
  assert.equal(parsedArgs.platInfo.mujocoLib, 'libmujoco.so');

  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'simmaster-mujoco-stage-test-'));
  try {
    // 1. Windows staging from extracted zip layout (bin/mujoco.dll + top-level LICENSE vs nested LICENSE)
    const winExtract = path.join(tmpRoot, 'win-extract');
    const winStage = path.join(tmpRoot, 'win-stage');
    await fsp.mkdir(path.join(winExtract, 'bin'), { recursive: true });
    await fsp.mkdir(path.join(winExtract, 'include', 'third_party'), { recursive: true });
    await fsp.writeFile(path.join(winExtract, 'bin', 'mujoco.dll'), Buffer.from('MZ-FAKE-MUJOCO-DLL'));
    await fsp.writeFile(path.join(winExtract, 'LICENSE'), 'Apache-2.0 root license', 'utf8');
    await fsp.writeFile(path.join(winExtract, 'include', 'third_party', 'LICENSE'), 'Nested license', 'utf8');

    stageExtractedMujoco(winExtract, winStage, 'windows', 'mujoco.dll');
    assert.equal(isPortableMujocoInstalled(winStage, 'mujoco.dll'), true);
    assert.equal(await fsp.readFile(path.join(winStage, 'VERSION'), 'utf8'), '3.17.0');
    assert.equal(await fsp.readFile(path.join(winStage, 'LICENSE'), 'utf8'), 'Apache-2.0 root license');

    // Reject mismatched VERSION or empty library
    await fsp.writeFile(path.join(winStage, 'VERSION'), '3.3.8', 'utf8');
    assert.equal(isPortableMujocoInstalled(winStage, 'mujoco.dll'), false);
    await fsp.writeFile(path.join(winStage, 'VERSION'), '3.17.0', 'utf8');
    assert.equal(isPortableMujocoInstalled(winStage, 'mujoco.dll'), true);

    // 2. Linux staging materializes libmujoco.so as a real regular file from libmujoco.so.3.17.0
    const linuxExtract = path.join(tmpRoot, 'linux-extract', 'mujoco-3.17.0');
    const linuxStage = path.join(tmpRoot, 'linux-stage');
    await fsp.mkdir(path.join(linuxExtract, 'lib'), { recursive: true });
    await fsp.writeFile(path.join(linuxExtract, 'lib', 'libmujoco.so.3.17.0'), Buffer.from('\x7fELF-FAKE-MUJOCO-SO'));
    await fsp.writeFile(path.join(linuxExtract, 'LICENSE'), 'Apache-2.0 linux license', 'utf8');

    stageExtractedMujoco(path.join(tmpRoot, 'linux-extract'), linuxStage, 'linux', 'libmujoco.so');
    assert.equal(isPortableMujocoInstalled(linuxStage, 'libmujoco.so'), true);
    assert.equal(fs.lstatSync(path.join(linuxStage, 'libmujoco.so')).isFile(), true);
    assert.equal(fs.lstatSync(path.join(linuxStage, 'libmujoco.so.3.17.0')).isFile(), true);
    assert.equal(await fsp.readFile(path.join(linuxStage, 'VERSION'), 'utf8'), '3.17.0');
    assert.equal(await fsp.readFile(path.join(linuxStage, 'LICENSE'), 'utf8'), 'Apache-2.0 linux license');

    // 3. Resolution strictly reads self-contained repo tools/<platform>/mujoco (zero external sibling lookup)
    const fakeRepo = path.join(tmpRoot, 'repo');
    const repoDir = path.join(fakeRepo, 'tools', 'windows', 'mujoco');
    assert.equal(resolvePortableMujocoDir('windows', 'mujoco.dll', { repoRoot: fakeRepo }), null);

    await fsp.mkdir(repoDir, { recursive: true });
    await fsp.writeFile(path.join(repoDir, 'mujoco.dll'), Buffer.from('REPO'));
    await fsp.writeFile(path.join(repoDir, 'VERSION'), '3.17.0', 'utf8');
    assert.equal(resolvePortableMujocoDir('windows', 'mujoco.dll', { repoRoot: fakeRepo }), repoDir);
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('Engine tests and publish reuse the RID-specific apphosts of one solution build', () => {
  for (const rid of ['win-x64', 'linux-x64', 'osx-arm64']) {
    const options = parseBuildEngineArgs(['--rid', rid, '--test', '--publish', 'tmp/含 空格/publish']);
    const { build, test: run, publish, artifacts } = engineCommands(options);
    assert.equal(build[0], 'build');
    assert.equal(run[0], 'test');
    assert.equal(publish[0], 'publish');
    assert.equal(run[run.indexOf('--runtime') + 1], rid);
    assert.equal(publish[publish.indexOf('-r') + 1], rid);
    for (const args of [build, run, publish]) assert.ok(args.includes('-p:ArtifactsPath=' + artifacts));
    for (const args of [run, publish]) assert.ok(args.includes('--no-build'));
    for (const args of [build, publish]) {
      assert.ok(args.includes('-p:EnginePublishRid=' + rid));
      assert.ok(args.includes('-p:EngineSelfContained=true'));
      assert.match(args.find(arg => arg.startsWith('-p:OpenOcdSourceAssembly=')), /含 空格\/publish\/SimMaster\.OpenOcd\.dll$/);
    }
  }
  const local = engineCommands(parseBuildEngineArgs(['--test', '--no-publish']));
  assert.ok(!local.publish);
  assert.ok(!local.test.includes('--runtime'));
  assert.ok(!local.build.some(arg => arg.startsWith('-p:EnginePublishRid=')));
  const development = engineCommands(parseBuildEngineArgs(['--framework-dependent']));
  assert.ok(development.build.includes('-p:EngineSelfContained=false'));
  assert.ok(!development.test);
});

test('build-render isX64DeveloperPrompt rejects 32-bit x86 VS prompts and accepts x64', () => {
  assert.equal(isX64DeveloperPrompt({}), false);
  assert.equal(isX64DeveloperPrompt({ VSCMD_VER: '17.11', VSCMD_ARG_TGT_ARCH: 'x86' }), false);
  assert.equal(isX64DeveloperPrompt({ VCINSTALLDIR: 'C:\\VS\\VC\\', VSCMD_ARG_TGT_ARCH: 'arm64' }), false);
  assert.equal(isX64DeveloperPrompt({ VSCMD_VER: '17.11', VSCMD_ARG_TGT_ARCH: 'x64' }), true);
  assert.equal(isX64DeveloperPrompt({ VCINSTALLDIR: 'C:\\VS\\VC\\', Platform: 'x64' }), true);
  assert.equal(isX64DeveloperPrompt({ VCINSTALLDIR: 'C:\\VS\\VC\\', Platform: 'Win32' }), false);
});

test('ci-check parses flags, selects steps, and resolves .NET 8+ SDK in priority order', () => {
  assert.deepEqual(
    CI_CHECK_STEPS.map((s) => s.id),
    ['proto-check', 'web-tsc', 'web-test', 'web-build', 'desktop-build-test', 'scripts-test', 'engine-dotnet-test', 'render-build'],
  );
  assert.equal(detectCiHostRid('win32', 'x64'), 'win-x64');
  assert.equal(detectCiHostRid('linux', 'x64'), 'linux-x64');

  // Full default skips opt-in render-build
  assert.deepEqual(
    selectCiSteps(parseCiCheckArgs([])).map((s) => s.id),
    ['proto-check', 'web-tsc', 'web-test', 'web-build', 'desktop-build-test', 'scripts-test', 'engine-dotnet-test'],
  );

  // --fast skips web-build
  assert.deepEqual(
    selectCiSteps(parseCiCheckArgs(['--fast'])).map((s) => s.id),
    ['proto-check', 'web-tsc', 'web-test', 'desktop-build-test', 'scripts-test', 'engine-dotnet-test'],
  );

  // --with-render appends render-build
  assert.deepEqual(
    selectCiSteps(parseCiCheckArgs(['--fast', '--with-render'])).map((s) => s.id),
    ['proto-check', 'web-tsc', 'web-test', 'desktop-build-test', 'scripts-test', 'engine-dotnet-test', 'render-build'],
  );

  // --only respects requested order and rejects unknown step names
  assert.deepEqual(
    selectCiSteps(parseCiCheckArgs(['--only', 'scripts-test,desktop-build-test,engine-dotnet-test'])).map((s) => s.id),
    ['scripts-test', 'desktop-build-test', 'engine-dotnet-test'],
  );
  assert.throws(() => parseCiCheckArgs(['--only', 'nonexistent-step']), /Unknown CI step/);
  assert.throws(() => parseCiCheckArgs(['--bogus-flag']), /Unknown option/);

  // --profile and positional profile select shared local/cloud CI slices
  assert.deepEqual(Object.keys(CI_CHECK_PROFILES), ['web', 'engine', 'render', 'all']);
  assert.deepEqual(
    selectCiSteps(parseCiCheckArgs(['web'])).map((s) => s.id),
    ['proto-check', 'web-tsc', 'web-test', 'web-build', 'desktop-build-test', 'scripts-test'],
  );
  assert.deepEqual(
    selectCiSteps(parseCiCheckArgs(['--profile', 'web', '--fast'])).map((s) => s.id),
    ['proto-check', 'web-tsc', 'web-test', 'desktop-build-test', 'scripts-test'],
  );
  assert.deepEqual(
    selectCiSteps(parseCiCheckArgs(['--profile=engine'])).map((s) => s.id),
    ['engine-dotnet-test'],
  );
  assert.deepEqual(
    selectCiSteps(parseCiCheckArgs(['render'])).map((s) => s.id),
    ['render-build'],
  );
  assert.throws(() => parseCiCheckArgs(['--profile', 'unknown']), /Unknown CI profile/);

  // .NET 8+ resolution order: DOTNET_EXE -> repo tools/<platform>/dotnet -> PATH (skips < 8)
  const fakeRepo = path.join(os.tmpdir(), 'fake-ci-repo');
  const repoDotnet = path.join(fakeRepo, 'tools', 'windows', 'dotnet', 'dotnet.exe');
  const existing = new Set([repoDotnet]);

  const resolved = resolveCiDotnetExecutable({
    repoRoot: fakeRepo,
    env: {},
    platform: 'win32',
    existsSyncImpl: (p) => existing.has(p),
    spawnSyncImpl: (exe) => (exe === repoDotnet
      ? { status: 0, stdout: '6.0.400\n' }
      : { status: 0, stdout: '8.0.428\n' }),
  });
  assert.equal(resolved.executable, 'dotnet.exe');
  assert.equal(resolved.source, 'PATH');
  assert.equal(resolved.version, '8.0.428');

  const resolvedLocal = resolveCiDotnetExecutable({
    repoRoot: fakeRepo,
    env: {},
    platform: 'win32',
    existsSyncImpl: (p) => existing.has(p),
    spawnSyncImpl: (exe) => (exe === repoDotnet
      ? { status: 0, stdout: '8.0.428\n' }
      : { status: 0, stdout: '3.1.426\n' }),
  });
  assert.equal(resolvedLocal.executable, repoDotnet);
  assert.equal(resolvedLocal.source, 'tools/windows/dotnet');
  assert.equal(resolvedLocal.version, '8.0.428');
});

test('SimMaster.ps1 and SimMaster.sh expose 1:1 parity for commands, targets, menu items, and doctor', async () => {
  const [ps1Raw, shRaw] = await Promise.all([
    fsp.readFile(path.join(REPO_ROOT, 'SimMaster.ps1'), 'utf8'),
    fsp.readFile(path.join(REPO_ROOT, 'SimMaster.sh'), 'utf8'),
  ]);

  const sharedCommands = ['web', 'desktop', 'setup', 'build', 'build-assets', 'test', 'ci', 'doctor', 'package', 'clean', 'help'];
  for (const cmd of sharedCommands) {
    assert.ok(ps1Raw.includes(`  ${cmd}`), `SimMaster.ps1 help must document '${cmd}'`);
    assert.ok(shRaw.includes(`  ${cmd}`), `SimMaster.sh help must document '${cmd}'`);
  }

  for (const targetPattern of [
    /setup <web \| desktop \| engine \| all>/,
    /build \[web \| desktop \| engine \| qemu \| render \| all\]/,
    /test \[web \| desktop \| scripts \| engine \| all\]/,
    /ci \[web \| engine \| render \| all\]/,
  ]) {
    assert.match(ps1Raw, targetPattern, `SimMaster.ps1 must match ${targetPattern}`);
    assert.match(shRaw, targetPattern, `SimMaster.sh must match ${targetPattern}`);
  }

  for (let i = 1; i <= 12; i++) {
    const labelRe = new RegExp(`\\b${i}\\.\\s+`);
    assert.match(ps1Raw, labelRe, `SimMaster.ps1 menu must include item ${i}`);
    assert.match(shRaw, labelRe, `SimMaster.sh menu must include item ${i}`);
  }

  assert.equal(ps1Raw.includes('install-deps'), false, 'SimMaster.ps1 must not retain obsolete install-deps command');
  assert.equal(shRaw.includes('install-deps'), false, 'SimMaster.sh must not retain obsolete install-deps command');

  for (const flag of ['scripts/build-qemu.mjs', '--with-qemu', '--firmware-dir', '--extra-firmware-dir']) {
    for (const launcher of [shRaw, ps1Raw]) assert.ok(launcher.includes(flag), flag);
  }
  assert.doesNotMatch(shRaw, /macOS does not auto-download/);
  const doctorReport = inspectDoctorEnv({ repoRoot: REPO_ROOT });
  assert.ok(doctorReport.checks.some(c => c.name.startsWith('QEMU MCU')));
  assert.ok(doctorReport.rid.length > 0);
  assert.ok(Array.isArray(doctorReport.checks) && doctorReport.checks.length >= 6);
  assert.ok(Array.isArray(doctorReport.readyScopes));
  for (const [arch, supported] of [['arm64', true], ['x64', false]]) {
    const mac = inspectDoctorEnv({ repoRoot: REPO_ROOT, platform: 'darwin', arch });
    const native = mac.checks.find(c => c.name.startsWith('CMake + Ninja'));
    assert.equal(native.detail.startsWith('Metal'), supported);
    assert.equal(mac.readyScopes.includes('render'), native.ok);
    if (!supported) assert.equal(native.ok, false);
  }
});
