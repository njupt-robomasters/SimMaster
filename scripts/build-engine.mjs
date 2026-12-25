#!/usr/bin/env node
/**
 * Build and test orchestration script for the headless .NET 8 SimMaster.Engine backend.
 * Resolves the portable .NET 8 SDK on Windows/Linux (or falls back to `dotnet` in PATH).
 *
 * Usage:
 *   node scripts/build-engine.mjs [--configuration Release|Debug] [--test] [--publish <dir>]
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SLN_PATH = path.join(REPO_ROOT, 'backend', 'SimMaster.Engine.sln');
const ENGINE_CSPROJ = path.join(REPO_ROOT, 'backend', 'SimMaster.Engine', 'SimMaster.Engine.csproj');
const TESTS_CSPROJ = path.join(REPO_ROOT, 'backend', 'SimMaster.Engine.Tests', 'SimMaster.Engine.Tests.csproj');

function parseArgs(argv) {
  let configuration = 'Release';
  let runTests = false;
  let publishDir = null;
  let showHelp = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      showHelp = true;
    } else if (arg === '--test') {
      runTests = true;
    } else if ((arg === '--configuration' || arg === '-c') && i + 1 < argv.length) {
      configuration = argv[++i];
    } else if (arg.startsWith('--configuration=')) {
      configuration = arg.slice('--configuration='.length);
    } else if (arg === '--publish' && i + 1 < argv.length) {
      publishDir = path.resolve(argv[++i]);
    } else if (arg.startsWith('--publish=')) {
      publishDir = path.resolve(arg.slice('--publish='.length));
    }
  }
  return { configuration, runTests, publishDir, showHelp };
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

const opts = parseArgs(process.argv.slice(2));
if (opts.showHelp) {
  console.log(
    'Usage: node scripts/build-engine.mjs [--configuration Release|Debug] [--test] [--publish <dir>]'
  );
  process.exit(0);
}

const dotnet = resolveDotnetExecutable();

runDotnet(dotnet, ['build', SLN_PATH, '-c', opts.configuration, '--nologo']);

if (opts.runTests) {
  runDotnet(dotnet, ['test', TESTS_CSPROJ, '-c', opts.configuration, '--no-build', '--nologo']);
}

if (opts.publishDir) {
  fs.mkdirSync(opts.publishDir, { recursive: true });
  runDotnet(dotnet, [
    'publish',
    ENGINE_CSPROJ,
    '-c',
    opts.configuration,
    '-o',
    opts.publishDir,
    '--nologo',
  ]);
}

console.log(`[build-engine] Done (${opts.configuration}).`);
