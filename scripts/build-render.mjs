#!/usr/bin/env node
/**
 * Cross-platform CMake/Ninja build orchestrator for native C++17 Render
 * (`backend/render/CMakeLists.txt`).
 *
 * Stages platform deliverables into `build/render/<rid>/`:
 *   - `windows-x64`  (D3D12):  `render.exe`, `dxcompiler.dll`, `dxil.dll`
 *   - `macos-arm64` (Metal): `render` (Mach-O binary, chmod 0755)
 *   - `linux-x64` (Vulkan): `render` (ELF binary, chmod 0755)
 *
 * Usage:
 *   node scripts/build-render.mjs [--rid windows-x64|linux-x64|macos-arm64]
 *                                 [--configuration Release|Debug]
 *                                 [--build-dir <path>]
 *                                 [--out <path>]
 *                                 [--cache-root <path>]
 *                                 [--test] [--dry-run] [--help]
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const RENDER_SRC_DIR = path.join(REPO_ROOT, 'backend', 'render');
const RENDER_CMAKE_LISTS = path.join(RENDER_SRC_DIR, 'CMakeLists.txt');
const DEFAULT_BUILD_ROOT = path.join(REPO_ROOT, 'build', 'render');
const DEPS_HASH_STAMP_FILE = 'render-cmake-sha256.txt';

const PE_MAGIC = Buffer.from([0x4d, 0x5a]); // "MZ"
const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]); // "\x7fELF"

export const SUPPORTED_RIDS = {
  'windows-x64': {
    platform: 'win32',
    platformDir: 'windows',
    backend: 'D3D12',
    binaryName: 'render.exe',
    requiredFiles: ['render.exe', 'dxcompiler.dll', 'dxil.dll'],
    isPosix: false,
  },
  'macos-arm64': {
    platform: 'darwin',
    platformDir: 'macos',
    backend: 'Metal',
    binaryName: 'render',
    requiredFiles: ['render'],
    isPosix: true,
  },
  'linux-x64': {
    platform: 'linux',
    platformDir: 'linux',
    backend: 'Vulkan',
    binaryName: 'render',
    requiredFiles: ['render'],
    isPosix: true,
  },
};

export function detectHostRid(platform = process.platform, arch = process.arch) {
  const system = { darwin: 'macos', win32: 'windows', linux: 'linux' }[platform];
  return (system || platform) + '-' + arch;
}

function normalizeConfiguration(value) {
  const lower = String(value || 'Release').trim().toLowerCase();
  if (lower === 'release') return 'Release';
  if (lower === 'debug') return 'Debug';
  throw new Error(`Unsupported configuration "${value}". Expected Release or Debug.`);
}

export function resolveDefaultCacheRoot({ repoRoot = REPO_ROOT, env = process.env } = {}) {
  if (env.RENDER_CACHE_ROOT && env.RENDER_CACHE_ROOT.trim()) {
    return path.resolve(env.RENDER_CACHE_ROOT.trim());
  }
  return path.join(repoRoot, 'tools', 'cache');
}

export function parseArgs(argv) {
  let rid = null;
  let configuration = 'Release';
  let buildDir = null;
  let outDir = null;
  let cacheRoot = null;
  let dryRun = false;
  let test = false;
  let showHelp = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      showHelp = true;
    } else if (arg === '--test') {
      test = true;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if ((arg === '--rid' || arg === '-r') && i + 1 < argv.length) {
      rid = argv[++i];
    } else if (arg.startsWith('--rid=')) {
      rid = arg.slice('--rid='.length);
    } else if ((arg === '--configuration' || arg === '-c') && i + 1 < argv.length) {
      configuration = argv[++i];
    } else if (arg.startsWith('--configuration=')) {
      configuration = arg.slice('--configuration='.length);
    } else if (arg === '--build-dir' && i + 1 < argv.length) {
      buildDir = path.resolve(argv[++i]);
    } else if (arg.startsWith('--build-dir=')) {
      buildDir = path.resolve(arg.slice('--build-dir='.length));
    } else if ((arg === '--out' || arg === '-o') && i + 1 < argv.length) {
      outDir = path.resolve(argv[++i]);
    } else if (arg.startsWith('--out=')) {
      outDir = path.resolve(arg.slice('--out='.length));
    } else if (arg === '--cache-root' && i + 1 < argv.length) {
      cacheRoot = path.resolve(argv[++i]);
    } else if (arg.startsWith('--cache-root=')) {
      cacheRoot = path.resolve(arg.slice('--cache-root='.length));
    } else {
      throw new Error(`Unknown option "${arg}". Run with --help for usage.`);
    }
  }

  if (showHelp) {
    return { showHelp: true };
  }

  const normalizedRid = (rid ? rid.trim().toLowerCase() : detectHostRid());
  const spec = SUPPORTED_RIDS[normalizedRid];
  if (!spec) {
    throw new Error(`Unsupported RID "${rid}". Supported RIDs: ${Object.keys(SUPPORTED_RIDS).join(', ')}`);
  }

  const normalizedConfig = normalizeConfiguration(configuration);
  const resolvedOutDir = outDir || path.join(DEFAULT_BUILD_ROOT, normalizedRid);
  const resolvedBuildDir = buildDir || path.join(DEFAULT_BUILD_ROOT, normalizedRid, 'cmake');
  const resolvedCacheRoot = cacheRoot || resolveDefaultCacheRoot();

  return {
    showHelp: false,
    rid: normalizedRid,
    spec,
    configuration: normalizedConfig,
    buildDir: resolvedBuildDir,
    outDir: resolvedOutDir,
    cacheRoot: resolvedCacheRoot,
    test,
    dryRun,
  };
}

function toCmakePath(p) {
  return path.resolve(p).replace(/\\/g, '/');
}

function isSamePath(a, b) {
  const pa = path.resolve(a);
  const pb = path.resolve(b);
  return process.platform === 'win32' ? pa.toLowerCase() === pb.toLowerCase() : pa === pb;
}

function getEnvKey(env, targetName) {
  if (process.platform !== 'win32') return targetName;
  const lower = targetName.toLowerCase();
  for (const k of Object.keys(env)) {
    if (k.toLowerCase() === lower) return k;
  }
  return targetName;
}

function getEnvValue(env, name) {
  const key = getEnvKey(env, name);
  return env[key];
}

function setEnvValue(env, name, value) {
  if (process.platform === 'win32') {
    const lower = name.toLowerCase();
    for (const k of Object.keys(env)) {
      if (k.toLowerCase() === lower && k !== name) {
        delete env[k];
      }
    }
  }
  env[name] = value;
}

function prependEnvPath(env, dirs) {
  const existingDirs = dirs.filter((d) => d && fs.existsSync(d));
  if (existingDirs.length === 0) return;
  const pathKey = getEnvKey(env, 'PATH');
  const current = env[pathKey] || '';
  const currentParts = current.split(path.delimiter).filter(Boolean);
  const seen = new Set(
    currentParts.map((p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p))),
  );
  const toPrepend = [];
  for (const dir of existingDirs) {
    const norm = process.platform === 'win32' ? path.resolve(dir).toLowerCase() : path.resolve(dir);
    if (!seen.has(norm)) {
      seen.add(norm);
      toPrepend.push(dir);
    }
  }
  if (toPrepend.length > 0) {
    env[pathKey] = [...toPrepend, ...currentParts].join(path.delimiter);
  }
}

export function findExecutableInEnv(names, env = process.env, platform = process.platform) {
  const candidates = Array.isArray(names) ? names : [names];
  const pathVal = getEnvValue(env, 'PATH') || '';
  const dirs = pathVal.split(platform === 'win32' ? ';' : ':').filter(Boolean);
  const exts = platform === 'win32'
    ? (getEnvValue(env, 'PATHEXT') || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
    : [''];

  for (const dir of dirs) {
    for (const name of candidates) {
      const hasExt = platform === 'win32' && Boolean(path.extname(name));
      const suffixes = hasExt ? [''] : exts;
      for (const ext of suffixes) {
        const full = path.join(dir, `${name}${ext}`);
        try {
          const st = fs.statSync(full);
          if (!st.isFile()) continue;
          if (platform !== 'win32' && (st.mode & 0o111) === 0) continue;
          return full;
        } catch {
          // Continue searching
        }
      }
    }
  }
  return null;
}

function hasAtlHeaders(vsRoot) {
  const msvcToolsDir = path.join(vsRoot, 'VC', 'Tools', 'MSVC');
  if (!fs.existsSync(msvcToolsDir)) return false;
  try {
    for (const entry of fs.readdirSync(msvcToolsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (fs.existsSync(path.join(msvcToolsDir, entry.name, 'atlmfc', 'include', 'atlbase.h'))) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

function mapVsMajorToGenerator(versionStr) {
  const major = Number.parseInt(String(versionStr || '').split('.')[0], 10);
  if (major === 18) return 'Visual Studio 18 2026';
  if (major === 17) return 'Visual Studio 17 2022';
  if (major === 16) return 'Visual Studio 16 2019';
  return 'Visual Studio 17 2022';
}

export function discoverVisualStudio(env = process.env) {
  const programFilesX86 = getEnvValue(env, 'ProgramFiles(x86)') || 'C:\\Program Files (x86)';
  const vswherePath = path.join(programFilesX86, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
  const installations = [];

  if (fs.existsSync(vswherePath)) {
    const res = spawnSync(
      vswherePath,
      [
        '-sort',
        '-products',
        '*',
        '-requires',
        'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
        '-utf8',
        '-format',
        'json',
      ],
      { encoding: 'utf8', windowsHide: true },
    );
    if (res.status === 0 && res.stdout) {
      try {
        const parsed = JSON.parse(res.stdout.replace(/^\uFEFF/, ''));
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (!item?.installationPath) continue;
            const vcvars = path.join(item.installationPath, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat');
            if (!fs.existsSync(vcvars)) continue;
            installations.push({
              root: item.installationPath,
              version: item.installationVersion || '',
              vcvars,
              hasAtl: hasAtlHeaders(item.installationPath),
              source: 'vswhere',
            });
          }
        }
      } catch {
        // Fall through to standard path probing
      }
    }
  }

  const withAtl = installations.find((item) => item.hasAtl);
  if (withAtl) return withAtl;
  if (installations.length > 0) return installations[0];

  const envVcvars = getEnvValue(env, 'VCVARS64_BAT');
  if (envVcvars && fs.existsSync(envVcvars)) {
    const root = path.resolve(path.dirname(envVcvars), '..', '..', '..');
    return { root, version: '', vcvars: envVcvars, hasAtl: hasAtlHeaders(root), source: 'VCVARS64_BAT' };
  }

  const fallbackRoots = [
    getEnvValue(env, 'VSINSTALLDIR'),
    'C:\\Program Files\\Microsoft Visual Studio\\2022\\Enterprise',
    'C:\\Program Files\\Microsoft Visual Studio\\2022\\Professional',
    'C:\\Program Files\\Microsoft Visual Studio\\2022\\Community',
    'C:\\Program Files (x86)\\Microsoft Visual Studio\\2022\\BuildTools',
    'D:\\Microsoft Visual Studio\\2022\\BuildTools',
    'D:\\Microsoft Visual Studio\\2022\\Community',
    'D:\\Microsoft Visual Studio\\2022\\Professional',
    'D:\\Microsoft Visual Studio\\2022\\Enterprise',
  ].filter(Boolean);

  for (const root of fallbackRoots) {
    const vcvars = path.join(root, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat');
    if (fs.existsSync(vcvars)) {
      return { root, version: '17.0', vcvars, hasAtl: hasAtlHeaders(root), source: 'fallback-path' };
    }
  }

  return null;
}

function activateMsvcEnv(vcvarsPath, baseEnv) {
  const probeEnv = { ...baseEnv };
  // Clear prior VS developer prompt variables so vcvars64.bat cleanly initializes x64 even from an x86 prompt
  const preinitPath = getEnvValue(probeEnv, '__VSCMD_PREINIT_PATH');
  if (preinitPath) {
    setEnvValue(probeEnv, 'PATH', preinitPath);
  }
  for (const staleKey of [
    'VSCMD_VER',
    'VSCMD_ARG_TGT_ARCH',
    'VSCMD_ARG_HOST_ARCH',
    'VSCMD_ARG_APP_PLAT',
    'VCINSTALLDIR',
    'Platform',
    'INCLUDE',
    'LIB',
    'LIBPATH',
  ]) {
    const actualKey = getEnvKey(probeEnv, staleKey);
    delete probeEnv[actualKey];
  }
  setEnvValue(probeEnv, 'SIMMASTER_VCVARS', vcvarsPath);
  const res = spawnSync(
    'cmd.exe',
    ['/d', '/u', '/s', '/c', '"call "%SIMMASTER_VCVARS%" >nul && set"'],
    {
      env: probeEnv,
      encoding: 'utf16le',
      windowsHide: true,
      windowsVerbatimArguments: true,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  if (res.error) {
    throw new Error(`Failed to execute vcvars64.bat (${vcvarsPath}): ${res.error.message}`);
  }
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || '').trim();
    throw new Error(`vcvars64.bat exited with code ${res.status}: ${detail}`);
  }

  const nextEnv = {};
  const text = (res.stdout || '').replace(/^\uFEFF/, '');
  for (const rawLine of text.split(/\r?\n/)) {
    if (!rawLine) continue;
    const eq = rawLine.indexOf('=');
    // Skip empty keys and cmd.exe drive-letter pseudo-variables like "=C:=E:\..."
    if (eq <= 0) continue;
    const name = rawLine.slice(0, eq);
    const value = rawLine.slice(eq + 1);
    if (name.toLowerCase() === 'simmaster_vcvars') continue;
    setEnvValue(nextEnv, name, value);
  }
  return nextEnv;
}

function collectWindowsSdkX64Dirs() {
  const dirs = [];
  const roots = [
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Windows Kits', '10', 'bin'),
    'D:\\Windows Kits\\10\\bin',
    'C:\\Program Files (x86)\\Windows Kits\\10\\bin',
  ];
  const seen = new Set();
  for (const root of roots) {
    const norm = root.toLowerCase();
    if (seen.has(norm) || !fs.existsSync(root)) continue;
    seen.add(norm);
    try {
      const vers = fs
        .readdirSync(root)
        .filter((v) => v.startsWith('10.'))
        .sort()
        .reverse();
      for (const ver of vers) {
        const x64Dir = path.join(root, ver, 'x64');
        if (fs.existsSync(path.join(x64Dir, 'dxcompiler.dll'))) {
          dirs.push(x64Dir);
          break;
        }
      }
    } catch {
      // Ignore inaccessible directories
    }
  }
  return dirs;
}

export function isX64DeveloperPrompt(env = process.env) {
  const hasVs = Boolean(getEnvValue(env, 'VSCMD_VER') || getEnvValue(env, 'VCINSTALLDIR'));
  if (!hasVs) return false;
  const tgtArch = String(getEnvValue(env, 'VSCMD_ARG_TGT_ARCH') || '').trim().toLowerCase();
  if (tgtArch) {
    return tgtArch === 'x64';
  }
  const platform = String(getEnvValue(env, 'Platform') || '').trim().toLowerCase();
  if (platform) {
    return platform === 'x64';
  }
  const cl = findExecutableInEnv(['cl.exe', 'cl'], env, 'win32');
  if (cl) {
    const norm = cl.replace(/\\/g, '/').toLowerCase();
    return /\/host[^/]+\/x64\/cl\.exe$/.test(norm) || /\/amd64\/cl\.exe$/.test(norm);
  }
  return false;
}

function prepareWindowsToolchain(baseEnv) {
  let env = { ...baseEnv };
  const inX64DeveloperPrompt = isX64DeveloperPrompt(env);
  const vsInfo = discoverVisualStudio(env);
  let activationNote = 'already active in environment (x64)';

  if (!inX64DeveloperPrompt) {
    if (!vsInfo) {
      throw new Error(
        'Visual Studio with MSVC x64 (VC.Tools.x86.x64), C++ ATL, and Windows SDK was not found. ' +
          'Install Visual Studio 2022 Build Tools or run inside a x64 Native Tools Command Prompt.',
      );
    }
    env = activateMsvcEnv(vsInfo.vcvars, env);
    activationNote = `activated via ${vsInfo.vcvars} (${vsInfo.source})`;
  }

  const vsRoot = getEnvValue(env, 'VSINSTALLDIR') || vsInfo?.root || null;
  const extraPaths = [];
  if (vsRoot) {
    extraPaths.push(
      path.join(vsRoot, 'Common7', 'IDE', 'CommonExtensions', 'Microsoft', 'CMake', 'CMake', 'bin'),
      path.join(vsRoot, 'Common7', 'IDE', 'CommonExtensions', 'Microsoft', 'CMake', 'Ninja'),
    );
  }
  extraPaths.push(
    path.join(REPO_ROOT, 'tools', 'cmake', 'windows-x64', 'bin'),
    path.join(REPO_ROOT, 'tools', 'ninja', 'windows-x64'),
  );
  if (!findExecutableInEnv(['dxcompiler.dll'], env, 'win32')) {
    extraPaths.push(...collectWindowsSdkX64Dirs());
  }
  prependEnvPath(env, extraPaths);

  const cmake = findExecutableInEnv(['cmake.exe', 'cmake'], env, 'win32');
  const ninja = findExecutableInEnv(['ninja.exe', 'ninja'], env, 'win32');
  const cl = findExecutableInEnv(['cl.exe', 'cl'], env, 'win32');
  const rc = findExecutableInEnv(['rc.exe', 'rc'], env, 'win32');
  const dxc = findExecutableInEnv(['dxcompiler.dll'], env, 'win32');

  if (!cmake) {
    throw new Error('CMake was not found on PATH or inside Visual Studio CMake tools.');
  }
  if (!cl) {
    throw new Error('MSVC x64 compiler (cl.exe) was not found after environment setup.');
  }

  const useNinja = Boolean(ninja);
  const generator = useNinja ? 'Ninja' : mapVsMajorToGenerator(vsInfo?.version);

  return {
    env,
    cmake,
    ninja,
    cl,
    rc,
    dxc,
    vsRoot,
    vsInfo,
    activationNote,
    generator,
    isMultiConfig: !useNinja,
    cCompiler: useNinja ? 'cl' : null,
    cxxCompiler: useNinja ? 'cl' : null,
    ccache: findExecutableInEnv(['sccache.exe'], env, 'win32'),
  };
}

export function nativeToolchain(env = process.env) {
  return process.platform === 'win32' ? prepareWindowsToolchain(env) : preparePosixToolchain(env);
}

function preparePosixToolchain(baseEnv) {
  const env = { ...baseEnv };
  const cmake = findExecutableInEnv(['cmake'], env, 'linux');
  const ninja = findExecutableInEnv(['ninja'], env, 'linux');
  const ccache = findExecutableInEnv(['ccache'], env, 'linux');

  const envCc = getEnvValue(env, 'CC');
  const envCxx = getEnvValue(env, 'CXX');
  let cCompiler = envCc || null;
  let cxxCompiler = envCxx || null;

  if (!cCompiler || !cxxCompiler) {
    const clang = findExecutableInEnv(['clang'], env, 'linux');
    const clangxx = findExecutableInEnv(['clang++'], env, 'linux');
    if (clang && clangxx) {
      cCompiler = cCompiler || clang;
      cxxCompiler = cxxCompiler || clangxx;
    } else {
      const gcc = findExecutableInEnv(['gcc'], env, 'linux');
      const gxx = findExecutableInEnv(['g++'], env, 'linux');
      cCompiler = cCompiler || gcc;
      cxxCompiler = cxxCompiler || gxx;
    }
  }

  if (process.platform === 'linux' || process.platform === 'darwin') {
    if (!cmake) {
      throw new Error('CMake was not found on PATH. Install cmake (e.g. apt-get install cmake).');
    }
    if (!cCompiler || !cxxCompiler) {
      throw new Error('No C/C++ compiler found on PATH. Install clang or build-essential (gcc/g++).');
    }
  }

  const useNinja = Boolean(ninja) || process.platform === 'win32';
  const generator = useNinja ? 'Ninja' : 'Unix Makefiles';

  return {
    env,
    cmake: cmake || 'cmake',
    ninja,
    generator,
    isMultiConfig: false,
    cCompiler: cCompiler || 'clang',
    cxxCompiler: cxxCompiler || 'clang++',
    ccache,
    activationNote: `${cCompiler || 'clang'} / ${cxxCompiler || 'clang++'}${ccache ? ` (ccache: ${ccache})` : ''}`,
  };
}

export function computeFileSha256(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function dirHasRealContent(dirPath) {
  try {
    const entries = fs.readdirSync(dirPath);
    return entries.some((name) => name !== '.git' && name !== '.DS_Store');
  } catch {
    return false;
  }
}

/**
 * When `_deps/` was restored from a cache matching the exact SHA-256 of
 * `backend/render/CMakeLists.txt`, supply `FETCHCONTENT_SOURCE_DIR_<NAME>`
 * for each populated `<name>-src` directory so CMake skips all network fetches
 * and re-extractions (including DiligentCore, imgui, meshoptimizer, libwebp, etc.).
 */
export function findCachedDepsOverrides(buildDir, cmakeListsSha256, cacheRoot) {
  const depsDir = path.join(buildDir, '_deps');
  const stampPath = path.join(depsDir, DEPS_HASH_STAMP_FILE);
  if (!fs.existsSync(stampPath)) return [];

  let recorded = '';
  try {
    recorded = fs.readFileSync(stampPath, 'utf8').trim();
  } catch {
    return [];
  }
  if (recorded !== cmakeListsSha256) return [];

  const overrides = [];
  for (const entry of fs.readdirSync(depsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.endsWith('-src')) continue;
    const rawName = entry.name.slice(0, -'-src'.length);
    if (!rawName) continue;
    const srcDir = path.join(depsDir, entry.name);
    if (!dirHasRealContent(srcDir)) continue;

    // Skip if RENDER_CACHE_ROOT already carries this dependency directly
    if (
      rawName === 'diligentcore' &&
      cacheRoot &&
      fs.existsSync(path.join(cacheRoot, 'DiligentCore', 'CMakeLists.txt'))
    ) {
      continue;
    }
    if (
      rawName === 'imgui' &&
      cacheRoot &&
      fs.existsSync(path.join(cacheRoot, 'imgui-1.91.9b', 'imgui.cpp'))
    ) {
      continue;
    }

    const upperName = rawName.toUpperCase();
    overrides.push({
      name: rawName,
      variable: `FETCHCONTENT_SOURCE_DIR_${upperName}`,
      path: srcDir,
    });
  }
  overrides.sort((a, b) => a.variable.localeCompare(b.variable));
  return overrides;
}

function resetStaleCmakeCacheIfNeeded(buildDir, expectedGenerator) {
  const cacheFile = path.join(buildDir, 'CMakeCache.txt');
  if (!fs.existsSync(cacheFile)) return false;

  const content = fs.readFileSync(cacheFile, 'utf8');
  const genMatch = content.match(/^CMAKE_GENERATOR:INTERNAL=(.+)$/m);
  const cxxMatch = content.match(/^CMAKE_CXX_COMPILER:FILEPATH=(.+)$/m);
  const currentGen = genMatch ? genMatch[1].trim() : null;
  const currentCxx = cxxMatch ? cxxMatch[1].trim() : null;

  const generatorMismatch = Boolean(currentGen && currentGen !== expectedGenerator);
  const missingCompiler = Boolean(currentCxx && path.isAbsolute(currentCxx) && !fs.existsSync(currentCxx));

  if (!generatorMismatch && !missingCompiler) {
    return false;
  }

  console.log(
    `[build-render] Resetting stale CMake cache in ${buildDir} ` +
      `(generator=${currentGen} -> ${expectedGenerator}, compilerValid=${!missingCompiler}); preserving _deps/.`,
  );
  fs.rmSync(cacheFile, { force: true });
  fs.rmSync(path.join(buildDir, 'CMakeFiles'), { recursive: true, force: true });
  return true;
}

function buildCmakeConfigureArgs(opts, toolchain, cachedDepsOverrides) {
  const args = [
    '-S',
    RENDER_SRC_DIR,
    '-B',
    opts.buildDir,
    '-G',
    toolchain.generator,
    '-DCMAKE_WARN_DEPRECATED=OFF',
    `-DBUILD_TESTING=${opts.test ? 'ON' : 'OFF'}`,
    `-DRENDER_CACHE_ROOT=${toCmakePath(opts.cacheRoot)}`,
  ];

  if (toolchain.isMultiConfig) {
    args.push('-A', 'x64');
  } else {
    args.push(`-DCMAKE_BUILD_TYPE=${opts.configuration}`);
  }

  if (toolchain.cCompiler) {
    args.push(`-DCMAKE_C_COMPILER=${toolchain.cCompiler}`);
  }
  if (toolchain.cxxCompiler) {
    args.push(`-DCMAKE_CXX_COMPILER=${toolchain.cxxCompiler}`);
  }

  if (opts.rid === 'macos-arm64') args.push('-DCMAKE_OSX_ARCHITECTURES=arm64');
  if (toolchain.ccache && !toolchain.isMultiConfig) {
    args.push(`-DCMAKE_C_COMPILER_LAUNCHER=${toolchain.ccache}`);
    args.push(`-DCMAKE_CXX_COMPILER_LAUNCHER=${toolchain.ccache}`);
  }

  for (const dep of cachedDepsOverrides) {
    args.push(`-D${dep.variable}=${toCmakePath(dep.path)}`);
  }

  return args;
}

function buildCmakeBuildArgs(opts, toolchain) {
  const args = ['--build', opts.buildDir, '--target', 'render'];
  if (opts.test) args.push('render_tests');
  if (toolchain.isMultiConfig) {
    args.push('--config', opts.configuration);
  }
  if (toolchain.generator !== 'Ninja') {
    args.push('--parallel', String(Math.max(1, os.cpus().length)));
  }
  return args;
}

function syncFile(src, dst) {
  if (isSamePath(src, dst)) return false;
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
    // Ignore timestamp preservation errors on restricted filesystems
  }
  return true;
}

function readMagicHeader(filePath, length) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(length);
    const bytesRead = fs.readSync(fd, buf, 0, length, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    fs.closeSync(fd);
  }
}

function locateBuiltFile(buildDir, configuration, fileName, isMultiConfig) {
  const candidates = isMultiConfig
    ? [path.join(buildDir, configuration, fileName), path.join(buildDir, fileName)]
    : [path.join(buildDir, fileName), path.join(buildDir, configuration, fileName)];
  return candidates.find((p) => fs.existsSync(p) && fs.statSync(p).isFile()) || null;
}

export function stageAndVerifyOutputs(opts, isMultiConfig) {
  const { rid, spec, buildDir, outDir, configuration } = opts;
  fs.mkdirSync(outDir, { recursive: true });

  const staged = [];
  for (const fileName of spec.requiredFiles) {
    const src = locateBuiltFile(buildDir, configuration, fileName, isMultiConfig);
    if (!src) {
      throw new Error(
        `Built Render artifact "${fileName}" not found under ${buildDir} (configuration=${configuration}).`,
      );
    }
    const dst = path.join(outDir, fileName);
    syncFile(src, dst);

    if (spec.isPosix && fileName === spec.binaryName && process.platform !== 'win32') {
      fs.chmodSync(dst, 0o755);
    }

    if (!fs.existsSync(dst)) {
      throw new Error(`Staged artifact missing after copy: ${dst}`);
    }
    const st = fs.statSync(dst);
    if (!st.isFile() || st.size === 0) {
      throw new Error(`Staged artifact is empty or not a regular file: ${dst}`);
    }

    if (rid === 'windows-x64') {
      const magic = readMagicHeader(dst, 2);
      if (!magic.equals(PE_MAGIC)) {
        throw new Error(`Staged Windows binary ${dst} failed PE magic verification (expected MZ).`);
      }
    } else if (rid === 'macos-arm64') {
      const header = readMagicHeader(dst, 8);
      if (header.length !== 8 || header.readUInt32LE(0) !== 0xfeedfacf || header.readUInt32LE(4) !== 0x0100000c) {
        throw new Error(`Staged macOS binary ${dst} must be an arm64 Mach-O executable.`);
      }
    } else if (rid === 'linux-x64') {
      const magic = readMagicHeader(dst, 4);
      if (!magic.equals(ELF_MAGIC)) {
        throw new Error(`Staged Linux binary ${dst} failed ELF magic verification (expected \\x7fELF).`);
      }
      if (process.platform !== 'win32' && (st.mode & 0o111) === 0) {
        throw new Error(`Staged Linux binary ${dst} is missing POSIX executable bits (+x).`);
      }
    }

    staged.push({ fileName, path: dst, size: st.size });
  }

  return staged;
}

function runCommandChecked(exe, args, env, label) {
  console.log(`[build-render] ${label}: ${exe} ${args.join(' ')}`);
  const res = spawnSync(exe, args, {
    cwd: REPO_ROOT,
    env,
    stdio: 'inherit',
    windowsHide: true,
  });
  if (res.error) {
    throw new Error(`${label} failed to launch "${exe}": ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Error(`${label} exited with code ${res.status}.`);
  }
}

function formatSizeMB(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function printHelp() {
  let defaultRid = 'windows-x64 | linux-x64 | macos-arm64';
  try {
    defaultRid = detectHostRid();
  } catch {
    // Non-supported host platform
  }
  console.log(
    [
      'Usage: node scripts/build-render.mjs [options]',
      '',
      'Options:',
      `  --rid, -r <rid>             Target RID: windows-x64 | linux-x64 | macos-arm64 (default: ${defaultRid})`,
      '  --configuration, -c <cfg>   Build configuration: Release | Debug (default: Release)',
      '  --build-dir <path>          CMake build directory (default: build/render/<rid>/cmake)',
      '  --out, -o <path>            Staged output directory (default: build/render/<rid>)',
      '  --cache-root <path>         Source cache directory (default: tools/cache)',
      '  --test                      Build and run native renderer contract tests before staging',
      '  --dry-run                   Print resolved toolchain, cache, and CMake commands without building',
      '  --help, -h                  Show this help message',
    ].join('\n'),
  );
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[build-render] ${err.message}`);
    process.exit(1);
  }

  if (opts.showHelp) {
    printHelp();
    return;
  }

  if (!fs.existsSync(RENDER_CMAKE_LISTS)) {
    throw new Error(`Render CMakeLists.txt not found at ${RENDER_CMAKE_LISTS}`);
  }

  const hostMismatch = process.platform !== opts.spec.platform;
  if (hostMismatch && !opts.dryRun) {
    throw new Error(
      `Cannot natively compile Render for ${opts.rid} (requires ${opts.spec.platform}) on host platform ${process.platform}.`,
    );
  }

  const toolchain =
    opts.rid === 'windows-x64'
      ? hostMismatch
        ? {
            env: process.env,
            cmake: 'cmake',
            ninja: 'ninja',
            generator: 'Ninja',
            isMultiConfig: false,
            cCompiler: 'cl',
            cxxCompiler: 'cl',
            ccache: null,
            activationNote: 'dry-run (non-Windows host)',
          }
        : prepareWindowsToolchain(process.env)
      : preparePosixToolchain(process.env);

  const cmakeListsSha256 = computeFileSha256(RENDER_CMAKE_LISTS);
  const cachedDepsOverrides = findCachedDepsOverrides(opts.buildDir, cmakeListsSha256, opts.cacheRoot);
  const configureArgs = buildCmakeConfigureArgs(opts, toolchain, cachedDepsOverrides);
  const buildArgs = buildCmakeBuildArgs(opts, toolchain);

  console.log(`[build-render] RID:           ${opts.rid} (${opts.spec.backend})`);
  console.log(`[build-render] Config:        ${opts.configuration}`);
  console.log(`[build-render] Source:        ${RENDER_SRC_DIR}`);
  console.log(`[build-render] Build dir:     ${opts.buildDir}`);
  console.log(`[build-render] Stage out:     ${opts.outDir}`);
  console.log(`[build-render] Cache root:    ${opts.cacheRoot}`);
  console.log(`[build-render] Generator:     ${toolchain.generator}`);
  console.log(`[build-render] CMake:         ${toolchain.cmake}`);
  console.log(`[build-render] Toolchain:     ${toolchain.activationNote}`);
  if (opts.rid === 'windows-x64' && !hostMismatch) {
    console.log(`[build-render] MSVC cl:       ${toolchain.cl}`);
    console.log(`[build-render] Ninja:         ${toolchain.ninja || '(not found; using VS generator fallback)'}`);
    console.log(`[build-render] DXC runtime:   ${toolchain.dxc || '(resolved via CMAKE_RC_COMPILER)'}`);
  }
  if (cachedDepsOverrides.length > 0) {
    console.log(
      `[build-render] Cached _deps:  reusing ${cachedDepsOverrides.map((d) => d.name).join(', ')} (CMakeLists SHA-256 ${cmakeListsSha256.slice(0, 12)})`,
    );
  }

  if (opts.dryRun) {
    if (hostMismatch) {
      console.log(`[build-render] Note: dry-run target ${opts.rid} differs from host ${process.platform}.`);
    }
    console.log(`[build-render] [dry-run] Configure: ${toolchain.cmake} ${configureArgs.join(' ')}`);
    console.log(`[build-render] [dry-run] Build:     ${toolchain.cmake} ${buildArgs.join(' ')}`);
    console.log(`[build-render] [dry-run] Stage:     ${opts.spec.requiredFiles.join(', ')} -> ${opts.outDir}`);
    return;
  }

  fs.mkdirSync(opts.buildDir, { recursive: true });
  resetStaleCmakeCacheIfNeeded(opts.buildDir, toolchain.generator);

  runCommandChecked(toolchain.cmake, configureArgs, toolchain.env, 'CMake configure');

  const depsDir = path.join(opts.buildDir, '_deps');
  if (fs.existsSync(depsDir)) {
    fs.writeFileSync(path.join(depsDir, DEPS_HASH_STAMP_FILE), `${cmakeListsSha256}\n`, 'ascii');
  }

  runCommandChecked(toolchain.cmake, buildArgs, toolchain.env, 'CMake build');

  const staged = stageAndVerifyOutputs(opts, toolchain.isMultiConfig);
  const summary = staged.map((s) => `${s.fileName} (${formatSizeMB(s.size)})`).join(', ');
  console.log(`[build-render] Verified and staged -> ${opts.outDir}: ${summary}`);
}

const isMainModule = Boolean(process.argv[1]) && isSamePath(process.argv[1], __filename);
if (isMainModule) {
  try {
    main();
  } catch (err) {
    console.error(`[build-render] Failed: ${err?.message || err}`);
    process.exit(1);
  }
}
