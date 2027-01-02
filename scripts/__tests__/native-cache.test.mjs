import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { attachNativeRuntimes, parseArgs as engineOptions } from '../build-engine.mjs';
import { qemuSourcePlan } from '../build-qemu.mjs';
import { computeRenderDepsFingerprint, findCachedDepsOverrides } from '../build-render.mjs';
import { cacheKeys, nativePlan, restoreTarget, stageTarget } from '../ci/native-cache.mjs';
import { jpegLibraryStamp } from '../engine-deps.mjs';
import { nativeBuildJobs, nativeToolchain, SUPPORTED_RIDS } from '../native-toolchain.mjs';

const targets = ['engine', 'render', 'qemu'];
const all = { render: true, engine: true, qemu: true };
const sha256 = data => createHash('sha256').update(data).digest('hex');
const enabled = plan => targets.filter(name => plan[name]);

function fixture(t) {
  const base = path.resolve(process.env.SIMMASTER_TEST_ROOT || 'tmp', 'native-cache-tests');
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, 'test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = name => path.join(root, name);
  const put = (name, content = name) => {
    fs.mkdirSync(path.dirname(file(name)), { recursive: true });
    fs.writeFileSync(file(name), content, { mode: 0o755 });
  };
  const drop = name => fs.rmSync(file(name), { recursive: true, force: true });
  return { root, put, drop, file };
}

test('independent native plans cover every hit combination and the clean release override', () => {
  for (let mask = 0; mask < 8; mask++) {
    const hits = new Set(targets.filter((_, index) => mask & (1 << index)));
    const plan = nativePlan(all, hits);
    assert.deepEqual(enabled(plan), targets.filter(name => !hits.has(name)));
    assert.equal(plan.compiler, plan.render || plan.engine);
    const packages = plan.linux_packages.split(' ');
    assert.equal(new Set(packages).size, packages.length);
    assert.ok(packages.includes('mesa-vulkan-drivers'), 'cached render must still run the software ICD check');
    assert.ok(packages.includes('zlib1g'), 'cached QEMU still needs its runtime libraries');
    assert.equal(packages.includes('ccache'), plan.compiler);
    assert.equal(packages.includes('nasm'), plan.engine);
    assert.equal(packages.includes('libva-dev'), plan.render);
    assert.equal(packages.includes('bison'), plan.qemu);
    const clean = nativePlan(all, hits, true);
    assert.deepEqual(enabled(clean), targets);
    assert.doesNotMatch(clean.linux_packages, /ccache/);
  }
  const engine = nativePlan({ ...all, render: false, qemu: false }, new Set(['engine']));
  assert.deepEqual(enabled(engine), []);
  assert.equal(engine.linux_packages, '');
});

test('build parallelism respects runner cores, memory, explicit CMAKE_BUILD_PARALLEL_LEVEL and the auto eight-job ceiling', () => {
  const jobs = (cpus, gib, limit = '') => nativeBuildJobs({ cpus, memory: gib * 1024 ** 3, limit });
  assert.equal(jobs(2, 16), 2);
  assert.equal(jobs(8, 6), 4);
  assert.equal(jobs(8, 16, '2'), 2);
  assert.equal(jobs(16, 64, '12'), 12);
  assert.equal(jobs(16, 64, '42'), 16);
  assert.equal(jobs(16, 64, 'bad'), 8);
  assert.equal(jobs(1, 0.5), 1);
});

if (process.platform !== 'win32') test('clean builds disable compiler cache discovery even when ccache is installed', t => {
  const { file, put } = fixture(t);
  for (const name of ['cmake', 'ninja', 'clang', 'clang++', 'ccache']) put('bin/' + name);
  const env = { PATH: file('bin') };
  assert.equal(nativeToolchain(env, 'linux').ccache, file('bin/ccache'));
  const clean = nativeToolchain({ ...env, SIMMASTER_CLEAN_BUILD: 'true' }, 'linux');
  assert.equal(clean.ccache, null);
  assert.doesNotMatch(clean.activationNote, /ccache:/);
});

test('cache keys isolate source changes, shared inputs, QEMU fingerprint and runner image', t => {
  const { root, put } = fixture(t);
  const rid = 'linux-x64';
  const source = qemuSourcePlan(rid);
  const options = { workspace: root, imageOS: 'ubuntu24', imageVersion: '1' };
  for (const name of ['.github/workflows/_build-native.yml', 'scripts/ci/native-cache.mjs', 'scripts/native-toolchain.mjs',
    'scripts/lib/build-version.mjs', 'scripts/lib/download.mjs',
    'backend/common/toolchain.cmake', 'backend/render/main.cpp', 'scripts/build-render.mjs', 'scripts/render-staging.mjs',
    'backend/engine/main.cpp', 'proto/test.proto', 'desktop/resources/icon.ico', 'scripts/build-engine.mjs',
    'scripts/engine-deps.mjs', 'scripts/portable-dmg.mjs', 'LICENSE', 'THIRD-PARTY-LICENSES.md']) put(name);
  const keys = () => cacheKeys(rid, source, options);
  const baseline = keys();
  const changed = current => Object.keys(baseline).filter(name => current[name] !== baseline[name]).sort();
  const check = (file, expected) => {
    put(file, 'modified');
    assert.deepEqual(changed(keys()), expected, file);
    put(file);
  };
  check('web/page.js', []);
  check('backend/render/main.cpp', ['render']);
  check('scripts/render-staging.mjs', ['render']);
  check('backend/engine/main.cpp', ['engine']);
  check('proto/test.proto', ['engine']);
  check('scripts/engine-deps.mjs', ['engine']);
  check('scripts/lib/build-version.mjs', ['engine', 'render']);
  check('scripts/lib/download.mjs', ['engine', 'qemu']);
  check('backend/common/toolchain.cmake', ['engine', 'render']);
  check('.github/workflows/_build-native.yml', ['engine', 'qemu', 'render']);
  assert.deepEqual(changed(cacheKeys(rid, { ...source, id: sha256('new source') }, options)), ['qemu']);
  assert.deepEqual(changed(cacheKeys(rid, source, { ...options, imageVersion: '2' })), ['engine', 'qemu', 'render']);
  assert.throws(() => cacheKeys('windows-x64', source, options), /platform/);
});

function installed(t, rid = 'linux-x64') {
  const { root, file, put, drop } = fixture(t);
  const { platInfo } = engineOptions(['--rid', rid]);
  const engine = `build/${rid}/engine/engine`;
  const proxy = `build/${rid}/openocd_proxy`;
  const render = `build/${rid}/render`;
  const qemu = `build/${rid}/qemu`;
  const cache = `build/${rid}/native-cache`;
  const archive = 'tools/cache/qemu/qemu.tar.xz';
  const source = { rid, id: sha256(rid), files: [{ name: archive, sha256: sha256(archive), url: 'fixture' }] };
  const keys = { engine: 'engine-key', render: 'render-key', qemu: 'qemu-key' };
  const stage = target => stageTarget(root, target, keys, source);
  const warnings = [];
  const restore = target => restoreTarget(root, target, keys, source, message => warnings.push(message));
  for (const name of ['LICENSE', 'THIRD-PARTY-LICENSES.md', 'licenses/engine.txt', 'licenses/qemu.txt', 'licenses/render.txt',
    'runtime/manifests/camera-hikvision-u3v.xml', platInfo.engineBin, 'runtime/' + platInfo.qemuBin,
    ...platInfo.requiredFiles.map(n => 'runtime/' + n)]) put(engine + '/' + name);
  put(proxy + '/bin/' + platInfo.openOcdBin);
  put(proxy + '/scripts/interface/simmaster.cfg');
  for (const file of [...platInfo.requiredFiles, 'render-licenses.txt']) put(render + '/' + file);
  put(render + '/cmake/CTestTestfile.cmake');
  put(render + '/cmake/render_camera_tests' + (platInfo.isPosix ? '' : '.exe'));
  put(render + '/cmake/CMakeCache.txt');
  put(render + '/cmake/_deps/unrelated');
  for (const file of ['COPYING', 'COPYING.LIB', 'LICENSES/dtc.txt', platInfo.qemuBin]) put(qemu + '/' + file);
  put(qemu + '/NOTICE', 'Source SHA-256 ' + source.id + '\n');
  put(archive);
  return { root, file, put, drop, platInfo, rid, engine, proxy, render, qemu, cache, archive, stage, restore, keys, warnings };
}

for (const rid of Object.keys(SUPPORTED_RIDS)) {
  test(`${rid} restores only verified outputs and attaches the current QEMU and render files`, t => {
    const { root, file, drop, engine, proxy, render, qemu, cache, archive, stage, restore, platInfo, warnings } = installed(t, rid);
    for (const target of targets) stage(target);
    for (const name of [engine, proxy, render, qemu, archive]) drop(name);
    for (const target of targets) assert.equal(restore(target), true);
    assert.deepEqual(warnings, []);
    for (const name of ['runtime/' + platInfo.qemuBin, 'runtime/' + platInfo.renderBin, 'licenses/qemu.txt', 'licenses/render.txt']) {
      assert.equal(fs.existsSync(file(engine + '/' + name)), false);
    }
    assert.ok(fs.existsSync(file(proxy + '/bin/' + platInfo.openOcdBin)));
    for (const name of ['cmake/CMakeCache.txt', 'cmake/_deps']) assert.equal(fs.existsSync(file(render + '/' + name)), false);
    assert.ok(fs.existsSync(file(render + '/cmake/CTestTestfile.cmake')));
    assert.equal(fs.readFileSync(file(archive), 'utf8'), archive);
    const options = { rid, platInfo, publishDir: file(engine) };
    attachNativeRuntimes(options, path.join(root, 'build'), all);
    for (const name of platInfo.requiredFiles) {
      assert.equal(fs.readFileSync(file(engine + '/runtime/' + name), 'utf8'), render + '/' + name);
    }
    assert.equal(fs.readFileSync(file(engine + '/runtime/' + platInfo.qemuBin), 'utf8'), qemu + '/' + platInfo.qemuBin);
    const qemuText = fs.readFileSync(file(engine + '/licenses/qemu.txt'), 'utf8');
    assert.ok(qemuText.includes('Source SHA-256 ' + sha256(rid)));
    assert.ok(qemuText.includes(qemu + '/COPYING.LIB'));
    assert.equal(fs.readFileSync(file(engine + '/licenses/render.txt'), 'utf8'), render + '/render-licenses.txt');
    assert.equal(fs.existsSync(file(cache + '/engine/files/engine/runtime/' + platInfo.qemuBin)), false);
  });
}

if (process.platform !== 'win32') test('cache preserves hidden files and internal relative links and checks mode bits', t => {
  const { file, put, drop, engine, proxy, cache, stage, restore } = installed(t);
  put(engine + '/.notice', 'internal');
  fs.symlinkSync(file(engine + '/.notice'), file(engine + '/absolute'));
  assert.throws(() => stage('engine'), /escapes/);
  drop(engine + '/absolute');
  fs.symlinkSync('.notice', file(engine + '/reference'));
  stage('engine');
  drop(engine);
  drop(proxy);
  assert.ok(restore('engine'));
  assert.equal(fs.readlinkSync(file(engine + '/reference')), '.notice');
  assert.equal(fs.readFileSync(file(engine + '/reference'), 'utf8'), 'internal');
  drop(engine);
  drop(proxy);
  fs.chmodSync(file(cache + '/engine/files/engine/SimMaster.Engine'), 0o644);
  assert.equal(restore('engine'), false);
});

test('an Engine CTest suite, when built, survives cache restore outside the packaged runtime', t => {
  const { file, put, drop, rid, proxy, stage, restore } = installed(t, 'windows-x64');
  const dir = `build/${rid}/engine`;
  const cmake = dir + '/cmake/';
  for (const name of ['CTestTestfile.cmake', 'usbip_test.exe', 'doctor_test.exe', 'CMakeCache.txt']) put(cmake + name);
  stage('engine');
  drop(dir);
  drop(proxy);
  assert.ok(restore('engine'));
  for (const name of ['CTestTestfile.cmake', 'usbip_test.exe', 'doctor_test.exe']) assert.ok(fs.existsSync(file(cmake + name)));
  assert.equal(fs.existsSync(file(cmake + 'CMakeCache.txt')), false);
  assert.equal(fs.existsSync(file(dir + '/engine/cmake')), false);
});

test('mixed hits attach a newly compiled sibling and fail if the requested runtime is absent', t => {
  const { file, put, drop, rid, engine, proxy, render, qemu, stage, restore, platInfo } = installed(t);
  stage('engine');
  assert.throws(() => restore('engine'), /overlay/);
  drop(engine);
  drop(proxy);
  assert.ok(restore('engine'));
  drop(qemu);
  const options = { rid, platInfo, publishDir: file(engine) };
  assert.throws(() => attachNativeRuntimes(options, file('build'), all), /ENOENT/);
  put(render + '/render', 'fresh');
  attachNativeRuntimes(options, file('build'), { render: true, qemu: false });
  assert.equal(fs.readFileSync(file(engine + '/runtime/render'), 'utf8'), 'fresh');
  assert.equal(fs.existsSync(file(engine + '/runtime/' + platInfo.qemuBin)), false);
});

test('wrong keys, incomplete files and unexpected nested runtimes never reach live output paths', t => {
  const { file, put, drop, cache, keys, engine, proxy, render, qemu, stage, restore, warnings } = installed(t, 'windows-x64');
  for (const target of targets) stage(target);
  for (const name of [engine, proxy, render, qemu]) drop(name);
  drop(cache + '/render/files/dxil.dll');
  assert.equal(restore('render'), false);
  keys.engine = 'stale';
  assert.equal(restore('engine'), false);
  keys.engine = 'engine-key';
  put(cache + '/engine/files/engine/runtime/render.exe');
  assert.equal(restore('engine'), false);
  put(cache + '/qemu/files/qemu.exe', 'corrupt but nonempty');
  assert.equal(restore('qemu'), false);
  for (const name of [engine, proxy, render, qemu]) assert.equal(fs.existsSync(file(name)), false);
  assert.equal(warnings.length, 4);
});

test('QEMU requires matching source archives and the native NOTICE before save or restore', t => {
  const { file, put, drop, qemu, archive, cache, stage, restore, warnings } = installed(t);
  put(qemu + '/NOTICE', 'Source SHA-256 wrong\n');
  assert.throws(() => stage('qemu'), /fingerprint/);
  put(qemu + '/NOTICE', 'Source SHA-256 wrong\nSource SHA-256 ' + sha256('linux-x64') + '\n');
  assert.throws(() => stage('qemu'), /fingerprint/);
  put(qemu + '/NOTICE', 'Source SHA-256 ' + sha256('linux-x64') + '\n');
  put(archive, 'stale');
  assert.throws(() => stage('qemu'), /archive mismatch/);
  put(archive);
  stage('qemu');
  drop(qemu);
  drop(archive);
  put(cache + '/qemu/' + archive, 'corrupt');
  assert.equal(restore('qemu'), false);
  assert.match(warnings[0], /archive mismatch/);
  assert.equal(fs.existsSync(file(archive)), false);
});

test('DiligentCore uses the exact restored recipe and yields to an explicit source cache', t => {
  const { file, put } = fixture(t);
  const overrides = () => findCachedDepsOverrides(file('cmake'), 'recipe', file('cache'));
  const stamp = 'cmake/_deps/render-cmake-sha256.txt';
  put('cmake/_deps/diligentcore-src/CMakeLists.txt');
  put(stamp, 'old');
  assert.deepEqual(overrides(), []);
  put(stamp, 'recipe');
  assert.deepEqual(overrides().map(dep => dep.variable), ['FETCHCONTENT_SOURCE_DIR_DILIGENTCORE']);
  put('cache/DiligentCore/CMakeLists.txt');
  assert.deepEqual(overrides(), []);

  put('render-src/CMakeLists.txt', 'v1');
  put('render-src/cmake/deps.cmake', 'dep-v1');
  const fp1 = computeRenderDepsFingerprint(file('render-src'));
  put('render-src/cmake/deps.cmake', 'dep-v2');
  const fp2 = computeRenderDepsFingerprint(file('render-src'));
  assert.notEqual(fp1, fp2, 'Changing backend/render/cmake/** must invalidate local _deps fingerprint');
});

test('JPEG cache stamp binds source and library content, including missing and empty files', t => {
  const { file, put } = fixture(t);
  const library = file('libturbojpeg.a');
  assert.equal(jpegLibraryStamp(library), null);
  put('libturbojpeg.a', '');
  assert.equal(jpegLibraryStamp(library), null);
  put('libturbojpeg.a', 'library');
  const stamp = jpegLibraryStamp(library);
  assert.match(stamp, /^[\da-f]{64} [\da-f]{64}$/);
  put('libturbojpeg.a', 'broken');
  assert.notEqual(jpegLibraryStamp(library), stamp);
});

test('dry-run reports current keys without writing outputs, including a cache-free clean release', t => {
  const { file } = fixture(t);
  const output = file('output.txt');
  const dry = (...args) => JSON.parse(execFileSync(process.execPath,
    [path.resolve(import.meta.dirname, '../ci/native-cache.mjs'), '--dry-run', '--rid', 'linux-x64', '--hits', 'qemu,render', ...args],
    { encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: output, SIMMASTER_CLEAN_BUILD: 'false',
      BUILD_ENGINE: 'true', BUILD_RENDER: 'true', BUILD_QEMU: 'true' } }));
  const warm = dry();
  assert.deepEqual(enabled(warm.plan), ['engine']);
  assert.ok(warm.keys.qemu.includes(qemuSourcePlan('linux-x64').id));
  const clean = dry('--clean');
  assert.deepEqual(enabled(clean.plan), targets);
  assert.equal(clean.keys, null);
  assert.equal(fs.existsSync(output), false);
});
