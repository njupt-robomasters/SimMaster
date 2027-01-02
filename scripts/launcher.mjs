#!/usr/bin/env node
/**
 * Unified cross-platform CLI entrypoint invoked by the thin `SimMaster.ps1`
 * and `SimMaster.sh` wrappers. Keeps Windows, Linux, and macOS command routing,
 * package auto-extraction, setup env handling, and interactive menu 1:1 in sync.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { extractZipArchive } from '../desktop/src/update-archive.cjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..');

const CHINA_ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/';
const CHINA_ELECTRON_CUSTOM_DIR = 'v{{ version }}';

const PACKAGE_VALUE_FLAGS = new Set(['--output', '-o', '--version', '--firmware-dir', '--extra-firmware-dir']);
const PACKAGE_BOOL_FLAGS = new Set(['--require-built', '--skip-zip', '--dry-run', '--web-only', '--skip-web', '--all']);
const PACKAGE_PREFIXES = ['--output=', '--version=', '--firmware-dir=', '--extra-firmware-dir='];

export const MENU_ITEMS = [
  ['1', 'web', '启动最新解包网页版（缺失时自动解包或构建）', ['web']],
  ['2', 'desktop', '启动最新解包桌面客户端（缺失时自动解包）', ['desktop']],
  ['3', 'build web', '构建并打包网页版 -> release/unpacked & release/dist', ['build', 'web']],
  ['4', 'build desktop', '构建并打包桌面客户端 -> release/unpacked & release/dist', ['build', 'desktop']],
  ['5', 'build all', '打包网页版、桌面客户端、独立引擎与 QEMU 源码', ['build', 'all']],
  ['6', 'web --dev', '启动网页端 Vite 开发服（热重载）', ['web', '--dev']],
  ['7', 'desktop --dev', '启动桌面端 Electron 开发模式', ['desktop', '--dev']],
  ['8', 'test', '运行 web / desktop / scripts / engine / render 单元测试', ['test']],
  ['9', 'clean', '清理 build/ 中间编译产物', ['clean']],
  ['10', 'setup web', '安装 Web 依赖并生成 Proto3 描述符', ['setup', 'web']],
  ['11', 'ci --fast', '本地预跑 CI 检查（tsc / vitest / desktop / scripts / C++20）', ['ci', '--fast']],
  ['12', 'doctor', '检查本机工具链与可开发范围', ['doctor']],
];

class CommandExitError extends Error {
  constructor(code, message = `Command exited with code ${code}`) {
    super(message);
    this.exitCode = code;
  }
}

export function detectLauncherRid(platform = process.platform, arch = process.arch) {
  if (platform === 'win32' && arch === 'x64') return 'windows-x64';
  if (platform === 'darwin' && arch === 'arm64') return 'macos-arm64';
  if (platform === 'linux' && arch === 'x64') return 'linux-x64';
  return null;
}

export function formatHelpText(shell = process.env.SIMMASTER_LAUNCHER_SHELL || (process.platform === 'win32' ? 'ps1' : 'sh')) {
  const isPs1 = shell === 'ps1';
  const prog = isPs1 ? '.\\SimMaster.ps1' : './SimMaster.sh';
  const sep = isPs1 ? '\\' : '/';
  const title = isPs1 ? 'SimMaster - Windows Entrypoint' : 'SimMaster - Linux / macOS Entrypoint';
  const desktopLabel = isPs1 ? 'SimMaster.exe' : 'desktop app';
  const cleanOpt = isPs1 ? '[--all | -All]' : '[--all]';
  const cleanDesc = isPs1 ? '--all / -All' : '--all';
  return [
    title,
    '',
    'Usage:',
    `  ${prog.padEnd(44)} Open the interactive numbered menu`,
    `  ${prog} <command> [args...]`,
    '',
    'Commands:',
    '  web [--dev | --port N | --dir PATH | --lan | --no-open]',
    `                                               Serve newest release${sep}unpacked${sep}SimMaster-Web-*${sep}`,
    `                                               (extracting from release${sep}dist${sep} or building if absent)`,
    '                                               and open the bound localhost URL, or run Vite with --dev',
    `  desktop [--dev | args...]                    Launch newest packaged ${desktopLabel} (auto-extracting`,
    `                                               from release${sep}dist${sep} if needed), or run Electron with --dev`,
    '  setup <web | desktop | engine | all> [--china-mirror]',
    '                                               Install scoped dependencies/tools on demand',
    '                                               (prints usage guide when called without a target)',
    '  build [web | desktop | engine | qemu | render | all] [args...]',
    '                                               Build target artifacts (web/desktop/all also package',
    `                                               into release${sep}unpacked${sep} and release${sep}dist${sep})`,
    '  build-assets [args...]                       Build shared compressed 3D assets and manifest',
    '  test [web | desktop | scripts | engine | render | all] [args...]',
    '                                               Run unit tests for the selected scope (default: all)',
    '  ci [web | engine | render | all] [--fast | --with-render | --only STEP,...]',
    '                                               Run shared local/CI verification checks',
    '  doctor                                       Inspect installed runtimes and ready dev scopes',
    `  package [args...]                            Package release${sep}dist${sep} (*.zip + SHA256SUMS.txt)`,
    `                                               and release${sep}unpacked${sep}`,
    '  package engine [args...]                     Package the standalone Engine from prebuilt runtimes',
    '  package qemu-source [args...]                Package matching sources for the native ZIPs',
    '  package all [args...]                        Package Web, Desktop, Engine and QEMU sources',
    `  clean ${cleanOpt.padEnd(38)} Remove build${sep} (pass ${cleanDesc} to also remove`,
    `                                               release${sep} and tmp${sep})`,
    '  help                                         Show this help message',
  ].join('\n');
}

export function formatSetupUsage(shell = process.env.SIMMASTER_LAUNCHER_SHELL || (process.platform === 'win32' ? 'ps1' : 'sh')) {
  const prog = shell === 'ps1' ? '.\\SimMaster.ps1' : './SimMaster.sh';
  return [
    `Usage: ${prog} setup <web | desktop | engine | all> [--china-mirror] [extra args...]`,
    '',
    'Targets:',
    '  web        Install Web + root workspace dependencies (sets ELECTRON_SKIP_BINARY_DOWNLOAD=1)',
    '             and generate Proto3 descriptors. Recommended for frontend work.',
    '  desktop    Install full Node workspace dependencies (including Electron) and generate Proto3.',
    '  engine     Prepare the C++20 engine dependencies and MuJoCo SDK.',
    '  all        Run both \'desktop\' and \'engine\' setup steps.',
    '',
    'Options:',
    '  --china-mirror  Download Electron from npmmirror (or set SIMMASTER_CHINA_MIRROR=1).',
  ].join('\n');
}

export function splitBuildArgs(inputArgs = [], target = 'all') {
  const engineArgs = [];
  const packageArgs = [];

  for (let i = 0; i < inputArgs.length; i++) {
    const arg = inputArgs[i];
    if (arg === '--rid' || arg === '-r') {
      if (i + 1 >= inputArgs.length || inputArgs[i + 1].startsWith('-')) {
        throw new Error(`Option "${arg}" requires a RID value (windows-x64 | linux-x64 | macos-arm64).`);
      }
      const val = inputArgs[++i];
      engineArgs.push(arg, val);
      packageArgs.push(arg, val);
    } else if (arg.startsWith('--rid=')) {
      const val = arg.slice('--rid='.length);
      if (!val) throw new Error('Option "--rid=" requires a non-empty RID value.');
      engineArgs.push(arg);
      packageArgs.push(arg);
    } else if (PACKAGE_VALUE_FLAGS.has(arg)) {
      if (i + 1 >= inputArgs.length) {
        throw new Error(`Option "${arg}" requires a value.`);
      }
      packageArgs.push(arg, inputArgs[++i]);
    } else if (PACKAGE_BOOL_FLAGS.has(arg) || PACKAGE_PREFIXES.some((prefix) => arg.startsWith(prefix))) {
      packageArgs.push(arg);
    } else {
      engineArgs.push(arg);
    }
  }

  if (target === 'desktop' && packageArgs.includes('--web-only')) {
    throw new Error('Option "--web-only" is incompatible with "build desktop". Use "build web" instead.');
  }

  return { engineArgs, packageArgs };
}

export function buildSetupEnvironment(target, baseEnv = process.env, extraArgs = []) {
  const env = { ...baseEnv };
  const passArgs = [];
  let chinaMirror = env.SIMMASTER_CHINA_MIRROR === '1' || env.SIMMASTER_CHINA_MIRROR === 'true';

  for (const arg of extraArgs) {
    if (arg === '--china-mirror') chinaMirror = true;
    else passArgs.push(arg);
  }

  if (target === 'web') {
    env.ELECTRON_SKIP_BINARY_DOWNLOAD = '1';
    return { env, pnpmArgs: ['install', '--config.side-effects-cache=false', ...passArgs] };
  }

  // Explicitly clear any stale skip flag from earlier `setup web` or shell sessions.
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'electron_skip_binary_download') delete env[key];
  }

  const mirrorFlags = [];
  if (chinaMirror) {
    env.ELECTRON_MIRROR = CHINA_ELECTRON_MIRROR;
    env.ELECTRON_CUSTOM_DIR = CHINA_ELECTRON_CUSTOM_DIR;
    mirrorFlags.push(
      `--config.electron_mirror=${CHINA_ELECTRON_MIRROR}`,
      `--config.electron_custom_dir=${CHINA_ELECTRON_CUSTOM_DIR}`,
    );
  }

  return {
    env,
    pnpmArgs: ['install', '--config.side-effects-cache=false', ...mirrorFlags, ...passArgs],
    mirrorFlags,
  };
}

export function listScriptTests(repoRoot = DEFAULT_REPO_ROOT) {
  const dir = path.join(repoRoot, 'scripts', '__tests__');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.test.mjs'))
    .map((entry) => `scripts/__tests__/${entry.name}`)
    .sort((a, b) => a.localeCompare(b));
}

export function planTestSteps(target = 'all', extraArgs = [], repoRoot = DEFAULT_REPO_ROOT) {
  const norm = String(target || 'all').toLowerCase();
  const scriptTests = () => listScriptTests(repoRoot);
  switch (norm) {
    case 'web':
      return [{ tool: 'pnpm', args: ['--filter', '@simmaster/web', 'test', ...extraArgs] }];
    case 'desktop':
      return [
        { tool: 'pnpm', args: ['--filter', '@simmaster/desktop', 'build'] },
        { tool: 'pnpm', args: ['--filter', '@simmaster/desktop', 'test', ...extraArgs] },
      ];
    case 'scripts': {
      const files = scriptTests();
      return files.length ? [{ tool: 'node', args: ['--test', ...files, ...extraArgs] }] : [];
    }
    case 'engine':
      return [{ tool: 'node', args: ['scripts/build-engine.mjs', '--test', ...extraArgs] }];
    case 'render':
      return [{ tool: 'node', args: ['scripts/build-render.mjs', '--test', ...extraArgs] }];
    case 'all': {
      const files = scriptTests();
      return [
        { tool: 'pnpm', args: ['--filter', '@simmaster/web', 'test'] },
        { tool: 'pnpm', args: ['--filter', '@simmaster/desktop', 'build'] },
        { tool: 'pnpm', args: ['--filter', '@simmaster/desktop', 'test'] },
        ...(files.length ? [{ tool: 'node', args: ['--test', ...files] }] : []),
        { tool: 'node', args: ['scripts/build-engine.mjs', '--test', ...extraArgs] },
        { tool: 'node', args: ['scripts/build-render.mjs', '--test'] },
      ];
    }
    default:
      throw new Error(`Unknown test target "${target}". Expected: web | desktop | scripts | engine | render | all`);
  }
}

function findDesktopBinInDir(dir, platform = process.platform) {
  if (platform === 'win32') {
    const exe = path.join(dir, 'SimMaster.exe');
    return fs.existsSync(exe) && fs.statSync(exe).isFile() ? exe : null;
  }
  if (platform === 'darwin') {
    const appBin = path.join(dir, 'SimMaster.app', 'Contents', 'MacOS', 'SimMaster');
    if (fs.existsSync(appBin) && fs.statSync(appBin).isFile()) return appBin;
  }
  const bin = path.join(dir, 'SimMaster');
  if (fs.existsSync(bin) && fs.statSync(bin).isFile()) return bin;
  return null;
}

function sortByMtimeThenNameDesc(entries) {
  return entries.sort((a, b) => {
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    if (b.name > a.name) return 1;
    if (b.name < a.name) return -1;
    return 0;
  });
}

function listMatchingEntries(dirPath, kind, regex) {
  if (!fs.existsSync(dirPath)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    if (kind === 'dir' && !entry.isDirectory()) continue;
    if (kind === 'file' && !entry.isFile()) continue;
    if (!regex.test(entry.name)) continue;
    const full = path.join(dirPath, entry.name);
    try {
      results.push({ name: entry.name, full, mtimeMs: fs.statSync(full).mtimeMs });
    } catch {
      // Skip transient or unreadable entries
    }
  }
  return sortByMtimeThenNameDesc(results);
}

export async function extractDistZipToUnpacked(repoRoot, zipPath, kind, platform = process.platform) {
  const unpackedRoot = path.join(repoRoot, 'release', 'unpacked');
  await fsp.mkdir(unpackedRoot, { recursive: true });

  const zipName = path.basename(zipPath);
  const baseName = zipName.replace(/\.zip$/i, '');
  let targetDir = null;
  for (let attempt = 1; attempt <= 99; attempt++) {
    const candName = attempt === 1 ? baseName : `${baseName}-${attempt}`;
    const candPath = path.join(unpackedRoot, candName);
    if (!fs.existsSync(candPath)) {
      targetDir = candPath;
      break;
    }
  }
  if (!targetDir) {
    throw new Error(`Could not allocate unpacked directory under ${unpackedRoot} for ${zipName}`);
  }

  const tmpDir = path.join(unpackedRoot, `.extract-tmp-${baseName}-${process.pid}-${Date.now()}`);
  try {
    await extractZipArchive(zipPath, tmpDir, { flattenSingleRoot: true });
    const hasEntry = kind === 'web'
      ? fs.existsSync(path.join(tmpDir, 'index.html'))
      : Boolean(findDesktopBinInDir(tmpDir, platform));
    if (!hasEntry) return null;

    await fsp.rename(tmpDir, targetDir);
    const now = new Date();
    await fsp.utimes(targetDir, now, now).catch(() => {});
    console.error(`Extracted ${zipName} -> ${targetDir}`);
    return targetDir;
  } catch {
    return null;
  } finally {
    if (fs.existsSync(tmpDir)) {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

export function resolveLatestDesktopBin(repoRoot, { platform = process.platform, arch = process.arch } = {}) {
  const rid = detectLauncherRid(platform, arch);
  if (!rid) return null;
  const unpackedRoot = path.join(repoRoot, 'release', 'unpacked');
  const escaped = rid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`^SimMaster-Desktop-.+-${escaped}(?:-\\d+)?$`);
  for (const dir of listMatchingEntries(unpackedRoot, 'dir', pattern)) {
    const candidate = findDesktopBinInDir(dir.full, platform);
    if (candidate) return candidate;
  }
  return null;
}

export async function resolveOrExtractDesktopBin(repoRoot, { platform = process.platform, arch = process.arch } = {}) {
  const existing = resolveLatestDesktopBin(repoRoot, { platform, arch });
  if (existing) return existing;

  const rid = detectLauncherRid(platform, arch);
  if (!rid) return null;
  const distRoot = path.join(repoRoot, 'release', 'dist');
  const escaped = rid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const zipPattern = new RegExp(`^SimMaster-Desktop-.+-${escaped}\\.zip$`);
  for (const zip of listMatchingEntries(distRoot, 'file', zipPattern)) {
    const extracted = await extractDistZipToUnpacked(repoRoot, zip.full, 'desktop', platform);
    if (extracted) {
      const candidate = findDesktopBinInDir(extracted, platform);
      if (candidate) return candidate;
    }
  }
  return null;
}

export function resolveLatestUnpackedWebDir(repoRoot) {
  const unpackedRoot = path.join(repoRoot, 'release', 'unpacked');
  for (const dir of listMatchingEntries(unpackedRoot, 'dir', /^SimMaster-Web-.+$/)) {
    const idx = path.join(dir.full, 'index.html');
    if (fs.existsSync(idx) && fs.statSync(idx).isFile()) return dir.full;
  }
  return null;
}

export async function resolveOrExtractUnpackedWebDir(repoRoot) {
  const existing = resolveLatestUnpackedWebDir(repoRoot);
  if (existing) return existing;

  const distRoot = path.join(repoRoot, 'release', 'dist');
  for (const zip of listMatchingEntries(distRoot, 'file', /^SimMaster-Web-.+\.zip$/)) {
    const extracted = await extractDistZipToUnpacked(repoRoot, zip.full, 'web');
    if (extracted) return extracted;
  }
  return null;
}

function invokeTool(tool, args, { repoRoot, env = process.env, inheritStdin = true } = {}) {
  const isWin = process.platform === 'win32';
  const executable = tool === 'node'
    ? process.execPath
    : tool === 'pnpm'
      ? (isWin ? 'pnpm.cmd' : 'pnpm')
      : tool;
  const useShell = isWin && tool === 'pnpm';
  const res = spawnSync(executable, args, {
    cwd: repoRoot,
    env,
    stdio: [inheritStdin ? 'inherit' : 'ignore', 'inherit', 'inherit'],
    shell: useShell,
    windowsHide: false,
  });
  if (res.error) {
    if (res.error.code === 'ENOENT') {
      console.error(`Missing required tool '${tool}'. Install it and add it to PATH.`);
    } else {
      console.error(`Failed to execute '${tool}': ${res.error.message}`);
    }
    throw new CommandExitError(1);
  }
  if (res.status !== 0) {
    throw new CommandExitError(res.status ?? 1);
  }
}

async function ensureUnpackedWebDir(repoRoot, ioOpts) {
  const webDir = await resolveOrExtractUnpackedWebDir(repoRoot);
  if (webDir) return webDir;

  if (!fs.existsSync(path.join(repoRoot, 'build', 'web', 'index.html'))) {
    invokeTool('pnpm', ['--filter', '@simmaster/web', 'build'], { repoRoot, ...ioOpts });
  }
  invokeTool('node', ['scripts/package-desktop.mjs', '--web-only'], { repoRoot, ...ioOpts });

  const built = resolveLatestUnpackedWebDir(repoRoot);
  if (!built) {
    console.error('Failed to locate unpacked web build under release/unpacked/SimMaster-Web-*/.');
    throw new CommandExitError(1);
  }
  return built;
}

export async function dispatchCommand(cmd, rest = [], {
  repoRoot = DEFAULT_REPO_ROOT,
  shell = process.env.SIMMASTER_LAUNCHER_SHELL || (process.platform === 'win32' ? 'ps1' : 'sh'),
  env = process.env,
  inheritStdin = true,
} = {}) {
  const normalizedCmd = String(cmd || '').toLowerCase();
  const ioOpts = { env, inheritStdin };
  const prog = shell === 'ps1' ? '.\\SimMaster.ps1' : './SimMaster.sh';

  switch (normalizedCmd) {
    case 'help':
    case '-h':
    case '--help':
      console.log(formatHelpText(shell));
      return 0;

    case 'web': {
      if (rest.includes('--dev')) {
        const extra = rest.filter((a) => a !== '--dev');
        invokeTool('pnpm', ['--filter', '@simmaster/web', 'dev', ...extra], { repoRoot, ...ioOpts });
        return 0;
      }
      const hasHelp = rest.includes('--help') || rest.includes('-h');
      const hasExplicitDir = rest.some((a) => a === '--dir' || a.startsWith('--dir='));
      const hasOpenControl = rest.includes('--open') || rest.includes('--no-open');
      const serverArgs = ['scripts/preview-server.mjs'];
      if (!hasExplicitDir && !hasHelp) {
        const webDir = await ensureUnpackedWebDir(repoRoot, ioOpts);
        serverArgs.push('--dir', webDir);
      }
      if (!hasOpenControl && !hasHelp) {
        serverArgs.push('--open');
      }
      serverArgs.push(...rest);
      invokeTool('node', serverArgs, { repoRoot, ...ioOpts });
      return 0;
    }

    case 'desktop': {
      if (rest.includes('--dev')) {
        const extra = rest.filter((a) => a !== '--dev');
        invokeTool('pnpm', ['--filter', '@simmaster/desktop', 'dev', ...extra], { repoRoot, ...ioOpts });
        return 0;
      }
      const rid = detectLauncherRid();
      if (!rid) {
        console.log(`Packaged desktop builds are not available for ${process.platform}-${process.arch}; starting Electron dev mode.`);
      } else {
        const exe = await resolveOrExtractDesktopBin(repoRoot);
        if (exe) {
          invokeTool(exe, rest, { repoRoot, ...ioOpts });
          return 0;
        }
        console.log(`No packaged desktop build found in release/unpacked/ or release/dist/; starting Electron dev mode (run '${prog} build desktop' to build a standalone package).`);
      }
      invokeTool('pnpm', ['--filter', '@simmaster/desktop', 'dev', ...rest], { repoRoot, ...ioOpts });
      return 0;
    }

    case 'setup': {
      if (rest.length === 0) {
        console.error(formatSetupUsage(shell));
        return 1;
      }
      const target = rest[0].toLowerCase();
      const setupRest = rest.slice(1);
      if (target === '-h' || target === '--help' || target === 'help') {
        console.log(formatSetupUsage(shell));
        return 0;
      }
      if (target === 'web') {
        const cfg = buildSetupEnvironment('web', env, setupRest);
        invokeTool('pnpm', cfg.pnpmArgs, { repoRoot, env: cfg.env, inheritStdin });
        invokeTool('node', ['scripts/gen-proto.mjs'], { repoRoot, ...ioOpts });
        return 0;
      }
      if (target === 'desktop' || target === 'all') {
        const cfg = buildSetupEnvironment(target, env, setupRest);
        invokeTool('pnpm', cfg.pnpmArgs, { repoRoot, env: cfg.env, inheritStdin });
        const distDir = path.join(repoRoot, 'desktop', 'node_modules', 'electron', 'dist');
        const installJs = path.join(repoRoot, 'desktop', 'node_modules', 'electron', 'install.js');
        if (!fs.existsSync(distDir) && fs.existsSync(installJs)) {
          invokeTool(
            'pnpm',
            [...cfg.mirrorFlags, '--filter', '@simmaster/desktop', 'exec', 'node', 'node_modules/electron/install.js'],
            { repoRoot, env: cfg.env, inheritStdin },
          );
        }
        invokeTool('node', ['scripts/gen-proto.mjs'], { repoRoot, ...ioOpts });
        if (target === 'all') {
          invokeTool('node', ['scripts/build-engine.mjs', '--setup'], { repoRoot, ...ioOpts });
          invokeTool('node', ['scripts/doctor.mjs'], { repoRoot, ...ioOpts });
        }
        return 0;
      }
      if (target === 'engine') {
        invokeTool('node', ['scripts/build-engine.mjs', '--setup', ...setupRest], { repoRoot, ...ioOpts });
        invokeTool('node', ['scripts/doctor.mjs'], { repoRoot, ...ioOpts });
        return 0;
      }
      console.error(`Unknown setup target '${target}'.`);
      console.error(formatSetupUsage(shell));
      return 1;
    }

    case 'build': {
      if (rest.includes('--help') || rest.includes('-h')) {
        console.log(formatHelpText(shell));
        return 0;
      }
      const validTargets = new Set(['web', 'desktop', 'engine', 'qemu', 'render', 'all']);
      let target = 'all';
      let buildRest = rest;
      if (rest.length > 0 && validTargets.has(rest[0].toLowerCase())) {
        target = rest[0].toLowerCase();
        buildRest = rest.slice(1);
      }
      if (target === 'web') {
        invokeTool('pnpm', ['--filter', '@simmaster/web', 'build'], { repoRoot, ...ioOpts });
        invokeTool('node', ['scripts/package-desktop.mjs', '--web-only', ...buildRest], { repoRoot, ...ioOpts });
      } else if (target === 'engine') {
        invokeTool('node', ['scripts/build-engine.mjs', ...buildRest], { repoRoot, ...ioOpts });
      } else if (target === 'qemu') {
        invokeTool('node', ['scripts/build-qemu.mjs', ...buildRest], { repoRoot, ...ioOpts });
      } else if (target === 'render') {
        invokeTool('node', ['scripts/build-render.mjs', ...buildRest], { repoRoot, ...ioOpts });
      } else {
        const split = splitBuildArgs(buildRest, target);
        invokeTool('pnpm', ['--filter', '@simmaster/web', 'build'], { repoRoot, ...ioOpts });
        invokeTool('pnpm', ['--filter', '@simmaster/desktop', 'build'], { repoRoot, ...ioOpts });
        invokeTool('node', ['scripts/build-engine.mjs', '--build-render', '--with-qemu', ...split.engineArgs], { repoRoot, ...ioOpts });
        const pkgFlag = target === 'desktop' ? '--skip-web' : '--all';
        invokeTool('node', ['scripts/package-desktop.mjs', pkgFlag, ...split.packageArgs], { repoRoot, ...ioOpts });
      }
      return 0;
    }

    case 'build-assets':
      invokeTool('node', ['scripts/assets/build-assets.mjs', ...rest], { repoRoot, ...ioOpts });
      return 0;

    case 'test': {
      const validTargets = new Set(['web', 'desktop', 'scripts', 'engine', 'render', 'all']);
      let target = 'all';
      let testRest = rest;
      if (rest.length > 0 && validTargets.has(rest[0].toLowerCase())) {
        target = rest[0].toLowerCase();
        testRest = rest.slice(1);
      }
      for (const step of planTestSteps(target, testRest, repoRoot)) {
        invokeTool(step.tool, step.args, { repoRoot, ...ioOpts });
      }
      return 0;
    }

    case 'ci':
      invokeTool('node', ['scripts/ci-check.mjs', ...rest], { repoRoot, ...ioOpts });
      return 0;

    case 'doctor':
      invokeTool('node', ['scripts/doctor.mjs', ...rest], { repoRoot, ...ioOpts });
      return 0;

    case 'package': {
      const sub = rest[0]?.toLowerCase();
      if (sub === 'engine') {
        invokeTool('node', ['scripts/package-engine.mjs', ...rest.slice(1)], { repoRoot, ...ioOpts });
      } else if (sub === 'qemu-source') {
        invokeTool('node', ['scripts/package-qemu-source.mjs', ...rest.slice(1)], { repoRoot, ...ioOpts });
      } else if (sub === 'all') {
        invokeTool('node', ['scripts/package-desktop.mjs', '--all', ...rest.slice(1)], { repoRoot, ...ioOpts });
      } else {
        invokeTool('node', ['scripts/package-desktop.mjs', ...rest], { repoRoot, ...ioOpts });
      }
      return 0;
    }

    case 'clean': {
      let cleanAll = false;
      for (const arg of rest) {
        if (['--all', '-All', '-all', '-a'].includes(arg)) {
          cleanAll = true;
        } else {
          console.error(`Unknown clean option '${arg}'. Usage: ${prog} clean [--all]`);
          return 1;
        }
      }
      const targets = cleanAll ? ['build', 'release', 'tmp'] : ['build'];
      let removedAny = false;
      for (const rel of targets) {
        const full = path.join(repoRoot, rel);
        if (fs.existsSync(full)) {
          await fsp.rm(full, { recursive: true, force: true });
          console.log(`Removed ${rel}`);
          removedAny = true;
        }
      }
      if (!removedAny) {
        console.log(`Nothing to clean (${targets.join(', ')}).`);
      }
      return 0;
    }

    default:
      console.error(`Unknown command '${normalizedCmd}'. Run ${prog} help for usage.`);
      return 1;
  }
}

function createLineReader(input) {
  const queue = [];
  let closed = false;
  let waiter = null;

  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (waiter) {
      const resolve = waiter;
      waiter = null;
      resolve(line);
    } else {
      queue.push(line);
    }
  });
  rl.on('close', () => {
    closed = true;
    if (waiter) {
      const resolve = waiter;
      waiter = null;
      resolve(null);
    }
  });

  return {
    nextLine() {
      if (queue.length > 0) return Promise.resolve(queue.shift());
      if (closed) return Promise.resolve(null);
      return new Promise((resolve) => { waiter = resolve; });
    },
    close() {
      rl.close();
    },
  };
}

async function startInteractiveMenu({ repoRoot, shell }) {
  const isPs1 = shell === 'ps1';
  const heading = isPs1 ? '=== SimMaster 操作菜单 (Windows) ===' : '=== SimMaster 操作菜单 (Linux / macOS) ===';
  const prog = isPs1 ? '.\\SimMaster.ps1' : './SimMaster.sh';
  const prefix = isPs1 ? '>' : '$';
  const menuMap = new Map(MENU_ITEMS.map(([num, , , mapped]) => [num, mapped]));
  const reader = createLineReader(process.stdin);

  try {
    while (true) {
      console.log('');
      console.log(heading);
      for (const [num, cmdLabel, desc] of MENU_ITEMS) {
        console.log(`${num.padStart(3)}. ${cmdLabel.padEnd(16)} ${desc}`);
      }
      console.log('  0. 退出');
      console.log('');
      process.stdout.write('请选择编号 [0-12]: ');

      const rawChoice = await reader.nextLine();
      if (rawChoice === null) {
        console.log('');
        return 0;
      }

      const choice = rawChoice.trim();
      if (choice === '0') return 0;

      const mapped = menuMap.get(choice);
      if (!mapped) {
        console.log('无效编号，请重试。');
        continue;
      }

      console.log(`${prefix} ${prog} ${mapped.join(' ')}`);
      try {
        const code = await dispatchCommand(mapped[0], mapped.slice(1), {
          repoRoot,
          shell,
          inheritStdin: Boolean(process.stdin.isTTY),
        });
        if (code !== 0) console.log(`[失败] 命令退出码: ${code}`);
      } catch (err) {
        const code = err instanceof CommandExitError ? err.exitCode : 1;
        if (!(err instanceof CommandExitError)) console.error(err.message);
        console.log(`[失败] 命令退出码: ${code}`);
      }
    }
  } finally {
    reader.close();
  }
}

async function main() {
  const shell = process.env.SIMMASTER_LAUNCHER_SHELL || (process.platform === 'win32' ? 'ps1' : 'sh');
  const repoRoot = DEFAULT_REPO_ROOT;
  const args = process.argv.slice(2);

  if (args.length === 0) {
    process.exitCode = await startInteractiveMenu({ repoRoot, shell });
    return;
  }

  try {
    process.exitCode = await dispatchCommand(args[0], args.slice(1), { repoRoot, shell });
  } catch (err) {
    if (err instanceof CommandExitError) {
      process.exitCode = err.exitCode;
    } else {
      console.error(err.message);
      process.exitCode = 1;
    }
  }
}

const isMain = Boolean(process.argv[1]) &&
  (process.platform === 'win32'
    ? path.resolve(process.argv[1]).toLowerCase() === __filename.toLowerCase()
    : path.resolve(process.argv[1]) === __filename);

if (isMain) {
  await main();
}
