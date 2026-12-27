#!/usr/bin/env node
/**
 * Local pre-push CI verification runner for SimMaster.
 * Executes the same verification gates as GitHub Actions CI locally with
 * per-step timing and a summary table.
 *
 * Usage:
 *   node scripts/ci-check.mjs [web|engine|render|all] [options]
 *
 * Options:
 *   --profile <name>       Preset step group: web | engine | render | all
 *   --fast                 Skip web-build for a fast pre-push verification pass
 *   --with-render          Include native C++17 Render Release build
 *   --only <step1,step2>   Run only the specified step(s)
 *   --keep-going           Continue running remaining steps after a failure
 *   --help, -h             Show this help message
 */

import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const SLN_REL_PATH = path.join('backend', 'SimMaster.Engine.sln');
const PROTO_DIR = path.join(REPO_ROOT, 'proto');
const PROTO_DESCRIPTOR_REL_PATH = path.join('web', 'src', 'contracts', 'proto-descriptor.json');
const SCRIPTS_TESTS_DIR = path.join(REPO_ROOT, 'scripts', '__tests__');

export const PROFILES = {
  web: ['proto-check', 'web-tsc', 'web-test', 'web-build', 'desktop-build-test', 'scripts-test'],
  engine: ['engine-dotnet-test'],
  render: ['render-build'],
  all: ['proto-check', 'web-tsc', 'web-test', 'web-build', 'desktop-build-test', 'scripts-test', 'engine-dotnet-test'],
};

export function detectHostRid(platform = process.platform, arch = process.arch) {
  const normArch = arch === 'arm64' ? 'arm64' : 'x64';
  if (platform === 'win32') return `win-${normArch}`;
  if (platform === 'darwin') return `osx-${normArch}`;
  return `linux-${normArch}`;
}

export const ALL_STEPS = [
  {
    id: 'proto-check',
    label: 'Proto3 descriptor synchronization check',
    defaultEnabled: true,
    fastEnabled: true,
  },
  {
    id: 'web-tsc',
    label: 'Web TypeScript type-check',
    defaultEnabled: true,
    fastEnabled: true,
  },
  {
    id: 'web-test',
    label: 'Web Vitest unit tests',
    defaultEnabled: true,
    fastEnabled: true,
  },
  {
    id: 'web-build',
    label: 'Web production build',
    defaultEnabled: true,
    fastEnabled: false,
  },
  {
    id: 'desktop-build-test',
    label: 'Desktop syntax check & unit tests',
    defaultEnabled: true,
    fastEnabled: true,
  },
  {
    id: 'scripts-test',
    label: 'Launcher & packager script tests',
    defaultEnabled: true,
    fastEnabled: true,
  },
  {
    id: 'engine-dotnet-test',
    label: 'Engine .NET 8 Release build & xUnit tests',
    defaultEnabled: true,
    fastEnabled: true,
  },
  {
    id: 'render-build',
    label: 'Native Render C++17 Release build',
    defaultEnabled: false,
    fastEnabled: false,
  },
];

const STEP_MAP = new Map(ALL_STEPS.map((s) => [s.id, s]));

export function formatDuration(ms) {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const mins = Math.floor(sec / 60);
  const rem = sec - mins * 60;
  return `${mins}m ${rem.toFixed(1)}s`;
}

export function formatHelpText() {
  const stepLines = ALL_STEPS.map((step) => {
    const tag = step.id === 'render-build'
      ? ' (opt-in via --with-render)'
      : !step.fastEnabled
        ? ' (skipped by --fast)'
        : '';
    return `  ${step.id.padEnd(20)} ${step.label}${tag}`;
  });

  return [
    'SimMaster Local & Cloud Shared CI Runner',
    '',
    'Usage:',
    '  node scripts/ci-check.mjs [web|engine|render|all] [options]',
    '  .\\SimMaster.ps1 ci [web|engine|render|all] [options]',
    '  ./SimMaster.sh ci [web|engine|render|all] [options]',
    '',
    'Options:',
    '  --profile <name>       Preset step group: web | engine | render | all',
    '  --fast                 Skip web-build for a fast pre-push verification pass',
    '  --with-render          Also compile native C++17 Render (Release)',
    '  --only <s1,s2,...>     Run only the comma-separated step ID(s)',
    '  --keep-going           Run remaining steps even if a step fails',
    '  --help, -h             Show this help message',
    '',
    'Profiles:',
    '  web                    proto-check, web-tsc, web-test, web-build, desktop-build-test, scripts-test',
    '  engine                 engine-dotnet-test',
    '  render                 render-build',
    '  all                    All default steps (default when omitted)',
    '',
    'Steps:',
    ...stepLines,
    '',
    'Examples:',
    '  node scripts/ci-check.mjs web',
    '  node scripts/ci-check.mjs --fast',
    '  node scripts/ci-check.mjs --with-render',
    '  node scripts/ci-check.mjs --only scripts-test,desktop-build-test,engine-dotnet-test',
  ].join('\n');
}

export function parseArgs(argv) {
  let profile = null;
  let fast = false;
  let withRender = false;
  let keepGoing = false;
  let showHelp = false;
  const only = [];

  const setProfile = (raw) => {
    const norm = String(raw || '').trim().toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(PROFILES, norm)) {
      throw new Error(`Unknown CI profile "${raw}". Valid profiles: ${Object.keys(PROFILES).join(', ')}`);
    }
    profile = norm;
  };

  const pushOnlyList = (raw) => {
    const items = String(raw || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (items.length === 0) {
      throw new Error(`--only requires at least one step name. Valid steps: ${ALL_STEPS.map((s) => s.id).join(', ')}`);
    }
    for (const item of items) {
      if (!STEP_MAP.has(item)) {
        throw new Error(`Unknown CI step "${item}". Valid steps: ${ALL_STEPS.map((s) => s.id).join(', ')}`);
      }
      if (!only.includes(item)) {
        only.push(item);
      }
    }
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      showHelp = true;
    } else if (arg === '--fast') {
      fast = true;
    } else if (arg === '--with-render') {
      withRender = true;
    } else if (arg === '--keep-going') {
      keepGoing = true;
    } else if (arg === '--profile') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('-')) {
        throw new Error(`--profile requires a profile name. Valid profiles: ${Object.keys(PROFILES).join(', ')}`);
      }
      setProfile(argv[++i]);
    } else if (arg.startsWith('--profile=')) {
      setProfile(arg.slice('--profile='.length));
    } else if (arg === '--only') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('-')) {
        throw new Error(`--only requires a comma-separated step list. Valid steps: ${ALL_STEPS.map((s) => s.id).join(', ')}`);
      }
      pushOnlyList(argv[++i]);
    } else if (arg.startsWith('--only=')) {
      pushOnlyList(arg.slice('--only='.length));
    } else if (!arg.startsWith('-') && Object.prototype.hasOwnProperty.call(PROFILES, arg.trim().toLowerCase())) {
      setProfile(arg);
    } else {
      throw new Error(`Unknown option "${arg}". Run with --help to see available options.`);
    }
  }

  return { profile, fast, withRender, keepGoing, showHelp, only };
}

export function selectSteps(opts) {
  if (opts.only && opts.only.length > 0) {
    const selected = opts.only.map((id) => STEP_MAP.get(id)).filter(Boolean);
    if (opts.withRender && !opts.only.includes('render-build')) {
      selected.push(STEP_MAP.get('render-build'));
    }
    return selected;
  }
  const baseIds = opts.profile ? PROFILES[opts.profile] : PROFILES.all;
  const selected = baseIds
    .map((id) => STEP_MAP.get(id))
    .filter((step) => step && (!opts.fast || step.fastEnabled));
  if (opts.withRender && !selected.some((s) => s.id === 'render-build')) {
    selected.push(STEP_MAP.get('render-build'));
  }
  return selected;
}

export function parseDotnetMajorVersion(versionOutput) {
  const match = String(versionOutput || '').trim().match(/^(\d+)\.(\d+)/);
  if (!match) return null;
  return Number.parseInt(match[1], 10);
}

export function resolveDotnetExecutable({
  repoRoot = REPO_ROOT,
  env = process.env,
  platform = process.platform,
  existsSyncImpl = fs.existsSync,
  spawnSyncImpl = spawnSync,
} = {}) {
  const isWin = platform === 'win32';
  const exeName = isWin ? 'dotnet.exe' : 'dotnet';
  const platDir = isWin ? 'windows' : platform === 'darwin' ? 'macos' : 'linux';

  const candidates = [];
  if (env.DOTNET_EXE && existsSyncImpl(env.DOTNET_EXE)) {
    candidates.push({ executable: env.DOTNET_EXE, source: 'DOTNET_EXE' });
  }

  const repoCandidate = path.join(repoRoot, 'tools', platDir, 'dotnet', exeName);
  if (existsSyncImpl(repoCandidate)) {
    candidates.push({ executable: repoCandidate, source: `tools/${platDir}/dotnet` });
  }

  candidates.push({ executable: exeName, source: 'PATH' });

  const rejected = [];
  for (const cand of candidates) {
    const res = spawnSyncImpl(cand.executable, ['--version'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: {
        ...env,
        DOTNET_CLI_TELEMETRY_OPTOUT: '1',
        DOTNET_NOLOGO: '1',
      },
    });
    if (res.error || res.status !== 0) {
      rejected.push(`${cand.source} (${cand.executable}: ${res.error?.code || `exit ${res.status}`})`);
      continue;
    }
    const version = String(res.stdout || '').trim();
    const major = parseDotnetMajorVersion(version);
    if (major !== null && major >= 8) {
      return { executable: cand.executable, version, source: cand.source };
    }
    rejected.push(`${cand.source} (${cand.executable}: SDK ${version || 'unknown'} < 8)`);
  }

  throw new Error(
    `No .NET 8+ SDK found. Checked: ${rejected.join(', ')}. Install .NET 8 SDK or set DOTNET_EXE.`,
  );
}

function runSubcommand(command, args, { env = process.env, useShellOnWin = false, displayCmd } = {}) {
  const label = displayCmd || `${command} ${args.join(' ')}`;
  console.log(`$ ${label}`);
  const res = spawnSync(command, args, {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    shell: useShellOnWin && process.platform === 'win32',
    env: {
      ...env,
      DOTNET_CLI_TELEMETRY_OPTOUT: '1',
      DOTNET_NOLOGO: '1',
    },
  });
  if (res.error) {
    console.error(`[ci-check] Failed to execute "${command}": ${res.error.message}`);
    return 1;
  }
  return res.status ?? 1;
}

function getPnpmBin() {
  return process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
}

function executeStep(stepId) {
  const pnpm = getPnpmBin();
  const nodeExe = process.execPath;

  switch (stepId) {
    case 'proto-check': {
      if (!fs.existsSync(PROTO_DIR)) {
        console.log('[ci-check] proto/ directory not present; skipping Proto3 descriptor check.');
        return 0;
      }
      const genCode = runSubcommand(nodeExe, [path.join('scripts', 'gen-proto.mjs')], {
        displayCmd: 'node scripts/gen-proto.mjs',
      });
      if (genCode !== 0) return genCode;
      return runSubcommand('git', ['diff', '--exit-code', '--', PROTO_DESCRIPTOR_REL_PATH.replace(/\\/g, '/')], {
        displayCmd: `git diff --exit-code -- ${PROTO_DESCRIPTOR_REL_PATH.replace(/\\/g, '/')}`,
      });
    }

    case 'web-tsc':
      return runSubcommand(pnpm, ['--filter', '@simmaster/web', 'exec', 'tsc', '--noEmit'], {
        useShellOnWin: true,
        displayCmd: 'pnpm --filter @simmaster/web exec tsc --noEmit',
      });

    case 'web-test':
      return runSubcommand(pnpm, ['--filter', '@simmaster/web', 'test'], {
        useShellOnWin: true,
        displayCmd: 'pnpm --filter @simmaster/web test',
      });

    case 'web-build':
      return runSubcommand(pnpm, ['--filter', '@simmaster/web', 'build'], {
        useShellOnWin: true,
        displayCmd: 'pnpm --filter @simmaster/web build',
      });

    case 'desktop-build-test': {
      const buildCode = runSubcommand(pnpm, ['--filter', '@simmaster/desktop', 'build'], {
        useShellOnWin: true,
        displayCmd: 'pnpm --filter @simmaster/desktop build',
      });
      if (buildCode !== 0) return buildCode;
      return runSubcommand(pnpm, ['--filter', '@simmaster/desktop', 'test'], {
        useShellOnWin: true,
        displayCmd: 'pnpm --filter @simmaster/desktop test',
      });
    }

    case 'scripts-test': {
      const testFiles = fs.readdirSync(SCRIPTS_TESTS_DIR)
        .filter((name) => name.endsWith('.test.mjs'))
        .sort()
        .map((name) => path.join('scripts', '__tests__', name));
      return runSubcommand(nodeExe, ['--test', ...testFiles], {
        displayCmd: `node --test ${testFiles.map((p) => p.replace(/\\/g, '/')).join(' ')}`,
      });
    }

    case 'engine-dotnet-test': {
      let resolved;
      try {
        resolved = resolveDotnetExecutable();
      } catch (err) {
        console.error(`[ci-check] ${err.message}`);
        return 1;
      }
      const rid = detectHostRid();
      const ridArtifactsDir = path.join(REPO_ROOT, 'build', 'backend', rid);
      const artifactsProp = `-p:ArtifactsPath=${ridArtifactsDir}`;
      console.log(`[ci-check] Resolved .NET SDK ${resolved.version} (${resolved.source}: ${resolved.executable})`);
      return runSubcommand(
        resolved.executable,
        ['test', SLN_REL_PATH, '-c', 'Release', '-warnaserror', artifactsProp, '--nologo'],
        {
          displayCmd: `dotnet test ${SLN_REL_PATH.replace(/\\/g, '/')} -c Release -warnaserror -p:ArtifactsPath=build/backend/${rid} --nologo`,
        },
      );
    }

    case 'render-build':
      return runSubcommand(nodeExe, [path.join('scripts', 'build-render.mjs'), '--configuration', 'Release'], {
        displayCmd: 'node scripts/build-render.mjs --configuration Release',
      });

    default:
      console.error(`[ci-check] Unsupported step "${stepId}"`);
      return 2;
  }
}

function printSummaryTable(results, totalMs) {
  const stepWidth = Math.max(20, ...results.map((r) => r.id.length + 2));
  const statusWidth = 10;
  const durWidth = 10;
  const rule = '-'.repeat(stepWidth + statusWidth + durWidth + 6);

  console.log('');
  console.log('SimMaster Local CI Summary');
  console.log(rule);
  console.log(`${'Step'.padEnd(stepWidth)} | ${'Status'.padEnd(statusWidth)} | ${'Elapsed'.padStart(durWidth)}`);
  console.log(rule);
  for (const row of results) {
    const elapsedText = row.status === 'SKIP' ? '-' : formatDuration(row.durationMs);
    console.log(`${row.id.padEnd(stepWidth)} | ${row.status.padEnd(statusWidth)} | ${elapsedText.padStart(durWidth)}`);
  }
  console.log(rule);

  const passed = results.filter((r) => r.status === 'PASS').length;
  const failed = results.filter((r) => r.status === 'FAIL').length;
  const skipped = results.filter((r) => r.status === 'SKIP').length;
  const verdict = failed === 0 ? 'PASS' : 'FAIL';
  console.log(
    `Result: ${verdict} (${passed} passed, ${failed} failed, ${skipped} skipped) in ${formatDuration(totalMs)}`,
  );
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[ci-check] ${err.message}`);
    process.exit(2);
  }

  if (opts.showHelp) {
    console.log(formatHelpText());
    process.exit(0);
  }

  const steps = selectSteps(opts);
  const modeLabel = opts.only.length > 0
    ? `only (${opts.only.join(', ')})`
    : opts.profile
      ? (opts.fast ? `${opts.profile} (fast)` : opts.profile)
      : opts.fast
        ? (opts.withRender ? 'fast + render' : 'fast')
        : (opts.withRender ? 'full + render' : 'full');

  console.log(`[ci-check] Mode: ${modeLabel} | Steps (${steps.length}): ${steps.map((s) => s.id).join(', ')}`);

  const overallStart = performance.now();
  const results = [];
  let firstFailureCode = 0;

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (firstFailureCode !== 0 && !opts.keepGoing) {
      results.push({ id: step.id, status: 'SKIP', durationMs: 0, exitCode: 0 });
      continue;
    }

    const bar = '='.repeat(72);
    console.log('');
    console.log(bar);
    console.log(`[${i + 1}/${steps.length}] ${step.id} -- ${step.label}`);
    console.log(bar);

    const stepStart = performance.now();
    const exitCode = executeStep(step.id);
    const durationMs = performance.now() - stepStart;

    if (exitCode === 0) {
      console.log(`[ci-check] PASS ${step.id} (${formatDuration(durationMs)})`);
      results.push({ id: step.id, status: 'PASS', durationMs, exitCode: 0 });
    } else {
      console.error(`[ci-check] FAIL ${step.id} (exit=${exitCode}, ${formatDuration(durationMs)})`);
      results.push({ id: step.id, status: 'FAIL', durationMs, exitCode });
      if (firstFailureCode === 0) {
        firstFailureCode = exitCode;
      }
    }
  }

  const totalMs = performance.now() - overallStart;
  printSummaryTable(results, totalMs);
  process.exit(firstFailureCode);
}

function isSamePath(a, b) {
  const pa = path.resolve(a);
  const pb = path.resolve(b);
  return process.platform === 'win32' ? pa.toLowerCase() === pb.toLowerCase() : pa === pb;
}

if (process.argv[1] && isSamePath(process.argv[1], __filename)) {
  main();
}
