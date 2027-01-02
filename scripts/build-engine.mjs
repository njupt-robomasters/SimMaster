#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs as parse } from 'node:util';
import { detectHostRid, nativeBuildJobs, SUPPORTED_RIDS } from './native-toolchain.mjs';
import { archiveTool, engineDependencies, runNative, verifiedSource } from './engine-deps.mjs';
import { extractMujocoFramework, withReadOnlyDiskImage } from './portable-dmg.mjs';

export { detectHostRid };
const root = path.resolve(import.meta.dirname, '..');
const source = path.join(root, 'backend', 'engine');
export const MUJOCO_VERSION = '3.17.0';
export const MUJOCO_DOWNLOADS = {
  'macos-arm64': {
    url: `https://github.com/google-deepmind/mujoco/releases/download/${MUJOCO_VERSION}/mujoco-${MUJOCO_VERSION}-macos-universal2.dmg`,
    fileName: `mujoco-${MUJOCO_VERSION}-macos-universal2.dmg`,
    archiveType: 'dmg',
    sha256: 'f719172d3ee09012840812b2e06524c7e66cd46d9952fae26f5fcd3658f52833',
  },
  'windows-x64': {
    url: `https://github.com/google-deepmind/mujoco/releases/download/${MUJOCO_VERSION}/mujoco-${MUJOCO_VERSION}-windows-x86_64.zip`,
    fileName: `mujoco-${MUJOCO_VERSION}-windows-x86_64.zip`,
    archiveType: 'zip',
    sha256: '84d92054e767d0b24b7a8a5c7f3e34e883eb8e4bf7e8eefd7604dd09d999a517',
  },
  'linux-x64': {
    url: `https://github.com/google-deepmind/mujoco/releases/download/${MUJOCO_VERSION}/mujoco-${MUJOCO_VERSION}-linux-x86_64.tar.gz`,
    fileName: `mujoco-${MUJOCO_VERSION}-linux-x86_64.tar.gz`,
    archiveType: 'tar.gz',
    sha256: 'b3246fc698ca27e05ce36047fe2b6866fe23c9e95a26b3a84dd48f011b85e3e4',
  },
};

export function parseArgs(args) {
  const { values } = parse({ args, options: {
    rid: { type: 'string', default: detectHostRid(), short: 'r' },
    configuration: { type: 'string', short: 'c', default: 'Release' },
    setup: { type: 'boolean' }, test: { type: 'boolean' }, 'ensure-mujoco': { type: 'boolean' }, 'build-render': { type: 'boolean' }, 'with-qemu': { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  } });
  const { rid, configuration } = values;
  const spec = SUPPORTED_RIDS[rid];
  if (!Object.hasOwn(SUPPORTED_RIDS, rid)) throw Error('Unsupported Engine platform: ' + rid);
  if (!['Debug','Release'].includes(configuration)) throw Error('Expected Debug or Release');
  const suffix = spec.isPosix ? '' : '.exe';
  const platInfo = { ...spec, engineBin: 'SimMaster.Engine' + suffix, openOcdBin: 'openocd' + suffix,
    renderBin: spec.binaryName, qemuBin: 'qemu-system-arm' + suffix, mujocoLib: { windows: 'mujoco.dll', macos: 'libmujoco.dylib', linux: 'libmujoco.so' }[spec.platformDir] };
  const output = path.join(root, 'build', 'engine', rid);
  return { ...values, platInfo, output, publishDir: path.join(output, 'engine') };
}

export function sdkDirectory(rid) { return path.join(root, 'tools', 'mujoco', rid); }
export function hasMujoco({ rid, platInfo }, dir = sdkDirectory(rid)) {
  return [platInfo.mujocoLib, 'include/mujoco/mujoco.h', 'LICENSE', 'VERSION', ...(platInfo.isPosix ? [] : ['mujoco.lib'])]
    .every(name => fs.statSync(path.join(dir, name), { throwIfNoEntry: false })?.size > 0) &&
    fs.readFileSync(path.join(dir, 'VERSION'), 'utf8').trim() === MUJOCO_VERSION;
}
export function prepareMujoco(options) {
  const { rid, platInfo } = options;
  const dir = sdkDirectory(rid);
  if (hasMujoco(options)) return dir;
  const spec = MUJOCO_DOWNLOADS[rid];
  const archive = verifiedSource(spec.fileName, spec.url, spec.sha256);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const tmp = fs.mkdtempSync(path.join(path.dirname(dir), 'extract-'));
  try {
    if (spec.archiveType === 'dmg') {
      withReadOnlyDiskImage(archive, volume => extractMujocoFramework(volume, tmp, MUJOCO_VERSION));
      const library = path.join(tmp, 'libmujoco.dylib');
      runNative('install_name_tool', ['-id', '@rpath/libmujoco.dylib', library]);
      runNative('codesign', ['--force', '--sign', '-', '--timestamp=none', library]);
    } else {
      runNative(archiveTool, ['-xf', archive, '-C', tmp]);
    }
    const files = fs.readdirSync(tmp, { recursive: true }).map(file => path.join(tmp, file));
    const header = files.find(file => path.basename(file) === 'mujoco.h');
    if (!header) throw Error('Missing MuJoCo SDK headers');
    fs.mkdirSync(dir, { recursive: true });
    fs.cpSync(path.dirname(header), path.join(dir, 'include', 'mujoco'), { recursive: true });
    const copy = (name, required = true) => {
      const file = files.find(file => path.basename(file) === name);
      if (file) fs.copyFileSync(file, path.join(dir, name));
      else if (required) throw Error('Missing SDK component ' + name);
    };
    copy('LICENSE'); copy('THIRD_PARTY_NOTICES',false); copy(platInfo.mujocoLib);
    if (!platInfo.isPosix) copy('mujoco.lib');
    fs.writeFileSync(path.join(dir, 'VERSION'), MUJOCO_VERSION);
    if (!hasMujoco(options)) throw Error('Incomplete SDK');
    return dir;
  } finally { fs.rmSync(tmp,{ recursive: true, force: true }); }
}

export const probeScripts = JSON.parse(fs.readFileSync(path.join(source, 'openocd/runtime.json'), 'utf8'));

function collectNotices(files, sharedGpl = '') {
  const sections = new Map();
  const key = text => text.trim().replace(/\s+/g, ' ');
  for (const [name, file] of Object.entries(files)) {
    const text = fs.readFileSync(file, 'utf8').trim();
    if (!text) throw Error('Empty license for ' + name);
    const digest = key(text);
    if (digest === sharedGpl) continue;
    if (!sections.has(digest)) sections.set(digest, { text, names: [] });
    sections.get(digest).names.push(name);
  }
  return Array.from(sections.values(), ({ names, text }) => '==== ' + names.join(', ') + ' ====\n\n' + text + '\n').join('\n');
}

export function assembleRuntime(options) {
  const { rid, platInfo, publishDir } = options;
  const runtime = path.join(publishDir, 'runtime');
  const scripts = path.join(source, 'openocd', 'scripts');
  const licenses = path.join(publishDir, 'licenses');
  const probe = path.join(publishDir, 'openocd_proxy', 'scripts');
  // CMake installs incrementally. Replace only generated trees, never user_data.
  for (const dir of [licenses, probe, path.join(runtime, 'scripts')]) fs.rmSync(dir, { recursive: true, force: true });
  for (const file of ['boards/motors.json', 'boards/supercaps.json', 'mujoco/LICENSE', 'mujoco/THIRD_PARTY_NOTICES']) {
    fs.rmSync(path.join(runtime, file), { force: true });
  }
  fs.mkdirSync(licenses, { recursive: true });
  for (const name of ['LICENSE', 'THIRD-PARTY-LICENSES.md']) {
    fs.copyFileSync(path.join(root, name), path.join(publishDir, name));
  }
  const dependency = name => path.join(root, 'tools', 'engine', rid, name);
  const supplemental = path.join(sdkDirectory(rid), 'THIRD_PARTY_NOTICES');
  const notices = {
    Asio: dependency('asio/asio/LICENSE_1_0.txt'), CivetWeb: dependency('civetweb/LICENSE.md'),
    'nlohmann/json': dependency('json.LICENSE'), pugixml: dependency('pugixml/LICENSE.md'),
    miniz: dependency('miniz/LICENSE'), 'QuickJS-NG': dependency('quickjs/LICENSE'),
    'libjpeg-turbo': dependency('jpeg/LICENSE.md'), 'README.ijg': dependency('jpeg/README.ijg'),
    MuJoCo: path.join(sdkDirectory(rid), 'LICENSE'),
    ...(fs.existsSync(supplemental) ? { 'MuJoCo notices': supplemental } : {}),
    'OpenOCD scripts (GPL-2.0)': path.join(scripts, 'COPYING'),
  };
  fs.writeFileSync(path.join(licenses, 'engine.txt'), collectNotices(notices));
  if (platInfo.platform === 'darwin') {
    const launcher = path.join(publishDir, 'SimMaster Engine.app');
    runNative('codesign', ['--force', '--sign', '-', '--timestamp=none', launcher]);
    runNative('codesign', ['--verify', '--strict', launcher]);
  }
  for (const file of probeScripts) fs.cpSync(path.join(scripts, file), path.join(probe, file));
  attachNativeRuntimes(options);
}

/** Only the installed Engine core is cacheable. Always attach this run's sibling outputs. */
export function attachNativeRuntimes({ rid, platInfo, publishDir }, buildRoot = path.join(root, 'build'), selected = {}) {
  const runtime = path.join(publishDir, 'runtime');
  const qemu = path.join(buildRoot, 'qemu', rid);
  if (selected.qemu ?? fs.existsSync(qemu)) {
    if (!fs.statSync(path.join(qemu, platInfo.qemuBin)).size) throw Error('Missing QEMU binary for ' + rid);
    const out = path.join(runtime, 'qemu');
    const notices = { QEMU: path.join(qemu, 'COPYING'), 'QEMU library': path.join(qemu, 'COPYING.LIB') };
    for (const name of fs.readdirSync(path.join(qemu, 'LICENSES')).sort()) {
      notices[path.parse(name).name] = path.join(qemu, 'LICENSES', name);
    }
    const gpl = fs.readFileSync(path.join(source, 'openocd/scripts/COPYING'), 'utf8').trim().replace(/\s+/g, ' ');
    const text = 'QEMU and dtc share GPL-2.0 with OpenOCD scripts in engine.txt.\n\n' + collectNotices(notices, gpl);
    fs.mkdirSync(path.join(publishDir, 'licenses'), { recursive: true });
    fs.writeFileSync(path.join(publishDir, 'licenses/qemu.txt'), text);
    fs.rmSync(out, { recursive: true, force: true });
    for (const file of [platInfo.qemuBin, 'NOTICE']) fs.cpSync(path.join(qemu, file), path.join(out, file));
  }
  const render = path.join(buildRoot, 'render', rid);
  if (selected.render ?? fs.existsSync(path.join(render, platInfo.binaryName))) {
    fs.mkdirSync(path.join(runtime,'render'),{ recursive: true });
    for (const name of platInfo.requiredFiles) fs.copyFileSync(path.join(render,name),path.join(runtime,'render',name));
  }
}

function build(options) {
  if (options.help) {
    console.log('node scripts/build-engine.mjs [--rid windows-x64|linux-x64|macos-arm64] [-c Release|Debug] [--setup] [--test] [--build-render] [--with-qemu] [--ensure-mujoco]');
    return;
  }
  const { rid, output, publishDir, configuration, platInfo } = options;
  if (rid !== detectHostRid()) throw Error('Engine requires a native ' + rid + ' builder');
  const sdk = prepareMujoco(options);
  if (options['ensure-mujoco']) return;
  if (options['with-qemu']) runNative(process.execPath, ['scripts/build-qemu.mjs', '--rid', rid]);
  if (options['build-render']) {
    const args = ['scripts/build-render.mjs', '--rid', rid, '--configuration', configuration];
    if (options.test) args.push('--test');
    runNative(process.execPath, args);
  }
  const { cmake, configure, env } = engineDependencies(rid, configuration);
  if (options.setup) return;
  configure.push('-DNODE_EXECUTABLE:FILEPATH=' + process.execPath, '-DBUILD_TESTING=' + (options.test ? 'ON' : 'OFF'));
  const tree = path.join(output,'cmake');
  runNative(cmake,['-S',source,'-B',tree,...configure,'-DMUJOCO_SDK:PATH='+sdk,'-DCMAKE_INSTALL_PREFIX:PATH='+publishDir],env);
  runNative(cmake,['--build',tree,'--parallel',String(nativeBuildJobs()),'--target','install'],env);
  assembleRuntime(options);
  if (options.test) {
    runNative(path.join(tree,'lidar_imu_test'+(platInfo.isPosix ? '' : '.exe')),[path.join(root,'assets'),path.join(output,'test-cache'),publishDir],env);
    const engine = path.join(publishDir,platInfo.engineBin);
    runNative(process.execPath,['scripts/engine-contract.mjs',engine]);
    if (fs.existsSync(path.join(publishDir,'runtime','qemu'))) runNative(process.execPath,['scripts/engine-hil.mjs',engine]);
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) build(parseArgs(process.argv.slice(2)));
