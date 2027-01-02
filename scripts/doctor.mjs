#!/usr/bin/env node
/**
 * Read-only local toolchain inspector for SimMaster (`./SimMaster.sh doctor` / `.\SimMaster.ps1 doctor`).
 * Reports installed runtimes, repo-local portable tools under `tools/<tool>/<platform>/`, and ready dev scopes.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { hasMujoco, MUJOCO_VERSION, parseArgs as engineArgs } from './build-engine.mjs';
import { detectHostRid, nativeToolchain, SUPPORTED_RIDS as RENDER_TARGETS } from './native-toolchain.mjs';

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
  const nodeVer = process.version;
  const nodeOk = (parseMajor(nodeVer) ?? 0) >= 22;

  const pnpmBin = isWin ? 'pnpm.cmd' : 'pnpm';
  const pnpmVer = runVersion(pnpmBin, ['-v']);
  const pnpmOk = Boolean(pnpmVer && (parseMajor(pnpmVer) ?? 0) >= 9);

  const webDepsOk = fs.existsSync(path.join(repoRoot, 'web', 'node_modules'));
  const electronBinOk = fs.existsSync(path.join(repoRoot, 'desktop', 'node_modules', 'electron', 'dist'));

  const sdk = path.join(repoRoot, 'tools', 'mujoco', rid);
  const mujocoOk = !!RENDER_TARGETS[rid] && hasMujoco(engineArgs(['--rid', rid]), sdk);
  let toolchain;
  if (platform === process.platform) {
    try { toolchain = nativeToolchain(env); } catch (error) { toolchain = { error: error.message }; }
  }

  const qemuBin = path.join('build', rid, 'qemu', isWin ? 'qemu.exe' : 'qemu');
  const qemuOk = fs.existsSync(path.join(repoRoot, qemuBin));

  const cmakeVer = toolchain?.cmake && runVersion(toolchain.cmake);
  const ninjaVer = toolchain?.ninja && runVersion(toolchain.ninja);
  const renderTarget = RENDER_TARGETS[rid];
  const renderSupported = renderTarget?.platform === platform;

  const readyScopes = [];
  if (nodeOk && pnpmOk && webDepsOk) readyScopes.push('web');
  if (nodeOk && pnpmOk && webDepsOk && electronBinOk) readyScopes.push('desktop');
  if (nodeOk && mujocoOk && cmakeVer && ninjaVer) readyScopes.push('engine');
  if (qemuOk) readyScopes.push('qemu');
  if (nodeOk && renderSupported && cmakeVer && ninjaVer) readyScopes.push('render');

  return {
    rid,
    platDir,
    checks: [
      { name: 'Node.js (>=22)', ok: nodeOk, detail: nodeVer },
      { name: 'pnpm (>=9)', ok: pnpmOk, detail: pnpmVer || 'not found in PATH' },
      { name: 'Web node_modules', ok: webDepsOk, detail: webDepsOk ? 'installed' : 'run setup web' },
      { name: 'Electron binary', ok: electronBinOk, detail: electronBinOk ? 'installed' : 'skipped or not installed (setup desktop)' },
      {
        name: `Portable MuJoCo ${MUJOCO_VERSION}`,
        ok: mujocoOk,
        detail: mujocoOk ? `tools/mujoco/${rid}` : 'not installed (setup engine)',
      },
      { name: 'QEMU MCU (optional)', ok: qemuOk, detail: qemuOk ? qemuBin : 'not built (build qemu)' },
      {
        name: 'CMake + Ninja (optional)',
        ok: Boolean(renderSupported && cmakeVer && ninjaVer),
        detail: !renderSupported
          ? `native render is unavailable for ${rid}`
          : `${renderTarget.backend} · ${cmakeVer && ninjaVer ? `${cmakeVer}, Ninja ${ninjaVer}` : toolchain?.error || 'missing CMake or Ninja'}`,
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
  if (!report.checks[0].ok || !report.checks[1].ok) {
    console.log('Next step: install Node.js 22+ and pnpm 9+, then run `./SimMaster.sh setup web` (or `.\\SimMaster.ps1 setup web`).');
  } else if (!report.checks[2].ok) {
    console.log('Next step: run `./SimMaster.sh setup web` (or `.\\SimMaster.ps1 setup web`) to install workspace packages.');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main();
}
