#!/usr/bin/env node
/**
 * Cross-platform CMake/Ninja build orchestrator for native C++17 Render
 * (`backend/render/CMakeLists.txt`).
 *
 * Stages platform deliverables into `build/<rid>/render/`:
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
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveBuildVersionInfo } from './lib/build-version.mjs';
import { detectHostRid, nativeBuildJobs, nativeToolchain, SUPPORTED_RIDS } from './native-toolchain.mjs';
import { isSamePath, stageAndVerifyOutputs } from './render-staging.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const RENDER_SRC_DIR = path.join(REPO_ROOT, 'backend', 'render');
const RENDER_CMAKE_LISTS = path.join(RENDER_SRC_DIR, 'CMakeLists.txt');
const DEFAULT_BUILD_ROOT = path.join(REPO_ROOT, 'build');
const DEPS_HASH_STAMP_FILE = 'render-cmake-sha256.txt';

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
  const resolvedOutDir = outDir || path.join(DEFAULT_BUILD_ROOT, normalizedRid, 'render');
  const resolvedBuildDir = buildDir || path.join(DEFAULT_BUILD_ROOT, normalizedRid, 'render', 'cmake');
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

export function computeFileSha256(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

/**
 * Fingerprint `CMakeLists.txt` and every file under `cmake/` recursively so local
 * `_deps/` cache invalidates whenever pinned dependency scripts/patches change.
 */
export function computeRenderDepsFingerprint(renderSrcDir = RENDER_SRC_DIR) {
  const hash = crypto.createHash('sha256');
  const rootFile = path.join(renderSrcDir, 'CMakeLists.txt');
  const files = ['CMakeLists.txt'];
  const cmakeDir = path.join(renderSrcDir, 'cmake');
  if (fs.existsSync(cmakeDir)) {
    const walk = (dir, prefix) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const rel = `${prefix}/${entry.name}`;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full, rel);
        else if (entry.isFile()) files.push(rel);
      }
    };
    walk(cmakeDir, 'cmake');
  }
  files.sort();
  for (const rel of files) {
    const full = rel === 'CMakeLists.txt' ? rootFile : path.join(renderSrcDir, rel);
    hash.update(rel + '\0');
    hash.update(fs.readFileSync(full));
    hash.update('\0');
  }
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
    `-DNODE_EXECUTABLE:FILEPATH=${toCmakePath(process.execPath)}`,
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
  args.push('--parallel', String(nativeBuildJobs()));
  return args;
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
      '  --build-dir <path>          CMake build directory (default: build/<rid>/render/cmake)',
      '  --out, -o <path>            Staged output directory (default: build/<rid>/render)',
      '  --cache-root <path>         Source cache directory (default: tools/cache)',
      '  --test                      Build and run native renderer contract tests before staging',
      '  --dry-run                   Print resolved toolchain, cache, and CMake commands without building',
      '  --help, -h                  Show this help message',
    ].join('\n'),
  );
}

function readCmakeCachePaths(buildDir) {
  const cacheFile = path.join(buildDir, 'CMakeCache.txt');
  const map = new Map();
  if (!fs.existsSync(cacheFile)) return map;
  for (const line of fs.readFileSync(cacheFile, 'utf8').split(/\r?\n/)) {
    const m = /^([A-Za-z0-9_-]+):(?:PATH|STRING|INTERNAL)=(.+)$/.exec(line);
    if (m) map.set(m[1], m[2].trim());
  }
  return map;
}

function writeRenderLicenses(opts) {
  const cache = readCmakeCachePaths(opts.buildDir);
  const deps = path.join(opts.buildDir, '_deps');
  const findDir = (keys, fallbacks) => {
    for (const key of keys) {
      const val = cache.get(key);
      if (val && fs.existsSync(val)) return val;
    }
    for (const candidate of fallbacks) {
      if (candidate && fs.existsSync(candidate)) return candidate;
    }
    return null;
  };
  const sections = [];
  const addFile = (title, dir, candidates) => {
    if (!dir) return;
    for (const name of candidates) {
      const full = path.join(dir, name);
      if (fs.existsSync(full)) {
        const text = fs.readFileSync(full, 'utf8').trim();
        if (text) {
          sections.push(`==== ${title} ====\n\n${text}\n`);
          return;
        }
      }
    }
  };
  if (opts.rid !== 'macos-arm64') {
    const dcDir = findDir(['diligentcore_SOURCE_DIR', 'FETCHCONTENT_SOURCE_DIR_DILIGENTCORE'], [
      path.join(opts.cacheRoot, 'DiligentCore'),
      path.join(deps, 'diligentcore-src'),
    ]);
    addFile('DiligentCore (Apache-2.0)', dcDir, ['License.txt', 'LICENSE', 'LICENSE.txt']);
    const imguiDir = findDir(['imgui_SOURCE_DIR', 'FETCHCONTENT_SOURCE_DIR_IMGUI'], [
      path.join(opts.cacheRoot, 'imgui-1.91.9b'),
      path.join(deps, 'imgui-src'),
    ]);
    addFile('Dear ImGui (MIT)', imguiDir, ['LICENSE.txt', 'LICENSE']);
  }
  const meshoptDir = findDir(['meshoptimizer_SOURCE_DIR', 'FETCHCONTENT_SOURCE_DIR_MESHOPTIMIZER'], [
    path.join(opts.cacheRoot, 'meshoptimizer-0.22'),
    path.join(opts.cacheRoot, 'meshoptimizer'),
    path.join(deps, 'meshoptimizer-src'),
  ]);
  addFile('meshoptimizer (MIT)', meshoptDir, ['LICENSE.md', 'LICENSE']);
  const webpDir = findDir(['libwebp_SOURCE_DIR', 'FETCHCONTENT_SOURCE_DIR_LIBWEBP'], [
    path.join(opts.cacheRoot, 'libwebp-1.5.0'),
    path.join(opts.cacheRoot, 'libwebp'),
    path.join(deps, 'libwebp-src'),
  ]);
  addFile('libwebp (BSD-3-Clause)', webpDir, ['COPYING', 'LICENSE']);
  addFile('libwebp Patents', webpDir, ['PATENTS']);
  sections.push(
    '==== Header-Only & Platform Runtime Notices ====\n\n' +
    'cgltf v1.15 - Copyright (c) 2018-2026 Johannes Kuhlmann (MIT License)\n' +
    'stb_image - Copyright (c) 2017 Sean Barrett (MIT License / Public Domain)\n' +
    (opts.rid === 'windows-x64'
      ? 'DirectX Shader Compiler (dxcompiler.dll, dxil.dll) - Copyright (c) Microsoft Corporation (University of Illinois / NCSA Open Source License)\n'
      : ''),
  );
  fs.writeFileSync(path.join(opts.outDir, 'render-licenses.txt'), sections.join('\n'), 'utf8');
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

  const toolchain = opts.spec.platform === 'win32' && hostMismatch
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
    : nativeToolchain(process.env, opts.spec.platform);

  const cmakeListsSha256 = computeRenderDepsFingerprint(RENDER_SRC_DIR);
  const cachedDepsOverrides = findCachedDepsOverrides(opts.buildDir, cmakeListsSha256, opts.cacheRoot);
  const configureArgs = buildCmakeConfigureArgs(opts, toolchain, cachedDepsOverrides);
  const buildArgs = buildCmakeBuildArgs(opts, toolchain);
  const buildVersion = process.env.SIMMASTER_BUILD_VERSION?.trim() || resolveBuildVersionInfo('0.1.0', {
    repoRoot: REPO_ROOT,
    ignorePaths: ['tools', 'tmp', 'refs'],
  }).releaseVersion;
  const buildEnv = { ...toolchain.env, SIMMASTER_BUILD_VERSION: buildVersion };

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

  runCommandChecked(toolchain.cmake, configureArgs, buildEnv, 'CMake configure');

  const depsDir = path.join(opts.buildDir, '_deps');
  if (fs.existsSync(depsDir)) {
    fs.writeFileSync(path.join(depsDir, DEPS_HASH_STAMP_FILE), `${cmakeListsSha256}\n`, 'ascii');
  }

  runCommandChecked(toolchain.cmake, buildArgs, buildEnv, 'CMake build');

  const staged = stageAndVerifyOutputs(opts, toolchain.isMultiConfig);
  writeRenderLicenses(opts);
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
