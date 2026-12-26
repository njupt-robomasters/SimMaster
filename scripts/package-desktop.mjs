#!/usr/bin/env node
/**
 * Release packager for SimMaster (web static bundle + cross-platform Electron desktop).
 * Outputs a clean symmetric 2-directory release layout into `release/`:
 *   - `release/dist/`                                     (pure upload folder: latest `.zip` batch + `SHA256SUMS.txt` only)
 *   - `release/unpacked/SimMaster-<ver>-web/`             (standalone static web bundle + `assets/`, matching `.zip` 1:1)
 *   - `release/unpacked/SimMaster-<ver>-<rid>/`           (standalone desktop app matching `.zip` 1:1; `-2`/`-3` if locked; history kept)
 *
 * All intermediate staging files live under `build/desktop/`.
 * Uses `electron-builder` when installed locally, and falls back to the deterministic
 * cross-platform staging assembler otherwise.
 *
 * Usage:
 *   node scripts/package-desktop.mjs [--rid win-x64|linux-x64|osx-arm64] [--output <dir>]
 *                                    [--version <ver>] [--skip-zip] [--web-only] [--skip-web]
 *                                    [--dry-run] [--no-electron-builder]
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  MUJOCO_VERSION,
  ensurePortableMujoco,
  isPortableMujocoInstalled,
  resolveMujocoDownloadSpec,
  resolvePortableMujocoDir,
} from './build-engine.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const REF_SIMMASTER_ROOT = path.resolve(REPO_ROOT, '..', 'SimMaster');
const DESKTOP_ROOT = path.join(REPO_ROOT, 'desktop');
const BUILD_ROOT = path.join(REPO_ROOT, 'build');
const DESKTOP_BUILD_ROOT = path.join(BUILD_ROOT, 'desktop');

const ALLOWED_ELECTRON_LOCALES = new Set(['en-US.pak', 'zh-CN.pak', 'zh-TW.pak']);
const CF_PAGES_MAX_FILE_BYTES = 25 * 1024 * 1024; // Cloudflare Pages hard single-file limit (25 MiB)
const ZIP_LOCAL_FILE_HEADER_MAGIC = [0x50, 0x4b, 0x03, 0x04]; // PK\x03\x04
const LOCK_ERROR_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']);

const RID_SPECS = {
  'win-x64': {
    platformDir: 'windows',
    koffiAbi: 'win32_x64',
    exeName: 'SimMaster.exe',
    engineBin: 'SimMaster.Engine.exe',
    hostfxrLib: 'hostfxr.dll',
    renodeBin: 'renode.exe',
    electronBin: 'electron.exe',
    mujocoLib: 'mujoco.dll',
    archiveExt: 'zip',
    isPosixTarget: false,
    ebPlatformFlag: '--win',
    ebArchFlag: '--x64',
    ebUnpackedDir: 'win-unpacked',
  },
  'win-arm64': {
    platformDir: 'windows',
    koffiAbi: 'win32_arm64',
    exeName: 'SimMaster.exe',
    engineBin: 'SimMaster.Engine.exe',
    hostfxrLib: 'hostfxr.dll',
    renodeBin: 'renode.exe',
    electronBin: 'electron.exe',
    mujocoLib: 'mujoco.dll',
    archiveExt: 'zip',
    isPosixTarget: false,
    ebPlatformFlag: '--win',
    ebArchFlag: '--arm64',
    ebUnpackedDir: 'win-arm64-unpacked',
  },
  'linux-x64': {
    platformDir: 'linux',
    koffiAbi: 'linux_x64',
    exeName: 'SimMaster',
    engineBin: 'SimMaster.Engine',
    hostfxrLib: 'libhostfxr.so',
    renodeBin: 'renode',
    electronBin: 'electron',
    mujocoLib: 'libmujoco.so',
    archiveExt: 'zip',
    isPosixTarget: true,
    ebPlatformFlag: '--linux',
    ebArchFlag: '--x64',
    ebUnpackedDir: 'linux-unpacked',
  },
  'linux-arm64': {
    platformDir: 'linux',
    koffiAbi: 'linux_arm64',
    exeName: 'SimMaster',
    engineBin: 'SimMaster.Engine',
    hostfxrLib: 'libhostfxr.so',
    renodeBin: 'renode',
    electronBin: 'electron',
    mujocoLib: 'libmujoco.so',
    archiveExt: 'zip',
    isPosixTarget: true,
    ebPlatformFlag: '--linux',
    ebArchFlag: '--arm64',
    ebUnpackedDir: 'linux-arm64-unpacked',
  },
  'osx-arm64': {
    platformDir: 'macos',
    koffiAbi: 'darwin_arm64',
    exeName: 'SimMaster',
    engineBin: 'SimMaster.Engine',
    hostfxrLib: 'libhostfxr.dylib',
    renodeBin: 'renode',
    electronBin: 'Electron.app',
    mujocoLib: 'libmujoco.dylib',
    archiveExt: 'zip',
    isPosixTarget: true,
    ebPlatformFlag: '--mac',
    ebArchFlag: '--arm64',
    ebUnpackedDir: 'mac-arm64',
  },
  'osx-x64': {
    platformDir: 'macos',
    koffiAbi: 'darwin_x64',
    exeName: 'SimMaster',
    engineBin: 'SimMaster.Engine',
    hostfxrLib: 'libhostfxr.dylib',
    renodeBin: 'renode',
    electronBin: 'Electron.app',
    mujocoLib: 'libmujoco.dylib',
    archiveExt: 'zip',
    isPosixTarget: true,
    ebPlatformFlag: '--mac',
    ebArchFlag: '--x64',
    ebUnpackedDir: 'mac',
  },
};

let cachedPythonCmd = null;

function warnYellow(message) {
  console.warn(`\x1b[33m${message}\x1b[0m`);
}

function isLockError(err) {
  return Boolean(err && typeof err === 'object' && LOCK_ERROR_CODES.has(err.code));
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function detectHostRid() {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  if (process.platform === 'win32') return `win-${arch}`;
  if (process.platform === 'darwin') return `osx-${arch}`;
  return `linux-${arch}`;
}

export function parseArgs(argv) {
  let rid = detectHostRid();
  let releaseDir = path.join(REPO_ROOT, 'release');
  let versionOverride = null;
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
    } else if (arg === '--version' && i + 1 < argv.length) {
      versionOverride = argv[++i];
    } else if (arg.startsWith('--version=')) {
      versionOverride = arg.slice('--version='.length);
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
    versionOverride: versionOverride?.trim() || null,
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

const DUPLICATE_ENGINE_MUJOCO_RE = /^(?:mujoco\.dll|libmujoco\.so(?:\..+)?|libmujoco(?:\..+)?\.dylib)$/i;

export function isExcludedEngineRelPath(relPath, spec = null) {
  const normalized = String(relPath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
  if (!normalized) return false;
  const lower = normalized.toLowerCase();

  // Exclude nested runtime/ tree (renode, render, scripts, sensors) that is staged
  // canonically under resources/runtime/{renode,render,scripts}/ while keeping .NET's `runtimes/` dir.
  if (lower === 'runtime' || lower.startsWith('runtime/')) {
    return true;
  }

  // Exclude duplicate top-level MuJoCo shared libraries (canonical copy lives in resources/runtime/mujoco/)
  if (!lower.includes('/')) {
    if (DUPLICATE_ENGINE_MUJOCO_RE.test(lower)) {
      return true;
    }
    if (spec?.mujocoLib) {
      const libLower = spec.mujocoLib.toLowerCase();
      if (lower === libLower || lower.startsWith(`${libLower}.`)) {
        return true;
      }
    }
  }

  return false;
}

export function makeEngineStageFilter(engineRoot, spec = null) {
  return (fullPath) => {
    const rel = path.relative(engineRoot, fullPath);
    return !isExcludedEngineRelPath(rel, spec);
  };
}

export function getEngineElectronBuilderFilter(spec = null) {
  const excludes = [
    '!runtime',
    '!runtime/**',
    '!runtime/renode',
    '!runtime/renode/**',
    '!runtime/render',
    '!runtime/render/**',
    '!runtime/scripts',
    '!runtime/scripts/**',
    '!runtime/sensors',
    '!runtime/sensors/**',
    '!mujoco.dll',
    '!libmujoco.so',
    '!libmujoco.so.*',
    '!libmujoco.dylib',
    '!libmujoco.*.dylib',
  ];
  if (spec?.mujocoLib) {
    const exact = `!${spec.mujocoLib}`;
    const versioned = `!${spec.mujocoLib}.*`;
    if (!excludes.includes(exact)) excludes.push(exact);
    if (!excludes.includes(versioned)) excludes.push(versioned);
  }
  return ['**/*', ...excludes];
}

function resolvePythonCommand() {
  if (cachedPythonCmd) return cachedPythonCmd;
  const candidates = process.platform === 'win32'
    ? [
        { bin: 'python', prefixArgs: [] },
        { bin: 'py', prefixArgs: ['-3'] },
        { bin: 'python3', prefixArgs: [] },
      ]
    : [
        { bin: 'python3', prefixArgs: [] },
        { bin: 'python', prefixArgs: [] },
      ];

  for (const cand of candidates) {
    const res = spawnSync(cand.bin, [...cand.prefixArgs, '-c', 'import sys, zipfile; assert sys.version_info >= (3, 7)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    if (res.status === 0) {
      cachedPythonCmd = cand;
      return cand;
    }
  }
  throw new Error('Python 3.7+ with zipfile is required to package archives, but no working python/python3 binary was found on PATH.');
}

function resolveRceditBin() {
  const candidates = process.platform === 'win32'
    ? [
        path.join(DESKTOP_ROOT, 'node_modules', '.bin', 'rcedit.cmd'),
        path.join(DESKTOP_ROOT, 'node_modules', 'rcedit', 'bin', 'rcedit-x64.exe'),
        path.join(REPO_ROOT, 'node_modules', '.bin', 'rcedit.cmd'),
        path.join(REPO_ROOT, 'node_modules', 'rcedit', 'bin', 'rcedit-x64.exe'),
      ]
    : [
        path.join(DESKTOP_ROOT, 'node_modules', '.bin', 'rcedit'),
        path.join(REPO_ROOT, 'node_modules', '.bin', 'rcedit'),
      ];
  return firstExistingFile(candidates);
}

export function formatLocalBuildTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`;
}

export function isReleaseTagString(value) {
  return typeof value === 'string' && /^v\S+/.test(value.trim());
}

function queryGitReleaseInfo(repoRoot = REPO_ROOT) {
  const statusRes = spawnSync('git', ['status', '--porcelain', '--', ':(exclude)agents/'], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  });
  const isDirty = statusRes.status === 0 && statusRes.stdout.trim().length > 0;

  const tagRes = spawnSync('git', ['describe', '--exact-match', '--tags', '--match', 'v*'], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  });
  const exactVTag = tagRes.status === 0 && tagRes.stdout.trim() ? tagRes.stdout.trim() : null;

  const shaRes = spawnSync('git', ['rev-parse', '--short', 'HEAD'], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  });
  const shortSha = shaRes.status === 0 && shaRes.stdout.trim() ? shaRes.stdout.trim() : null;

  return { isDirty, exactVTag, shortSha };
}

export function resolveReleaseVersionInfo(
  appVersion,
  { versionOverride = null, env = process.env, now = new Date(), gitInfo = null, repoRoot = REPO_ROOT } = {},
) {
  const cliVersion = typeof versionOverride === 'string' ? versionOverride.trim() : '';
  const envTag = typeof env?.SIMMASTER_RELEASE_TAG === 'string' ? env.SIMMASTER_RELEASE_TAG.trim() : '';
  const ghRefType = typeof env?.GITHUB_REF_TYPE === 'string' ? env.GITHUB_REF_TYPE.trim().toLowerCase() : '';
  const ghRefName =
    ghRefType !== 'branch' && typeof env?.GITHUB_REF_NAME === 'string' ? env.GITHUB_REF_NAME.trim() : '';

  // 1. Explicit release tag override (--version / SIMMASTER_RELEASE_TAG / GITHUB_REF_NAME starting with `v`)
  const explicitTag = [cliVersion, envTag, ghRefName].find((cand) => isReleaseTagString(cand));
  if (explicitTag) {
    return {
      releaseVersion: explicitTag,
      expectedWebStampVersion: explicitTag,
      isTagBuild: true,
      isDirty: false,
      shortSha: null,
    };
  }

  const git = gitInfo || queryGitReleaseInfo(repoRoot);
  const isDirty = Boolean(git.isDirty);
  const dirtySuffix = isDirty ? '-dirty' : '';
  const exactVTag = typeof git.exactVTag === 'string' && git.exactVTag.trim() ? git.exactVTag.trim() : null;
  const shortSha = typeof git.shortSha === 'string' && git.shortSha.trim() ? git.shortSha.trim() : null;

  // 2. Clean HEAD exactly matching a `v*` git tag -> clean release tag without timestamp
  if (!cliVersion && !envTag && exactVTag && isReleaseTagString(exactVTag) && !isDirty) {
    return {
      releaseVersion: exactVTag,
      expectedWebStampVersion: exactVTag,
      isTagBuild: true,
      isDirty: false,
      shortSha,
    };
  }

  // 3. Non-tag rolling dev/temp build -> prefix local compile timestamp YYYYMMDD-HHmm before short hash
  const timestamp = formatLocalBuildTimestamp(now);
  const explicitNonTag = cliVersion || envTag;
  if (explicitNonTag) {
    const releaseVersion = /^\d{8}-\d{4}-/.test(explicitNonTag)
      ? explicitNonTag
      : `${timestamp}-${explicitNonTag}`;
    return {
      releaseVersion,
      expectedWebStampVersion: shortSha ? `${shortSha}${dirtySuffix}` : null,
      isTagBuild: false,
      isDirty,
      shortSha,
    };
  }

  if (shortSha) {
    const webStampBase = exactVTag || shortSha;
    return {
      releaseVersion: `${timestamp}-${shortSha}${dirtySuffix}`,
      expectedWebStampVersion: `${webStampBase}${dirtySuffix}`,
      isTagBuild: false,
      isDirty,
      shortSha,
    };
  }

  const fallbackStamp = appVersion.startsWith('v') ? appVersion : `v${appVersion}`;
  return {
    releaseVersion: `${timestamp}-${appVersion}-local`,
    expectedWebStampVersion: fallbackStamp,
    isTagBuild: false,
    isDirty,
    shortSha: null,
  };
}

export function resolveReleaseVersion(appVersion, options = {}) {
  return resolveReleaseVersionInfo(appVersion, options).releaseVersion;
}

function resolveElectronBuilderBin() {
  const binName = process.platform === 'win32' ? 'electron-builder.cmd' : 'electron-builder';
  return firstExistingFile([
    path.join(DESKTOP_ROOT, 'node_modules', '.bin', binName),
    path.join(REPO_ROOT, 'node_modules', '.bin', binName),
  ]);
}

function isSelfContainedEngineDir(engineDir, spec) {
  if (!engineDir || !exists(engineDir)) return false;
  const required = [
    spec.engineBin,
    spec.hostfxrLib,
    'SimMaster.Engine.dll',
    'SimMaster.Engine.runtimeconfig.json',
  ];
  for (const name of required) {
    const full = path.join(engineDir, name);
    if (!exists(full) || fsSync.statSync(full).size === 0) return false;
  }
  try {
    const rt = JSON.parse(fsSync.readFileSync(path.join(engineDir, 'SimMaster.Engine.runtimeconfig.json'), 'utf8'));
    return Array.isArray(rt?.runtimeOptions?.includedFrameworks) && rt.runtimeOptions.includedFrameworks.length > 0;
  } catch {
    return false;
  }
}

function isCompleteRenodeRuntimeDir(renodeDir, spec) {
  if (!renodeDir || !exists(renodeDir)) return false;
  const required = [
    spec.renodeBin,
    'SimMaster.RenodePlugins.dll',
    'f407.repl',
    'h723.repl',
    path.join('scripts', 'monitor.py'),
  ];
  return required.every((rel) => {
    const full = path.join(renodeDir, rel);
    return exists(full) && fsSync.statSync(full).size > 0;
  });
}

function hasArmMTranslatorIfPlatformLibPresent(renodeDir) {
  const platRoot = path.join(renodeDir, 'platform-lib');
  if (!exists(platRoot)) return true;
  const subdirs = fsSync.readdirSync(platRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
  if (subdirs.length === 0) return true;
  return subdirs.some((d) => {
    const dir = path.join(platRoot, d.name);
    return (
      exists(path.join(dir, 'translate-arm-m-le.so')) ||
      exists(path.join(dir, 'translate-arm-m-le.dll')) ||
      exists(path.join(dir, 'translate-arm-m-le.dylib'))
    );
  });
}

async function ensureSelfContainedEngineAndRuntimes(opts, sources) {
  const engineReady = isSelfContainedEngineDir(sources.engineSource, opts.spec);
  const renodeReady = !sources.portableRenodeDir || isCompleteRenodeRuntimeDir(sources.renodeDir, opts.spec);
  let currentSources = sources;

  if (!engineReady || !renodeReady) {
    const reasons = [];
    if (!engineReady) reasons.push('self-contained .NET 8 engine');
    if (!renodeReady) reasons.push('staged runtime/renode (SimMaster.RenodePlugins.dll + .repl)');
    console.log(`[package-desktop] Building ${reasons.join(' and ')} for ${opts.rid}...`);

    const buildScript = path.join(REPO_ROOT, 'scripts', 'build-engine.mjs');
    const res = spawnSync(
      process.execPath,
      [buildScript, '--rid', opts.rid, '--configuration', 'Release', '--self-contained'],
      { cwd: REPO_ROOT, stdio: 'inherit', windowsHide: true },
    );
    if (res.status !== 0) {
      throw new Error(`scripts/build-engine.mjs --rid ${opts.rid} --self-contained failed (exit=${res.status}).`);
    }

    currentSources = resolveSources(opts.rid, opts.spec);
    if (!isSelfContainedEngineDir(currentSources.engineSource, opts.spec)) {
      throw new Error(
        `Published engine at ${currentSources.engineSource || '(missing)'} is still not self-contained (missing ${opts.spec.hostfxrLib} or includedFrameworks).`,
      );
    }
    if (currentSources.portableRenodeDir && !isCompleteRenodeRuntimeDir(currentSources.renodeDir, opts.spec)) {
      throw new Error(
        `Staged Renode runtime at ${currentSources.renodeDir || '(missing)'} is missing SimMaster.RenodePlugins.dll, f407.repl, or h723.repl.`,
      );
    }
  }

  if (!isPortableMujocoInstalled(currentSources.mujocoDir, opts.spec.mujocoLib)) {
    const ensuredMujocoDir = await ensurePortableMujoco(opts.spec.platformDir, opts.spec.mujocoLib, {
      rid: opts.rid,
      autoDownload: true,
    });
    if (ensuredMujocoDir) {
      currentSources = { ...currentSources, mujocoDir: ensuredMujocoDir };
    }
  }

  return currentSources;
}

export function isExcludedSimRenderRelPath(relPath) {
  const normalized = String(relPath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
  if (!normalized) return false;
  const lower = normalized.toLowerCase();
  if (
    lower === 'cmake' ||
    lower.startsWith('cmake/') ||
    lower === 'out' ||
    lower.startsWith('out/') ||
    lower === 'assets' ||
    lower.startsWith('assets/') ||
    lower === 'cmakefiles' ||
    lower.startsWith('cmakefiles/') ||
    lower === '_deps' ||
    lower.startsWith('_deps/') ||
    lower === 'cmakecache.txt' ||
    lower.endsWith('.pdb') ||
    lower.endsWith('.lib') ||
    lower.endsWith('.obj') ||
    lower.endsWith('.exp') ||
    lower.endsWith('.ilk')
  ) {
    return true;
  }
  return false;
}

export function makeSimRenderStageFilter(simRenderRoot) {
  return (fullPath) => {
    const rel = path.relative(simRenderRoot, fullPath);
    return !isExcludedSimRenderRelPath(rel);
  };
}

function resolveSimRenderDir(rid, spec) {
  const simRenderBin = spec.platformDir === 'windows' ? 'SimRender.exe' : 'SimRender';
  // Prefer canonical build/render/<rid> staged by scripts/build-simrender.mjs before legacy out/ dirs.
  const candidates = [
    path.join(BUILD_ROOT, 'render', rid),
    path.join(BUILD_ROOT, 'render', rid, 'out'),
    path.join(REPO_ROOT, 'backend', '.artifacts', 'render', rid),
    path.join(REPO_ROOT, 'backend', 'SimRender', 'build', 'out', rid),
  ];

  for (const dir of candidates) {
    if (exists(path.join(dir, simRenderBin)) && !exists(path.join(dir, 'CMakeCache.txt'))) {
      return dir;
    }
  }
  return null;
}

function resolveSources(rid, spec) {
  const stagedRenodeCandidates = [
    path.join(BUILD_ROOT, 'backend', rid, 'publish', 'runtime', 'renode'),
    path.join(REPO_ROOT, 'backend', '.artifacts', 'publish', rid, 'runtime', 'renode'),
  ];
  const portableRenodeDir = firstExistingDir([
    path.join(REPO_ROOT, 'tools', spec.platformDir, 'renode'),
    path.join(REF_SIMMASTER_ROOT, 'tools', spec.platformDir, 'renode'),
  ]);
  const stagedRenodeDir = stagedRenodeCandidates.find((dir) => isCompleteRenodeRuntimeDir(dir, spec)) || null;

  return {
    electronDist: path.join(DESKTOP_ROOT, 'node_modules', 'electron', 'dist'),
    desktopSrc: path.join(DESKTOP_ROOT, 'src'),
    desktopResourcesDir: firstExistingDir([path.join(DESKTOP_ROOT, 'resources')]),
    iconIco: firstExistingFile([
      path.join(DESKTOP_ROOT, 'resources', 'icon.ico'),
      path.join(REF_SIMMASTER_ROOT, 'src', 'SimMaster.Shell', 'Assets', 'SimMaster.ico'),
    ]),
    iconPng: firstExistingFile([
      path.join(DESKTOP_ROOT, 'resources', 'icon.png'),
    ]),
    koffiDir: path.join(DESKTOP_ROOT, 'node_modules', 'koffi'),
    webSource: firstExistingDir([
      path.join(BUILD_ROOT, 'web'),
    ]),
    webHeadersFile: firstExistingFile([
      path.join(BUILD_ROOT, 'web', '_headers'),
      path.join(REPO_ROOT, 'web', '_headers'),
    ]),
    sharedAssets: exists(path.join(REPO_ROOT, 'assets')) ? path.join(REPO_ROOT, 'assets') : null,
    engineSource: firstExistingDir([
      path.join(BUILD_ROOT, 'backend', rid, 'publish'),
      path.join(BUILD_ROOT, 'backend', rid, 'bin', 'SimMaster.Engine', 'release'),
      path.join(REPO_ROOT, 'backend', '.artifacts', 'publish', rid),
      path.join(REPO_ROOT, 'backend', '.artifacts', rid, 'publish', 'SimMaster.Engine', 'release'),
      path.join(REPO_ROOT, 'backend', '.artifacts', rid, 'bin', 'SimMaster.Engine', 'release'),
    ]),
    simRenderDir: resolveSimRenderDir(rid, spec),
    portableRenodeDir,
    renodeDir: stagedRenodeDir || portableRenodeDir,
    usbipAttachScript: firstExistingFile([
      path.join(REPO_ROOT, 'backend', 'SimMaster.Sensors', 'runtime', 'usbip_attach.py'),
    ]),
    mujocoDir: resolvePortableMujocoDir(spec.platformDir, spec.mujocoLib),
    licenseFile: firstExistingFile([
      path.join(REPO_ROOT, 'LICENSE'),
    ]),
    thirdPartyFile: firstExistingFile([
      path.join(REPO_ROOT, 'THIRD-PARTY-LICENSES.md'),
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

async function measureDir(dirPath, filterFn = null) {
  let bytes = 0;
  let files = 0;
  if (!exists(dirPath)) return { bytes: 0, files: 0 };
  async function walk(cur) {
    const entries = await fs.readdir(cur, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(cur, entry.name);
      if (filterFn && !filterFn(full, entry)) continue;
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

async function trimElectronLocales(stageDir) {
  const localesDir = path.join(stageDir, 'locales');
  if (!exists(localesDir)) {
    return { removedFiles: 0, removedBytes: 0, keptFiles: [] };
  }
  const entries = await fs.readdir(localesDir, { withFileTypes: true });
  let removedFiles = 0;
  let removedBytes = 0;
  const keptFiles = [];

  for (const entry of entries) {
    const full = path.join(localesDir, entry.name);
    if (entry.isFile() && ALLOWED_ELECTRON_LOCALES.has(entry.name)) {
      keptFiles.push(entry.name);
      continue;
    }
    if (entry.isFile()) {
      const st = await fs.stat(full);
      removedBytes += st.size;
      removedFiles += 1;
      await fs.rm(full, { force: true });
    } else if (entry.isDirectory()) {
      const dirStats = await measureDir(full);
      removedBytes += dirStats.bytes;
      removedFiles += dirStats.files;
      await fs.rm(full, { recursive: true, force: true });
    }
  }

  keptFiles.sort((a, b) => a.localeCompare(b));
  return { removedFiles, removedBytes, keptFiles };
}

function stampWindowsPeResources(exePath, iconIcoPath, appVersion) {
  if (!exists(exePath)) {
    throw new Error(`Cannot stamp PE resources: executable not found at ${exePath}`);
  }
  if (!iconIcoPath || !exists(iconIcoPath)) {
    throw new Error(`Cannot stamp PE resources: icon.ico not found at ${iconIcoPath}`);
  }

  if (process.platform === 'win32') {
    const py = resolvePythonCommand();
    const pyCode = [
      'import ctypes, hashlib, re, struct, sys',
      'from ctypes import wintypes',
      'exe_path, ico_path, app_ver = sys.argv[1], sys.argv[2], sys.argv[3]',
      'kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)',
      'kernel32.LoadLibraryExW.argtypes = [wintypes.LPCWSTR, wintypes.HANDLE, wintypes.DWORD]',
      'kernel32.LoadLibraryExW.restype = wintypes.HMODULE',
      'kernel32.FreeLibrary.argtypes = [wintypes.HMODULE]',
      'kernel32.FreeLibrary.restype = wintypes.BOOL',
      'kernel32.FindResourceW.argtypes = [wintypes.HMODULE, ctypes.c_void_p, ctypes.c_void_p]',
      'kernel32.FindResourceW.restype = wintypes.HRSRC',
      'kernel32.SizeofResource.argtypes = [wintypes.HMODULE, wintypes.HRSRC]',
      'kernel32.SizeofResource.restype = wintypes.DWORD',
      'kernel32.LoadResource.argtypes = [wintypes.HMODULE, wintypes.HRSRC]',
      'kernel32.LoadResource.restype = wintypes.HGLOBAL',
      'kernel32.LockResource.argtypes = [wintypes.HGLOBAL]',
      'kernel32.LockResource.restype = ctypes.c_void_p',
      'ENUMRESNAMEPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HMODULE, ctypes.c_void_p, ctypes.c_void_p, wintypes.LPARAM)',
      'ENUMRESLANGPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HMODULE, ctypes.c_void_p, ctypes.c_void_p, wintypes.WORD, wintypes.LPARAM)',
      'kernel32.EnumResourceNamesW.argtypes = [wintypes.HMODULE, ctypes.c_void_p, ENUMRESNAMEPROC, wintypes.LPARAM]',
      'kernel32.EnumResourceNamesW.restype = wintypes.BOOL',
      'kernel32.EnumResourceLanguagesW.argtypes = [wintypes.HMODULE, ctypes.c_void_p, ctypes.c_void_p, ENUMRESLANGPROC, wintypes.LPARAM]',
      'kernel32.EnumResourceLanguagesW.restype = wintypes.BOOL',
      'kernel32.BeginUpdateResourceW.argtypes = [wintypes.LPCWSTR, wintypes.BOOL]',
      'kernel32.BeginUpdateResourceW.restype = wintypes.HANDLE',
      'kernel32.UpdateResourceW.argtypes = [wintypes.HANDLE, ctypes.c_void_p, ctypes.c_void_p, wintypes.WORD, ctypes.c_void_p, wintypes.DWORD]',
      'kernel32.UpdateResourceW.restype = wintypes.BOOL',
      'kernel32.EndUpdateResourceW.argtypes = [wintypes.HANDLE, wintypes.BOOL]',
      'kernel32.EndUpdateResourceW.restype = wintypes.BOOL',
      '',
      'to_delete = []',
      'hmod = kernel32.LoadLibraryExW(exe_path, None, 0x00000002)',
      'if not hmod:',
      '    raise OSError(f"LoadLibraryExW failed: {ctypes.get_last_error()}")',
      'try:',
      '    for rtype in (3, 14, 16):',
      '        def cb_name(hm, rt, rn, lp, _rtype=rtype):',
      '            name_val = rn if (rn and rn < 0x10000) else ctypes.wstring_at(rn)',
      '            def cb_lang(hm2, rt2, rn2, lang, lp2):',
      '                to_delete.append((_rtype, name_val, lang))',
      '                return True',
      '            kernel32.EnumResourceLanguagesW(hm, rt, rn, ENUMRESLANGPROC(cb_lang), 0)',
      '            return True',
      '        kernel32.EnumResourceNamesW(hmod, ctypes.c_void_p(rtype), ENUMRESNAMEPROC(cb_name), 0)',
      'finally:',
      '    kernel32.FreeLibrary(hmod)',
      '',
      'with open(ico_path, "rb") as f:',
      '    ico_data = f.read()',
      'reserved, ico_type, count = struct.unpack_from("<HHH", ico_data, 0)',
      'if reserved != 0 or ico_type != 1 or count == 0:',
      '    raise ValueError(f"Invalid ICO file: {ico_path}")',
      'grp_entries = []',
      'icon_blobs = []',
      'for i in range(count):',
      '    w, h, cols, res, planes, bpp, size, off = struct.unpack_from("<BBBBHHII", ico_data, 6 + i * 16)',
      '    planes = planes or 1',
      '    bpp = bpp or 32',
      '    blob = ico_data[off : off + size]',
      '    icon_id = i + 1',
      '    icon_blobs.append((icon_id, blob))',
      '    grp_entries.append(struct.pack("<BBBBHHIH", w, h, cols, 0, planes, bpp, len(blob), icon_id))',
      'grp_blob = struct.pack("<HHH", 0, 1, count) + b"".join(grp_entries)',
      '',
      'def pad4(b):',
      '    rem = len(b) % 4',
      '    return b if rem == 0 else b + b"\\x00" * (4 - rem)',
      '',
      'def make_node(key, value, is_text, children):',
      '    w_type = 1 if is_text else 0',
      '    w_val_len = (len(value) // 2) if is_text else len(value)',
      '    key_bytes = (key + "\\0").encode("utf-16-le")',
      '    body = struct.pack("<HHH", 0, w_val_len, w_type) + key_bytes',
      '    if value:',
      '        body = pad4(body) + value',
      '    for ch in children:',
      '        body = pad4(body) + ch',
      '    return struct.pack("<H", len(body)) + body[2:]',
      '',
      'parts = [int(x) for x in re.findall(r"\\d+", app_ver)[:4]]',
      'while len(parts) < 4:',
      '    parts.append(0)',
      'v_ms = ((parts[0] & 0xFFFF) << 16) | (parts[1] & 0xFFFF)',
      'v_ls = ((parts[2] & 0xFFFF) << 16) | (parts[3] & 0xFFFF)',
      'ver_str = ".".join(str(x) for x in parts)',
      'fixed_info = struct.pack("<13I", 0xFEEF04BD, 0x00010000, v_ms, v_ls, v_ms, v_ls, 0x3F, 0, 0x00040004, 0x00000001, 0, 0, 0)',
      'strings = [',
      '    ("CompanyName", "SimMaster Contributors"),',
      '    ("FileDescription", "SimMaster"),',
      '    ("FileVersion", ver_str),',
      '    ("InternalName", "SimMaster"),',
      '    ("LegalCopyright", "Copyright (c) SimMaster Contributors"),',
      '    ("OriginalFilename", "SimMaster.exe"),',
      '    ("ProductName", "SimMaster"),',
      '    ("ProductVersion", app_ver),',
      ']',
      'str_nodes = [make_node(k, (v + "\\0").encode("utf-16-le"), True, []) for k, v in strings]',
      'lang_table = make_node("040904B0", b"", True, str_nodes)',
      'sfi = make_node("StringFileInfo", b"", True, [lang_table])',
      'var_trans = make_node("Translation", struct.pack("<HH", 0x0409, 0x04B0), False, [])',
      'vfi = make_node("VarFileInfo", b"", True, [var_trans])',
      'version_blob = make_node("VS_VERSION_INFO", fixed_info, False, [sfi, vfi])',
      '',
      'LANG_EN_US = 0x0409',
      'hupd = kernel32.BeginUpdateResourceW(exe_path, False)',
      'if not hupd:',
      '    raise OSError(f"BeginUpdateResourceW failed: {ctypes.get_last_error()}")',
      'ok_all = False',
      'try:',
      '    for rtype, rname, lang in to_delete:',
      '        name_arg = ctypes.c_void_p(rname) if isinstance(rname, int) else ctypes.c_wchar_p(rname)',
      '        if not kernel32.UpdateResourceW(hupd, ctypes.c_void_p(rtype), name_arg, lang, None, 0):',
      '            raise OSError(f"Failed deleting PE resource ({rtype}, {rname}, {lang}): {ctypes.get_last_error()}")',
      '    for icon_id, blob in icon_blobs:',
      '        buf = ctypes.create_string_buffer(blob, len(blob))',
      '        if not kernel32.UpdateResourceW(hupd, ctypes.c_void_p(3), ctypes.c_void_p(icon_id), LANG_EN_US, buf, len(blob)):',
      '            raise OSError(f"Failed writing RT_ICON #{icon_id}: {ctypes.get_last_error()}")',
      '    grp_buf = ctypes.create_string_buffer(grp_blob, len(grp_blob))',
      '    if not kernel32.UpdateResourceW(hupd, ctypes.c_void_p(14), ctypes.c_void_p(1), LANG_EN_US, grp_buf, len(grp_blob)):',
      '        raise OSError(f"Failed writing RT_GROUP_ICON #1: {ctypes.get_last_error()}")',
      '    ver_buf = ctypes.create_string_buffer(version_blob, len(version_blob))',
      '    if not kernel32.UpdateResourceW(hupd, ctypes.c_void_p(16), ctypes.c_void_p(1), LANG_EN_US, ver_buf, len(version_blob)):',
      '        raise OSError(f"Failed writing RT_VERSION #1: {ctypes.get_last_error()}")',
      '    ok_all = True',
      'finally:',
      '    if not kernel32.EndUpdateResourceW(hupd, not ok_all):',
      '        raise OSError(f"EndUpdateResourceW failed: {ctypes.get_last_error()}")',
      '',
      '# Post-verify every stamped RT_ICON frame matches desktop/resources/icon.ico byte-for-byte',
      'hver = kernel32.LoadLibraryExW(exe_path, None, 0x00000002)',
      'if not hver:',
      '    raise OSError(f"Verification LoadLibraryExW failed: {ctypes.get_last_error()}")',
      'try:',
      '    for icon_id, expected in icon_blobs:',
      '        hr = kernel32.FindResourceW(hver, ctypes.c_void_p(icon_id), ctypes.c_void_p(3))',
      '        if not hr:',
      '            raise RuntimeError(f"Post-check missing RT_ICON #{icon_id}")',
      '        rsize = kernel32.SizeofResource(hver, hr)',
      '        hg = kernel32.LoadResource(hver, hr)',
      '        ptr = kernel32.LockResource(hg)',
      '        actual = ctypes.string_at(ptr, rsize)',
      '        if actual != expected:',
      '            raise RuntimeError(f"Post-check RT_ICON #{icon_id} byte mismatch")',
      'finally:',
      '    kernel32.FreeLibrary(hver)',
      'print(f"win32-UpdateResourceW ({count} icon frames verified, sha256={hashlib.sha256(ico_data).hexdigest()[:12]})")',
    ].join('\n');

    const res = spawnSync(py.bin, [...py.prefixArgs, '-c', pyCode, exePath, iconIcoPath, appVersion], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    if (res.status !== 0) {
      throw new Error(`Windows PE icon/version stamping failed: ${(res.stderr || res.stdout || '').trim()}`);
    }
    const detail = (res.stdout || '').trim();
    console.log(`[package-desktop] Stamped PE icon & metadata into ${path.basename(exePath)} via ${detail}`);
    return detail;
  }

  const rceditBin = resolveRceditBin();
  if (rceditBin) {
    const res = spawnSync(
      rceditBin,
      [
        exePath,
        '--set-icon', iconIcoPath,
        '--set-version-string', 'ProductName', 'SimMaster',
        '--set-version-string', 'FileDescription', 'SimMaster',
        '--set-version-string', 'CompanyName', 'SimMaster Contributors',
        '--set-version-string', 'OriginalFilename', 'SimMaster.exe',
        '--set-version-string', 'InternalName', 'SimMaster',
        '--set-file-version', appVersion,
        '--set-product-version', appVersion,
      ],
      { stdio: 'inherit', windowsHide: true },
    );
    if (res.status !== 0) {
      throw new Error(`rcedit failed with exit code ${res.status}`);
    }
    console.log(`[package-desktop] Stamped PE icon & metadata into ${path.basename(exePath)} via rcedit (${rceditBin})`);
    return 'rcedit';
  }

  warnYellow(
    `[package-desktop] WARNING: Cross-host PE stamping skipped on ${process.platform} (install rcedit or package Windows on a Windows host to stamp SimMaster.exe icon).`,
  );
  return 'skipped';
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

async function assertCloudflarePagesFileSizeLimit(rootDir, maxBytes = CF_PAGES_MAX_FILE_BYTES) {
  const violations = [];
  let fileCount = 0;
  let largestFile = null;

  async function scan(curDir) {
    const entries = await fs.readdir(curDir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(curDir, entry.name);
      if (entry.isDirectory()) {
        await scan(full);
      } else if (entry.isFile()) {
        const st = await fs.stat(full);
        const rel = path.relative(rootDir, full).replace(/\\/g, '/');
        fileCount += 1;
        if (!largestFile || st.size > largestFile.size) {
          largestFile = { rel, size: st.size };
        }
        if (st.size > maxBytes) {
          violations.push({ rel, size: st.size });
        }
      }
    }
  }

  await scan(rootDir);

  if (violations.length > 0) {
    violations.sort((a, b) => b.size - a.size);
    const details = violations
      .map((v) => `  - ${v.rel}: ${formatMB(v.size)} (${v.size} bytes)`)
      .join('\n');
    throw new Error(
      `Cloudflare Pages single-file size limit exceeded (max ${formatMB(maxBytes)} / ${maxBytes} bytes):\n${details}`,
    );
  }

  return { fileCount, largestFile };
}

async function assertTrueZipMagic(zipPath) {
  const fh = await fs.open(zipPath, 'r');
  try {
    const header = Buffer.alloc(4);
    const { bytesRead } = await fh.read(header, 0, 4, 0);
    const matches =
      bytesRead === 4 &&
      header[0] === ZIP_LOCAL_FILE_HEADER_MAGIC[0] &&
      header[1] === ZIP_LOCAL_FILE_HEADER_MAGIC[1] &&
      header[2] === ZIP_LOCAL_FILE_HEADER_MAGIC[2] &&
      header[3] === ZIP_LOCAL_FILE_HEADER_MAGIC[3];
    if (!matches) {
      const gotHex = Array.from(header.subarray(0, bytesRead))
        .map((b) => b.toString(16).padStart(2, '0').toUpperCase())
        .join(' ');
      throw new Error(
        `ZIP magic check failed for ${zipPath}: expected PK\\x03\\x04 (50 4B 03 04), got [${gotHex || 'empty'}]`,
      );
    }
  } finally {
    await fh.close();
  }
}

async function createZipArchive(srcDir, destZip, { posixExec = false } = {}) {
  await fs.mkdir(path.dirname(destZip), { recursive: true });
  const tmpZip = path.join(path.dirname(destZip), `.${path.basename(destZip)}.tmp-${Date.now()}`);
  await fs.rm(tmpZip, { force: true });

  const py = resolvePythonCommand();
  const pyCode = [
    'import os, shutil, stat, sys, zipfile',
    'src, out, posix_flag = sys.argv[1], sys.argv[2], sys.argv[3] == "1"',
    'EXACT_EXEC_NAMES = {',
    '    "SimMaster", "SimMaster.Engine", "SimMaster.OpenOcd", "SimRender",',
    '    "chrome_crashpad_handler", "chrome-sandbox",',
    '    "renode", "renode-test", "dotnet", "mono", "dxc", "glslangValidator",',
    '    "usbip_attach.py",',
    '}',
    'BIN_MAGICS = (b"\\x7fELF", b"\\xfe\\xed\\xfa\\xce", b"\\xfe\\xed\\xfa\\xcf", b"\\xce\\xfa\\xed\\xfe", b"\\xcf\\xfa\\xed\\xfe", b"\\xca\\xfe\\xba\\xbe")',
    'def is_exec_entry(full_path, rel_posix, st):',
    '    name = os.path.basename(rel_posix)',
    '    if name in EXACT_EXEC_NAMES or name.endswith(".sh"):',
    '        return True',
    '    if "/Contents/MacOS/" in ("/" + rel_posix):',
    '        return True',
    '    in_renode = rel_posix.startswith("resources/runtime/renode/") or "/renode/" in ("/" + rel_posix)',
    '    if in_renode and (name.lower().startswith("renode") or "." not in name):',
    '        return True',
    '    if os.name != "nt" and (st.st_mode & 0o111) != 0:',
    '        return True',
    '    if "." not in name or in_renode or rel_posix.startswith("resources/runtime/engine/") or rel_posix.startswith("resources/runtime/render/"):',
    '        try:',
    '            with open(full_path, "rb") as probe:',
    '                head = probe.read(4)',
    '            if head[:2] == b"#!" or head in BIN_MAGICS:',
    '                return True',
    '        except OSError:',
    '            pass',
    '    return False',
    '',
    'with zipfile.ZipFile(out, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:',
    '    for root, dirs, files in os.walk(src):',
    '        dirs.sort()',
    '        files.sort()',
    '        for name in files:',
    '            full = os.path.join(root, name)',
    '            rel = os.path.relpath(full, src).replace(os.sep, "/")',
    '            if os.path.islink(full) and posix_flag:',
    '                target = os.readlink(full)',
    '                zi = zipfile.ZipInfo(rel)',
    '                zi.create_system = 3',
    '                zi.compress_type = zipfile.ZIP_DEFLATED',
    '                zi.external_attr = (0o120777 << 16)',
    '                zf.writestr(zi, target.encode("utf-8"))',
    '                continue',
    '            if posix_flag:',
    '                st = os.stat(full)',
    '                zi = zipfile.ZipInfo.from_file(full, rel)',
    '                zi.compress_type = zipfile.ZIP_DEFLATED',
    '                zi.create_system = 3',
    '                mode = 0o100755 if is_exec_entry(full, rel, st) else 0o100644',
    '                zi.external_attr = (mode << 16)',
    '                with open(full, "rb") as src_f, zf.open(zi, "w") as dst_f:',
    '                    shutil.copyfileobj(src_f, dst_f, 1024 * 1024)',
    '            else:',
    '                zf.write(full, rel, compress_type=zipfile.ZIP_DEFLATED)',
  ].join('\n');

  try {
    const pyRes = spawnSync(py.bin, [...py.prefixArgs, '-c', pyCode, srcDir, tmpZip, posixExec ? '1' : '0'], {
      stdio: 'inherit',
      windowsHide: true,
    });
    if (pyRes.status !== 0 || !exists(tmpZip)) {
      throw new Error(`Python zipfile failed while creating ${destZip} (exit=${pyRes.status}).`);
    }

    // Hard post-check gate: verify PK\x03\x04 local file header before publishing
    await assertTrueZipMagic(tmpZip);

    await fs.rm(destZip, { force: true });
    await fs.rename(tmpZip, destZip);

    // Re-verify published destination archive magic header
    await assertTrueZipMagic(destZip);
  } finally {
    await fs.rm(tmpZip, { force: true }).catch(() => {});
  }
}

export async function publishUnpackedArtifact(stageDir, unpackedRoot, baseName, label = 'unpacked artifact') {
  await fs.mkdir(unpackedRoot, { recursive: true });
  const maxAttempts = 99;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const dirName = attempt === 1 ? baseName : `${baseName}-${attempt}`;
    const targetDir = path.join(unpackedRoot, dirName);

    if (exists(targetDir)) {
      // Preserve historical or active unpacked directories; resolve same-minute collisions with -2/-3 suffix.
      continue;
    }

    const tmpSyncDir = path.join(unpackedRoot, `.sync-tmp-${dirName}-${Date.now()}`);
    try {
      try {
        await fs.rename(stageDir, targetDir);
      } catch (err) {
        if (err && err.code === 'EXDEV') {
          await copyDir(stageDir, tmpSyncDir);
          await fs.rename(tmpSyncDir, targetDir);
          await fs.rm(stageDir, { recursive: true, force: true }).catch(() => {});
        } else {
          throw err;
        }
      }
    } catch (err) {
      await fs.rm(tmpSyncDir, { recursive: true, force: true }).catch(() => {});
      if (isLockError(err) || (err && err.code === 'EEXIST')) {
        warnYellow(
          `[package-desktop] WARNING: ${targetDir} is currently unavailable (${err.code}); falling back to next suffix.`,
        );
        continue;
      }
      throw err;
    }

    const now = new Date();
    await fs.utimes(targetDir, now, now).catch(() => {});

    console.log(`[package-desktop] Published ${label} -> ${targetDir}`);
    return { targetDir, suffixIndex: attempt };
  }

  throw new Error(
    `Failed to publish ${label} under ${unpackedRoot}: all ${maxAttempts} suffixes for ${baseName} were occupied.`,
  );
}

async function cleanupObsoleteReleaseArtifacts(releaseDir) {
  if (!exists(releaseDir)) return;

  // Remove obsolete directories (web, builds, electron-builder, legacy release/<rid>/) if unlocked
  for (const dirName of ['web', 'builds', 'electron-builder', ...Object.keys(RID_SPECS)]) {
    const obsoleteDir = path.join(releaseDir, dirName);
    if (!exists(obsoleteDir)) continue;
    try {
      await fs.rm(obsoleteDir, { recursive: true, force: true });
      console.log(`[package-desktop] Cleaned obsolete directory -> ${obsoleteDir}`);
    } catch (err) {
      if (isLockError(err)) {
        warnYellow(
          `[package-desktop] WARNING: Obsolete ${obsoleteDir} is locked (${err.code}); leaving running copy intact.`,
        );
      } else {
        throw err;
      }
    }
  }

  const entries = await fs.readdir(releaseDir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(releaseDir, entry.name);
    const lower = entry.name.toLowerCase();
    const isObsoleteRootFile =
      entry.isFile() &&
      (/^LATEST-.+\.txt$/i.test(entry.name) ||
        lower === 'sha256sums.txt' ||
        lower.endsWith('.zip') ||
        lower.endsWith('.tar.gz') ||
        lower.endsWith('.dmg') ||
        lower.endsWith('.appimage'));
    const isLeftoverHiddenTemp =
      entry.isDirectory() &&
      (entry.name.startsWith('.desktop-staging-') ||
        entry.name.startsWith('.sync-tmp-') ||
        /-old-\d+$/.test(entry.name));

    if (isObsoleteRootFile || isLeftoverHiddenTemp) {
      await fs.rm(full, { recursive: entry.isDirectory(), force: true }).catch((err) => {
        if (isLockError(err)) {
          warnYellow(`[package-desktop] WARNING: Could not remove obsolete ${full} (${err.code}); skipped.`);
        }
      });
    }
  }

  // Keep release/dist/ 100% pure: remove any nested directories or non-zip / non-SHA256SUMS files
  const distDir = path.join(releaseDir, 'dist');
  if (exists(distDir)) {
    const distEntries = await fs.readdir(distDir, { withFileTypes: true });
    for (const entry of distEntries) {
      const full = path.join(distDir, entry.name);
      const lower = entry.name.toLowerCase();
      const isAllowedDistFile = entry.isFile() && (lower.endsWith('.zip') || entry.name === 'SHA256SUMS.txt');
      if (entry.isDirectory() || !isAllowedDistFile) {
        try {
          await fs.rm(full, { recursive: entry.isDirectory(), force: true });
          console.log(`[package-desktop] Cleaned non-dist entry -> ${full}`);
        } catch (err) {
          if (isLockError(err)) {
            warnYellow(`[package-desktop] WARNING: Could not remove ${full} from release/dist/ (${err.code}); skipped.`);
          } else {
            throw err;
          }
        }
      }
    }
  }

  // Inside release/unpacked/, clean only hidden temp/backup directories (never delete historical versions)
  const unpackedDir = path.join(releaseDir, 'unpacked');
  if (exists(unpackedDir)) {
    const unpackedEntries = await fs.readdir(unpackedDir, { withFileTypes: true });
    for (const entry of unpackedEntries) {
      if (
        entry.isDirectory() &&
        entry.name.startsWith('.') &&
        (entry.name.startsWith('.sync-tmp-') || /-old-\d+$/.test(entry.name))
      ) {
        await fs.rm(path.join(unpackedDir, entry.name), { recursive: true, force: true }).catch(() => {});
      }
    }
  }
}

export async function pruneOldDistArchives(distDir, matchRegex, keepFileName) {
  if (!exists(distDir)) return;
  const entries = await fs.readdir(distDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (entry.name === keepFileName) continue;
    if (matchRegex.test(entry.name)) {
      const oldPath = path.join(distDir, entry.name);
      try {
        await fs.rm(oldPath, { force: true });
        console.log(`[package-desktop] Removed older archive -> ${oldPath}`);
      } catch (err) {
        if (isLockError(err)) {
          warnYellow(`[package-desktop] WARNING: Could not remove older archive ${oldPath} (${err.code}); skipped.`);
        } else {
          throw err;
        }
      }
    }
  }
}

async function pruneStaleDistArchives(distDir, releaseVer) {
  if (!exists(distDir)) return;
  const currentBatchRe = new RegExp(`^SimMaster-${escapeRegex(releaseVer)}-.+\\.zip$`, 'i');
  const entries = await fs.readdir(distDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.zip')) continue;
    if (currentBatchRe.test(entry.name)) continue;
    const oldPath = path.join(distDir, entry.name);
    try {
      await fs.rm(oldPath, { force: true });
      console.log(`[package-desktop] Removed stale archive -> ${oldPath}`);
    } catch (err) {
      if (isLockError(err)) {
        warnYellow(`[package-desktop] WARNING: Could not remove stale archive ${oldPath} (${err.code}); skipped.`);
      } else {
        throw err;
      }
    }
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

async function writeSha256Sums(distDir) {
  await fs.mkdir(distDir, { recursive: true });
  const entries = await fs.readdir(distDir, { withFileTypes: true });
  const zipFiles = entries
    .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.zip'))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));

  const lines = [];
  for (const name of zipFiles) {
    const full = path.join(distDir, name);
    await assertTrueZipMagic(full);
    const digest = await sha256File(full);
    lines.push(`${digest}  ${name}`);
  }

  const outPath = path.join(distDir, 'SHA256SUMS.txt');
  const tmpPath = path.join(distDir, `.SHA256SUMS.txt.tmp-${Date.now()}`);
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

async function copyMujocoFiles(mujocoSrc, mujocoDst, spec) {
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
  }
}

export async function stageDesktopRuntimes({ stageDir, sources, spec }) {
  const runtimeRoot = path.join(stageDir, 'resources', 'runtime');
  const engineDst = path.join(runtimeRoot, 'engine');
  const simRenderDst = path.join(runtimeRoot, 'render');
  const renodeDst = path.join(runtimeRoot, 'renode');
  const scriptsDst = path.join(runtimeRoot, 'scripts');
  const mujocoDst = path.join(runtimeRoot, 'mujoco');

  let engineBundled = false;
  if (sources.engineSource) {
    await copyDir(
      sources.engineSource,
      engineDst,
      makeEngineStageFilter(sources.engineSource, spec),
    );
    engineBundled = true;
  }
  if (sources.simRenderDir) {
    await copyDir(sources.simRenderDir, simRenderDst, makeSimRenderStageFilter(sources.simRenderDir));
  }
  if (sources.renodeDir) {
    await copyDir(sources.renodeDir, renodeDst);
  }
  if (sources.usbipAttachScript) {
    await fs.mkdir(scriptsDst, { recursive: true });
    await fs.copyFile(sources.usbipAttachScript, path.join(scriptsDst, 'usbip_attach.py'));
  }
  await copyMujocoFiles(sources.mujocoDir, mujocoDst, spec);

  return {
    engineDst,
    simRenderDst,
    renodeDst,
    scriptsDst,
    mujocoDst,
    engineBundled,
  };
}

export async function copyDesktopIcons(sources, appDir) {
  const iconsDst = path.join(appDir, 'icons');
  await fs.mkdir(iconsDst, { recursive: true });
  if (sources.iconIco && exists(sources.iconIco)) {
    await fs.copyFile(sources.iconIco, path.join(iconsDst, 'icon.ico'));
  }
  if (sources.iconPng && exists(sources.iconPng)) {
    await fs.copyFile(sources.iconPng, path.join(iconsDst, 'icon.png'));
  }
  return iconsDst;
}

export async function writeComplianceNotices(stageDir, sources = {}) {
  const licensesDst = path.join(stageDir, 'licenses');
  await fs.mkdir(licensesDst, { recursive: true });

  const rootLicensePath = path.join(stageDir, 'LICENSE');
  const rootThirdPartyPath = path.join(stageDir, 'THIRD-PARTY-LICENSES.md');
  const electronLicenseDst = path.join(licensesDst, 'electron-LICENSE.txt');
  const electronDistLicense = sources.electronDist
    ? path.join(sources.electronDist, 'LICENSE')
    : null;

  // 1. Preserve Electron's own MIT license under licenses/electron-LICENSE.txt before writing SimMaster's root LICENSE
  if (electronDistLicense && exists(electronDistLicense)) {
    await fs.copyFile(electronDistLicense, electronLicenseDst);
  } else if (exists(rootLicensePath) && !exists(electronLicenseDst)) {
    const existingRootLicense = await fs.readFile(rootLicensePath, 'utf8');
    const projectLicenseContent =
      sources.licenseFile && exists(sources.licenseFile)
        ? await fs.readFile(sources.licenseFile, 'utf8')
        : null;
    if (projectLicenseContent === null || existingRootLicense !== projectLicenseContent) {
      await fs.writeFile(electronLicenseDst, existingRootLicense, 'utf8');
    }
  }

  // 2. Move Electron's root LICENSES.chromium.html into licenses/chromium.html
  const rootChromiumHtml = path.join(stageDir, 'LICENSES.chromium.html');
  const chromiumHtmlDst = path.join(licensesDst, 'chromium.html');
  const electronDistChromiumHtml = sources.electronDist
    ? path.join(sources.electronDist, 'LICENSES.chromium.html')
    : null;
  if (exists(rootChromiumHtml)) {
    await fs.copyFile(rootChromiumHtml, chromiumHtmlDst);
    await fs.rm(rootChromiumHtml, { force: true });
  } else if (!exists(chromiumHtmlDst) && electronDistChromiumHtml && exists(electronDistChromiumHtml)) {
    await fs.copyFile(electronDistChromiumHtml, chromiumHtmlDst);
  }

  // 3. Keep SimMaster's LICENSE and THIRD-PARTY-LICENSES.md exclusively at app root
  if (!sources.licenseFile || !exists(sources.licenseFile)) {
    throw new Error(`Missing project LICENSE at ${path.join(REPO_ROOT, 'LICENSE')}`);
  }
  await fs.copyFile(sources.licenseFile, rootLicensePath);

  if (!sources.thirdPartyFile || !exists(sources.thirdPartyFile)) {
    throw new Error(`Missing THIRD-PARTY-LICENSES.md at ${path.join(REPO_ROOT, 'THIRD-PARTY-LICENSES.md')}`);
  }
  await fs.copyFile(sources.thirdPartyFile, rootThirdPartyPath);

  // Ensure licenses/ contains ONLY raw third-party license texts (no duplicates or NOTICE.txt)
  await fs.rm(path.join(licensesDst, 'LICENSE'), { force: true });
  await fs.rm(path.join(licensesDst, 'THIRD-PARTY-LICENSES.md'), { force: true });
  await fs.rm(path.join(licensesDst, 'NOTICE.txt'), { force: true });

  // 4. Copy raw third-party license texts into licenses/
  if (sources.koffiDir && exists(path.join(sources.koffiDir, 'LICENSE.txt'))) {
    await fs.copyFile(path.join(sources.koffiDir, 'LICENSE.txt'), path.join(licensesDst, 'koffi-LICENSE.txt'));
  }
  if (sources.mujocoDir && exists(path.join(sources.mujocoDir, 'LICENSE'))) {
    await fs.copyFile(path.join(sources.mujocoDir, 'LICENSE'), path.join(licensesDst, 'mujoco-LICENSE.txt'));
  }
  return licensesDst;
}

export async function packageWebRelease(sources, opts, releaseVer) {
  if (!sources.webSource) {
    throw new Error('Web build not found (expected build/web/). Run web build first.');
  }
  const distDir = path.join(opts.releaseDir, 'dist');
  const unpackedRoot = path.join(opts.releaseDir, 'unpacked');
  const webBaseName = `SimMaster-${releaseVer}-web`;
  const zipName = `${webBaseName}.zip`;
  const destZip = path.join(distDir, zipName);
  const stageDir = path.join(DESKTOP_BUILD_ROOT, `stage-web-${Date.now()}`);

  try {
    await fs.mkdir(stageDir, { recursive: true });
    await copyDir(sources.webSource, stageDir);
    const stagedHeaders = path.join(stageDir, '_headers');
    if (!exists(stagedHeaders) && sources.webHeadersFile && exists(sources.webHeadersFile)) {
      await fs.copyFile(sources.webHeadersFile, stagedHeaders);
    }
    if (sources.sharedAssets) {
      await copyDir(sources.sharedAssets, path.join(stageDir, 'assets'));
    }
    if (sources.licenseFile && exists(sources.licenseFile)) {
      await fs.copyFile(sources.licenseFile, path.join(stageDir, 'LICENSE'));
    }
    if (sources.thirdPartyFile && exists(sources.thirdPartyFile)) {
      await fs.copyFile(sources.thirdPartyFile, path.join(stageDir, 'THIRD-PARTY-LICENSES.md'));
    }
    const stagedIndex = path.join(stageDir, 'index.html');
    if (!exists(stagedIndex)) {
      throw new Error(`Web release verification failed: missing ${stagedIndex}`);
    }
    if (!exists(stagedHeaders) || (await fs.stat(stagedHeaders)).size === 0) {
      throw new Error(
        `Web release verification failed: missing non-empty _headers beside index.html in ${stageDir}`,
      );
    }
    for (const legalFile of ['LICENSE', 'THIRD-PARTY-LICENSES.md']) {
      const legalPath = path.join(stageDir, legalFile);
      if (!exists(legalPath) || (await fs.stat(legalPath)).size === 0) {
        throw new Error(`Web release verification failed: missing non-empty ${legalPath}`);
      }
    }
    await verifyNoRepoScriptsBundled(stageDir, { checkResourcesApp: false });
    const cfSizeStats = await assertCloudflarePagesFileSizeLimit(stageDir);
    const largestSummary = cfSizeStats.largestFile
      ? `largest: ${cfSizeStats.largestFile.rel} ${formatMB(cfSizeStats.largestFile.size)}`
      : 'empty';
    console.log(
      `[package-desktop] Verified Cloudflare Pages <= 25 MiB/file gate (${cfSizeStats.fileCount} files; ${largestSummary})`,
    );

    if (!opts.skipZip || opts.webOnly) {
      await fs.mkdir(distDir, { recursive: true });
      await createZipArchive(stageDir, destZip, { posixExec: false });
      await pruneOldDistArchives(distDir, /^SimMaster-.+-web\.zip$/i, zipName);
      const stat = await fs.stat(destZip);
      console.log(
        `[package-desktop] Created web archive -> ${destZip} (${formatMB(stat.size)}, verified PK\\x03\\x04 + _headers + <= 25 MiB/file)`,
      );
    }

    await publishUnpackedArtifact(stageDir, unpackedRoot, webBaseName, 'unpacked web');
    return destZip;
  } finally {
    if (exists(stageDir)) {
      await fs.rm(stageDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

async function findFilesByBasename(rootDir, targetLower) {
  const matches = [];
  async function walk(curDir) {
    if (!exists(curDir)) return;
    const entries = await fs.readdir(curDir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(curDir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile() && entry.name.toLowerCase() === targetLower) {
        matches.push(path.relative(rootDir, full).replace(/\\/g, '/'));
      }
    }
  }
  await walk(rootDir);
  matches.sort((a, b) => a.localeCompare(b));
  return matches;
}

export async function verifyStandaloneDesktopStage(stageDir, { spec, sources = {} } = {}) {
  await verifyNoRepoScriptsBundled(stageDir);

  const stagedEngineDir = path.join(stageDir, 'resources', 'runtime', 'engine');
  if (exists(stagedEngineDir)) {
    if (!isSelfContainedEngineDir(stagedEngineDir, spec)) {
      throw new Error(`Standalone verification failed: ${stagedEngineDir} is not a self-contained .NET 8 publish.`);
    }
    const nestedEngineRuntime = path.join(stagedEngineDir, 'runtime');
    if (exists(nestedEngineRuntime)) {
      throw new Error(
        `Package deduplication verification failed: unexpected nested engine runtime directory at ${nestedEngineRuntime}`,
      );
    }
    const engineTopEntries = await fs.readdir(stagedEngineDir, { withFileTypes: true });
    for (const entry of engineTopEntries) {
      if (!entry.isFile()) continue;
      const lower = entry.name.toLowerCase();
      if (
        DUPLICATE_ENGINE_MUJOCO_RE.test(lower) ||
        (spec?.mujocoLib && (lower === spec.mujocoLib.toLowerCase() || lower.startsWith(`${spec.mujocoLib.toLowerCase()}.`)))
      ) {
        throw new Error(
          `Package deduplication verification failed: unexpected duplicate MuJoCo library at ${path.join(stagedEngineDir, entry.name)}`,
        );
      }
    }
  }

  const stagedRenodeDir = path.join(stageDir, 'resources', 'runtime', 'renode');
  if (exists(stagedRenodeDir)) {
    if (!isCompleteRenodeRuntimeDir(stagedRenodeDir, spec)) {
      throw new Error(
        `Standalone verification failed: ${stagedRenodeDir} is missing SimMaster.RenodePlugins.dll, f407.repl, h723.repl, or scripts/monitor.py.`,
      );
    }
    if (!hasArmMTranslatorIfPlatformLibPresent(stagedRenodeDir)) {
      throw new Error(
        `Standalone verification failed: ${stagedRenodeDir} is missing required ARM Cortex-M translator (translate-arm-m-le.so).`,
      );
    }
  }

  // Canonical usbip_attach.py MUST exist EXACTLY ONCE across the entire staged desktop tree
  const expectedAttachRel = 'resources/runtime/scripts/usbip_attach.py';
  const attachMatches = await findFilesByBasename(stageDir, 'usbip_attach.py');
  if (attachMatches.length !== 1 || attachMatches[0] !== expectedAttachRel) {
    throw new Error(
      `Standalone verification failed: expected usbip_attach.py exactly once at ${expectedAttachRel}, found [${attachMatches.join(', ') || 'none'}].`,
    );
  }
  const stagedAttachPy = path.join(stageDir, 'resources', 'runtime', 'scripts', 'usbip_attach.py');
  if (fsSync.statSync(stagedAttachPy).size === 0) {
    throw new Error(`Standalone verification failed: empty ${stagedAttachPy}`);
  }
  const legacySensorsDir = path.join(stageDir, 'resources', 'runtime', 'sensors');
  if (exists(legacySensorsDir)) {
    throw new Error(
      `Package layout verification failed: obsolete runtime/sensors/ directory exists at ${legacySensorsDir}`,
    );
  }

  if (sources.mujocoDir) {
    const stagedMujocoLib = path.join(stageDir, 'resources', 'runtime', 'mujoco', spec.mujocoLib);
    if (!exists(stagedMujocoLib) || fsSync.statSync(stagedMujocoLib).size === 0) {
      throw new Error(`Standalone verification failed: missing non-empty ${stagedMujocoLib}`);
    }
  }

  const stagedSimRenderDir = path.join(stageDir, 'resources', 'runtime', 'render');
  const stagedSimRenderBin = path.join(
    stagedSimRenderDir,
    spec.platformDir === 'windows' ? 'SimRender.exe' : 'SimRender',
  );
  if (exists(stagedSimRenderBin)) {
    for (const forbiddenSubdir of ['assets', 'cmake', 'out']) {
      const forbiddenPath = path.join(stagedSimRenderDir, forbiddenSubdir);
      if (exists(forbiddenPath)) {
        throw new Error(
          `Package deduplication verification failed: unexpected SimRender directory at ${forbiddenPath}`,
        );
      }
    }
    const sharedFieldGlb = path.join(
      stageDir,
      'resources',
      'app',
      'web',
      'assets',
      'arenas',
      'rmuc2027_7v7',
      'field.glb',
    );
    if (exists(sharedFieldGlb)) {
      console.log('[package-desktop] Verified SimRender uses shared resources/app/web/assets/ (no duplicate runtime/render/assets/).');
    } else {
      warnYellow(
        `[package-desktop] WARNING: SimRender binary is bundled, but shared arena asset was not found at ${sharedFieldGlb}.`,
      );
    }
  }

  // Clean resources/ and root layout checks
  const appDir = path.join(stageDir, 'resources', 'app');
  const legacyAppResources = path.join(appDir, 'resources');
  if (exists(legacyAppResources)) {
    throw new Error(
      `Package layout verification failed: unexpected nested ${legacyAppResources} (window icons belong in resources/app/icons/)`,
    );
  }
  if (exists(appDir)) {
    const iconsDir = path.join(appDir, 'icons');
    const hasIcon =
      exists(path.join(iconsDir, 'icon.ico')) || exists(path.join(iconsDir, 'icon.png'));
    if (!hasIcon) {
      throw new Error(`Package layout verification failed: missing desktop icons under ${iconsDir}`);
    }
  }
  const legacyLauncher = path.join(stageDir, 'Launch-SimMaster.cmd');
  if (exists(legacyLauncher)) {
    throw new Error(`Package layout verification failed: unexpected root launcher ${legacyLauncher}`);
  }
  const legacyRootManifest = path.join(stageDir, 'package-manifest.json');
  if (exists(legacyRootManifest)) {
    throw new Error(
      `Package layout verification failed: ${legacyRootManifest} must be stored at resources/package-manifest.json`,
    );
  }
  const stagedManifest = path.join(stageDir, 'resources', 'package-manifest.json');
  if (!exists(stagedManifest) || fsSync.statSync(stagedManifest).size === 0) {
    throw new Error(`Package layout verification failed: missing non-empty ${stagedManifest}`);
  }

  // Clean root LICENSE + THIRD-PARTY-LICENSES.md and raw third-party texts inside licenses/
  const rootLicense = path.join(stageDir, 'LICENSE');
  if (!exists(rootLicense) || fsSync.statSync(rootLicense).size === 0) {
    throw new Error(`License layout verification failed: missing non-empty root LICENSE at ${rootLicense}`);
  }
  const rootThirdParty = path.join(stageDir, 'THIRD-PARTY-LICENSES.md');
  if (!exists(rootThirdParty) || fsSync.statSync(rootThirdParty).size === 0) {
    throw new Error(
      `License layout verification failed: missing non-empty root THIRD-PARTY-LICENSES.md at ${rootThirdParty}`,
    );
  }
  for (const forbiddenInner of ['LICENSE', 'THIRD-PARTY-LICENSES.md', 'NOTICE.txt']) {
    const forbiddenPath = path.join(stageDir, 'licenses', forbiddenInner);
    if (exists(forbiddenPath)) {
      throw new Error(
        `License layout verification failed: ${forbiddenPath} must not exist inside licenses/ (keep LICENSE & THIRD-PARTY-LICENSES.md at root and only raw third-party texts in licenses/)`,
      );
    }
  }
  const rootChromiumHtml = path.join(stageDir, 'LICENSES.chromium.html');
  if (exists(rootChromiumHtml)) {
    throw new Error(
      `License layout verification failed: root ${rootChromiumHtml} must be moved to licenses/chromium.html`,
    );
  }
  if (sources.electronDist && exists(path.join(sources.electronDist, 'LICENSES.chromium.html'))) {
    const stagedChromiumHtml = path.join(stageDir, 'licenses', 'chromium.html');
    if (!exists(stagedChromiumHtml) || fsSync.statSync(stagedChromiumHtml).size === 0) {
      throw new Error(`License layout verification failed: missing non-empty ${stagedChromiumHtml}`);
    }
  }
  if (sources.electronDist && exists(path.join(sources.electronDist, 'LICENSE'))) {
    const stagedElectronLicense = path.join(stageDir, 'licenses', 'electron-LICENSE.txt');
    if (!exists(stagedElectronLicense) || fsSync.statSync(stagedElectronLicense).size === 0) {
      throw new Error(`License layout verification failed: missing non-empty ${stagedElectronLicense}`);
    }
  }
}

async function finalizeDesktopStage(stageDir, opts, sources, appVersion, releaseVer) {
  const { rid, spec, releaseDir, skipZip } = opts;
  const distDir = path.join(releaseDir, 'dist');
  const unpackedRoot = path.join(releaseDir, 'unpacked');
  const unpackedBaseName = `SimMaster-${releaseVer}-${rid}`;

  // 1. Ensure official window icon assets are in resources/app/icons/
  const appDir = path.join(stageDir, 'resources', 'app');
  await copyDesktopIcons(sources, appDir);

  // 2. Trim unused Electron locales (keep ONLY zh-CN.pak, zh-TW.pak, en-US.pak)
  const trimStats = await trimElectronLocales(stageDir);
  if (trimStats.removedFiles > 0) {
    console.log(
      `[package-desktop] Trimmed ${trimStats.removedFiles} unused Electron locales (saved ${formatMB(trimStats.removedBytes)}; kept ${trimStats.keptFiles.join(', ')})`,
    );
  }

  // 3. Stamp official PE icon & version metadata on Windows executable
  if (spec.platformDir === 'windows') {
    const exePath = path.join(stageDir, spec.exeName);
    stampWindowsPeResources(exePath, sources.iconIco, appVersion);
  }

  // 4. Strict layout, license, deduplication, and standalone runtime completeness checks
  await verifyStandaloneDesktopStage(stageDir, { spec, sources });
  console.log('[package-desktop] Verified standalone engine, complete Renode, deduplicated runtimes, single resources/runtime/scripts/usbip_attach.py, clean licenses/, and zero repo scripts bundled.');

  // 5. Create true DEFLATE ZIP into pure release/dist/ before publishing unpacked desktop folder
  if (!skipZip) {
    await fs.mkdir(distDir, { recursive: true });
    const archiveName = `${unpackedBaseName}.zip`;
    const archivePath = path.join(distDir, archiveName);
    const oldRidPattern = new RegExp(`^SimMaster-.+-${escapeRegex(rid)}\\.(zip|tar\\.gz|dmg|AppImage)$`, 'i');
    await createZipArchive(stageDir, archivePath, { posixExec: spec.isPosixTarget });
    await pruneOldDistArchives(distDir, oldRidPattern, archiveName);
    const st = await fs.stat(archivePath);
    console.log(
      `[package-desktop] Created desktop archive -> ${archivePath} (${formatMB(st.size)}, verified PK\\x03\\x04${spec.isPosixTarget ? ', POSIX 0755 exec bits' : ''})`,
    );
  }

  // 6. Publish unpacked desktop 1:1 into release/unpacked/SimMaster-<ver>-<rid>/ (falling back to -2/-3 only if locked)
  await publishUnpackedArtifact(stageDir, unpackedRoot, unpackedBaseName, 'unpacked desktop');
}

async function tryRunElectronBuilder(ebBin, opts, sources, appVersion, releaseVer) {
  const { rid, spec } = opts;
  const ebWorkDir = path.join(DESKTOP_BUILD_ROOT, `eb-${rid}-${Date.now()}`);
  const ebOutDir = path.join(ebWorkDir, 'out');
  const stageDir = path.join(DESKTOP_BUILD_ROOT, `stage-${rid}-${Date.now()}`);
  const resolvedConfigPath = path.join(ebWorkDir, 'electron-builder.resolved.json');
  await fs.mkdir(ebOutDir, { recursive: true });

  const extraResources = [
    { from: sources.webSource, to: 'app/web', filter: ['**/*'] },
  ];
  if (sources.sharedAssets) {
    extraResources.push({ from: sources.sharedAssets, to: 'app/web/assets', filter: ['**/*'] });
  }
  if (sources.engineSource) {
    extraResources.push({
      from: sources.engineSource,
      to: 'runtime/engine',
      filter: getEngineElectronBuilderFilter(spec),
    });
  }
  if (sources.simRenderDir) {
    extraResources.push({
      from: sources.simRenderDir,
      to: 'runtime/render',
      filter: [
        '**/*',
        '!cmake',
        '!cmake/**',
        '!out',
        '!out/**',
        '!assets',
        '!assets/**',
        '!CMakeCache.txt',
        '!CMakeFiles/**',
        '!_deps/**',
        '!**/*.pdb',
      ],
    });
  }
  if (sources.renodeDir) {
    extraResources.push({ from: sources.renodeDir, to: 'runtime/renode', filter: ['**/*'] });
  }
  if (sources.usbipAttachScript) {
    extraResources.push({
      from: path.dirname(sources.usbipAttachScript),
      to: 'runtime/scripts',
      filter: ['usbip_attach.py'],
    });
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
    directories: { app: '.', buildResources: 'resources', output: ebOutDir },
    electronLanguages: ['en-US', 'zh-CN', 'zh-TW'],
    extraResources,
    win: {
      icon: 'resources/icon.ico',
      extraResources: [],
      files: [`node_modules/koffi/build/koffi/${spec.koffiAbi}/**/*`],
      target: [{ target: 'dir', arch: ['x64'] }],
    },
    linux: {
      icon: 'resources/icon.png',
      extraResources: [],
      files: [`node_modules/koffi/build/koffi/${spec.koffiAbi}/**/*`],
      target: [{ target: 'dir', arch: ['x64'] }],
    },
    mac: {
      icon: 'resources/icon.png',
      extraResources: [],
      files: [`node_modules/koffi/build/koffi/${spec.koffiAbi}/**/*`],
      target: [{ target: 'dir', arch: ['arm64'] }],
    },
  };

  try {
    await fs.writeFile(resolvedConfigPath, JSON.stringify(resolvedConfig, null, 2), 'utf8');
    const ebArgs = ['--config', resolvedConfigPath, spec.ebPlatformFlag, spec.ebArchFlag, '--dir'];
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
    if (!exists(unpackedSrc)) {
      throw new Error(`electron-builder did not produce expected directory ${unpackedSrc}`);
    }

    await fs.rename(unpackedSrc, stageDir);
    await copyMujocoFiles(
      sources.mujocoDir,
      path.join(stageDir, 'resources', 'runtime', 'mujoco'),
      spec,
    );
    await writeComplianceNotices(stageDir, sources);
    await fs.writeFile(
      path.join(stageDir, 'resources', 'package-manifest.json'),
      JSON.stringify(
        {
          version: appVersion,
          releaseVersion: releaseVer,
          rid,
          packagedAtIso: new Date().toISOString(),
          webSource: path.relative(REPO_ROOT, sources.webSource).replace(/\\/g, '/'),
          engineBundled: Boolean(sources.engineSource),
          simRenderBundled: Boolean(sources.simRenderDir),
          simRenderSharedAssets: Boolean(sources.simRenderDir),
          renodeBundled: Boolean(sources.renodeDir),
          mujocoBundled: Boolean(sources.mujocoDir),
          deduplicatedRuntime: true,
          keptLocales: Array.from(ALLOWED_ELECTRON_LOCALES).sort((a, b) => a.localeCompare(b)),
          repoScriptsExcluded: true,
        },
        null,
        2,
      ),
      'utf8',
    );
    await finalizeDesktopStage(stageDir, opts, sources, appVersion, releaseVer);
  } finally {
    await fs.rm(ebWorkDir, { recursive: true, force: true }).catch(() => {});
    if (exists(stageDir)) {
      await fs.rm(stageDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

async function runDeterministicAssembler(opts, sources, appVersion, releaseVer) {
  const { rid, spec } = opts;
  const stageDir = path.join(DESKTOP_BUILD_ROOT, `stage-${rid}-${Date.now()}`);

  if (!exists(sources.electronDist)) {
    throw new Error(`Electron runtime not found at ${sources.electronDist}. Run pnpm install first.`);
  }
  if (!sources.webSource) {
    throw new Error('Web build not found (expected build/web/). Run web build first.');
  }

  try {
    await fs.rm(stageDir, { recursive: true, force: true });
    await fs.mkdir(stageDir, { recursive: true });

    // 1. Electron runtime (exclude default_app.asar and rename executable to SimMaster / SimMaster.exe)
    await copyDir(sources.electronDist, stageDir, (_src, entry) => entry.name !== 'default_app.asar');
    const srcBin = path.join(stageDir, spec.electronBin);
    const dstBin = path.join(stageDir, spec.exeName);
    if (exists(srcBin) && srcBin !== dstBin) {
      await fs.rename(srcBin, dstBin);
    }

    // 2. Desktop shell app code + icons + minimal package.json + koffi prebuild
    const appDir = path.join(stageDir, 'resources', 'app');
    await fs.mkdir(appDir, { recursive: true });
    await copyDir(sources.desktopSrc, path.join(appDir, 'src'), (_src, entry) => !entry.name.endsWith('.d.ts'));
    await copyDesktopIcons(sources, appDir);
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

    // 4. Runtime components (engine, render, renode, scripts, mujoco)
    const {
      engineDst,
      simRenderDst,
      renodeDst,
      scriptsDst,
      mujocoDst,
      engineBundled,
    } = await stageDesktopRuntimes({ stageDir, sources, spec });

    // 5. Compliance notices (root LICENSE + THIRD-PARTY-LICENSES.md, raw third-party texts in licenses/)
    const licensesDst = await writeComplianceNotices(stageDir, sources);
    let rootLegalBytes = 0;
    let rootLegalCount = 0;
    for (const legalFile of ['LICENSE', 'THIRD-PARTY-LICENSES.md']) {
      const p = path.join(stageDir, legalFile);
      if (exists(p)) {
        rootLegalBytes += (await fs.stat(p)).size;
        rootLegalCount += 1;
      }
    }

    // 6. Trim unused Electron locales BEFORE measuring final component sizes
    const trimStats = await trimElectronLocales(stageDir);
    if (trimStats.removedFiles > 0) {
      console.log(
        `[package-desktop] Trimmed ${trimStats.removedFiles} unused Electron locales (saved ${formatMB(trimStats.removedBytes)}; kept ${trimStats.keptFiles.join(', ')})`,
      );
    }

    // 7. Measure exact component sizes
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
    const scriptsTotal = await measureDir(scriptsDst);
    const mujocoTotal = await measureDir(mujocoDst);
    const licensesDirTotal = await measureDir(licensesDst);
    const licensesTotal = {
      bytes: licensesDirTotal.bytes + rootLegalBytes,
      files: licensesDirTotal.files + rootLegalCount,
    };

    const electronRuntimeOnly = {
      bytes: Math.max(
        0,
        stageTotal.bytes -
          appTotal.bytes -
          engineTotal.bytes -
          renderTotal.bytes -
          renodeTotal.bytes -
          scriptsTotal.bytes -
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
          scriptsTotal.files -
          mujocoTotal.files -
          licensesTotal.files,
      ),
    };

    const rows = [
      { name: 'Electron Runtime (trimmed)', bytes: electronRuntimeOnly.bytes, zipEst: Math.round(electronRuntimeOnly.bytes * 0.42), files: electronRuntimeOnly.files },
      { name: 'Desktop App + koffi', bytes: desktopCodeTotal.bytes, zipEst: Math.round(desktopCodeTotal.bytes * 0.42), files: desktopCodeTotal.files },
      { name: 'Web Bundle', bytes: webSourceTotal.bytes, zipEst: Math.round(webSourceTotal.bytes * 0.35), files: webSourceTotal.files },
      { name: 'Shared Assets', bytes: sharedAssetsTotal.bytes, zipEst: Math.round(sharedAssetsTotal.bytes * 0.90), files: sharedAssetsTotal.files },
      { name: 'SimMaster.Engine', bytes: engineTotal.bytes, zipEst: Math.round(engineTotal.bytes * 0.44), files: engineTotal.files },
      { name: 'SimRender', bytes: renderTotal.bytes, zipEst: Math.round(renderTotal.bytes * 0.43), files: renderTotal.files },
      { name: 'Portable Renode', bytes: renodeTotal.bytes, zipEst: Math.round(renodeTotal.bytes * 0.38), files: renodeTotal.files },
      { name: 'Runtime Scripts', bytes: scriptsTotal.bytes, zipEst: Math.round(scriptsTotal.bytes * 0.35), files: scriptsTotal.files },
      { name: 'Portable MuJoCo', bytes: mujocoTotal.bytes, zipEst: Math.round(mujocoTotal.bytes * 0.42), files: mujocoTotal.files },
      { name: 'Licenses', bytes: licensesTotal.bytes, zipEst: Math.round(licensesTotal.bytes * 0.30), files: licensesTotal.files },
    ];

    const totals = printBreakdown(rid, rows);

    await fs.writeFile(
      path.join(stageDir, 'resources', 'package-manifest.json'),
      JSON.stringify(
        {
          version: appVersion,
          releaseVersion: releaseVer,
          rid,
          packagedAtIso: new Date().toISOString(),
          webSource: path.relative(REPO_ROOT, sources.webSource).replace(/\\/g, '/'),
          engineBundled,
          simRenderBundled: renderTotal.files > 0,
          simRenderSharedAssets: renderTotal.files > 0,
          renodeBundled: renodeTotal.files > 0,
          mujocoBundled: mujocoTotal.files > 0,
          deduplicatedRuntime: true,
          keptLocales: trimStats.keptFiles,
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

    // 8. Stamp PE resources, verify zero scripts, write true DEFLATE ZIP, and publish unpacked desktop
    await finalizeDesktopStage(stageDir, opts, sources, appVersion, releaseVer);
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
        '  --version <ver>        Explicit release tag (e.g. v0.14.0 omits timestamp; non-tag dev builds use YYYYMMDD-HHmm-<sha>)',
        '  --skip-zip             Build unpacked directories only; skip creating .zip archives',
        '  --web-only             Package only release/unpacked/SimMaster-<ver>-web/, release/dist/SimMaster-<ver>-web.zip, and SHA256SUMS.txt',
        '  --skip-web             Skip updating release/unpacked/SimMaster-<ver>-web/ and release/dist/SimMaster-<ver>-web.zip',
        '  --no-electron-builder  Force deterministic staging assembler even if electron-builder is installed',
        '  --dry-run              Inspect resolved sources, output layout, and size estimates without writing',
        '  --help, -h             Show this help message',
      ].join('\n'),
    );
    return;
  }

  const pkgJson = JSON.parse(await fs.readFile(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const appVersion = pkgJson.version || '0.1.0';
  const versionInfo = resolveReleaseVersionInfo(appVersion, {
    versionOverride: opts.versionOverride,
  });
  const releaseVer = versionInfo.releaseVersion;
  if (versionInfo.isDirty) {
    console.warn(`[package-desktop] WARNING: packaging a dirty working tree (${releaseVer}); commit changes first for clean release hashes.`);
  }
  if (!opts.dryRun && !opts.skipWeb) {
    const webStampPath = path.join(BUILD_ROOT, 'web-build-version.txt');
    const stampedVer = exists(webStampPath) ? fsSync.readFileSync(webStampPath, 'utf8').trim() : '';
    const webBuilt = exists(path.join(BUILD_ROOT, 'web', 'index.html'));
    const expectedStamp = versionInfo.expectedWebStampVersion;
    if (!webBuilt || (expectedStamp && stampedVer !== expectedStamp)) {
      console.log(
        `[package-desktop] Rebuilding build/web to match build version ${expectedStamp || releaseVer} (was: ${stampedVer || 'unbuilt'})...`,
      );
      const childEnv = { ...process.env };
      if (versionInfo.isTagBuild) {
        childEnv.GITHUB_REF_TYPE = 'tag';
        childEnv.GITHUB_REF_NAME = releaseVer;
      }
      const pnpmBin = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
      const pnpmCheck = spawnSync(pnpmBin, ['--version'], {
        stdio: 'ignore',
        shell: process.platform === 'win32',
        windowsHide: true,
      });
      const buildRes = pnpmCheck.status === 0
        ? spawnSync(pnpmBin, ['--filter', '@simmaster/web', 'build'], {
            cwd: REPO_ROOT,
            env: childEnv,
            stdio: 'inherit',
            shell: process.platform === 'win32',
          })
        : spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['--prefix', 'web', 'run', 'build'], {
            cwd: REPO_ROOT,
            env: childEnv,
            stdio: 'inherit',
            shell: process.platform === 'win32',
          });
      if (buildRes.status !== 0) {
        throw new Error(`Failed to rebuild build/web for release version ${releaseVer} (exit=${buildRes.status}).`);
      }
    }
  }
  let sources = resolveSources(opts.rid, opts.spec);
  if (!opts.webOnly && !opts.dryRun) {
    sources = await ensureSelfContainedEngineAndRuntimes(opts, sources);
  }
  const ebBin = opts.noElectronBuilder ? null : resolveElectronBuilderBin();
  const distDir = path.join(opts.releaseDir, 'dist');
  const unpackedDir = path.join(opts.releaseDir, 'unpacked');

  const webBaseName = `SimMaster-${releaseVer}-web`;
  const webZipName = `${webBaseName}.zip`;
  const webUnpackedDir = path.join(unpackedDir, webBaseName);
  const desktopBaseName = `SimMaster-${releaseVer}-${opts.rid}`;
  const desktopArchiveName = `${desktopBaseName}.zip`;
  const desktopUnpackedDir = path.join(unpackedDir, desktopBaseName);
  const engineSelfContained = isSelfContainedEngineDir(sources.engineSource, opts.spec);
  const renodeComplete = isCompleteRenodeRuntimeDir(sources.renodeDir, opts.spec);

  console.log(`[package-desktop] Version:   ${appVersion} (release: ${releaseVer})`);
  console.log(`[package-desktop] RID:       ${opts.rid}`);
  console.log(`[package-desktop] Packager:  ${ebBin ? `electron-builder (${ebBin})` : 'deterministic staging assembler'}`);
  console.log(`[package-desktop] Staging:   ${DESKTOP_BUILD_ROOT}`);
  console.log(`[package-desktop] Release:   ${opts.releaseDir}`);
  console.log(`[package-desktop] Icons:     ico=${sources.iconIco || '(missing)'}, png=${sources.iconPng || '(missing)'}`);
  console.log(`[package-desktop] Web src:   ${sources.webSource || `(not built; expected ${path.join(BUILD_ROOT, 'web')})`}`);
  console.log(`[package-desktop] CF hdrs:   ${sources.webHeadersFile || `(missing; expected ${path.join(REPO_ROOT, 'web', '_headers')})`}`);
  console.log(
    `[package-desktop] Engine:    ${sources.engineSource ? `${sources.engineSource} (${engineSelfContained ? 'self-contained' : 'framework-dependent -> will rebuild self-contained'})` : `(not built -> will build self-contained into ${path.join(BUILD_ROOT, 'backend', opts.rid, 'publish')})`}`,
  );
  console.log(`[package-desktop] SimRender: ${sources.simRenderDir || `(not built; expected ${path.join(BUILD_ROOT, 'render', opts.rid, 'out')})`}`);
  console.log(`[package-desktop] SimRender assets: ${sources.simRenderDir ? 'shared resources/app/web/assets/ (no duplicate runtime/render/assets/)' : '(skipped; SimRender not built)'}`);
  console.log(
    `[package-desktop] Renode:    ${sources.renodeDir ? `${sources.renodeDir} (${renodeComplete ? 'staged with plugins + .repl' : 'bare -> will build plugins & stage'})` : '(not found; skipped)'}`,
  );
  console.log(`[package-desktop] Scripts:   ${sources.usbipAttachScript ? `${sources.usbipAttachScript} -> resources/runtime/scripts/usbip_attach.py` : '(missing usbip_attach.py)'}`);
  const mujocoAutoSpec = resolveMujocoDownloadSpec(opts.rid);
  console.log(
    `[package-desktop] MuJoCo:    ${sources.mujocoDir || (mujocoAutoSpec ? `(not found -> will auto-download MuJoCo ${MUJOCO_VERSION} into ${path.join(REPO_ROOT, 'tools', opts.spec.platformDir, 'mujoco')})` : '(not found; skipped)')}`,
  );

  if (opts.dryRun) {
    // Verify Python zipfile availability even in dry-run
    const py = resolvePythonCommand();
    console.log(`[package-desktop] Archive:   Python zipfile (${py.bin}${py.prefixArgs.length ? ' ' + py.prefixArgs.join(' ') : ''}, ZIP_DEFLATED level 6 + PK\\x03\\x04 gate)`);
    console.log('[package-desktop] Planned outputs (symmetric 2-dir layout: release/dist/ + release/unpacked/):');
    if (!opts.skipWeb) {
      console.log(`  - ${path.join(webUnpackedDir, 'index.html')} (lock-safe suffix -2/-3 if in use)`);
      console.log(`  - ${path.join(webUnpackedDir, '_headers')} (Cloudflare Pages publish-root headers beside index.html)`);
      if (!opts.skipZip || opts.webOnly) {
        console.log(`  - ${path.join(distDir, webZipName)} (root contains _headers beside index.html; <= 25 MiB/file gate)`);
      }
      if (sources.sharedAssets) {
        const assetsGate = await assertCloudflarePagesFileSizeLimit(sources.sharedAssets);
        if (assetsGate.largestFile) {
          console.log(
            `[package-desktop] Shared assets <= 25 MiB/file gate PASS (${assetsGate.fileCount} files; largest: ${assetsGate.largestFile.rel} ${formatMB(assetsGate.largestFile.size)})`,
          );
        }
      }
    }
    if (!opts.webOnly) {
      console.log(`  - ${path.join(desktopUnpackedDir, opts.spec.exeName)} (lock-safe suffix -2/-3 if in use)`);
      if (!opts.skipZip) {
        console.log(`  - ${path.join(distDir, desktopArchiveName)}`);
      }
    }
    console.log(`  - ${path.join(distDir, 'SHA256SUMS.txt')}`);

    const localesDir = path.join(sources.electronDist, 'locales');
    const eSize = await measureDir(sources.electronDist, (full, entry) => {
      if (entry.name === 'default_app.asar') return false;
      if (path.dirname(full) === localesDir && entry.isFile()) {
        return ALLOWED_ELECTRON_LOCALES.has(entry.name);
      }
      return true;
    });
    const fullLocales = await measureDir(localesDir);
    const keptLocales = await measureDir(localesDir, (_full, entry) => ALLOWED_ELECTRON_LOCALES.has(entry.name));
    const trimmedBytes = Math.max(0, fullLocales.bytes - keptLocales.bytes);
    const trimmedFiles = Math.max(0, fullLocales.files - keptLocales.files);
    console.log(
      `[package-desktop] Locale trim estimate: remove ${trimmedFiles} files (save ${formatMB(trimmedBytes)}; keep ${Array.from(ALLOWED_ELECTRON_LOCALES).sort().join(', ')})`,
    );

    const sSize = await measureDir(sources.desktopSrc);
    const bSize = sources.desktopResourcesDir ? await measureDir(sources.desktopResourcesDir) : { bytes: 0, files: 0 };
    const kSize = await measureDir(path.join(sources.koffiDir, 'build', 'koffi', opts.spec.koffiAbi));
    const wSize = sources.webSource ? await measureDir(sources.webSource) : { bytes: 0, files: 0 };
    const aSize = sources.sharedAssets ? await measureDir(sources.sharedAssets) : { bytes: 0, files: 0 };
    const engSize = sources.engineSource
      ? await measureDir(sources.engineSource, makeEngineStageFilter(sources.engineSource, opts.spec))
      : { bytes: 0, files: 0 };
    const rSize = sources.simRenderDir
      ? await measureDir(sources.simRenderDir, makeSimRenderStageFilter(sources.simRenderDir))
      : { bytes: 0, files: 0 };
    const renodeSize = sources.renodeDir ? await measureDir(sources.renodeDir) : { bytes: 0, files: 0 };
    const scriptSize = sources.usbipAttachScript
      ? { bytes: (await fs.stat(sources.usbipAttachScript)).size, files: 1 }
      : { bytes: 0, files: 0 };
    const mjLib = sources.mujocoDir ? path.join(sources.mujocoDir, opts.spec.mujocoLib) : null;
    const mjSize = mjLib && exists(mjLib)
      ? { bytes: (await fs.stat(mjLib)).size, files: 1 }
      : { bytes: 0, files: 0 };

    printBreakdown(opts.rid, [
      { name: 'Electron Runtime (trimmed)', bytes: eSize.bytes, zipEst: Math.round(eSize.bytes * 0.42), files: eSize.files },
      { name: 'Desktop App + koffi', bytes: sSize.bytes + bSize.bytes + kSize.bytes, zipEst: Math.round((sSize.bytes + bSize.bytes + kSize.bytes) * 0.42), files: sSize.files + bSize.files + kSize.files },
      { name: 'Web Bundle', bytes: wSize.bytes, zipEst: Math.round(wSize.bytes * 0.35), files: wSize.files },
      { name: 'Shared Assets', bytes: aSize.bytes, zipEst: Math.round(aSize.bytes * 0.90), files: aSize.files },
      { name: 'SimMaster.Engine', bytes: engSize.bytes, zipEst: Math.round(engSize.bytes * 0.44), files: engSize.files },
      { name: 'SimRender', bytes: rSize.bytes, zipEst: Math.round(rSize.bytes * 0.43), files: rSize.files },
      { name: 'Portable Renode', bytes: renodeSize.bytes, zipEst: Math.round(renodeSize.bytes * 0.38), files: renodeSize.files },
      { name: 'Runtime Scripts', bytes: scriptSize.bytes, zipEst: Math.round(scriptSize.bytes * 0.35), files: scriptSize.files },
      { name: 'Portable MuJoCo', bytes: mjSize.bytes, zipEst: Math.round(mjSize.bytes * 0.42), files: mjSize.files },
    ]);
    console.log('[package-desktop] Dry run complete.');
    return;
  }

  await fs.mkdir(opts.releaseDir, { recursive: true });
  await fs.mkdir(distDir, { recursive: true });
  await cleanupObsoleteReleaseArtifacts(opts.releaseDir);

  if (!opts.skipWeb) {
    await packageWebRelease(sources, opts, releaseVer);
  }

  if (!opts.webOnly) {
    if (ebBin) {
      await tryRunElectronBuilder(ebBin, opts, sources, appVersion, releaseVer);
    } else {
      await runDeterministicAssembler(opts, sources, appVersion, releaseVer);
    }
  }

  if ((!opts.skipZip && !opts.webOnly && !opts.skipWeb && versionInfo.isTagBuild)) {
    await pruneStaleDistArchives(distDir, releaseVer);
  }
  const checksumLines = await writeSha256Sums(distDir);
  console.log(`[package-desktop] Updated ${path.join(distDir, 'SHA256SUMS.txt')} (${checksumLines.length} archive(s)).`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  main().catch((err) => {
    console.error('[package-desktop] Failed:', err.message || err);
    process.exit(1);
  });
}
