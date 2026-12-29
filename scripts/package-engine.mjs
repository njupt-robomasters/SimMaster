#!/usr/bin/env node
/** Assemble a relocatable, self-contained native Engine without Electron or Web assets. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  detectHostRid, isPortableRenodeInstalled, MUJOCO_VERSION, OPENOCD_CONFIGS, RENODE_VERSION,
} from './build-engine.mjs';
import { qemuPlan, qemuSourcePlan } from './build-qemu.mjs';
import { SUPPORTED_RIDS } from './build-render.mjs';
import { boardDescriptionNames, renderBoardDescription } from './board-repl.mjs';
import {
  copyMujocoFiles, createZipArchive, ensureSelfContainedEngineAndRuntimes,
  hasArmMTranslatorIfPlatformLibPresent, isExcludedEngineRelPath, parseArgs as desktopArgs,
  pruneOldDistArchives, publishUnpackedArtifact, resolveEffectiveAppVersion, resolveReleaseVersionInfo,
  writeComplianceNotices, writeSha256Sums,
} from './package-desktop.mjs';
import { verifyEngineArchive } from './verify-engine-package.mjs';

const root = path.resolve(import.meta.dirname, '..');
const build = path.join(root, 'build');
const boards = path.join(root, 'backend', 'SimMaster.Core', 'Boards');
const scripts = path.join(root, 'backend', 'SimMaster.OpenOcd', 'scripts');

export function parseEngineArgs(args) {
  const { values } = parseArgs({ args, options: {
    rid: { type: 'string', short: 'r', default: detectHostRid() },
    version: { type: 'string' }, output: { type: 'string', short: 'o', default: path.join(root, 'release') },
    'dry-run': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) return { help: true };
  const rid = values.rid.toLowerCase();
  if (!Object.hasOwn(SUPPORTED_RIDS, rid)) throw new Error('Unsupported Engine package RID: ' + rid);
  const { spec } = desktopArgs(['--rid', rid]);
  return { rid, spec, releaseDir: path.resolve(values.output), versionOverride: values.version,
    dryRun: values['dry-run'], requireBuilt: true };
}

export function engineInputs({ rid, spec }) {
  const engineSource = path.join(build, 'backend', rid, 'publish');
  const tools = path.join(root, 'tools', spec.platformDir);
  const qemu = qemuPlan(rid);
  return {
    engineSource, renderDir: path.join(build, 'render', rid),
    renodeDir: path.join(engineSource, 'runtime', 'renode'), portableRenode: path.join(tools, 'renode'),
    mujocoDir: path.join(tools, 'mujoco'), qemuDir: qemu.output, qemuBin: qemu.exe,
    proxy: spec.isPosixTarget ? 'openocd_proxy' : 'openocd_proxy.exe',
    ide: spec.isPosixTarget ? 'openocd' : 'openocd.exe',
    licenseFile: path.join(root, 'LICENSE'), thirdPartyFile: path.join(root, 'THIRD-PARTY-LICENSES.md'),
  };
}

async function requireFile(file) {
  const stat = await fs.stat(file);
  if (!stat.isFile() || !stat.size) throw new Error('Missing or empty runtime file: ' + file);
}

async function requireIdentical(source, target) {
  if (!(await fs.readFile(source)).equals(await fs.readFile(target)))
    throw new Error('Runtime payload differs from its source: ' + target);
}

// Keep every upstream file, including tests, translators, scripts, dotfiles and
// relative symlinks. A handful of sentinel files cannot detect a cropped build.
export async function verifyRenodePayload(original, packaged) {
  for (const file of await fs.readdir(packaged)) {
    if (/^(?:history|renode\.ini(?:\.lock)?|settings\.json|user_data|.*\.log)$/i.test(file))
      throw new Error('Private Renode runtime state in release: ' + file);
  }
  let count = 0;
  for (const entry of await fs.readdir(original, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    const source = path.join(entry.parentPath, entry.name);
    const target = path.join(packaged, path.relative(original, source));
    const staged = await fs.lstat(target);
    if (entry.isSymbolicLink()) {
      if (!staged.isSymbolicLink() || await fs.readlink(source) !== await fs.readlink(target))
        throw new Error('Broken Renode symlink: ' + target);
    } else {
      if (!staged.isFile()) throw new Error('Invalid Renode file: ' + target);
      await requireIdentical(source, target);
    }
    count++;
  }
  return count;
}

export function isHostFile(relative, spec) {
  if (isExcludedEngineRelPath(relative, spec)) return false;
  if (relative === spec.engineBin || (spec.platformDir === 'linux' && relative === 'sim-child')) return true;
  if (/^SimMaster\.(Engine|OpenOcd)\.(deps|runtimeconfig)\.json$/.test(relative)) return true;
  return /^(?:runtimes\/[\w.-]+\/native\/)?[^/]+\.(dll|so(?:\.[\d.]+)?|dylib)$/i.test(relative)
    || /^[a-z]{2,3}(?:-[\w]+)?\/[^/]+\.resources\.dll$/i.test(relative);
}

async function copyFile(source, target) {
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.copyFile(source, target);
}

async function stageHost(dir, sources, spec) {
  async function visit(relative = '') {
    for (const entry of await fs.readdir(path.join(sources.engineSource, relative), { withFileTypes: true })) {
      const file = path.posix.join(relative, entry.name);
      if (entry.isDirectory() && (file === 'runtimes' || file.startsWith('runtimes/') || /^[a-z]{2,3}(?:-[\w]+)?$/.test(file))) {
        await visit(file);
      } else if (entry.isFile() && isHostFile(file, spec)) {
        await copyFile(path.join(sources.engineSource, file), path.join(dir, file));
      }
    }
  }
  await visit();
  for (const name of ['Engine', 'OpenOcd']) {
    const config = path.join(dir, 'SimMaster.' + name + '.runtimeconfig.json');
    const { runtimeOptions } = JSON.parse(await fs.readFile(config, 'utf8'));
    if (!runtimeOptions?.includedFrameworks?.some(f => f.name === 'Microsoft.NETCore.App'))
      throw new Error('Expected self-contained .NET in ' + config);
    await requireFile(path.join(dir, 'SimMaster.' + name + '.deps.json'));
  }
}

async function stageProxyAndBoards(runtime, sources) {
  const published = path.join(sources.engineSource, 'runtime');
  const proxy = path.join(runtime, 'openocd_proxy');
  await copyFile(path.join(published, 'standalone', sources.proxy), path.join(runtime, '..', sources.proxy));
  await copyFile(path.join(published, 'standalone', sources.ide), path.join(proxy, 'bin', sources.ide));
  for (const file of OPENOCD_CONFIGS) {
    const source = path.join(published, 'openocd_proxy', 'scripts', file);
    await requireIdentical(path.join(scripts, file), source);
    await copyFile(source, path.join(proxy, 'scripts', file));
  }
  const helper = path.join(published, 'scripts', 'usbip_attach.py');
  await requireIdentical(path.join(root, 'backend', 'SimMaster.Sensors', 'runtime', 'usbip_attach.py'), helper);
  await copyFile(helper, path.join(runtime, 'scripts', 'usbip_attach.py'));
  for (const description of boardDescriptionNames()) {
    const file = description.replace(/\.repl$/, '.board.json');
    const board = path.join(boards, file);
    const text = renderBoardDescription(JSON.parse(await fs.readFile(board, 'utf8')));
    if (await fs.readFile(path.join(runtime, 'renode', description), 'utf8') !== text)
      throw new Error('Outdated Renode board description: ' + file);
    await copyFile(board, path.join(runtime, 'boards', file));
  }
}

export async function stageEnginePackage(dir, options, sources, version) {
  const { rid, spec } = options;
  await ensureSelfContainedEngineAndRuntimes(options, sources);
  if (!isPortableRenodeInstalled(sources.portableRenode, spec.renodeBin) ||
      !hasArmMTranslatorIfPlatformLibPresent(sources.renodeDir))
    throw new Error('Missing complete portable Renode ' + RENODE_VERSION + ' for ' + rid);
  const runtime = path.join(dir, 'runtime');
  await stageHost(dir, sources, spec);
  for (const file of SUPPORTED_RIDS[rid].requiredFiles) {
    await copyFile(path.join(sources.renderDir, file), path.join(dir, file));
  }
  await copyMujocoFiles(sources.mujocoDir, path.join(runtime, 'mujoco'), spec);
  const renode = path.join(runtime, 'renode');
  await fs.cp(sources.renodeDir, renode, { recursive: true, verbatimSymlinks: true });
  const renodeFiles = await verifyRenodePayload(sources.portableRenode, renode);
  await stageProxyAndBoards(runtime, sources);

  const qemu = path.join(runtime, 'qemu');
  const source = qemuSourcePlan(rid);
  await fs.cp(sources.qemuDir, qemu, { recursive: true, verbatimSymlinks: true });
  const notices = rid === 'osx-arm64' ? ['dtc', 'ffi', 'glib', 'intl', 'pcre'] : ['dtc'];
  for (const name of [sources.qemuBin, 'COPYING', 'COPYING.LIB', 'NOTICE', ...notices.map(n => 'LICENSES/' + n + '.txt')])
    await requireFile(path.join(qemu, name));
  const notice = await fs.readFile(path.join(qemu, 'NOTICE'), 'utf8');
  if (!notice.split(/\r?\n/).includes('Source SHA-256 ' + source.id))
    throw new Error('QEMU build differs from the current machine sources. Run build qemu.');

  const executables = [spec.engineBin, sources.proxy, SUPPORTED_RIDS[rid].binaryName,
    'runtime/openocd_proxy/bin/' + sources.ide, 'runtime/qemu/' + sources.qemuBin,
    'runtime/renode/' + spec.renodeBin, 'runtime/scripts/usbip_attach.py'];
  if (spec.platformDir === 'linux') executables.push('sim-child');
  if (spec.isPosixTarget) executables.push('runtime/renode/renode-test');
  for (const name of executables) {
    const file = path.join(dir, name);
    await requireFile(file);
    if (spec.isPosixTarget && process.platform !== 'win32') await fs.chmod(file, 0o755);
  }
  await writeComplianceNotices(dir, sources);
  await fs.writeFile(path.join(dir, 'package-manifest.json'), JSON.stringify({
    kind: 'standalone', rid, ...version, renode: RENODE_VERSION, renodeFiles,
    qemu: source.version, qemuSource: source.id, mujoco: MUJOCO_VERSION,
  }, null, 2) + '\n');
  console.log('[package-engine] Checked ' + renodeFiles + ' portable Renode files, ' +
    OPENOCD_CONFIGS.length + ' OpenOCD scripts and notices, and QEMU sources.');
}

export async function packageEngine(options) {
  const { rid, spec, releaseDir, versionOverride, dryRun } = options;
  const { version: appVersion } = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  const versionInfo = resolveReleaseVersionInfo(appVersion, { versionOverride });
  const { releaseVersion } = versionInfo;
  if (!/^[\w][\w.+-]*$/.test(releaseVersion)) throw new Error('Invalid Engine package version: ' + releaseVersion);
  const name = 'SimMaster-Engine-' + releaseVersion + '-' + rid;
  const dist = path.join(releaseDir, 'dist');
  const destination = path.join(dist, name + '.zip');
  const sources = engineInputs(options);
  console.log('[package-engine] ' + destination);
  if (dryRun) {
    console.log(JSON.stringify({ sources, unpacked: path.join(releaseDir, 'unpacked', name) }, null, 2));
    return;
  }
  if (rid !== detectHostRid()) throw new Error('Cold-start verification requires a native ' + rid + ' host.');
  const staging = path.join(build, 'engine-package');
  await fs.mkdir(staging, { recursive: true });
  const batch = await fs.mkdtemp(path.join(staging, rid + '-'));
  const candidate = path.join(batch, name + '.zip');
  const dir = path.join(batch, 'package');
  const temporary = path.join(dist, '.' + name + '.' + process.pid + '.tmp');
  try {
    await stageEnginePackage(dir, options, sources, {
      releaseVersion, version: resolveEffectiveAppVersion(appVersion, versionInfo),
    });
    await createZipArchive(dir, candidate, { posixExec: spec.isPosixTarget });
    await verifyEngineArchive(candidate, options, sources);
    await fs.mkdir(dist, { recursive: true });
    await fs.copyFile(candidate, temporary);
    const unpacked = await publishUnpackedArtifact(dir, path.join(releaseDir, 'unpacked'), name, 'standalone Engine');
    await fs.rename(temporary, destination);
    await pruneOldDistArchives(dist, new RegExp('^SimMaster-Engine-.+-' + rid + '\\.zip$', 'i'), name + '.zip');
    const sums = await writeSha256Sums(dist);
    console.log('[package-engine] ' + sums.find(line => line.endsWith('  ' + name + '.zip')));
    return { archive: destination, unpacked: unpacked.targetDir };
  } finally {
    await fs.rm(temporary, { force: true });
    await fs.rm(batch, { recursive: true, force: true, maxRetries: 3 });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const options = parseEngineArgs(process.argv.slice(2));
    if (options.help) console.log('node scripts/package-engine.mjs [--rid win-x64|linux-x64|osx-arm64] [--version <ver>] [--output <dir>] [--dry-run]');
    else await packageEngine(options);
  } catch (err) {
    console.error('[package-engine] Failed:', err.message);
    process.exitCode = 1;
  }
}
