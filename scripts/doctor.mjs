#!/usr/bin/env node
/**
 * Read-only local toolchain inspector for SimMaster (`./SimMaster.sh doctor` / `.\SimMaster.ps1 doctor`).
 * Reports installed runtimes, repo-local portable tools under `tools/<platform>/`, and ready dev scopes.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  MUJOCO_VERSION,
  RENODE_VERSION,
  isPortableMujocoInstalled,
  isPortableRenodeInstalled,
} from './build-engine.mjs';
import { SUPPORTED_RIDS as RENDER_TARGETS } from './build-render.mjs';
import { detectHostRid, resolveDotnetExecutable } from './ci-check.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function runVersion(cmd, args = ['--version']) {
  const isWinCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd);
  const spawnCmd = isWinCmd ? (process.env.ComSpec || 'cmd.exe') : cmd;
  const spawnArgs = isWinCmd ? ['/d', '/s', '/c', cmd, ...args] : args;
  const res = spawnSync(spawnCmd, spawnArgs, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  if (res.error || res.status !== 0) return null;
  const line = String(res.stdout || res.stderr || '').trim().split(/\r?\n/)[0]?.trim();
  return line || 'ok';
}

function parseMajor(ver) {
  const m = String(ver || '').match(/(\d+)\./);
  return m ? Number.parseInt(m[1], 10) : null;
}

export function inspectEnvironment({
  repoRoot = REPO_ROOT,
  platform = process.platform,
  arch = process.arch,
  env = process.env,
} = {}) {
  const rid = detectHostRid(platform, arch);
  const platDir = platform === 'win32' ? 'windows' : platform === 'darwin' ? 'macos' : 'linux';
  const isWin = platform === 'win32';
  const renodeBin = isWin ? 'renode.exe' : 'renode';
  const mujocoLib = isWin ? 'mujoco.dll' : platform === 'darwin' ? 'libmujoco.dylib' : 'libmujoco.so';

  const nodeVer = process.version;
  const nodeOk = (parseMajor(nodeVer) ?? 0) >= 22;

  const pnpmBin = isWin ? 'pnpm.cmd' : 'pnpm';
  const pnpmVer = runVersion(pnpmBin, ['-v']);
  const pnpmOk = Boolean(pnpmVer && (parseMajor(pnpmVer) ?? 0) >= 9);

  const webDepsOk = fs.existsSync(path.join(repoRoot, 'web', 'node_modules'));
  const electronBinOk = fs.existsSync(path.join(repoRoot, 'desktop', 'node_modules', 'electron', 'path.txt'));

  let dotnetInfo = null;
  try {
    dotnetInfo = resolveDotnetExecutable({ repoRoot, env, platform });
  } catch {
    dotnetInfo = null;
  }

  const renodeDir = path.join(repoRoot, 'tools', platDir, 'renode');
  const renodeOk = isPortableRenodeInstalled(renodeDir, renodeBin);

  const mujocoDir = path.join(repoRoot, 'tools', platDir, 'mujoco');
  const mujocoOk = isPortableMujocoInstalled(mujocoDir, mujocoLib);

  const qemuBin = path.join('build', 'qemu', rid, isWin ? 'qemu-system-arm.exe' : 'qemu-system-arm');
  const qemuOk = fs.existsSync(path.join(repoRoot, qemuBin));

  const pythonVer = isWin
    ? (runVersion('python', ['--version']) || runVersion('py', ['-3', '--version']))
    : (runVersion('python3', ['--version']) || runVersion('python', ['--version']));

  const cmakeVer = runVersion('cmake', ['--version']);
  const ninjaVer = runVersion('ninja', ['--version']);
  const renderTarget = RENDER_TARGETS[rid];
  const renderSupported = renderTarget?.platform === platform;

  const readyScopes = [];
  if (nodeOk && pnpmOk) readyScopes.push('web');
  if (nodeOk && pnpmOk && electronBinOk) readyScopes.push('desktop');
  if (dotnetInfo) readyScopes.push('engine');
  if (qemuOk) readyScopes.push('qemu');
  if (renderSupported && cmakeVer && ninjaVer) readyScopes.push('render');

  return {
    rid,
    platDir,
    checks: [
      { name: 'Node.js (>=22)', ok: nodeOk, detail: nodeVer },
      { name: 'pnpm (>=9)', ok: pnpmOk, detail: pnpmVer || 'not found in PATH' },
      { name: 'Web node_modules', ok: webDepsOk, detail: webDepsOk ? 'installed' : 'run setup web' },
      { name: 'Electron binary', ok: electronBinOk, detail: electronBinOk ? 'installed' : 'skipped or not installed (setup desktop)' },
      {
        name: '.NET 8+ SDK',
        ok: Boolean(dotnetInfo),
        detail: dotnetInfo ? `${dotnetInfo.version} (${dotnetInfo.source})` : `not found (optional; portable dir: tools/${platDir}/dotnet)`,
      },
      {
        name: `Portable Renode ${RENODE_VERSION}`,
        ok: renodeOk,
        detail: renodeOk ? `tools/${platDir}/renode` : 'not installed (setup engine)',
      },
      {
        name: `Portable MuJoCo ${MUJOCO_VERSION}`,
        ok: mujocoOk,
        detail: mujocoOk ? `tools/${platDir}/mujoco` : 'not installed (setup engine)',
      },
      { name: 'QEMU MCU (optional)', ok: qemuOk, detail: qemuOk ? qemuBin : 'not built (build qemu)' },
      { name: 'Python 3 (optional)', ok: Boolean(pythonVer), detail: pythonVer || 'not found (only needed for assets/CAD)' },
      {
        name: 'CMake + Ninja (optional)',
        ok: Boolean(renderSupported && cmakeVer && ninjaVer),
        detail: !renderSupported
          ? `native render is unavailable for ${rid}`
          : `${renderTarget.backend} · ${cmakeVer && ninjaVer ? `${cmakeVer}, Ninja ${ninjaVer}` : 'missing CMake or Ninja (needed for build render)'}`,
      },
    ],
    readyScopes,
  };
}

function main() {
  const report = inspectEnvironment();
  console.log(`SimMaster Toolchain Doctor (${report.rid})`);
  console.log('');
  for (const item of report.checks) {
    const badge = item.ok ? '[OK]  ' : '[--]  ';
    console.log(`  ${badge}${item.name.padEnd(26)} ${item.detail}`);
  }
  console.log('');
  console.log(`Ready scopes: ${report.readyScopes.length > 0 ? report.readyScopes.join(', ') : 'none'}`);
  if (!report.readyScopes.includes('web')) {
    console.log('Next step: install Node.js 22+ and pnpm 9+, then run `./SimMaster.sh setup web` (or `.\\SimMaster.ps1 setup web`).');
  } else if (!report.checks[2].ok) {
    console.log('Next step: run `./SimMaster.sh setup web` (or `.\\SimMaster.ps1 setup web`) to install workspace packages.');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main();
}
