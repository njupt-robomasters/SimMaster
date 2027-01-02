#!/usr/bin/env node
/** Assemble a relocatable, self-contained native Engine without Electron or Web assets. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { detectHostRid, parseArgs as engineArgs, MUJOCO_VERSION, probeScripts } from './build-engine.mjs';
import { qemuSourcePlan } from './build-qemu.mjs';
import { archiveStem, createZipArchive, pruneOldDistArchives, publishUnpackedArtifact,
  resolveReleaseVersionInfo, writeSha256Sums } from './release-archive.mjs';
import { verifyEngineArchive } from './verify-engine-package.mjs';

const root = path.resolve(import.meta.dirname, '..');
export function parseEngineArgs(args) {
  const { values } = parseArgs({ args, options: {
    rid: { type: 'string', short: 'r', default: detectHostRid() },
    version: { type: 'string' }, output: { type: 'string', short: 'o', default: path.join(root, 'release') },
    'dry-run': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) return { help: true };
  const { rid, platInfo: spec, publishDir, proxyDir } = engineArgs(['--rid', values.rid]);
  return { rid, spec, publishDir, proxyDir, releaseDir: path.resolve(values.output), versionOverride: values.version,
    dryRun: values['dry-run'] };
}

// The build output is also a development launch location. Exclude its mutable
// profile from *both* distributions, never delete or reset it while packaging.
export async function copyEngine(source, target) {
  await fs.cp(source, target, { recursive: true, verbatimSymlinks: true,
    filter: file => file !== path.join(source, 'user_data') });
}

export async function copyProxy(proxyDir, targetRoot) {
  await fs.cp(proxyDir, path.join(targetRoot, 'openocd_proxy'), { recursive: true, verbatimSymlinks: true });
}

// Inspect everything that will ship, including Electron resources outside app/.
// Keep OpenOCD target files for the probe.
export async function verifyNoRepoScriptsBundled(rootDir, { excludeProfile = false, allowRootScripts = false } = {}) {
  const scripts = /\.(?:py[cdiowz]?|mjs|sh|bash|zsh|ps1|psm1|bat|cmd|vbs)$/i;
  const python = /^(?:__pycache__|pyvenv\.cfg|pyw?\.exe|(?:lib)?pythonw?(?:\d[\d.]*[td]?)?(?:\.(?:exe|dll|dylib|framework|zip|so[\d.]*))?)$/i;
  async function scan(dir) {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (excludeProfile && dir === rootDir && entry.name === 'user_data') continue;
      const file = path.join(dir, entry.name);
      const rel = path.relative(rootDir, file).replaceAll('\\', '/');
      const allowedOpenOcdScripts = /(^|\/)openocd_proxy\/scripts$/.test(rel) || (allowRootScripts && rel === 'scripts');
      if ((entry.name.toLowerCase() === 'scripts' && !allowedOpenOcdScripts) ||
          scripts.test(entry.name) || python.test(entry.name)) {
        throw Error('Build script leakage detected in package: ' + rel);
      }
      if (entry.isDirectory()) await scan(file);
    }
  }
  await scan(rootDir);
}

export async function verifyEngineTree({ rid, spec, publishDir, proxyDir }) {
  const source = path.join(root, 'backend', 'engine');
  const library = spec.platformDir === 'linux' ? spec.mujocoLib + '.' + MUJOCO_VERSION : spec.mujocoLib;
  const mac = spec.platformDir === 'macos';
  const launcher = 'SimMaster Engine.app/Contents/';
  const files = [spec.engineBin, 'LICENSE', 'THIRD-PARTY-LICENSES.md',
    ...(mac ? [launcher + 'Info.plist', launcher + 'MacOS/SimMaster Engine', launcher + '_CodeSignature/CodeResources'] : []),
    'runtime/manifests/camera-hikvision-u3v.xml', 'runtime/' + library, 'runtime/' + spec.qemuBin,
    'licenses/engine.txt', 'licenses/qemu.txt', 'licenses/render.txt',
    ...spec.requiredFiles.map(name => 'runtime/' + name)];
  for (const name of files) {
    const file = path.join(publishDir, name);
    const stat = await fs.lstat(file).catch(() => null);
    if (!stat?.isFile() || !stat.size) throw Error('Missing prebuilt file: ' + file);
    if (name === launcher + 'MacOS/SimMaster Engine' && !(stat.mode & 0o111)) {
      throw Error('Engine launcher is not executable: ' + file);
    }
  }
  const openocdExe = path.join(proxyDir, 'bin', spec.openOcdBin);
  const openocdStat = await fs.lstat(openocdExe).catch(() => null);
  if (!openocdStat?.isFile() || !openocdStat.size) throw Error('Missing prebuilt file: ' + openocdExe);
  await verifyNoRepoScriptsBundled(publishDir, { excludeProfile: true });
  await verifyNoRepoScriptsBundled(proxyDir, { allowRootScripts: true });
  const compare = async (base, file, original) => {
    const bytes = await fs.readFile(path.join(base, file));
    if (!bytes.equals(await fs.readFile(original))) throw Error('Run build engine to refresh ' + file);
  };
  for (const file of await fs.readdir(path.join(source, 'manifests'))) {
    await compare(publishDir, 'runtime/manifests/' + file, path.join(source, 'manifests', file));
  }
  for (const name of ['LICENSE', 'THIRD-PARTY-LICENSES.md']) await compare(publishDir, name, path.join(root, name));
  const probe = path.join(proxyDir, 'scripts');
  const deployed = await fs.readdir(probe, { recursive: true, withFileTypes: true });
  if (deployed.filter(entry => entry.isFile()).length !== probeScripts.length) throw Error('Unexpected OpenOCD script count');
  for (const file of probeScripts) await compare(proxyDir, 'scripts/' + file, path.join(source, 'openocd/scripts', file));
  const engineLicenses = await fs.readFile(path.join(publishDir, 'licenses/engine.txt'), 'utf8');
  const qemuLicenses = await fs.readFile(path.join(publishDir, 'licenses/qemu.txt'), 'utf8');
  for (const name of ['QuickJS-NG', 'libjpeg-turbo', 'OpenOCD scripts (GPL-2.0)', 'MuJoCo']) {
    if (!engineLicenses.includes(name)) throw Error('Missing Engine notice for ' + name);
  }
  for (const name of ['QEMU library', 'dtc', ...(mac ? ['ffi', 'glib', 'intl', 'pcre'] : [])]) {
    if (!qemuLicenses.includes(name)) throw Error('Missing QEMU notice for ' + name);
  }
  for (const name of spec.requiredFiles) {
    await compare(publishDir, 'runtime/' + name, path.join(root, 'build', rid, 'render', name));
  }
  const qemu = qemuSourcePlan(rid);
  if (!qemuLicenses.split(/\r?\n/).includes('Source SHA-256 ' + qemu.id)) throw Error('QEMU build is out of date');
  const entries = await fs.readdir(publishDir);
  const known = [spec.engineBin, 'runtime', 'user_data', 'LICENSE', 'THIRD-PARTY-LICENSES.md', 'licenses'];
  if (mac) known.push('SimMaster Engine.app');
  for (const file of entries) if (!known.includes(file)) throw Error('Unexpected file in engine: ' + file);
}

export async function packageEngine(options) {
  const { rid, spec, releaseDir, versionOverride, dryRun } = options;
  const { version: appVersion } = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  const versionInfo = resolveReleaseVersionInfo(appVersion, { versionOverride });
  const { releaseVersion } = versionInfo;
  if (!/^[\w][\w.+-]*$/.test(releaseVersion)) throw new Error('Invalid Engine package version: ' + releaseVersion);
  const name = archiveStem('Engine', releaseVersion, rid);
  const dist = path.join(releaseDir, 'dist');
  const destination = path.join(dist, name + '.zip');
  const { publishDir, proxyDir } = options;
  console.log('[package-engine] ' + destination);
  if (dryRun) {
    console.log(JSON.stringify({ publishDir, proxyDir, unpacked: path.join(releaseDir, 'unpacked', name) }, null, 2));
    return;
  }
  if (rid !== detectHostRid()) throw new Error('Cold-start verification requires a native ' + rid + ' host.');
  await verifyEngineTree(options);
  const staging = path.dirname(publishDir);
  await fs.mkdir(staging, { recursive: true });
  const batch = await fs.mkdtemp(path.join(staging, rid + '-'));
  const candidate = path.join(batch, name + '.zip');
  const dir = path.join(batch, 'package');
  const temporary = path.join(dist, '.' + name + '.' + process.pid + '.tmp');
  try {
    await copyEngine(publishDir, dir);
    await copyProxy(proxyDir, dir);
    if (options.skipZip) {
      return await publishUnpackedArtifact(dir, path.join(releaseDir, 'unpacked'), name, 'standalone Engine');
    }
    await createZipArchive(dir, candidate, { posixExec: spec.isPosix });
    await verifyEngineArchive(candidate, options);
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
    if (options.help) console.log('node scripts/package-engine.mjs [--rid windows-x64|linux-x64|macos-arm64] [--version <ver>] [--output <dir>] [--dry-run]');
    else await packageEngine(options);
  } catch (err) {
    console.error('[package-engine] Failed:', err.message);
    process.exitCode = 1;
  }
}
