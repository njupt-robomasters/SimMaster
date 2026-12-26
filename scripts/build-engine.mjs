#!/usr/bin/env node
/**
 * Build, test, and RID-isolated publish script for the headless .NET 8 SimMaster.Engine backend.
 * Intermediate outputs and published binaries are isolated under `build/backend/<rid>/`
 * (publish output: `build/backend/<rid>/publish/`), and optional native SimRender builds live
 * under `build/render/<rid>/`, so Windows, WSL2/Linux, and macOS builds never collide.
 *
 * Defaults to `--self-contained` so `SimMaster.Engine` runs standalone without system .NET 8,
 * and stages `runtime/renode/` (trimmed portable Renode + `SimMaster.RenodePlugins.dll` + `.repl`s)
 * and `runtime/sensors/usbip_attach.py` alongside the published engine.
 *
 * Usage:
 *   node scripts/build-engine.mjs [--rid win-x64|linux-x64|osx-arm64] [--configuration Release|Debug]
 *                                 [--test] [--publish [<dir>]] [--no-publish]
 *                                 [--self-contained | --framework-dependent]
 *                                 [--ensure-renode] [--no-download-renode]
 *                                 [--ensure-mujoco] [--no-download-mujoco]
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const REF_SIMMASTER_ROOT = path.resolve(REPO_ROOT, '..', 'SimMaster');
const BACKEND_DIR = path.join(REPO_ROOT, 'backend');
const BUILD_ROOT = path.join(REPO_ROOT, 'build');
const BACKEND_BUILD_ROOT = path.join(BUILD_ROOT, 'backend');
const RENDER_BUILD_ROOT = path.join(BUILD_ROOT, 'render');
const LEGACY_BACKEND_ARTIFACTS_ROOT = path.join(BACKEND_DIR, '.artifacts');
const SLN_PATH = path.join(BACKEND_DIR, 'SimMaster.Engine.sln');
const ENGINE_CSPROJ = path.join(BACKEND_DIR, 'SimMaster.Engine', 'SimMaster.Engine.csproj');
const OPENOCD_CSPROJ = path.join(BACKEND_DIR, 'SimMaster.OpenOcd', 'SimMaster.OpenOcd.csproj');
const TESTS_CSPROJ = path.join(BACKEND_DIR, 'SimMaster.Engine.Tests', 'SimMaster.Engine.Tests.csproj');
const RENODE_PLUGINS_DIR = path.join(BACKEND_DIR, 'SimMaster.RenodePlugins');
const RENODE_PLUGINS_CSPROJ = path.join(RENODE_PLUGINS_DIR, 'SimMaster.RenodePlugins.csproj');
const SIMRENDER_SRC_DIR = path.join(BACKEND_DIR, 'SimRender');
const USBIP_ATTACH_SRC = path.join(BACKEND_DIR, 'SimMaster.Sensors', 'runtime', 'usbip_attach.py');

const RENODE_EXCLUDED_TOP_DIRS = new Set(['platforms', 'tests', 'tools', 'plugins', 'scripts']);
const RENODE_EXCLUDED_TOP_FILES = new Set([
  'renode-test',
  'renode-test.bat',
  'createdump',
  'createdump.exe',
  'index.html',
]);
const RENODE_EXCLUDED_EXTS = new Set(['.pdb', '.pyc']);

export const RENODE_VERSION = '1.17.1';
export const RENODE_DOWNLOADS = {
  windows: {
    url: `https://github.com/renode/renode/releases/download/v${RENODE_VERSION}/renode-${RENODE_VERSION}.windows-portable.zip`,
    fileName: `renode-${RENODE_VERSION}.windows-portable.zip`,
    archiveType: 'zip',
    sha256: '226e7f984e9532847733ef3befe11063a225991e6ad7e7c1423d1f59edf2e744',
  },
  linux: {
    url: `https://github.com/renode/renode/releases/download/v${RENODE_VERSION}/renode-${RENODE_VERSION}.linux-portable.tar.gz`,
    fileName: `renode-${RENODE_VERSION}.linux-portable.tar.gz`,
    archiveType: 'tar.gz',
    sha256: 'ac94177678f0ad8f76f0a95bb1b8ad666b448d9a71545b1a06c80b3a847f8d9c',
  },
};

export const MUJOCO_VERSION = '3.17.0';
export const MUJOCO_DOWNLOADS = {
  'win-x64': {
    url: `https://github.com/google-deepmind/mujoco/releases/download/${MUJOCO_VERSION}/mujoco-${MUJOCO_VERSION}-windows-x86_64.zip`,
    fileName: `mujoco-${MUJOCO_VERSION}-windows-x86_64.zip`,
    archiveType: 'zip',
    sha256: '84d92054e767d0b24b7a8a5c7f3e34e883eb8e4bf7e8eefd7604dd09d999a517',
  },
  'linux-x64': {
    url: `https://github.com/google-deepmind/mujoco/releases/download/${MUJOCO_VERSION}/mujoco-${MUJOCO_VERSION}-linux-x86_64.tar.gz`,
    fileName: `mujoco-${MUJOCO_VERSION}-linux-x86_64.tar.gz`,
    archiveType: 'tar.gz',
    sha256: 'b3246fc698ca27e05ce36047fe2b6866fe23c9e95a26b3a84dd48f011b85e3e4',
  },
  'linux-arm64': {
    url: `https://github.com/google-deepmind/mujoco/releases/download/${MUJOCO_VERSION}/mujoco-${MUJOCO_VERSION}-linux-aarch64.tar.gz`,
    fileName: `mujoco-${MUJOCO_VERSION}-linux-aarch64.tar.gz`,
    archiveType: 'tar.gz',
    sha256: '55467a37b74e7d943899768aee820e6754a66811ae5ffa17d2768f0c40fc983a',
  },
};

const RID_PLATFORMS = {
  'win-x64': { platformDir: 'windows', hostfxrLib: 'hostfxr.dll', mujocoLib: 'mujoco.dll', renodeBin: 'renode.exe', engineBin: 'SimMaster.Engine.exe', openOcdBin: 'SimMaster.OpenOcd.exe', simRenderBin: 'SimRender.exe', isPosix: false },
  'win-arm64': { platformDir: 'windows', hostfxrLib: 'hostfxr.dll', mujocoLib: 'mujoco.dll', renodeBin: 'renode.exe', engineBin: 'SimMaster.Engine.exe', openOcdBin: 'SimMaster.OpenOcd.exe', simRenderBin: 'SimRender.exe', isPosix: false },
  'linux-x64': { platformDir: 'linux', hostfxrLib: 'libhostfxr.so', mujocoLib: 'libmujoco.so', renodeBin: 'renode', engineBin: 'SimMaster.Engine', openOcdBin: 'SimMaster.OpenOcd', simRenderBin: 'SimRender', isPosix: true },
  'linux-arm64': { platformDir: 'linux', hostfxrLib: 'libhostfxr.so', mujocoLib: 'libmujoco.so', renodeBin: 'renode', engineBin: 'SimMaster.Engine', openOcdBin: 'SimMaster.OpenOcd', simRenderBin: 'SimRender', isPosix: true },
  'osx-arm64': { platformDir: 'macos', hostfxrLib: 'libhostfxr.dylib', mujocoLib: 'libmujoco.dylib', renodeBin: 'renode', engineBin: 'SimMaster.Engine', openOcdBin: 'SimMaster.OpenOcd', simRenderBin: 'SimRender', isPosix: true },
  'osx-x64': { platformDir: 'macos', hostfxrLib: 'libhostfxr.dylib', mujocoLib: 'libmujoco.dylib', renodeBin: 'renode', engineBin: 'SimMaster.Engine', openOcdBin: 'SimMaster.OpenOcd', simRenderBin: 'SimRender', isPosix: true },
};

function detectHostRid() {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  if (process.platform === 'win32') return `win-${arch}`;
  if (process.platform === 'darwin') return `osx-${arch}`;
  return `linux-${arch}`;
}

export function parseArgs(argv) {
  let rid = detectHostRid();
  let configuration = 'Release';
  let runTests = false;
  let shouldPublish = true;
  let publishDir = null;
  let selfContained = true;
  let buildSimRender = false;
  let ensureRenodeOnly = false;
  let noDownloadRenode = false;
  let ensureMujocoOnly = false;
  let noDownloadMujoco = false;
  let showHelp = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      showHelp = true;
    } else if (arg === '--test') {
      runTests = true;
    } else if (arg === '--build-simrender') {
      buildSimRender = true;
    } else if (arg === '--ensure-renode') {
      ensureRenodeOnly = true;
    } else if (arg === '--no-download-renode') {
      noDownloadRenode = true;
    } else if (arg === '--ensure-mujoco') {
      ensureMujocoOnly = true;
    } else if (arg === '--no-download-mujoco') {
      noDownloadMujoco = true;
    } else if (arg === '--no-publish') {
      shouldPublish = false;
    } else if (arg === '--self-contained') {
      selfContained = true;
    } else if (arg === '--framework-dependent' || arg === '--no-self-contained') {
      selfContained = false;
    } else if ((arg === '--rid' || arg === '-r') && i + 1 < argv.length) {
      rid = argv[++i];
    } else if (arg.startsWith('--rid=')) {
      rid = arg.slice('--rid='.length);
    } else if ((arg === '--configuration' || arg === '-c') && i + 1 < argv.length) {
      configuration = argv[++i];
    } else if (arg.startsWith('--configuration=')) {
      configuration = arg.slice('--configuration='.length);
    } else if (arg === '--publish') {
      shouldPublish = true;
      if (i + 1 < argv.length && !argv[i + 1].startsWith('-')) {
        publishDir = path.resolve(argv[++i]);
      }
    } else if (arg.startsWith('--publish=')) {
      shouldPublish = true;
      publishDir = path.resolve(arg.slice('--publish='.length));
    }
  }

  const normalizedRid = rid.trim().toLowerCase();
  if (!RID_PLATFORMS[normalizedRid]) {
    throw new Error(`Unsupported RID "${rid}". Supported RIDs: ${Object.keys(RID_PLATFORMS).join(', ')}`);
  }

  const resolvedPublishDir = shouldPublish
    ? publishDir || path.join(BACKEND_BUILD_ROOT, normalizedRid, 'publish')
    : null;

  return {
    rid: normalizedRid,
    platInfo: RID_PLATFORMS[normalizedRid],
    configuration,
    runTests,
    shouldPublish,
    publishDir: resolvedPublishDir,
    selfContained,
    buildSimRender,
    ensureRenodeOnly,
    noDownloadRenode,
    ensureMujocoOnly,
    noDownloadMujoco,
    showHelp,
  };
}

function resolveDotnetExecutable() {
  if (process.env.DOTNET_EXE && fs.existsSync(process.env.DOTNET_EXE)) {
    return process.env.DOTNET_EXE;
  }

  const isWin = process.platform === 'win32';
  const exeName = isWin ? 'dotnet.exe' : 'dotnet';
  const platDir = isWin ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux';

  const candidates = [
    path.join(REPO_ROOT, 'tools', platDir, 'dotnet', exeName),
    path.join(REF_SIMMASTER_ROOT, 'tools', platDir, 'dotnet', exeName),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return exeName;
}

export function isPortableRenodeInstalled(dir, renodeBin) {
  if (!dir || !fs.existsSync(dir)) return false;
  const required = [
    renodeBin,
    '.renode-root',
    'Infrastructure.dll',
    'Renode.dll',
    'Renode.runtimeconfig.json',
    path.join('scripts', 'monitor.py'),
    'Renode.deps.json',
  ];
  for (const rel of required) {
    const full = path.join(dir, rel);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
      return false;
    }
  }
  try {
    const raw = fs.readFileSync(path.join(dir, 'Renode.deps.json'), 'utf8').replace(/^\uFEFF/, '');
    const deps = JSON.parse(raw);
    return Boolean(deps?.libraries?.[`Renode/${RENODE_VERSION}`]);
  } catch {
    return false;
  }
}

export function resolvePortableRenodeDir(platformDir, renodeBin) {
  const candidates = [
    path.join(REPO_ROOT, 'tools', platformDir, 'renode'),
    path.join(REF_SIMMASTER_ROOT, 'tools', platformDir, 'renode'),
  ];
  for (const dir of candidates) {
    if (isPortableRenodeInstalled(dir, renodeBin)) {
      return dir;
    }
  }
  return null;
}

export async function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

export async function verifyFileSha256(filePath, expectedSha256, label = path.basename(filePath)) {
  const expected = expectedSha256.trim().toLowerCase();
  const actual = (await computeFileSha256(filePath)).toLowerCase();
  if (actual !== expected) {
    throw new Error(`SHA-256 mismatch for ${label}: expected ${expected}, got ${actual}`);
  }
  return actual;
}

async function downloadFileAtomic(url, destPath) {
  const partPath = `${destPath}.part`;
  fs.rmSync(partPath, { force: true });
  fs.mkdirSync(path.dirname(destPath), { recursive: true });

  const curlBin = process.platform === 'win32' ? 'curl.exe' : 'curl';
  const curlRes = spawnSync(
    curlBin,
    ['-fsSL', '--retry', '3', '--retry-delay', '2', url, '-o', partPath],
    { cwd: REPO_ROOT, stdio: 'inherit', windowsHide: true },
  );

  if (!curlRes.error) {
    if (curlRes.status !== 0 || !fs.existsSync(partPath)) {
      fs.rmSync(partPath, { force: true });
      throw new Error(`Failed to download ${url} via ${curlBin} (exit=${curlRes.status}).`);
    }
    fs.renameSync(partPath, destPath);
    return;
  }

  if (curlRes.error.code !== 'ENOENT') {
    fs.rmSync(partPath, { force: true });
    throw new Error(`Failed to invoke ${curlBin} for ${url}: ${curlRes.error.message}`);
  }

  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      fs.rmSync(partPath, { force: true });
      const res = await fetch(url, { redirect: 'follow' });
      if (!res.ok || !res.body) {
        throw new Error(`HTTP ${res.status} ${res.statusText}`);
      }
      await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(partPath));
      fs.renameSync(partPath, destPath);
      return;
    } catch (err) {
      lastErr = err;
      fs.rmSync(partPath, { force: true });
    }
  }
  throw new Error(`Failed to download ${url} after 3 attempts: ${lastErr?.message || lastErr}`);
}

function extractArchive(archivePath, archiveType, extractDir) {
  fs.mkdirSync(extractDir, { recursive: true });
  if (archiveType === 'tar.gz') {
    const res = spawnSync('tar', ['-xzf', archivePath, '-C', extractDir], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      windowsHide: true,
    });
    if (res.error || res.status !== 0) {
      throw new Error(`Failed to extract ${archivePath} with tar (exit=${res.status ?? res.error?.message}).`);
    }
    return;
  }

  if (archiveType === 'zip') {
    const pyCandidates = process.platform === 'win32'
      ? [
          { bin: 'python', args: [] },
          { bin: 'py', args: ['-3'] },
          { bin: 'python3', args: [] },
        ]
      : [
          { bin: 'python3', args: [] },
          { bin: 'python', args: [] },
        ];
    for (const py of pyCandidates) {
      const res = spawnSync(
        py.bin,
        [...py.args, '-c', 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])', archivePath, extractDir],
        { cwd: REPO_ROOT, stdio: 'inherit', windowsHide: true },
      );
      if (!res.error && res.status === 0) {
        return;
      }
    }
    const fallback = process.platform === 'win32'
      ? spawnSync('tar', ['-xf', archivePath, '-C', extractDir], { cwd: REPO_ROOT, stdio: 'inherit', windowsHide: true })
      : spawnSync('unzip', ['-q', archivePath, '-d', extractDir], { cwd: REPO_ROOT, stdio: 'inherit', windowsHide: true });
    if (fallback.error || fallback.status !== 0) {
      throw new Error(`Failed to extract ZIP archive ${archivePath} (exit=${fallback.status ?? fallback.error?.message}).`);
    }
    return;
  }

  throw new Error(`Unsupported Renode archive type: ${archiveType}`);
}

function findRenodeRootInExtracted(rootDir, renodeBin, maxDepth = 3) {
  function walk(dir, depth) {
    if (isPortableRenodeInstalled(dir, renodeBin)) {
      return dir;
    }
    if (depth >= maxDepth) return null;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const found = walk(path.join(dir, entry.name), depth + 1);
      if (found) return found;
    }
    return null;
  }
  return walk(rootDir, 0);
}

export async function ensurePortableRenode(platformDir, renodeBin, { autoDownload = true } = {}) {
  const existing = resolvePortableRenodeDir(platformDir, renodeBin);
  if (existing) {
    return existing;
  }
  if (!autoDownload) {
    return null;
  }

  const downloadSpec = RENODE_DOWNLOADS[platformDir];
  if (!downloadSpec) {
    console.warn(
      `[build-engine] WARNING: Portable Renode ${RENODE_VERSION} auto-download is not available for ${platformDir}; place a portable distribution in ${path.join(REPO_ROOT, 'tools', platformDir, 'renode')}.`,
    );
    return null;
  }

  const platformToolsDir = path.join(REPO_ROOT, 'tools', platformDir);
  const targetDir = path.join(platformToolsDir, 'renode');
  const tmpRoot = path.join(platformToolsDir, `.renode-download-${process.pid}-${Date.now()}`);
  const archivePath = path.join(tmpRoot, downloadSpec.fileName);
  const extractDir = path.join(tmpRoot, 'extracted');

  fs.mkdirSync(tmpRoot, { recursive: true });
  try {
    console.log(
      `[build-engine] Downloading portable Renode ${RENODE_VERSION} (${platformDir}) from ${downloadSpec.url}...`,
    );
    await downloadFileAtomic(downloadSpec.url, archivePath);
    const digest = await verifyFileSha256(archivePath, downloadSpec.sha256, downloadSpec.fileName);
    console.log(`[build-engine] Verified SHA-256 for ${downloadSpec.fileName} (${digest})`);

    extractArchive(archivePath, downloadSpec.archiveType, extractDir);
    const extractedRoot = findRenodeRootInExtracted(extractDir, renodeBin);
    if (!extractedRoot) {
      throw new Error(`Downloaded archive ${downloadSpec.fileName} did not contain a valid portable Renode ${RENODE_VERSION} layout.`);
    }

    const backupDir = path.join(platformToolsDir, `.renode-old-${process.pid}-${Date.now()}`);
    let movedOld = false;
    try {
      if (fs.existsSync(targetDir)) {
        fs.renameSync(targetDir, backupDir);
        movedOld = true;
      }
      fs.renameSync(extractedRoot, targetDir);
      if (movedOld) {
        fs.rmSync(backupDir, { recursive: true, force: true });
      }
    } catch (err) {
      if (movedOld && !fs.existsSync(targetDir) && fs.existsSync(backupDir)) {
        fs.renameSync(backupDir, targetDir);
      }
      throw err;
    }

    if (platformDir !== 'windows' && process.platform !== 'win32') {
      fs.chmodSync(path.join(targetDir, renodeBin), 0o755);
    }
    if (!isPortableRenodeInstalled(targetDir, renodeBin)) {
      throw new Error(`Post-install verification failed for portable Renode ${RENODE_VERSION} at ${targetDir}`);
    }

    console.log(`[build-engine] Installed portable Renode ${RENODE_VERSION} -> ${targetDir}`);
    return targetDir;
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

export function resolveMujocoDownloadSpec(ridOrPlatform) {
  if (MUJOCO_DOWNLOADS[ridOrPlatform]) return MUJOCO_DOWNLOADS[ridOrPlatform];
  if (ridOrPlatform === 'windows') return MUJOCO_DOWNLOADS['win-x64'];
  if (ridOrPlatform === 'linux') return MUJOCO_DOWNLOADS['linux-x64'];
  return null;
}

export function isPortableMujocoInstalled(dir, mujocoLib) {
  if (!dir || !fs.existsSync(dir)) return false;
  const libPath = path.join(dir, mujocoLib);
  if (!fs.existsSync(libPath)) return false;
  try {
    const libStat = fs.statSync(libPath);
    if (!libStat.isFile() || libStat.size <= 0) return false;
    const versionPath = path.join(dir, 'VERSION');
    if (!fs.existsSync(versionPath) || !fs.statSync(versionPath).isFile()) {
      return false;
    }
    return fs.readFileSync(versionPath, 'utf8').trim() === MUJOCO_VERSION;
  } catch {
    return false;
  }
}

export function resolvePortableMujocoDir(
  platformDir,
  mujocoLib,
  { repoRoot = REPO_ROOT, refRoot = REF_SIMMASTER_ROOT } = {},
) {
  const candidates = [
    path.join(repoRoot, 'tools', platformDir, 'mujoco'),
    path.join(refRoot, 'tools', platformDir, 'mujoco'),
  ];
  for (const dir of candidates) {
    if (isPortableMujocoInstalled(dir, mujocoLib)) {
      return dir;
    }
  }
  return null;
}

export function stageExtractedMujoco(extractDir, stageDir, platformDir, mujocoLib) {
  fs.mkdirSync(stageDir, { recursive: true });
  let licenseSrc = null;
  let licenseDepth = Number.POSITIVE_INFINITY;
  const libSources = new Map();

  function walk(dir, depth) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      if (entry.name === 'LICENSE' && depth < licenseDepth) {
        licenseSrc = full;
        licenseDepth = depth;
      } else if (platformDir === 'windows') {
        if (entry.name.toLowerCase() === mujocoLib.toLowerCase() && !libSources.has(mujocoLib)) {
          libSources.set(mujocoLib, full);
        }
      } else if (platformDir === 'linux') {
        if (entry.name === mujocoLib || entry.name.startsWith(`${mujocoLib}.`)) {
          if (!libSources.has(entry.name)) {
            libSources.set(entry.name, full);
          }
        }
      } else if (entry.name === mujocoLib && !libSources.has(mujocoLib)) {
        libSources.set(mujocoLib, full);
      }
    }
  }

  walk(extractDir, 0);

  for (const [name, src] of libSources.entries()) {
    const dst = path.join(stageDir, name);
    fs.copyFileSync(src, dst);
    if (platformDir !== 'windows' && process.platform !== 'win32') {
      fs.chmodSync(dst, 0o755);
    }
  }

  // On Linux tarballs, `libmujoco.so` is typically a symlink to `libmujoco.so.<ver>`.
  // Mirror SimMaster/scripts/toolchain.py by materializing `libmujoco.so` as a real file so
  // both runtime loaders and regular-file packager filters always include it.
  if (platformDir === 'linux' && !fs.existsSync(path.join(stageDir, mujocoLib))) {
    const versionedName = Array.from(libSources.keys())
      .filter((n) => n.startsWith(`${mujocoLib}.`))
      .sort((a, b) => b.length - a.length)[0];
    if (versionedName) {
      const dst = path.join(stageDir, mujocoLib);
      fs.copyFileSync(path.join(stageDir, versionedName), dst);
      if (process.platform !== 'win32') {
        fs.chmodSync(dst, 0o755);
      }
    }
  }

  const mainLibPath = path.join(stageDir, mujocoLib);
  if (!fs.existsSync(mainLibPath) || !fs.statSync(mainLibPath).isFile() || fs.statSync(mainLibPath).size <= 0) {
    throw new Error(`Extracted MuJoCo ${MUJOCO_VERSION} archive is missing non-empty ${mujocoLib}.`);
  }

  if (licenseSrc) {
    fs.copyFileSync(licenseSrc, path.join(stageDir, 'LICENSE'));
  }
  fs.writeFileSync(path.join(stageDir, 'VERSION'), MUJOCO_VERSION, 'ascii');
  return stageDir;
}

export async function ensurePortableMujoco(platformDir, mujocoLib, { rid = null, autoDownload = true } = {}) {
  const existing = resolvePortableMujocoDir(platformDir, mujocoLib);
  if (existing) {
    return existing;
  }
  if (!autoDownload) {
    return null;
  }

  const downloadSpec = resolveMujocoDownloadSpec(rid || platformDir);
  if (!downloadSpec) {
    console.warn(
      `[build-engine] WARNING: Portable MuJoCo ${MUJOCO_VERSION} auto-download is not available for ${rid || platformDir}; place a portable distribution in ${path.join(REPO_ROOT, 'tools', platformDir, 'mujoco')}.`,
    );
    return null;
  }

  const platformToolsDir = path.join(REPO_ROOT, 'tools', platformDir);
  const targetDir = path.join(platformToolsDir, 'mujoco');
  const tmpRoot = path.join(platformToolsDir, `.mujoco-download-${process.pid}-${Date.now()}`);
  const archivePath = path.join(tmpRoot, downloadSpec.fileName);
  const extractDir = path.join(tmpRoot, 'extracted');
  const stagedDir = path.join(tmpRoot, 'staged');

  fs.mkdirSync(tmpRoot, { recursive: true });
  try {
    console.log(
      `[build-engine] Downloading portable MuJoCo ${MUJOCO_VERSION} (${rid || platformDir}) from ${downloadSpec.url}...`,
    );
    await downloadFileAtomic(downloadSpec.url, archivePath);
    if (downloadSpec.sha256) {
      const digest = await verifyFileSha256(archivePath, downloadSpec.sha256, downloadSpec.fileName);
      console.log(`[build-engine] Verified SHA-256 for ${downloadSpec.fileName} (${digest})`);
    }

    extractArchive(archivePath, downloadSpec.archiveType, extractDir);
    stageExtractedMujoco(extractDir, stagedDir, platformDir, mujocoLib);

    const backupDir = path.join(platformToolsDir, `.mujoco-old-${process.pid}-${Date.now()}`);
    let movedOld = false;
    try {
      if (fs.existsSync(targetDir)) {
        fs.renameSync(targetDir, backupDir);
        movedOld = true;
      }
      fs.renameSync(stagedDir, targetDir);
      if (movedOld) {
        fs.rmSync(backupDir, { recursive: true, force: true });
      }
    } catch (err) {
      if (movedOld && !fs.existsSync(targetDir) && fs.existsSync(backupDir)) {
        fs.renameSync(backupDir, targetDir);
      }
      throw err;
    }

    if (!isPortableMujocoInstalled(targetDir, mujocoLib)) {
      throw new Error(`Post-install verification failed for portable MuJoCo ${MUJOCO_VERSION} at ${targetDir}`);
    }

    console.log(`[build-engine] Installed portable MuJoCo ${MUJOCO_VERSION} -> ${targetDir}`);
    return targetDir;
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

function runDotnet(dotnetExe, args) {
  console.log(`[build-engine] ${dotnetExe} ${args.join(' ')}`);
  const res = spawnSync(dotnetExe, args, {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    env: {
      ...process.env,
      DOTNET_CLI_TELEMETRY_OPTOUT: '1',
      DOTNET_NOLOGO: '1',
    },
  });
  if (res.error) {
    console.error(`[build-engine] Failed to execute dotnet: ${res.error.message}`);
    process.exit(1);
  }
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

function syncFile(src, dst) {
  const srcStat = fs.statSync(src);
  if (fs.existsSync(dst)) {
    const dstStat = fs.statSync(dst);
    if (
      dstStat.isFile() &&
      dstStat.size === srcStat.size &&
      Math.abs(dstStat.mtimeMs - srcStat.mtimeMs) < 2
    ) {
      return false;
    }
  }
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  try {
    fs.utimesSync(dst, srcStat.atime, srcStat.mtime);
  } catch {
    // Ignore timestamp preservation failures on restricted filesystems
  }
  return true;
}

function collectFilesRecursive(rootDir, currentDir, relPrefix, outMap, filterFn) {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    const abs = path.join(currentDir, entry.name);
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (filterFn && !filterFn(abs, rel, entry)) continue;
    if (entry.isDirectory()) {
      collectFilesRecursive(rootDir, abs, rel, outMap, filterFn);
    } else if (entry.isFile()) {
      outMap.set(rel, abs);
    }
  }
}

function mirrorFiles(fileMap, targetDir) {
  fs.mkdirSync(targetDir, { recursive: true });
  const staleFiles = [];
  const subDirs = [];

  function scanExisting(curDir, relPrefix) {
    const entries = fs.readdirSync(curDir, { withFileTypes: true });
    for (const entry of entries) {
      const abs = path.join(curDir, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        subDirs.push(abs);
        scanExisting(abs, rel);
      } else if (!fileMap.has(rel)) {
        staleFiles.push(abs);
      }
    }
  }

  scanExisting(targetDir, '');
  for (const file of staleFiles) {
    fs.rmSync(file, { force: true });
  }
  for (let i = subDirs.length - 1; i >= 0; i--) {
    if (fs.existsSync(subDirs[i]) && fs.readdirSync(subDirs[i]).length === 0) {
      fs.rmdirSync(subDirs[i]);
    }
  }

  let copied = 0;
  for (const [rel, src] of fileMap.entries()) {
    const dst = path.join(targetDir, ...rel.split('/'));
    if (syncFile(src, dst)) copied += 1;
  }
  return { total: fileMap.size, copied, removed: staleFiles.length };
}

function cleanStaleEngineFiles(publishDir) {
  const relToBuild = path.relative(BACKEND_BUILD_ROOT, publishDir);
  if (relToBuild.startsWith('..') || path.isAbsolute(relToBuild)) {
    return;
  }
  if (!fs.existsSync(publishDir)) return;
  for (const entry of fs.readdirSync(publishDir, { withFileTypes: true })) {
    if (entry.name === 'runtime') continue;
    fs.rmSync(path.join(publishDir, entry.name), { recursive: true, force: true });
  }
}

function stageOpenOcdRuntime(dotnet, opts, ridArtifactsDir) {
  const { rid, platInfo, publishDir, configuration, selfContained } = opts;
  const openOcdOutDir = path.join(ridArtifactsDir, 'openocd');
  fs.rmSync(openOcdOutDir, { recursive: true, force: true });
  fs.mkdirSync(openOcdOutDir, { recursive: true });

  const isRelease = configuration.toLowerCase() === 'release';
  // SimMaster.Engine references SimMaster.OpenOcd with ReferenceOutputAssembly="false", so dotnet publish
  // omits SimMaster.OpenOcd.dll. Build its own assembly + deps/runtimeconfig (+ apphost when self-contained)
  // without copying a duplicate .NET runtime (matches SimMaster/scripts/renode.py publish_debugger).
  runDotnet(dotnet, [
    'build',
    OPENOCD_CSPROJ,
    '-c',
    configuration,
    '-r',
    rid,
    '--self-contained',
    selfContained ? 'true' : 'false',
    '-p:CopyLocalLockFileAssemblies=false',
    `-p:ArtifactsPath=${ridArtifactsDir}`,
    ...(isRelease ? ['-p:DebugType=None', '-p:DebugSymbols=false'] : []),
    '-warnaserror',
    '-o',
    openOcdOutDir,
    '--nologo',
  ]);

  const filesToStage = [
    'SimMaster.OpenOcd.dll',
    'SimMaster.OpenOcd.deps.json',
    'SimMaster.OpenOcd.runtimeconfig.json',
  ];
  if (selfContained) {
    filesToStage.push(platInfo.openOcdBin);
  } else {
    fs.rmSync(path.join(publishDir, platInfo.openOcdBin), { force: true });
  }

  for (const name of filesToStage) {
    const src = path.join(openOcdOutDir, name);
    if (!fs.existsSync(src) || fs.statSync(src).size === 0) {
      throw new Error(`Expected built OpenOCD artifact at ${src}`);
    }
    const dst = path.join(publishDir, name);
    syncFile(src, dst);
    if (name === platInfo.openOcdBin && platInfo.isPosix && process.platform !== 'win32') {
      fs.chmodSync(dst, 0o755);
    }
  }

  console.log(`[build-engine] Staged SimMaster.OpenOcd (${filesToStage.join(', ')}) -> ${publishDir}`);
}

function verifySelfContainedPublish(publishDir, platInfo, rid) {
  const required = [
    platInfo.engineBin,
    platInfo.openOcdBin,
    platInfo.hostfxrLib,
    'SimMaster.Engine.dll',
    'SimMaster.Engine.deps.json',
    'SimMaster.Engine.runtimeconfig.json',
    'SimMaster.OpenOcd.dll',
    'SimMaster.OpenOcd.deps.json',
    'SimMaster.OpenOcd.runtimeconfig.json',
  ];
  for (const name of required) {
    const full = path.join(publishDir, name);
    if (!fs.existsSync(full) || fs.statSync(full).size === 0) {
      throw new Error(`Incomplete self-contained .NET publish: missing ${full}`);
    }
  }
  for (const cfgName of ['SimMaster.Engine.runtimeconfig.json', 'SimMaster.OpenOcd.runtimeconfig.json']) {
    const rtConfigPath = path.join(publishDir, cfgName);
    const rtConfig = JSON.parse(fs.readFileSync(rtConfigPath, 'utf8'));
    const included = rtConfig?.runtimeOptions?.includedFrameworks;
    if (!Array.isArray(included) || included.length === 0) {
      throw new Error(`Expected self-contained runtimeconfig.json with includedFrameworks at ${rtConfigPath}`);
    }
  }

  if (rid === detectHostRid()) {
    const openOcdExe = path.join(publishDir, platInfo.openOcdBin);
    const smoke = spawnSync(openOcdExe, ['--version'], {
      cwd: publishDir,
      encoding: 'utf8',
      timeout: 10000,
    });
    if (smoke.error) {
      throw new Error(`OpenOCD self-contained smoke check failed to launch ${openOcdExe}: ${smoke.error.message}`);
    }
    const output = `${smoke.stdout ?? ''}${smoke.stderr ?? ''}`.trim();
    if (smoke.status !== 0 || !output.includes('Open On-Chip Debugger')) {
      throw new Error(
        `OpenOCD self-contained smoke check failed (exit=${smoke.status}): ${output || '(no output)'}`,
      );
    }
    console.log(`[build-engine] OpenOCD smoke check PASS (${platInfo.openOcdBin} --version -> "${output}")`);
  }
}

function resolveSimRenderCacheRoot() {
  if (process.env.SIMRENDER_CACHE_ROOT && fs.existsSync(process.env.SIMRENDER_CACHE_ROOT)) {
    return process.env.SIMRENDER_CACHE_ROOT;
  }
  const candidates = [
    path.join(REPO_ROOT, 'tools', 'cache'),
    path.join(REF_SIMMASTER_ROOT, 'tools', 'cache'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'DiligentCore', 'CMakeLists.txt'))) {
      return dir;
    }
  }
  return null;
}

function buildSimRenderNative(opts) {
  const { rid, platInfo, configuration } = opts;
  if (!fs.existsSync(path.join(SIMRENDER_SRC_DIR, 'CMakeLists.txt'))) {
    throw new Error(`SimRender CMakeLists.txt not found under ${SIMRENDER_SRC_DIR}`);
  }
  const hostRid = detectHostRid();
  if (rid !== hostRid) {
    console.warn(`[build-engine] Skipping native SimRender build for cross-RID ${rid} on host ${hostRid}.`);
    return null;
  }

  const buildDir = path.join(RENDER_BUILD_ROOT, rid, 'cmake');
  const outDir = path.join(RENDER_BUILD_ROOT, rid, 'out');
  fs.mkdirSync(buildDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });

  const cmakeType = configuration.toLowerCase() === 'debug' ? 'Debug' : 'Release';
  const cacheRoot = resolveSimRenderCacheRoot();
  const cmakeArgs = [
    '-S', SIMRENDER_SRC_DIR,
    '-B', buildDir,
    '-G', 'Ninja',
    `-DCMAKE_BUILD_TYPE=${cmakeType}`,
    ...(process.platform === 'win32' ? ['-DCMAKE_C_COMPILER=cl', '-DCMAKE_CXX_COMPILER=cl'] : []),
    ...(cacheRoot ? [`-DSIMRENDER_CACHE_ROOT=${cacheRoot.replace(/\\/g, '/')}`] : []),
  ];

  if (process.platform === 'win32') {
    const vsRoots = [
      process.env.VSINSTALLDIR,
      'D:\\Microsoft Visual Studio\\2022\\BuildTools',
      'C:\\Program Files (x86)\\Microsoft Visual Studio\\2022\\BuildTools',
      'C:\\Program Files\\Microsoft Visual Studio\\2022\\Community',
      'C:\\Program Files\\Microsoft Visual Studio\\2022\\Professional',
      'C:\\Program Files\\Microsoft Visual Studio\\2022\\Enterprise',
    ].filter(Boolean);
    const vsRoot = vsRoots.find((r) => fs.existsSync(path.join(r, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat')));
    const vcvars = process.env.VCVARS64_BAT && fs.existsSync(process.env.VCVARS64_BAT)
      ? process.env.VCVARS64_BAT
      : vsRoot
        ? path.join(vsRoot, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat')
        : null;
    const extraPaths = [];
    if (vsRoot) {
      const cmakeBin = path.join(vsRoot, 'Common7', 'IDE', 'CommonExtensions', 'Microsoft', 'CMake', 'CMake', 'bin');
      const ninjaBin = path.join(vsRoot, 'Common7', 'IDE', 'CommonExtensions', 'Microsoft', 'CMake', 'Ninja');
      if (fs.existsSync(cmakeBin)) extraPaths.push(cmakeBin);
      if (fs.existsSync(ninjaBin)) extraPaths.push(ninjaBin);
    }
    for (const sdkRoot of ['D:\\Windows Kits\\10\\bin', 'C:\\Program Files (x86)\\Windows Kits\\10\\bin']) {
      if (!fs.existsSync(sdkRoot)) continue;
      const vers = fs.readdirSync(sdkRoot).filter((v) => v.startsWith('10.')).sort().reverse();
      for (const v of vers) {
        const x64Dir = path.join(sdkRoot, v, 'x64');
        if (fs.existsSync(path.join(x64Dir, 'dxcompiler.dll'))) {
          extraPaths.push(x64Dir);
          break;
        }
      }
    }
    const pathPrefix = extraPaths.length > 0 ? `set "PATH=${extraPaths.join(';')};!PATH!" && ` : '';
    const cmdLine = vcvars
      ? `call "${vcvars}" && ${pathPrefix}cmake ${cmakeArgs.map((a) => `"${a}"`).join(' ')} && cmake --build "${buildDir}" --target SimRender`
      : `${pathPrefix}cmake ${cmakeArgs.map((a) => `"${a}"`).join(' ')} && cmake --build "${buildDir}" --target SimRender`;
    console.log(`[build-engine] Building SimRender (${cmakeType}) -> ${outDir}`);
    const res = spawnSync('cmd.exe', ['/v:on', '/d', '/s', '/c', cmdLine], { cwd: REPO_ROOT, stdio: 'inherit' });
    if (res.status !== 0) {
      throw new Error(`SimRender CMake/Ninja build failed (exit=${res.status}).`);
    }
  } else {
    console.log(`[build-engine] Building SimRender (${cmakeType}) -> ${outDir}`);
    const cfgRes = spawnSync('cmake', cmakeArgs, { cwd: REPO_ROOT, stdio: 'inherit' });
    if (cfgRes.status !== 0) {
      throw new Error(`SimRender CMake configure failed (exit=${cfgRes.status}).`);
    }
    const bldRes = spawnSync('cmake', ['--build', buildDir, '--target', 'SimRender'], { cwd: REPO_ROOT, stdio: 'inherit' });
    if (bldRes.status !== 0) {
      throw new Error(`SimRender Ninja build failed (exit=${bldRes.status}).`);
    }
  }

  const builtExe = path.join(buildDir, platInfo.simRenderBin);
  if (!fs.existsSync(builtExe)) {
    throw new Error(`SimRender build succeeded but binary not found at ${builtExe}`);
  }
  syncFile(builtExe, path.join(outDir, platInfo.simRenderBin));
  if (process.platform === 'win32') {
    for (const dll of ['dxcompiler.dll', 'dxil.dll']) {
      const dllPath = path.join(buildDir, dll);
      if (fs.existsSync(dllPath)) {
        syncFile(dllPath, path.join(outDir, dll));
      }
    }
  } else {
    fs.chmodSync(path.join(outDir, platInfo.simRenderBin), 0o755);
  }
  console.log(`[build-engine] Staged native SimRender -> ${outDir}`);
  return outDir;
}

function stageSimRenderRuntime(publishDir, opts) {
  const { rid, platInfo } = opts;
  const candidateDirs = [
    path.join(RENDER_BUILD_ROOT, rid, 'out'),
    path.join(RENDER_BUILD_ROOT, rid),
    path.join(LEGACY_BACKEND_ARTIFACTS_ROOT, 'render', rid),
    path.join(SIMRENDER_SRC_DIR, 'build', 'out', rid),
  ];
  const renderArtifactDir = candidateDirs.find((dir) => fs.existsSync(path.join(dir, platInfo.simRenderBin)));
  if (!renderArtifactDir) {
    return false;
  }
  const exeSrc = path.join(renderArtifactDir, platInfo.simRenderBin);
  const renderDst = path.join(publishDir, 'runtime', 'render');
  fs.mkdirSync(renderDst, { recursive: true });
  syncFile(exeSrc, path.join(renderDst, platInfo.simRenderBin));
  if (platInfo.isPosix && process.platform !== 'win32') {
    fs.chmodSync(path.join(renderDst, platInfo.simRenderBin), 0o755);
  }
  for (const dll of ['dxcompiler.dll', 'dxil.dll']) {
    const srcDll = path.join(renderArtifactDir, dll);
    if (fs.existsSync(srcDll)) {
      syncFile(srcDll, path.join(renderDst, dll));
    }
  }
  console.log(`[build-engine] Staged runtime/render -> ${renderDst}`);
  return true;
}

function stageSensorsRuntime(publishDir, platInfo) {
  if (!fs.existsSync(USBIP_ATTACH_SRC)) {
    throw new Error(`Missing sensor attach helper at ${USBIP_ATTACH_SRC}`);
  }
  const dst = path.join(publishDir, 'runtime', 'sensors', 'usbip_attach.py');
  syncFile(USBIP_ATTACH_SRC, dst);
  if (platInfo.isPosix && process.platform !== 'win32') {
    fs.chmodSync(dst, 0o755);
  }
  if (!fs.existsSync(dst) || fs.statSync(dst).size === 0) {
    throw new Error(`Failed to stage usbip_attach.py -> ${dst}`);
  }
  console.log(`[build-engine] Staged runtime/sensors/usbip_attach.py -> ${dst}`);
}

async function stageRenodeRuntime(dotnet, opts, ridArtifactsDir) {
  const { platInfo, publishDir, configuration, noDownloadRenode } = opts;
  const portableRenodeDir = await ensurePortableRenode(platInfo.platformDir, platInfo.renodeBin, {
    autoDownload: !noDownloadRenode,
  });
  if (!portableRenodeDir) {
    console.warn(
      `[build-engine] WARNING: Portable Renode (${platInfo.renodeBin}) not found for ${platInfo.platformDir}; skipped staging runtime/renode/.`,
    );
    return false;
  }

  const pluginOutDir = path.join(ridArtifactsDir, 'renode-plugins');
  fs.rmSync(pluginOutDir, { recursive: true, force: true });
  fs.mkdirSync(pluginOutDir, { recursive: true });

  const isRelease = configuration.toLowerCase() === 'release';
  runDotnet(dotnet, [
    'build',
    RENODE_PLUGINS_CSPROJ,
    '-c',
    configuration,
    `-p:RenodePlatform=${platInfo.platformDir}`,
    `-p:Renode=${portableRenodeDir}`,
    `-p:ArtifactsPath=${ridArtifactsDir}`,
    ...(isRelease ? ['-p:DebugType=None', '-p:DebugSymbols=false'] : []),
    '-warnaserror',
    '-o',
    pluginOutDir,
    '--nologo',
  ]);

  const pluginDll = path.join(pluginOutDir, 'SimMaster.RenodePlugins.dll');
  if (!fs.existsSync(pluginDll)) {
    throw new Error(`Expected built Renode plugin at ${pluginDll}`);
  }

  const fileMap = new Map();
  // Mirror portable Renode runtime while excluding example platforms, tests, dev tools, and PDBs
  // (matches SimMaster/scripts/renode.py stage_runtime).
  for (const entry of fs.readdirSync(portableRenodeDir, { withFileTypes: true })) {
    if (entry.isDirectory() && RENODE_EXCLUDED_TOP_DIRS.has(entry.name)) continue;
    if (!entry.isDirectory() && RENODE_EXCLUDED_TOP_FILES.has(entry.name)) continue;
    const abs = path.join(portableRenodeDir, entry.name);
    if (entry.isDirectory()) {
      collectFilesRecursive(portableRenodeDir, abs, entry.name, fileMap, (_full, _rel, sub) => {
        if (sub.isDirectory()) return true;
        return !RENODE_EXCLUDED_EXTS.has(path.extname(sub.name).toLowerCase());
      });
    } else if (entry.isFile() && !RENODE_EXCLUDED_EXTS.has(path.extname(entry.name).toLowerCase())) {
      fileMap.set(entry.name, abs);
    }
  }

  const monitorPy = path.join(portableRenodeDir, 'scripts', 'monitor.py');
  if (!fs.existsSync(monitorPy)) {
    throw new Error(`Missing required Renode monitor script at ${monitorPy}`);
  }
  fileMap.set('scripts/monitor.py', monitorPy);

  // Copy board platform descriptions (f407.repl, h723.repl, ...)
  for (const entry of fs.readdirSync(RENODE_PLUGINS_DIR, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.toLowerCase().endsWith('.repl')) {
      fileMap.set(entry.name, path.join(RENODE_PLUGINS_DIR, entry.name));
    }
  }

  // Copy SimMaster.RenodePlugins.dll (+ any non-conflicting managed dependencies if emitted)
  fileMap.set('SimMaster.RenodePlugins.dll', pluginDll);
  for (const entry of fs.readdirSync(pluginOutDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const lower = entry.name.toLowerCase();
    if (!lower.endsWith('.dll') || entry.name === 'SimMaster.RenodePlugins.dll') continue;
    if (!fileMap.has(entry.name)) {
      fileMap.set(entry.name, path.join(pluginOutDir, entry.name));
    }
  }

  const renodeDst = path.join(publishDir, 'runtime', 'renode');
  const stats = mirrorFiles(fileMap, renodeDst);
  if (platInfo.isPosix && process.platform !== 'win32') {
    fs.chmodSync(path.join(renodeDst, platInfo.renodeBin), 0o755);
  }

  for (const req of [platInfo.renodeBin, 'SimMaster.RenodePlugins.dll', 'f407.repl', 'h723.repl', 'scripts/monitor.py']) {
    const full = path.join(renodeDst, ...req.split('/'));
    if (!fs.existsSync(full) || fs.statSync(full).size === 0) {
      throw new Error(`Incomplete runtime/renode staging: missing ${full}`);
    }
  }

  console.log(
    `[build-engine] Staged runtime/renode -> ${renodeDst} (${stats.total} files, ${stats.copied} updated, ${stats.removed} pruned)`,
  );
  return true;
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[build-engine] ${err.message}`);
    process.exit(1);
  }

  if (opts.showHelp) {
    console.log(
      [
        'Usage: node scripts/build-engine.mjs [options]',
        '',
        'Options:',
        `  --rid, -r <rid>             Target RID: win-x64, linux-x64, osx-arm64 (default: ${detectHostRid()})`,
        '  --configuration, -c <cfg>   Build configuration: Release | Debug (default: Release)',
        '  --test                      Run SimMaster.Engine.Tests after building',
        '  --publish [<dir>]           Publish engine (default: build/backend/<rid>/publish/)',
        '  --no-publish                Build (and optionally test) without publishing',
        '  --self-contained            Bundle .NET 8 runtime into published output (default)',
        '  --framework-dependent       Dev-only publish requiring system .NET 8 ASP.NET Core runtime',
        `  --ensure-renode             Ensure portable Renode ${RENODE_VERSION} is installed (auto-downloads with SHA-256) and exit`,
        '  --no-download-renode        Disable automatic Renode download when local portable distribution is absent',
        `  --ensure-mujoco             Ensure portable MuJoCo ${MUJOCO_VERSION} is installed (auto-downloads with SHA-256) and exit`,
        '  --no-download-mujoco        Disable automatic MuJoCo download when local portable distribution is absent',
        '  --build-simrender           Compile native SimRender C++17 binary into build/render/<rid>/',
        '  --help, -h                  Show this help message',
      ].join('\n'),
    );
    process.exit(0);
  }

  if (opts.ensureRenodeOnly) {
    const dir = await ensurePortableRenode(opts.platInfo.platformDir, opts.platInfo.renodeBin, {
      autoDownload: !opts.noDownloadRenode,
    });
    if (!dir) {
      console.error(
        `[build-engine] Portable Renode ${RENODE_VERSION} is not available for ${opts.platInfo.platformDir}.`,
      );
      process.exit(1);
    }
    console.log(`[build-engine] Portable Renode ${RENODE_VERSION} ready -> ${dir}`);
    process.exit(0);
  }

  if (opts.ensureMujocoOnly) {
    const dir = await ensurePortableMujoco(opts.platInfo.platformDir, opts.platInfo.mujocoLib, {
      rid: opts.rid,
      autoDownload: !opts.noDownloadMujoco,
    });
    if (!dir) {
      console.error(
        `[build-engine] Portable MuJoCo ${MUJOCO_VERSION} is not available for ${opts.rid}.`,
      );
      process.exit(1);
    }
    console.log(`[build-engine] Portable MuJoCo ${MUJOCO_VERSION} ready -> ${dir}`);
    process.exit(0);
  }

  const dotnet = resolveDotnetExecutable();
  const ridArtifactsDir = path.join(BACKEND_BUILD_ROOT, opts.rid);
  const artifactsProp = `-p:ArtifactsPath=${ridArtifactsDir}`;

  console.log(
    `[build-engine] RID=${opts.rid} Config=${opts.configuration} SelfContained=${opts.selfContained} Artifacts=${ridArtifactsDir}`,
  );

  if (opts.buildSimRender) {
    buildSimRenderNative(opts);
  }

  if (opts.runTests || opts.shouldPublish) {
    await ensurePortableMujoco(opts.platInfo.platformDir, opts.platInfo.mujocoLib, {
      rid: opts.rid,
      autoDownload: !opts.noDownloadMujoco,
    });
  }

  runDotnet(dotnet, ['build', SLN_PATH, '-c', opts.configuration, '-warnaserror', artifactsProp, '--nologo']);

  if (opts.runTests) {
    runDotnet(dotnet, ['test', TESTS_CSPROJ, '-c', opts.configuration, artifactsProp, '--no-build', '--nologo']);
  }

  if (opts.shouldPublish && opts.publishDir) {
    fs.mkdirSync(opts.publishDir, { recursive: true });
    cleanStaleEngineFiles(opts.publishDir);

    const isRelease = opts.configuration.toLowerCase() === 'release';
    runDotnet(dotnet, [
      'publish',
      ENGINE_CSPROJ,
      '-c',
      opts.configuration,
      '-r',
      opts.rid,
      '--self-contained',
      opts.selfContained ? 'true' : 'false',
      '-p:PublishSingleFile=false',
      '-p:PublishTrimmed=false',
      ...(isRelease ? ['-p:DebugType=None', '-p:DebugSymbols=false'] : []),
      '-warnaserror',
      artifactsProp,
      '-o',
      opts.publishDir,
      '--nologo',
    ]);

    for (const extra of ['createdump', 'createdump.exe']) {
      fs.rmSync(path.join(opts.publishDir, extra), { force: true });
    }

    stageOpenOcdRuntime(dotnet, opts, ridArtifactsDir);

    if (opts.selfContained) {
      verifySelfContainedPublish(opts.publishDir, opts.platInfo, opts.rid);
    }

    stageSensorsRuntime(opts.publishDir, opts.platInfo);
    await stageRenodeRuntime(dotnet, opts, ridArtifactsDir);
    stageSimRenderRuntime(opts.publishDir, opts);

    console.log(`[build-engine] Published (${opts.selfContained ? 'self-contained' : 'framework-dependent'}) -> ${opts.publishDir}`);
  }

  console.log(`[build-engine] Done (${opts.rid} / ${opts.configuration}).`);
}

function isSameFilePath(a, b) {
  const pa = path.resolve(a);
  const pb = path.resolve(b);
  return process.platform === 'win32' ? pa.toLowerCase() === pb.toLowerCase() : pa === pb;
}

const isMainModule =
  Boolean(process.argv[1]) && isSameFilePath(process.argv[1], fileURLToPath(import.meta.url));

if (isMainModule) {
  main().catch((err) => {
    console.error(`[build-engine] Failed: ${err?.message || err}`);
    process.exit(1);
  });
}
