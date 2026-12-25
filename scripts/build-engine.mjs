#!/usr/bin/env node
/**
 * Build, test, and RID-isolated publish script for the headless .NET 8 SimMaster.Engine backend.
 * Intermediate outputs are isolated under `backend/.artifacts/<rid>/` and published binaries under
 * `backend/.artifacts/publish/<rid>/` so Windows, WSL2/Linux, and macOS builds never collide.
 *
 * Usage:
 *   node scripts/build-engine.mjs [--rid win-x64|linux-x64|osx-arm64] [--configuration Release|Debug]
 *                                 [--test] [--publish [<dir>]] [--no-publish] [--self-contained]
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const BACKEND_DIR = path.join(REPO_ROOT, 'backend');
const ARTIFACTS_ROOT = path.join(BACKEND_DIR, '.artifacts');
const SLN_PATH = path.join(BACKEND_DIR, 'SimMaster.Engine.sln');
const ENGINE_CSPROJ = path.join(BACKEND_DIR, 'SimMaster.Engine', 'SimMaster.Engine.csproj');
const TESTS_CSPROJ = path.join(BACKEND_DIR, 'SimMaster.Engine.Tests', 'SimMaster.Engine.Tests.csproj');

const KNOWN_RIDS = new Set([
  'win-x64',
  'win-arm64',
  'linux-x64',
  'linux-arm64',
  'osx-arm64',
  'osx-x64',
]);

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
  let selfContained = false;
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
  if (!KNOWN_RIDS.has(normalizedRid)) {
    throw new Error(`Unsupported RID "${rid}". Supported RIDs: ${[...KNOWN_RIDS].join(', ')}`);
  }

  const resolvedPublishDir = shouldPublish
    ? publishDir || path.join(ARTIFACTS_ROOT, 'publish', normalizedRid)
    : null;

  return {
    rid: normalizedRid,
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
    path.resolve(REPO_ROOT, '..', 'SimMaster', 'tools', platDir, 'dotnet', exeName),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return exeName;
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
      '  --self-contained            Bundle .NET runtime into published output',
      '  --help, -h                  Show this help message',
    ].join('\n'),
  );
  process.exit(0);
}

const dotnet = resolveDotnetExecutable();
const ridArtifactsDir = path.join(ARTIFACTS_ROOT, opts.rid);
const artifactsProp = `-p:ArtifactsPath=${ridArtifactsDir}`;

console.log(`[build-engine] RID=${opts.rid} Config=${opts.configuration} Artifacts=${ridArtifactsDir}`);

runDotnet(dotnet, ['build', SLN_PATH, '-c', opts.configuration, artifactsProp, '--nologo']);

if (opts.runTests) {
  runDotnet(dotnet, ['test', TESTS_CSPROJ, '-c', opts.configuration, artifactsProp, '--no-build', '--nologo']);
}

if (opts.shouldPublish && opts.publishDir) {
  fs.mkdirSync(opts.publishDir, { recursive: true });
  runDotnet(dotnet, [
    'publish',
    ENGINE_CSPROJ,
    '-c',
    opts.configuration,
    '-r',
    opts.rid,
    '--self-contained',
    opts.selfContained ? 'true' : 'false',
    artifactsProp,
    '-o',
    opts.publishDir,
    '--nologo',
  ]);
  console.log(`[build-engine] Published -> ${opts.publishDir}`);
}

console.log(`[build-engine] Done (${opts.rid} / ${opts.configuration}).`);
