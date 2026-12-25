#!/usr/bin/env node
/**
 * Build, test, and RID-isolated publish script for the headless .NET 8 SimMaster.Engine backend.
 * Intermediate outputs are isolated under `backend/.artifacts/<rid>/` and published binaries under
 * `backend/.artifacts/publish/<rid>/` so Windows, WSL2/Linux, and macOS builds never collide.
 *
 * Defaults to `--self-contained` so `SimMaster.Engine` runs standalone without system .NET 8,
 * and stages `runtime/renode/` (trimmed portable Renode + `SimMaster.RenodePlugins.dll` + `.repl`s)
 * and `runtime/sensors/usbip_attach.py` alongside the published engine.
 *
 * Usage:
 *   node scripts/build-engine.mjs [--rid win-x64|linux-x64|osx-arm64] [--configuration Release|Debug]
 *                                 [--test] [--publish [<dir>]] [--no-publish]
 *                                 [--self-contained | --framework-dependent]
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const REF_SIMMASTER_ROOT = path.resolve(REPO_ROOT, '..', 'SimMaster');
const BACKEND_DIR = path.join(REPO_ROOT, 'backend');
const ARTIFACTS_ROOT = path.join(BACKEND_DIR, '.artifacts');
const SLN_PATH = path.join(BACKEND_DIR, 'SimMaster.Engine.sln');
const ENGINE_CSPROJ = path.join(BACKEND_DIR, 'SimMaster.Engine', 'SimMaster.Engine.csproj');
const TESTS_CSPROJ = path.join(BACKEND_DIR, 'SimMaster.Engine.Tests', 'SimMaster.Engine.Tests.csproj');
const RENODE_PLUGINS_DIR = path.join(BACKEND_DIR, 'SimMaster.RenodePlugins');
const RENODE_PLUGINS_CSPROJ = path.join(RENODE_PLUGINS_DIR, 'SimMaster.RenodePlugins.csproj');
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

const RID_PLATFORMS = {
  'win-x64': { platformDir: 'windows', hostfxrLib: 'hostfxr.dll', renodeBin: 'renode.exe', engineBin: 'SimMaster.Engine.exe', isPosix: false },
  'win-arm64': { platformDir: 'windows', hostfxrLib: 'hostfxr.dll', renodeBin: 'renode.exe', engineBin: 'SimMaster.Engine.exe', isPosix: false },
  'linux-x64': { platformDir: 'linux', hostfxrLib: 'libhostfxr.so', renodeBin: 'renode', engineBin: 'SimMaster.Engine', isPosix: true },
  'linux-arm64': { platformDir: 'linux', hostfxrLib: 'libhostfxr.so', renodeBin: 'renode', engineBin: 'SimMaster.Engine', isPosix: true },
  'osx-arm64': { platformDir: 'macos', hostfxrLib: 'libhostfxr.dylib', renodeBin: 'renode', engineBin: 'SimMaster.Engine', isPosix: true },
  'osx-x64': { platformDir: 'macos', hostfxrLib: 'libhostfxr.dylib', renodeBin: 'renode', engineBin: 'SimMaster.Engine', isPosix: true },
};

function detectHostRid() {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  if (process.platform === 'win32') return `win-${arch}`;
  if (process.platform === 'darwin') return `osx-${arch}`;
  return `linux-${arch}`;
}

function parseArgs(argv) {
  let rid = detectHostRid();
  let configuration = 'Release';
  let runTests = false;
  let shouldPublish = true;
  let publishDir = null;
  let selfContained = true;
  let showHelp = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      showHelp = true;
    } else if (arg === '--test') {
      runTests = true;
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
    ? publishDir || path.join(ARTIFACTS_ROOT, 'publish', normalizedRid)
    : null;

  return {
    rid: normalizedRid,
    platInfo: RID_PLATFORMS[normalizedRid],
    configuration,
    runTests,
    shouldPublish,
    publishDir: resolvedPublishDir,
    selfContained,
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

function resolvePortableRenodeDir(platformDir, renodeBin) {
  const candidates = [
    path.join(REPO_ROOT, 'tools', platformDir, 'renode'),
    path.join(REF_SIMMASTER_ROOT, 'tools', platformDir, 'renode'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, renodeBin))) {
      return dir;
    }
  }
  return null;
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
  const relToArtifacts = path.relative(ARTIFACTS_ROOT, publishDir);
  if (relToArtifacts.startsWith('..') || path.isAbsolute(relToArtifacts)) {
    return;
  }
  if (!fs.existsSync(publishDir)) return;
  for (const entry of fs.readdirSync(publishDir, { withFileTypes: true })) {
    if (entry.name === 'runtime') continue;
    fs.rmSync(path.join(publishDir, entry.name), { recursive: true, force: true });
  }
}

function verifySelfContainedPublish(publishDir, platInfo) {
  const required = [
    platInfo.engineBin,
    platInfo.hostfxrLib,
    'SimMaster.Engine.dll',
    'SimMaster.Engine.deps.json',
    'SimMaster.Engine.runtimeconfig.json',
  ];
  for (const name of required) {
    const full = path.join(publishDir, name);
    if (!fs.existsSync(full) || fs.statSync(full).size === 0) {
      throw new Error(`Incomplete self-contained .NET publish: missing ${full}`);
    }
  }
  const rtConfigPath = path.join(publishDir, 'SimMaster.Engine.runtimeconfig.json');
  const rtConfig = JSON.parse(fs.readFileSync(rtConfigPath, 'utf8'));
  const included = rtConfig?.runtimeOptions?.includedFrameworks;
  if (!Array.isArray(included) || included.length === 0) {
    throw new Error(`Expected self-contained runtimeconfig.json with includedFrameworks at ${rtConfigPath}`);
  }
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

function stageRenodeRuntime(dotnet, opts, ridArtifactsDir) {
  const { platInfo, publishDir, configuration } = opts;
  const portableRenodeDir = resolvePortableRenodeDir(platInfo.platformDir, platInfo.renodeBin);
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
      '  --publish [<dir>]           Publish engine (default: backend/.artifacts/publish/<rid>/)',
      '  --no-publish                Build (and optionally test) without publishing',
      '  --self-contained            Bundle .NET 8 runtime into published output (default)',
      '  --framework-dependent       Dev-only publish requiring system .NET 8 ASP.NET Core runtime',
      '  --help, -h                  Show this help message',
    ].join('\n'),
  );
  process.exit(0);
}

const dotnet = resolveDotnetExecutable();
const ridArtifactsDir = path.join(ARTIFACTS_ROOT, opts.rid);
const artifactsProp = `-p:ArtifactsPath=${ridArtifactsDir}`;

console.log(
  `[build-engine] RID=${opts.rid} Config=${opts.configuration} SelfContained=${opts.selfContained} Artifacts=${ridArtifactsDir}`,
);

runDotnet(dotnet, ['build', SLN_PATH, '-c', opts.configuration, artifactsProp, '--nologo']);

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
    artifactsProp,
    '-o',
    opts.publishDir,
    '--nologo',
  ]);

  for (const extra of ['createdump', 'createdump.exe']) {
    fs.rmSync(path.join(opts.publishDir, extra), { force: true });
  }

  if (opts.selfContained) {
    verifySelfContainedPublish(opts.publishDir, opts.platInfo);
  }

  stageSensorsRuntime(opts.publishDir, opts.platInfo);
  stageRenodeRuntime(dotnet, opts, ridArtifactsDir);

  console.log(`[build-engine] Published (${opts.selfContained ? 'self-contained' : 'framework-dependent'}) -> ${opts.publishDir}`);
}

console.log(`[build-engine] Done (${opts.rid} / ${opts.configuration}).`);
