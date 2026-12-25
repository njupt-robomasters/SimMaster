#!/usr/bin/env node
/**
 * Release packager for SimMaster (web static bundle + cross-platform Electron desktop).
 * Outputs GitHub Releases compatible artifacts into `release/`:
 *   - `release/SimMaster-<ver>-web.zip`          (static web app + shared `assets/`)
 *   - `release/<rid>/`                           (unpacked runnable desktop app, e.g. `release/win-x64/SimMaster.exe`)
 *   - `release/SimMaster-<ver>-<rid>.zip|.tar.gz`(distributable offline desktop archive)
 *   - `release/SHA256SUMS.txt`                   (SHA-256 checksums for every archive in `release/`)
 *
 * Uses `electron-builder` when installed locally, and falls back to the deterministic
 * cross-platform staging assembler otherwise.
 *
 * Usage:
 *   node scripts/package-desktop.mjs [--rid win-x64|linux-x64|osx-arm64] [--output <dir>]
 *                                    [--skip-zip] [--web-only] [--skip-web] [--dry-run]
 *                                    [--no-electron-builder]
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const REF_SIMMASTER_ROOT = path.resolve(REPO_ROOT, '..', 'SimMaster');
const DESKTOP_ROOT = path.join(REPO_ROOT, 'desktop');

const RID_SPECS = {
  'win-x64': {
    platformDir: 'windows',
    koffiAbi: 'win32_x64',
    exeName: 'SimMaster.exe',
    electronBin: 'electron.exe',
    mujocoLib: 'mujoco.dll',
    archiveExt: 'zip',
    ebPlatformFlag: '--win',
    ebArchFlag: '--x64',
    ebUnpackedDir: 'win-unpacked',
  },
  'win-arm64': {
    platformDir: 'windows',
    koffiAbi: 'win32_arm64',
    exeName: 'SimMaster.exe',
    electronBin: 'electron.exe',
    mujocoLib: 'mujoco.dll',
    archiveExt: 'zip',
    ebPlatformFlag: '--win',
    ebArchFlag: '--arm64',
    ebUnpackedDir: 'win-arm64-unpacked',
  },
  'linux-x64': {
    platformDir: 'linux',
    koffiAbi: 'linux_x64',
    exeName: 'SimMaster',
    electronBin: 'electron',
    mujocoLib: 'libmujoco.so',
    archiveExt: 'tar.gz',
    ebPlatformFlag: '--linux',
    ebArchFlag: '--x64',
    ebUnpackedDir: 'linux-unpacked',
  },
  'linux-arm64': {
    platformDir: 'linux',
    koffiAbi: 'linux_arm64',
    exeName: 'SimMaster',
    electronBin: 'electron',
    mujocoLib: 'libmujoco.so',
    archiveExt: 'tar.gz',
    ebPlatformFlag: '--linux',
    ebArchFlag: '--arm64',
    ebUnpackedDir: 'linux-arm64-unpacked',
  },
  'osx-arm64': {
    platformDir: 'macos',
    koffiAbi: 'darwin_arm64',
    exeName: 'SimMaster',
    electronBin: 'Electron.app',
    mujocoLib: 'libmujoco.dylib',
    archiveExt: 'dmg',
    ebPlatformFlag: '--mac',
    ebArchFlag: '--arm64',
    ebUnpackedDir: 'mac-arm64',
  },
  'osx-x64': {
    platformDir: 'macos',
    koffiAbi: 'darwin_x64',
    exeName: 'SimMaster',
    electronBin: 'Electron.app',
    mujocoLib: 'libmujoco.dylib',
    archiveExt: 'dmg',
    ebPlatformFlag: '--mac',
    ebArchFlag: '--x64',
    ebUnpackedDir: 'mac',
  },
};

function detectHostRid() {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  if (process.platform === 'win32') return `win-${arch}`;
  if (process.platform === 'darwin') return `osx-${arch}`;
  return `linux-${arch}`;
}

function parseArgs(argv) {
  let rid = detectHostRid();
  let releaseDir = path.join(REPO_ROOT, 'release');
  let skipZip = false;
  let webOnly = false;
  let skipWeb = false;
  let dryRun = false;
  let noElectronBuilder = false;
  let showHelp = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      showHelp = true;
    } else if (arg === '--skip-zip') {
      skipZip = true;
    } else if (arg === '--web-only') {
      webOnly = true;
    } else if (arg === '--skip-web') {
      skipWeb = true;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--no-electron-builder') {
      noElectronBuilder = true;
    } else if ((arg === '--rid' || arg === '-r') && i + 1 < argv.length) {
      rid = argv[++i];
    } else if (arg.startsWith('--rid=')) {
      rid = arg.slice('--rid='.length);
    } else if ((arg === '--output' || arg === '-o') && i + 1 < argv.length) {
      releaseDir = path.resolve(argv[++i]);
    } else if (arg.startsWith('--output=')) {
      releaseDir = path.resolve(arg.slice('--output='.length));
    }
  }

  const normalizedRid = rid.trim().toLowerCase();
  if (!RID_SPECS[normalizedRid]) {
    throw new Error(`Unsupported RID "${rid}". Supported RIDs: ${Object.keys(RID_SPECS).join(', ')}`);
  }

  return {
    rid: normalizedRid,
    spec: RID_SPECS[normalizedRid],
    releaseDir,
    skipZip,
    webOnly,
    skipWeb,
    dryRun,
    noElectronBuilder,
    showHelp,
  };
}

function exists(p) {
  return Boolean(p) && fsSync.existsSync(p);
}

function firstExistingDir(candidates) {
  for (const dir of candidates) {
    if (exists(dir) && fsSync.statSync(dir).isDirectory()) {
      const entries = fsSync.readdirSync(dir);
      if (entries.length > 0) return dir;
    }
  }
  return null;
}

function firstExistingFile(candidates) {
  for (const file of candidates) {
    if (exists(file) && fsSync.statSync(file).isFile()) return file;
  }
  return null;
}

function resolveReleaseVersion(appVersion) {
  const statusRes = spawnSync('git', ['status', '--porcelain'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  });
  const isDirty = statusRes.status === 0 && statusRes.stdout.trim().length > 0;
  const dirtySuffix = isDirty ? '-dirty' : '';

  const tagRes = spawnSync('git', ['describe', '--tags', '--exact-match'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  });
  if (tagRes.status === 0 && tagRes.stdout.trim()) {
    return `${tagRes.stdout.trim()}${dirtySuffix}`;
  }

  const shaRes = spawnSync('git', ['rev-parse', '--short', 'HEAD'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  });
  if (shaRes.status === 0 && shaRes.stdout.trim()) {
    return `${appVersion}-dev.${shaRes.stdout.trim()}${dirtySuffix}`;
  }

  return `${appVersion}-dev.local`;
}

function resolveElectronBuilderBin() {
  const binName = process.platform === 'win32' ? 'electron-builder.cmd' : 'electron-builder';
  return firstExistingFile([
    path.join(DESKTOP_ROOT, 'node_modules', '.bin', binName),
    path.join(REPO_ROOT, 'node_modules', '.bin', binName),
  ]);
}

function resolveSources(rid, spec) {
  return {
    electronDist: path.join(DESKTOP_ROOT, 'node_modules', 'electron', 'dist'),
    desktopSrc: path.join(DESKTOP_ROOT, 'src'),
    koffiDir: path.join(DESKTOP_ROOT, 'node_modules', 'koffi'),
    webSource: firstExistingDir([
      path.join(REPO_ROOT, 'web', 'dist'),
      path.join(REPO_ROOT, 'tmp', 'preview', 'web'),
    ]),
    sharedAssets: exists(path.join(REPO_ROOT, 'assets')) ? path.join(REPO_ROOT, 'assets') : null,
    engineSource: firstExistingDir([
      path.join(REPO_ROOT, 'backend', '.artifacts', 'publish', rid),
      path.join(REPO_ROOT, 'backend', '.artifacts', rid, 'publish', 'SimMaster.Engine', 'release'),
      path.join(REPO_ROOT, 'backend', '.artifacts', rid, 'bin', 'SimMaster.Engine', 'release'),
    ]),
    simRenderDir: firstExistingDir([
      path.join(REPO_ROOT, 'backend', '.artifacts', 'render', rid),
      path.join(REPO_ROOT, 'backend', 'SimRender', 'build', 'out', rid),
      path.join(REF_SIMMASTER_ROOT, 'build', spec.platformDir, 'out', 'runtime', 'render'),
    ]),
    renodeDir: firstExistingDir([
      path.join(REPO_ROOT, 'tools', spec.platformDir, 'renode'),
      path.join(REF_SIMMASTER_ROOT, 'tools', spec.platformDir, 'renode'),
    ]),
    mujocoDir: firstExistingDir([
      path.join(REPO_ROOT, 'tools', spec.platformDir, 'mujoco'),
      path.join(REF_SIMMASTER_ROOT, 'tools', spec.platformDir, 'mujoco'),
    ]),
    licenseFile: firstExistingFile([
      path.join(REPO_ROOT, 'LICENSE'),
      path.join(REF_SIMMASTER_ROOT, 'LICENSE'),
    ]),
    thirdPartyFile: firstExistingFile([
      path.join(REPO_ROOT, 'THIRD-PARTY-LICENSES.md'),
      path.join(REF_SIMMASTER_ROOT, 'THIRD-PARTY-LICENSES.md'),
    ]),
  };
}

async function copyDir(src, dst, filterFn = null) {
  await fs.mkdir(dst, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (filterFn && !filterFn(s, entry)) continue;
    if (entry.isDirectory()) {
      await copyDir(s, d, filterFn);
    } else if (entry.isSymbolicLink()) {
      const linkTarget = await fs.readlink(s);
      await fs.symlink(linkTarget, d).catch(async () => {
        await fs.copyFile(s, d);
      });
    } else if (entry.isFile()) {
      await fs.copyFile(s, d);
    }
  }
}

async function measureDir(dirPath) {
  let bytes = 0;
  let files = 0;
  if (!exists(dirPath)) return { bytes: 0, files: 0 };
  async function walk(cur) {
    const entries = await fs.readdir(cur, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const st = await fs.stat(full);
        bytes += st.size;
        files += 1;
      }
    }
  }
  await walk(dirPath);
  return { bytes, files };
}

function formatMB(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

async function verifyNoRepoScriptsBundled(rootDir, { checkResourcesApp = true } = {}) {
  const violations = [];
  const forbiddenDirs = [
    path.join(rootDir, 'scripts'),
    ...(checkResourcesApp ? [path.join(rootDir, 'resources', 'app', 'scripts')] : []),
  ];
  for (const d of forbiddenDirs) {
    if (exists(d)) violations.push(path.relative(rootDir, d));
  }

  async function scanDir(dir) {
    if (!exists(dir)) return;
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(rootDir, full).replace(/\\/g, '/');
      if (entry.isDirectory()) {
        await scanDir(full);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (
          ext === '.mjs' ||
          ext === '.py' ||
          entry.name === 'package-desktop.mjs' ||
          entry.name === 'build-assets.mjs'
        ) {
          violations.push(rel);
        }
      }
    }
  }

  const topEntries = await fs.readdir(rootDir, { withFileTypes: true });
  for (const entry of topEntries) {
    if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (ext === '.mjs' || ext === '.py') violations.push(entry.name);
    }
  }
  if (checkResourcesApp) {
    await scanDir(path.join(rootDir, 'resources', 'app'));
  } else {
    await scanDir(rootDir);
  }

  if (violations.length > 0) {
    throw new Error(`Build script leakage detected in package: ${violations.join(', ')}`);
  }
}

async function atomicSwapDir(stageDir, targetDir) {
  const parent = path.dirname(targetDir);
  await fs.mkdir(parent, { recursive: true });
  const backupDir = path.join(parent, `.${path.basename(targetDir)}-old-${Date.now()}`);
  let movedOld = false;
  try {
    if (exists(targetDir)) {
      try {
        await fs.rename(targetDir, backupDir);
        movedOld = true;
      } catch {
        await fs.rm(targetDir, { recursive: true, force: true });
      }
    }
    await fs.rename(stageDir, targetDir);
  } catch (err) {
    if (movedOld && !exists(targetDir) && exists(backupDir)) {
      await fs.rename(backupDir, targetDir);
    }
    throw err;
  }
  if (movedOld && exists(backupDir)) {
    await fs.rm(backupDir, { recursive: true, force: true });
  }
}

async function createZipArchive(srcDir, destZip) {
  await fs.mkdir(path.dirname(destZip), { recursive: true });
  const tmpZip = path.join(path.dirname(destZip), `.${path.basename(destZip)}.tmp-${Date.now()}`);
  await fs.rm(tmpZip, { force: true });

  try {
    let ok = false;

    if (process.platform === 'win32') {
      const tarRes = spawnSync('tar', ['-a', '-c', '-f', tmpZip, '-C', srcDir, '.'], {
        stdio: 'pipe',
        windowsHide: true,
      });
      if (tarRes.status === 0 && exists(tmpZip)) ok = true;
    } else {
      const zipRes = spawnSync('zip', ['-rq', tmpZip, '.'], {
        cwd: srcDir,
        stdio: 'pipe',
      });
      if (zipRes.status === 0 && exists(tmpZip)) ok = true;
    }

    if (!ok) {
      const pyBin = process.platform === 'win32' ? 'python' : 'python3';
      const pyCode = [
        'import os, sys, zipfile',
        'src, out = sys.argv[1], sys.argv[2]',
        'with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as zf:',
        '    for root, _, files in os.walk(src):',
        '        for name in sorted(files):',
        '            full = os.path.join(root, name)',
        '            rel = os.path.relpath(full, src).replace(os.sep, "/")',
        '            zf.write(full, rel)',
      ].join('\n');
      const pyRes = spawnSync(pyBin, ['-c', pyCode, srcDir, tmpZip], {
        stdio: 'inherit',
        windowsHide: true,
      });
      if (pyRes.status === 0 && exists(tmpZip)) ok = true;
    }

    if (!ok) {
      throw new Error(`Failed to create ZIP archive ${destZip} (neither tar/zip nor python zipfile succeeded).`);
    }

    await fs.rm(destZip, { force: true });
    await fs.rename(tmpZip, destZip);
  } finally {
    await fs.rm(tmpZip, { force: true }).catch(() => {});
  }
}

async function createTarGzArchive(srcDir, destTarGz) {
  await fs.mkdir(path.dirname(destTarGz), { recursive: true });
  const tmpTar = path.join(path.dirname(destTarGz), `.${path.basename(destTarGz)}.tmp-${Date.now()}`);
  await fs.rm(tmpTar, { force: true });
  try {
    const res = spawnSync('tar', ['-czf', tmpTar, '-C', srcDir, '.'], {
      stdio: 'inherit',
      windowsHide: true,
    });
    if (res.status !== 0 || !exists(tmpTar)) {
      throw new Error(`Failed to create tar.gz archive ${destTarGz}.`);
    }
    await fs.rm(destTarGz, { force: true });
    await fs.rename(tmpTar, destTarGz);
  } finally {
    await fs.rm(tmpTar, { force: true }).catch(() => {});
  }
}

async function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fsSync.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function isReleaseArchive(name) {
  const lower = name.toLowerCase();
  return (
    lower.endsWith('.zip') ||
    lower.endsWith('.tar.gz') ||
    lower.endsWith('.appimage') ||
    lower.endsWith('.dmg')
  );
}

async function writeSha256Sums(releaseDir) {
  if (!exists(releaseDir)) return [];
  const entries = await fs.readdir(releaseDir, { withFileTypes: true });
  const archives = entries
    .filter((e) => e.isFile() && isReleaseArchive(e.name))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));

  const lines = [];
  for (const name of archives) {
    const digest = await sha256File(path.join(releaseDir, name));
    lines.push(`${digest}  ${name}`);
  }

  const outPath = path.join(releaseDir, 'SHA256SUMS.txt');
  const tmpPath = path.join(releaseDir, `.SHA256SUMS.txt.tmp-${Date.now()}`);
  await fs.writeFile(tmpPath, lines.length > 0 ? `${lines.join('\n')}\n` : '', 'utf8');
  await fs.rename(tmpPath, outPath);
  return lines;
}

function printBreakdown(rid, rows) {
  const nameW = 28;
  const sizeW = 14;
  const zipW = 14;
  const filesW = 8;
  const sep = '-'.repeat(nameW + sizeW + zipW + filesW + 9);
  console.log(`\nDesktop ${rid} Package Size Breakdown:`);
  console.log(sep);
  console.log(
    `${'Component'.padEnd(nameW)} | ${'Uncompressed'.padStart(sizeW)} | ${'Archive Est.'.padStart(zipW)} | ${'Files'.padStart(filesW)}`,
  );
  console.log(sep);

  let totalBytes = 0;
  let totalZip = 0;
  let totalFiles = 0;
  for (const r of rows) {
    totalBytes += r.bytes;
    totalZip += r.zipEst;
    totalFiles += r.files;
    console.log(
      `${r.name.padEnd(nameW)} | ${formatMB(r.bytes).padStart(sizeW)} | ${formatMB(r.zipEst).padStart(zipW)} | ${String(r.files).padStart(filesW)}`,
    );
  }
  console.log(sep);
  console.log(
    `${'TOTAL'.padEnd(nameW)} | ${formatMB(totalBytes).padStart(sizeW)} | ${formatMB(totalZip).padStart(zipW)} | ${String(totalFiles).padStart(filesW)}`,
  );
  console.log(sep);
  return { totalBytes, totalZip, totalFiles };
}

async function copyKoffiForAbi(koffiSrc, koffiDst, koffiAbi) {
  await fs.mkdir(koffiDst, { recursive: true });
  for (const f of ['index.js', 'indirect.js', 'package.json', 'LICENSE.txt']) {
    const src = path.join(koffiSrc, f);
    if (exists(src)) await fs.copyFile(src, path.join(koffiDst, f));
  }
  const prebuild = path.join(koffiSrc, 'build', 'koffi', koffiAbi);
  if (exists(prebuild)) {
    await copyDir(prebuild, path.join(koffiDst, 'build', 'koffi', koffiAbi));
  } else {
    throw new Error(`Missing koffi ${koffiAbi} prebuild at ${prebuild}`);
  }
}

async function copyMujocoFiles(mujocoSrc, mujocoDst, engineDst, spec, engineBundled) {
  if (!mujocoSrc) return;
  await fs.mkdir(mujocoDst, { recursive: true });
  const entries = await fs.readdir(mujocoSrc, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const isLib = entry.name === spec.mujocoLib || entry.name.startsWith(`${spec.mujocoLib}.`);
    const isMeta = entry.name === 'LICENSE' || entry.name === 'VERSION';
    if (!isLib && !isMeta) continue;
    const src = path.join(mujocoSrc, entry.name);
    await fs.copyFile(src, path.join(mujocoDst, entry.name));
    if (engineBundled && isLib) {
      await fs.copyFile(src, path.join(engineDst, entry.name));
    }
  }
}

async function writeComplianceNotices(stageDir, sources, appVersion) {
  const licensesDst = path.join(stageDir, 'licenses');
  await fs.mkdir(licensesDst, { recursive: true });
  if (sources.licenseFile) {
    await fs.copyFile(sources.licenseFile, path.join(licensesDst, 'LICENSE'));
  }
  if (sources.thirdPartyFile) {
    await fs.copyFile(sources.thirdPartyFile, path.join(licensesDst, 'THIRD-PARTY-LICENSES.md'));
  }
  if (sources.koffiDir && exists(path.join(sources.koffiDir, 'LICENSE.txt'))) {
    await fs.copyFile(path.join(sources.koffiDir, 'LICENSE.txt'), path.join(licensesDst, 'koffi-LICENSE.txt'));
  }
  if (sources.mujocoDir && exists(path.join(sources.mujocoDir, 'LICENSE'))) {
    await fs.copyFile(path.join(sources.mujocoDir, 'LICENSE'), path.join(licensesDst, 'mujoco-LICENSE.txt'));
  }
  await fs.writeFile(
    path.join(licensesDst, 'NOTICE.txt'),
    [
      `SimMaster 2027 Desktop (v${appVersion})`,
      'Includes Electron, Chromium, koffi (MIT), MuJoCo (Apache-2.0), Renode (BSD-3-Clause), and DirectX Shader Compiler.',
      'See accompanying LICENSE and THIRD-PARTY-LICENSES.md files for complete notices.',
    ].join('\n') + '\n',
    'utf8',
  );
  return licensesDst;
}

async function packageWebArchive(sources, releaseDir, releaseVer) {
  if (!sources.webSource) {
    throw new Error('Web build not found (expected web/dist/ or tmp/preview/web/). Run web build first.');
  }
  const zipName = `SimMaster-${releaseVer}-web.zip`;
  const destZip = path.join(releaseDir, zipName);
  const stageDir = path.join(REPO_ROOT, 'tmp', `.web-release-staging-${Date.now()}`);
  try {
    await fs.mkdir(stageDir, { recursive: true });
    await copyDir(sources.webSource, stageDir);
    if (sources.sharedAssets) {
      await copyDir(sources.sharedAssets, path.join(stageDir, 'assets'));
    }
    await verifyNoRepoScriptsBundled(stageDir, { checkResourcesApp: false });
    await createZipArchive(stageDir, destZip);
    const stat = await fs.stat(destZip);
    console.log(`[package-desktop] Created web archive -> ${destZip} (${formatMB(stat.size)})`);
    return destZip;
  } finally {
    await fs.rm(stageDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function tryRunElectronBuilder(ebBin, opts, sources, appVersion, releaseVer) {
  const { rid, spec, releaseDir, skipZip } = opts;
  const ebWorkDir = path.join(REPO_ROOT, 'tmp', `electron-builder-${rid}-${Date.now()}`);
  const ebOutDir = path.join(ebWorkDir, 'out');
  const resolvedConfigPath = path.join(ebWorkDir, 'electron-builder.resolved.json');
  await fs.mkdir(ebOutDir, { recursive: true });

  const extraResources = [
    { from: sources.webSource, to: 'app/web', filter: ['**/*'] },
  ];
  if (sources.sharedAssets) {
    extraResources.push({ from: sources.sharedAssets, to: 'app/web/assets', filter: ['**/*'] });
  }
  if (sources.engineSource) {
    extraResources.push({ from: sources.engineSource, to: 'runtime/engine', filter: ['**/*'] });
  }
  if (sources.simRenderDir) {
    extraResources.push({ from: sources.simRenderDir, to: 'runtime/render', filter: ['**/*'] });
  }
  if (sources.renodeDir) {
    extraResources.push({ from: sources.renodeDir, to: 'runtime/renode', filter: ['**/*'] });
  }
  if (sources.mujocoDir) {
    extraResources.push({
      from: sources.mujocoDir,
      to: 'runtime/mujoco',
      filter: [spec.mujocoLib, `${spec.mujocoLib}.*`, 'LICENSE', 'VERSION'],
    });
  }

  const resolvedConfig = {
    extends: path.join(DESKTOP_ROOT, 'electron-builder.yml'),
    directories: { app: '.', output: ebOutDir },
    extraResources,
    win: {
      extraResources: [],
      files: [`node_modules/koffi/build/koffi/${spec.koffiAbi}/**/*`],
      target: skipZip ? [{ target: 'dir', arch: ['x64'] }] : [{ target: 'dir', arch: ['x64'] }, { target: 'zip', arch: ['x64'] }],
      artifactName: `SimMaster-${releaseVer}-win-\${arch}.\${ext}`,
    },
    linux: {
      extraResources: [],
      files: [`node_modules/koffi/build/koffi/${spec.koffiAbi}/**/*`],
      target: skipZip ? [{ target: 'dir', arch: ['x64'] }] : [{ target: 'dir', arch: ['x64'] }, { target: 'tar.gz', arch: ['x64'] }, { target: 'AppImage', arch: ['x64'] }],
      artifactName: `SimMaster-${releaseVer}-linux-\${arch}.\${ext}`,
    },
    mac: {
      extraResources: [],
      files: [`node_modules/koffi/build/koffi/${spec.koffiAbi}/**/*`],
      target: skipZip ? [{ target: 'dir', arch: ['arm64'] }] : [{ target: 'dmg', arch: ['arm64'] }],
      artifactName: `SimMaster-${releaseVer}-macos-\${arch}.\${ext}`,
    },
  };

  try {
    await fs.writeFile(resolvedConfigPath, JSON.stringify(resolvedConfig, null, 2), 'utf8');
    const ebArgs = ['--config', resolvedConfigPath, spec.ebPlatformFlag, spec.ebArchFlag];
    console.log(`[package-desktop] Running electron-builder: ${ebBin} ${ebArgs.join(' ')}`);
    const res = spawnSync(ebBin, ebArgs, {
      cwd: DESKTOP_ROOT,
      stdio: 'inherit',
      shell: process.platform === 'win32',
    });
    if (res.status !== 0) {
      throw new Error(`electron-builder exited with code ${res.status}`);
    }

    const unpackedSrc = path.join(ebOutDir, spec.ebUnpackedDir);
    const unpackedDst = path.join(releaseDir, rid);
    if (exists(unpackedSrc)) {
      const engineDst = path.join(unpackedSrc, 'resources', 'runtime', 'engine');
      await copyMujocoFiles(
        sources.mujocoDir,
        path.join(unpackedSrc, 'resources', 'runtime', 'mujoco'),
        engineDst,
        spec,
        Boolean(sources.engineSource),
      );
      await writeComplianceNotices(unpackedSrc, sources, appVersion);
      await verifyNoRepoScriptsBundled(unpackedSrc);
      await atomicSwapDir(unpackedSrc, unpackedDst);
      console.log(`[package-desktop] Published unpacked desktop app -> ${unpackedDst}`);
    }

    if (!skipZip) {
      await fs.mkdir(releaseDir, { recursive: true });
      const outEntries = await fs.readdir(ebOutDir, { withFileTypes: true });
      for (const entry of outEntries) {
        if (entry.isFile() && isReleaseArchive(entry.name)) {
          const dst = path.join(releaseDir, entry.name);
          await fs.copyFile(path.join(ebOutDir, entry.name), dst);
          const st = await fs.stat(dst);
          console.log(`[package-desktop] Published archive -> ${dst} (${formatMB(st.size)})`);
        }
      }
    }
  } finally {
    await fs.rm(ebWorkDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function runDeterministicAssembler(opts, sources, appVersion, releaseVer) {
  const { rid, spec, releaseDir, skipZip } = opts;
  const targetDir = path.join(releaseDir, rid);
  const stageDir = path.join(releaseDir, `.desktop-staging-${rid}-${Date.now()}`);

  if (!exists(sources.electronDist)) {
    throw new Error(`Electron runtime not found at ${sources.electronDist}. Run pnpm install first.`);
  }
  if (!sources.webSource) {
    throw new Error('Web build not found (expected web/dist/ or tmp/preview/web/). Run web build first.');
  }

  try {
    await fs.rm(stageDir, { recursive: true, force: true });
    await fs.mkdir(stageDir, { recursive: true });

    // 1. Electron runtime (rename executable to SimMaster / SimMaster.exe)
    await copyDir(sources.electronDist, stageDir, (_src, entry) => entry.name !== 'default_app.asar');
    const srcBin = path.join(stageDir, spec.electronBin);
    const dstBin = path.join(stageDir, spec.exeName);
    if (exists(srcBin) && srcBin !== dstBin) {
      await fs.rename(srcBin, dstBin);
    }

    // 2. Desktop shell app code + minimal package.json + koffi prebuild
    const appDir = path.join(stageDir, 'resources', 'app');
    await fs.mkdir(appDir, { recursive: true });
    await copyDir(sources.desktopSrc, path.join(appDir, 'src'), (_src, entry) => !entry.name.endsWith('.d.ts'));
    await fs.writeFile(
      path.join(appDir, 'package.json'),
      JSON.stringify(
        {
          name: 'simmaster-desktop',
          productName: 'SimMaster',
          version: appVersion,
          private: true,
          main: 'src/main.cjs',
          dependencies: { koffi: '^2.10.0' },
        },
        null,
        2,
      ),
      'utf8',
    );
    await copyKoffiForAbi(sources.koffiDir, path.join(appDir, 'node_modules', 'koffi'), spec.koffiAbi);

    // 3. Web frontend bundle + shared compressed assets
    const webDst = path.join(appDir, 'web');
    await copyDir(sources.webSource, webDst);
    if (sources.sharedAssets) {
      await copyDir(sources.sharedAssets, path.join(webDst, 'assets'));
    }

    // 4. Runtime components (engine, render, renode, mujoco)
    const runtimeRoot = path.join(stageDir, 'resources', 'runtime');
    const engineDst = path.join(runtimeRoot, 'engine');
    const simRenderDst = path.join(runtimeRoot, 'render');
    const renodeDst = path.join(runtimeRoot, 'renode');
    const mujocoDst = path.join(runtimeRoot, 'mujoco');

    let engineBundled = false;
    if (sources.engineSource) {
      await copyDir(sources.engineSource, engineDst);
      engineBundled = true;
    }
    if (sources.simRenderDir) {
      await copyDir(sources.simRenderDir, simRenderDst);
    }
    if (sources.renodeDir) {
      await copyDir(sources.renodeDir, renodeDst);
    }
    await copyMujocoFiles(sources.mujocoDir, mujocoDst, engineDst, spec, engineBundled);

    // 5. Compliance notices & Windows quick launcher
    const licensesDst = await writeComplianceNotices(stageDir, sources, appVersion);
    let launcherBytes = 0;
    let launcherCount = 0;
    if (spec.platformDir === 'windows') {
      const launcherPath = path.join(stageDir, 'Launch-SimMaster.cmd');
      await fs.writeFile(launcherPath, '@echo off\r\nstart "" "%~dp0SimMaster.exe" %*\r\n', 'utf8');
      launcherBytes = (await fs.stat(launcherPath)).size;
      launcherCount = 1;
    }

    // 6. Measure exact component sizes
    const stageTotal = await measureDir(stageDir);
    const appTotal = await measureDir(appDir);
    const webSourceTotal = await measureDir(sources.webSource);
    const sharedAssetsTotal = sources.sharedAssets ? await measureDir(sources.sharedAssets) : { bytes: 0, files: 0 };
    const desktopCodeTotal = {
      bytes: Math.max(0, appTotal.bytes - webSourceTotal.bytes - sharedAssetsTotal.bytes),
      files: Math.max(0, appTotal.files - webSourceTotal.files - sharedAssetsTotal.files),
    };
    const engineTotal = await measureDir(engineDst);
    const renderTotal = await measureDir(simRenderDst);
    const renodeTotal = await measureDir(renodeDst);
    const mujocoTotal = await measureDir(mujocoDst);
    const licensesDirTotal = await measureDir(licensesDst);
    const licensesTotal = {
      bytes: licensesDirTotal.bytes + launcherBytes,
      files: licensesDirTotal.files + launcherCount,
    };

    const electronRuntimeOnly = {
      bytes: Math.max(
        0,
        stageTotal.bytes -
          appTotal.bytes -
          engineTotal.bytes -
          renderTotal.bytes -
          renodeTotal.bytes -
          mujocoTotal.bytes -
          licensesTotal.bytes,
      ),
      files: Math.max(
        0,
        stageTotal.files -
          appTotal.files -
          engineTotal.files -
          renderTotal.files -
          renodeTotal.files -
          mujocoTotal.files -
          licensesTotal.files,
      ),
    };

    const rows = [
      { name: 'Electron Runtime', bytes: electronRuntimeOnly.bytes, zipEst: Math.round(electronRuntimeOnly.bytes * 0.42), files: electronRuntimeOnly.files },
      { name: 'Desktop App + koffi', bytes: desktopCodeTotal.bytes, zipEst: Math.round(desktopCodeTotal.bytes * 0.42), files: desktopCodeTotal.files },
      { name: 'Web Bundle', bytes: webSourceTotal.bytes, zipEst: Math.round(webSourceTotal.bytes * 0.35), files: webSourceTotal.files },
      { name: 'Shared Assets', bytes: sharedAssetsTotal.bytes, zipEst: Math.round(sharedAssetsTotal.bytes * 0.90), files: sharedAssetsTotal.files },
      { name: 'SimMaster.Engine', bytes: engineTotal.bytes, zipEst: Math.round(engineTotal.bytes * 0.44), files: engineTotal.files },
      { name: 'SimRender', bytes: renderTotal.bytes, zipEst: Math.round(renderTotal.bytes * 0.43), files: renderTotal.files },
      { name: 'Portable Renode', bytes: renodeTotal.bytes, zipEst: Math.round(renodeTotal.bytes * 0.38), files: renodeTotal.files },
      { name: 'Portable MuJoCo', bytes: mujocoTotal.bytes, zipEst: Math.round(mujocoTotal.bytes * 0.42), files: mujocoTotal.files },
      { name: 'Licenses & Launcher', bytes: licensesTotal.bytes, zipEst: Math.round(licensesTotal.bytes * 0.30), files: licensesTotal.files },
    ];

    // 7. Strict build-script exclusion check
    await verifyNoRepoScriptsBundled(stageDir);

    const totals = printBreakdown(rid, rows);

    await fs.writeFile(
      path.join(stageDir, 'package-manifest.json'),
      JSON.stringify(
        {
          version: appVersion,
          releaseVersion: releaseVer,
          rid,
          packagedAtIso: new Date().toISOString(),
          webSource: path.relative(REPO_ROOT, sources.webSource).replace(/\\/g, '/'),
          engineBundled,
          simRenderBundled: renderTotal.files > 0,
          renodeBundled: renodeTotal.files > 0,
          mujocoBundled: mujocoTotal.files > 0,
          repoScriptsExcluded: true,
          totalUncompressedBytes: totals.totalBytes,
          estimatedArchiveBytes: totals.totalZip,
          components: rows,
        },
        null,
        2,
      ),
      'utf8',
    );

    // 8. Publish into an immutable versioned directory under release/builds/ so running
    // instances on Windows never lock or block subsequent desktop builds.
    const buildsRoot = path.join(releaseDir, 'builds');
    await fs.mkdir(buildsRoot, { recursive: true });
    let versionedDirName = `SimMaster-${releaseVer}-${rid}`;
    let versionedTargetDir = path.join(buildsRoot, versionedDirName);
    try {
      await atomicSwapDir(stageDir, versionedTargetDir);
    } catch {
      const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(8, 14);
      versionedDirName = `SimMaster-${releaseVer}-${rid}-${stamp}`;
      versionedTargetDir = path.join(buildsRoot, versionedDirName);
      await atomicSwapDir(stageDir, versionedTargetDir);
    }

    const latestPointerRel = path.posix.join('builds', versionedDirName, spec.exeName);
    const latestPointerFile = path.join(releaseDir, `LATEST-${rid.toUpperCase()}.txt`);
    await fs.writeFile(latestPointerFile, `${latestPointerRel}\n`, 'utf8');

    console.log(`[package-desktop] Verified zero repo scripts bundled.`);
    console.log(`[package-desktop] Published versioned desktop app -> ${versionedTargetDir}`);
    console.log(`[package-desktop] Updated latest pointer -> ${latestPointerFile} (${latestPointerRel})`);

    // Best-effort refresh of convenience alias release/<rid>/ (never fails if user is running it!)
    try {
      await fs.rm(targetDir, { recursive: true, force: true });
      await copyDir(versionedTargetDir, targetDir);
      console.log(`[package-desktop] Synced latest alias -> ${targetDir}`);
    } catch {
      console.log(`[package-desktop] Notice: ${targetDir} is currently in use; skipped alias overwrite (new build ready at ${versionedTargetDir}).`);
    }

    // 9. Create distributable archive from immutable versioned folder unless --skip-zip
    if (!skipZip) {
      const archiveName = `SimMaster-${releaseVer}-${rid}.${spec.archiveExt === 'dmg' ? 'tar.gz' : spec.archiveExt}`;
      const archivePath = path.join(releaseDir, archiveName);
      if (archiveName.endsWith('.zip')) {
        await createZipArchive(versionedTargetDir, archivePath);
      } else {
        await createTarGzArchive(versionedTargetDir, archivePath);
      }
      const st = await fs.stat(archivePath);
      console.log(`[package-desktop] Created desktop archive -> ${archivePath} (${formatMB(st.size)})`);
    }
  } finally {
    if (exists(stageDir)) {
      await fs.rm(stageDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.showHelp) {
    console.log(
      [
        'Usage: node scripts/package-desktop.mjs [options]',
        '',
        'Options:',
        `  --rid, -r <rid>        Target RID: win-x64, linux-x64, osx-arm64 (default: ${detectHostRid()})`,
        `  --output, -o <dir>     Release output directory (default: ${path.join(REPO_ROOT, 'release')})`,
        '  --skip-zip             Build unpacked desktop directory only; skip creating archives',
        '  --web-only             Package only release/SimMaster-<ver>-web.zip and SHA256SUMS.txt',
        '  --skip-web             Skip creating release/SimMaster-<ver>-web.zip',
        '  --no-electron-builder  Force deterministic staging assembler even if electron-builder is installed',
        '  --dry-run              Inspect resolved sources, output names, and size estimates without writing',
        '  --help, -h             Show this help message',
      ].join('\n'),
    );
    return;
  }

  const pkgJson = JSON.parse(await fs.readFile(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const appVersion = pkgJson.version || '0.13.0';
  const releaseVer = resolveReleaseVersion(appVersion);
  const sources = resolveSources(opts.rid, opts.spec);
  const ebBin = opts.noElectronBuilder ? null : resolveElectronBuilderBin();

  const webZipName = `SimMaster-${releaseVer}-web.zip`;
  const desktopArchiveExt = opts.spec.archiveExt === 'dmg' && !ebBin ? 'tar.gz' : opts.spec.archiveExt;
  const desktopArchiveName = `SimMaster-${releaseVer}-${opts.rid}.${desktopArchiveExt}`;

  console.log(`[package-desktop] Version:   ${appVersion} (release: ${releaseVer})`);
  console.log(`[package-desktop] RID:       ${opts.rid}`);
  console.log(`[package-desktop] Packager:  ${ebBin ? `electron-builder (${ebBin})` : 'deterministic staging assembler'}`);
  console.log(`[package-desktop] Release:   ${opts.releaseDir}`);
  console.log(`[package-desktop] Web src:   ${sources.webSource || '(missing)'}`);
  console.log(`[package-desktop] Engine:    ${sources.engineSource || '(not built; skipped)'}`);
  console.log(`[package-desktop] SimRender: ${sources.simRenderDir || '(not built; skipped)'}`);
  console.log(`[package-desktop] Renode:    ${sources.renodeDir || '(not found; skipped)'}`);
  console.log(`[package-desktop] MuJoCo:    ${sources.mujocoDir || '(not found; skipped)'}`);

  if (opts.dryRun) {
    console.log(`[package-desktop] Planned outputs:`);
    if (!opts.skipWeb && (!opts.skipZip || opts.webOnly)) {
      console.log(`  - ${path.join(opts.releaseDir, webZipName)}`);
    }
    if (!opts.webOnly) {
      console.log(`  - ${path.join(opts.releaseDir, opts.rid, opts.spec.exeName)}`);
      if (!opts.skipZip) {
        console.log(`  - ${path.join(opts.releaseDir, desktopArchiveName)}`);
      }
    }
    console.log(`  - ${path.join(opts.releaseDir, 'SHA256SUMS.txt')}`);

    const eSize = await measureDir(sources.electronDist);
    const sSize = await measureDir(sources.desktopSrc);
    const kSize = await measureDir(path.join(sources.koffiDir, 'build', 'koffi', opts.spec.koffiAbi));
    const wSize = sources.webSource ? await measureDir(sources.webSource) : { bytes: 0, files: 0 };
    const aSize = sources.sharedAssets ? await measureDir(sources.sharedAssets) : { bytes: 0, files: 0 };
    const engSize = sources.engineSource ? await measureDir(sources.engineSource) : { bytes: 0, files: 0 };
    const rSize = sources.simRenderDir ? await measureDir(sources.simRenderDir) : { bytes: 0, files: 0 };
    const renodeSize = sources.renodeDir ? await measureDir(sources.renodeDir) : { bytes: 0, files: 0 };
    const mjLib = sources.mujocoDir ? path.join(sources.mujocoDir, opts.spec.mujocoLib) : null;
    const mjSize = mjLib && exists(mjLib)
      ? { bytes: (await fs.stat(mjLib)).size, files: 1 }
      : { bytes: 0, files: 0 };

    printBreakdown(opts.rid, [
      { name: 'Electron Runtime', bytes: eSize.bytes, zipEst: Math.round(eSize.bytes * 0.42), files: eSize.files },
      { name: 'Desktop App + koffi', bytes: sSize.bytes + kSize.bytes, zipEst: Math.round((sSize.bytes + kSize.bytes) * 0.42), files: sSize.files + kSize.files },
      { name: 'Web Bundle', bytes: wSize.bytes, zipEst: Math.round(wSize.bytes * 0.35), files: wSize.files },
      { name: 'Shared Assets', bytes: aSize.bytes, zipEst: Math.round(aSize.bytes * 0.90), files: aSize.files },
      { name: 'SimMaster.Engine', bytes: engSize.bytes, zipEst: Math.round(engSize.bytes * 0.44), files: engSize.files },
      { name: 'SimRender', bytes: rSize.bytes, zipEst: Math.round(rSize.bytes * 0.43), files: rSize.files },
      { name: 'Portable Renode', bytes: renodeSize.bytes, zipEst: Math.round(renodeSize.bytes * 0.38), files: renodeSize.files },
      { name: 'Portable MuJoCo', bytes: mjSize.bytes, zipEst: Math.round(mjSize.bytes * 0.42), files: mjSize.files },
    ]);
    console.log('[package-desktop] Dry run complete.');
    return;
  }

  await fs.mkdir(opts.releaseDir, { recursive: true });

  if (!opts.skipWeb && (!opts.skipZip || opts.webOnly)) {
    await packageWebArchive(sources, opts.releaseDir, releaseVer);
  }

  if (!opts.webOnly) {
    if (ebBin) {
      await tryRunElectronBuilder(ebBin, opts, sources, appVersion, releaseVer);
    } else {
      await runDeterministicAssembler(opts, sources, appVersion, releaseVer);
    }
  }

  const checksumLines = await writeSha256Sums(opts.releaseDir);
  console.log(`[package-desktop] Updated ${path.join(opts.releaseDir, 'SHA256SUMS.txt')} (${checksumLines.length} archive(s)).`);
}

main().catch((err) => {
  console.error('[package-desktop] Failed:', err.message || err);
  process.exit(1);
});
