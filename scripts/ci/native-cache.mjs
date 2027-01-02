#!/usr/bin/env node
// Keep installed files, test binaries and the pinned QEMU source archives.
// Never restore a CMake build tree, nested Engine runtimes or packaging output.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { attachNativeRuntimes, parseArgs as engineOptions } from '../build-engine.mjs';
import { qemuSourcePlan } from '../build-qemu.mjs';
import { detectHostRid, SUPPORTED_RIDS } from '../native-toolchain.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const targets = ['render', 'qemu', 'engine'];
const hash = input => createHash('sha256').update(input).digest('hex');

function treeDigest(dir, names, allowLinks = false) {
  const entries = [];
  function visit(name) {
    const file = path.join(dir, name);
    const stat = fs.lstatSync(file);
    if (stat.isDirectory()) {
      for (const child of fs.readdirSync(file).sort()) visit(name + '/' + child);
    } else if (stat.isFile()) {
      entries.push([name, stat.mode & 0o111, hash(fs.readFileSync(file))]);
    } else if (allowLinks && stat.isSymbolicLink()) {
      const link = fs.readlinkSync(file);
      const relative = path.relative(dir, fs.realpathSync(file));
      if (path.isAbsolute(link) || path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) {
        throw Error('Native cache link escapes its payload: ' + name);
      }
      entries.push([name, 'link', link]);
    } else {
      throw Error('Unexpected native cache entry: ' + name);
    }
  }
  for (const name of names) visit(name);
  return hash(JSON.stringify(entries));
}

export function cacheKeys(rid, source, {
  workspace = root,
  imageOS = process.env.ImageOS || process.env.RUNNER_OS || process.platform,
  imageVersion = process.env.ImageVersion || process.env.GITHUB_RUN_ID || 'local',
} = {}) {
  if (source.rid !== rid) throw Error('Mismatched QEMU source platform');
  const image = [imageOS, imageVersion, rid].join('-');
  const recipe = ['.github/workflows/_build-native.yml', 'scripts/ci/native-cache.mjs'];
  const common = [...recipe, 'scripts/native-toolchain.mjs', 'scripts/lib/build-version.mjs', 'backend/common'];
  // CTest's generated test definitions refer to the absolute workspace path.
  const render = treeDigest(workspace, [...common, 'backend/render', 'scripts/build-render.mjs', 'scripts/render-staging.mjs']);
  const engine = treeDigest(workspace, [...common, 'backend/engine', 'proto', 'desktop/resources/icon.ico',
    'scripts/build-engine.mjs', 'scripts/engine-deps.mjs', 'scripts/lib/download.mjs', 'scripts/portable-dmg.mjs', 'LICENSE', 'THIRD-PARTY-LICENSES.md']);
  return {
    render: `render-v2-${image}-${hash(workspace + render)}`,
    engine: `engine-v2-${image}-${hash(workspace + engine)}`,
    qemu: `qemu-v2-${image}-${source.id}-${treeDigest(workspace, [...recipe, 'scripts/lib/download.mjs'])}`,
    // ccache checks compiler content and flags itself. A previous revision can seed a new build.
    ccache: `ccache-v2-${imageOS}-${rid}`,
  };
}

export function nativePlan(requested, hits, clean = false) {
  const build = Object.fromEntries(targets.map(name => [name, Boolean(requested[name]) && (clean || !hits.has(name))]));
  const compiler = build.engine || build.render;
  const packages = new Set();
  const add = list => list.split(' ').forEach(pkg => packages.add(pkg));
  if (requested.render) add('binutils mesa-vulkan-drivers libvulkan1 libxcb1');
  if (requested.qemu) add('libglib2.0-0t64 zlib1g');
  if (compiler) add('clang ninja-build pkg-config');
  if (compiler && !clean) add('ccache');
  if (build.engine) add('nasm libssl-dev');
  if (build.render) add('lld libvulkan-dev libva-dev libffmpeg-nvenc-dev libxcb1-dev libx11-dev libx11-xcb-dev');
  if (build.qemu) add('build-essential ninja-build pkg-config libglib2.0-dev zlib1g-dev python3-venv python3-distlib flex bison');
  return { ...build, compiler, linux_packages: [...packages].join(' ') };
}

function paths(workspace, rid, target) {
  if (!targets.includes(target)) throw Error('Unknown native cache target: ' + target);
  const { platInfo } = engineOptions(['--rid', rid]);
  const cache = path.join(workspace, 'build', rid, 'native-cache', target);
  const output = path.join(workspace, 'build', rid, target);
  const proxy = path.join(workspace, 'build', rid, 'openocd_proxy');
  return { cache, output, proxy, platInfo, payload: path.join(cache, 'files'), manifest: path.join(cache, 'manifest.json') };
}

function verifyCache({ payload, cache, platInfo }, target, source) {
  if (!fs.lstatSync(payload).isDirectory()) throw Error('Invalid native cache payload');
  function requireFile(name, executable = false) {
    const stat = fs.lstatSync(path.join(payload, name));
    const needsMode = executable && platInfo.isPosix && process.platform !== 'win32';
    if (!stat.isFile() || !stat.size || (needsMode && !(stat.mode & 0o111))) {
      throw Error('Missing or incomplete file: ' + name);
    }
  }
  if (target !== 'qemu') {
    for (const name of testFiles(payload, target)) requireFile(name, !name.endsWith('.cmake'));
  }
  if (target === 'render') {
    for (const file of platInfo.requiredFiles) requireFile(file, file === platInfo.binaryName);
  } else if (target === 'engine') {
    requireFile('engine/' + platInfo.engineBin, true);
    requireFile('openocd_proxy/bin/' + platInfo.openOcdBin, true);
    for (const file of ['LICENSE', 'THIRD-PARTY-LICENSES.md', 'licenses/engine.txt', 'runtime/manifests/camera-hikvision-u3v.xml']) {
      requireFile('engine/' + file);
    }
    const forbidden = [
      'engine/openocd_proxy',
      'engine/licenses/qemu.txt',
      'engine/licenses/render.txt',
      'engine/runtime/' + platInfo.qemuBin,
      ...platInfo.requiredFiles.map(name => 'engine/runtime/' + name),
      'engine/runtime/render',
      'engine/runtime/qemu',
    ];
    for (const item of forbidden) {
      if (fs.existsSync(path.join(payload, item))) throw Error('Nested Engine runtime: ' + item);
    }
  } else {
    requireFile(platInfo.qemuBin, true);
    for (const name of ['NOTICE', 'COPYING', 'COPYING.LIB', 'LICENSES/dtc.txt']) requireFile(name);
    const notice = fs.readFileSync(path.join(payload, 'NOTICE'), 'utf8');
    const ids = notice.split(/\r?\n/).filter(line => line.startsWith('Source SHA-256 '));
    if (ids.length !== 1 || ids[0] !== 'Source SHA-256 ' + source.id) throw Error('QEMU source fingerprint mismatch');
    for (const { name, sha256, url } of source.files) {
      if (!url) continue;
      const archive = path.join(cache, name);
      if (!fs.lstatSync(archive).isFile() || hash(fs.readFileSync(archive)) !== sha256) throw Error('QEMU archive mismatch: ' + name);
    }
  }
  // Source archives were checked directly against qemuSourcePlan above.
  return treeDigest(payload, fs.readdirSync(payload).sort(), true);
}

function testFiles(dir, target) {
  const manifest = 'cmake/CTestTestfile.cmake';
  if (target === 'engine' && !fs.existsSync(path.join(dir, manifest))) return [];
  const tests = fs.readdirSync(path.join(dir, 'cmake')).filter(file => /^[\w-]+_tests?(?:\.exe)?$/.test(file));
  if (!tests.length) throw Error('Missing ' + target + ' tests');
  return [manifest, ...tests.map(name => 'cmake/' + name)];
}

function copyArchives(source, from, to) {
  for (const { name, url } of source.files) {
    if (url) fs.cpSync(path.join(from, name), path.join(to, name));
  }
}

export function stageTarget(workspace, target, keys, source) {
  const dirs = paths(workspace, source.rid, target);
  const { cache, output, proxy, payload, manifest, platInfo } = dirs;
  fs.rmSync(cache, { recursive: true, force: true });
  if (target === 'qemu') {
    fs.cpSync(output, payload, { recursive: true, verbatimSymlinks: true });
    copyArchives(source, workspace, cache);
  } else {
    const files = testFiles(output, target);
    if (target === 'engine') {
      const installed = path.join(output, 'engine');
      const siblings = new Set([
        path.join(installed, 'openocd_proxy'),
        path.join(installed, 'runtime', platInfo.qemuBin),
        ...platInfo.requiredFiles.map(name => path.join(installed, 'runtime', name)),
        path.join(installed, 'runtime', 'render'),
        path.join(installed, 'runtime', 'qemu'),
        path.join(installed, 'licenses', 'qemu.txt'),
        path.join(installed, 'licenses', 'render.txt'),
      ]);
      fs.cpSync(installed, path.join(payload, 'engine'), {
        recursive: true, verbatimSymlinks: true, filter: file => !siblings.has(file),
      });
      fs.cpSync(proxy, path.join(payload, 'openocd_proxy'), { recursive: true, verbatimSymlinks: true });
    } else {
      files.push(...platInfo.requiredFiles);
      if (fs.existsSync(path.join(output, 'render-licenses.txt'))) files.push('render-licenses.txt');
    }
    for (const file of files) fs.cpSync(path.join(output, file), path.join(payload, file));
  }
  const sha256 = verifyCache(dirs, target, source);
  fs.writeFileSync(manifest, JSON.stringify({ key: keys[target], sha256 }));
}

export function restoreTarget(workspace, target, keys, source, warn = console.warn) {
  const dirs = paths(workspace, source.rid, target);
  const { cache, manifest, output, proxy, payload } = dirs;
  if (!fs.existsSync(cache)) return false;
  try {
    const stored = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    if (stored.key !== keys[target] || stored.sha256 !== verifyCache(dirs, target, source)) {
      throw Error('Cache inputs or payload changed');
    }
  } catch (error) {
    warn(`::warning::Rebuilding ${target}: ${error.message}`);
    return false;
  }
  // No partial cache reaches a build directory. A failed copy must fail the job.
  if (fs.existsSync(output) && fs.readdirSync(output).length) throw Error('Refusing to overlay native output: ' + output);
  if (target === 'engine') {
    if (fs.existsSync(proxy) && fs.readdirSync(proxy).length) throw Error('Refusing to overlay native output: ' + proxy);
    for (const name of fs.readdirSync(payload)) {
      const dest = name === 'openocd_proxy' ? proxy : path.join(output, name);
      fs.cpSync(path.join(payload, name), dest, { recursive: true, verbatimSymlinks: true });
    }
  } else {
    fs.cpSync(payload, output, { recursive: true, verbatimSymlinks: true });
  }
  if (target === 'qemu') copyArchives(source, cache, workspace);
  return true;
}

function output(values) {
  const lines = Object.entries(values).map(([name, value]) => name + '=' + value + '\n');
  fs.appendFileSync(process.env.GITHUB_OUTPUT, lines.join(''));
}

function main() {
  const { values } = parseArgs({ options: {
    rid: { type: 'string', default: process.env.RID || detectHostRid() },
    keys: { type: 'boolean' }, plan: { type: 'boolean' }, attach: { type: 'boolean' },
    stage: { type: 'string' }, 'dry-run': { type: 'boolean' }, hits: { type: 'string' }, clean: { type: 'boolean' },
  } });
  const rid = values.rid;
  if (!Object.hasOwn(SUPPORTED_RIDS, rid)) throw Error('Unsupported native platform: ' + rid);
  const clean = values.clean || process.env.SIMMASTER_CLEAN_BUILD === 'true';
  const requested = Object.fromEntries(targets.map(name => [name, process.env['BUILD_' + name.toUpperCase()] !== 'false']));
  const source = clean ? null : qemuSourcePlan(rid);
  const keys = clean ? null : cacheKeys(rid, source);
  if (values['dry-run']) {
    const hits = new Set(values.hits ? values.hits.split(',') : []);
    for (const name of hits) if (!targets.includes(name)) throw Error('Unknown cache hit: ' + name);
    console.log(JSON.stringify({ rid, clean, requested, keys, plan: nativePlan(requested, hits, clean) }, null, 2));
  } else if (values.plan) {
    const hits = new Set(targets.filter(name => !clean && requested[name] && restoreTarget(root, name, keys, source)));
    const plan = nativePlan(requested, hits, clean);
    console.log({ rid, clean, requested, restored: [...hits], plan });
    output(plan);
  } else if (clean) {
    throw Error('Clean builds cannot read or write native caches');
  } else if (values.keys) {
    output(keys);
  } else if (values.stage) {
    stageTarget(root, values.stage, keys, source);
  } else if (values.attach) {
    attachNativeRuntimes(engineOptions(['--rid', rid]), path.join(root, 'build'), requested);
  } else {
    throw Error('Expected --keys, --plan, --stage <target>, --attach or --dry-run [--hits engine,render,qemu] [--clean]');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) main();
