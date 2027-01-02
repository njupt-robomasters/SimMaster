import fs from 'node:fs';
import { availableParallelism, totalmem } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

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

/** Respect an explicit CMake parallelism limit while defaulting to <= 8 jobs and safe RAM headroom. */
export function nativeBuildJobs({
  cpus = availableParallelism(),
  memory = process.constrainedMemory?.() || totalmem(),
  limit = process.env.CMAKE_BUILD_PARALLEL_LEVEL,
} = {}) {
  const requested = Number(limit);
  const memCap = Math.floor(memory / (1.5 * 1024 ** 3));
  if (Number.isSafeInteger(requested) && requested > 0) {
    return Math.max(1, Math.min(cpus, requested, memCap));
  }
  return Math.max(1, Math.min(cpus, 8, memCap));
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

function compareDottedVersionsDesc(a, b) {
  const pa = a.split('.').map((part) => Number.parseInt(part, 10) || 0);
  const pb = b.split('.').map((part) => Number.parseInt(part, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return b.localeCompare(a);
}

function collectWindowsSdkX64Dirs(env = process.env) {
  const dirs = [];
  const sdkDir = getEnvValue(env, 'WindowsSdkDir');
  const roots = [
    sdkDir ? path.join(sdkDir, 'bin') : null,
    path.join(getEnvValue(env, 'ProgramFiles(x86)') || 'C:\\Program Files (x86)', 'Windows Kits', '10', 'bin'),
    'C:\\Program Files (x86)\\Windows Kits\\10\\bin',
  ].filter(Boolean);
  const seen = new Set();
  for (const root of roots) {
    const norm = root.toLowerCase();
    if (seen.has(norm) || !fs.existsSync(root)) continue;
    seen.add(norm);
    try {
      const vers = fs
        .readdirSync(root)
        .filter((v) => v.startsWith('10.'))
        .sort(compareDottedVersionsDesc);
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
    extraPaths.push(...collectWindowsSdkX64Dirs(env));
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
    ccache: baseEnv.SIMMASTER_CLEAN_BUILD === 'true' ? null : findExecutableInEnv(['sccache.exe'], env, 'win32'),
  };
}

export function nativeToolchain(env = process.env, platform = process.platform) {
  return platform === 'win32' ? prepareWindowsToolchain(env) : preparePosixToolchain(env);
}

function preparePosixToolchain(baseEnv) {
  const env = { ...baseEnv };
  const cmake = findExecutableInEnv(['cmake'], env, 'linux');
  const ninja = findExecutableInEnv(['ninja'], env, 'linux');
  const ccache = env.SIMMASTER_CLEAN_BUILD === 'true' ? null : findExecutableInEnv(['ccache'], env, 'linux');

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
