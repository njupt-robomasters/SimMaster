import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import {
  createZipArchive, ensureSelfContainedEngineAndRuntimes, parseArgs, resolvePythonCommand, writeSha256Sums,
} from '../package-desktop.mjs';
import { engineInputs, isHostFile, packageEngine, parseEngineArgs, verifyRenodePayload } from '../package-engine.mjs';
import { coldEnvironment, extractEngineArchive } from '../verify-engine-package.mjs';

const root = path.resolve(import.meta.dirname, '../..');
async function workspace(t) {
  const dir = path.join(root, 'tmp', 'engine-package');
  await fs.mkdir(dir, { recursive: true });
  const run = await fs.mkdtemp(path.join(dir, 'test-'));
  t.after(() => fs.rm(run, { recursive: true, force: true, maxRetries: 3 }));
  return run;
}

for (const rid of ['osx-arm64', 'win-x64', 'linux-x64']) {
  test('package engine uses target-native executables, no Electron, and no nested build outputs for ' + rid, () => {
    const parsed = parseEngineArgs(['--rid', rid, '--version=v1.0.1', '--dry-run', '-o', '中文 临时目录']);
    const sources = engineInputs(parsed);
    const ext = rid === 'win-x64' ? '.exe' : '';
    assert.equal(sources.proxy, 'openocd_proxy' + ext);
    assert.equal(sources.ide, 'openocd' + ext);
    assert.equal(sources.qemuBin, 'qemu-system-arm' + ext);
    assert.equal(sources.engineSource, path.join(root, 'build', 'backend', rid, 'publish'));
    assert.equal(parsed.releaseDir, path.resolve('中文 临时目录'));
    assert.equal(parsed.versionOverride, 'v1.0.1');
    assert.equal(parsed.requireBuilt, true);
    for (const name of ['SimMaster.Engine' + ext, 'SimMaster.Engine.dll', 'SimMaster.OpenOcd.dll',
      'SimMaster.Engine.deps.json', 'SimMaster.OpenOcd.runtimeconfig.json', parsed.spec.hostfxrLib,
      'runtimes/' + rid + '/native/skia.dll']) assert.ok(isHostFile(name, parsed.spec), name);
    assert.equal(isHostFile('sim-child', parsed.spec), rid === 'linux-x64');
    for (const name of ['SimMaster.OpenOcd' + ext, 'SimMaster.Engine.pdb', 'settings.json', 'cache/shader.dll',
      '.engine.lock', 'runtime/renode/Renode.dll', 'scripts/build.mjs', 'scripts/bogus.dll', 'assets/audio/loop.wav',
      parsed.spec.mujocoLib, 'refs/engine.dll', 'user_data/logs/log.txt']) assert.ok(!isHostFile(name, parsed.spec), name);
  });
}

test('both root launchers route package engine flags and distinguish desktop downloads', () => {
  const win = process.platform === 'win32';
  const command = win ? 'powershell.exe' : 'bash';
  const args = win ? ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', 'SimMaster.ps1'] : ['SimMaster.sh'];
  const text = execFileSync(command, [...args, 'package', 'engine', '--dry-run', '--rid', 'linux-x64',
    '--version', 'v1.2.3', '--output', '中文 临时目录'], { cwd: root, windowsHide: true, encoding: 'utf8' });
  assert.match(text, /SimMaster-Engine-v1\.2\.3-linux-x64\.zip/);
  assert.doesNotMatch(text, /"electronDist"|"webSource"|\[package-desktop\]/i);
});

test('incomplete native inputs fail without kicking off a compiler or downloading tools', async () => {
  const options = parseArgs(['--rid', 'osx-arm64', '--require-built', '--skip-web']);
  assert.equal(options.requireBuilt, true);
  await assert.rejects(ensureSelfContainedEngineAndRuntimes(options, {}), /Missing prebuilt/);
  assert.throws(() => parseEngineArgs(['--rid', 'linux-arm64']), /Unsupported/);
  assert.throws(() => parseEngineArgs(['--web-only']), /Unknown option/);
  await assert.rejects(packageEngine(parseEngineArgs(['--version', 'v../../invalid'])), /Invalid Engine package version/);
});

test('portable payload verification compares every Renode file including optional examples and dotfiles', async t => {
  const dir = await workspace(t);
  const source = path.join(dir, 'original');
  const stage = path.join(dir, 'staged');
  await fs.mkdir(path.join(source, 'tests'), { recursive: true });
  await fs.writeFile(path.join(source, '.renode-root'), 'v1');
  await fs.writeFile(path.join(source, 'tests', 'optional.robot'), 'test');
  await fs.cp(source, stage, { recursive: true });
  assert.equal(await verifyRenodePayload(source, stage), 2);
  await fs.writeFile(path.join(stage, 'history'), 'private');
  await assert.rejects(verifyRenodePayload(source, stage), /Private Renode runtime state/);
  await fs.unlink(path.join(stage, 'history'));
  await fs.writeFile(path.join(stage, 'tests', 'optional.robot'), 'xxxx');
  await assert.rejects(verifyRenodePayload(source, stage), /differs/);
  await fs.unlink(path.join(stage, '.renode-root'));
  await assert.rejects(verifyRenodePayload(source, stage));
});

test('DEFLATE archives preserve POSIX apphosts and coexist with desktop ZIPs in SHA256SUMS', async t => {
  const dir = await workspace(t);
  const src = path.join(dir, 'package');
  const out = path.join(dir, 'dist');
  const target = path.join(dir, '中文 空格');
  await fs.mkdir(src);
  await fs.mkdir(target);
  const names = ['SimMaster.Engine', 'openocd_proxy', 'render'];
  for (const name of names) await fs.writeFile(path.join(src, name), name, { mode: 0o644 });
  if (process.platform !== 'win32') await fs.symlink('render', path.join(src, 'link'));
  const zip = path.join(out, 'SimMaster-Engine-v1-linux-x64.zip');
  await createZipArchive(src, zip, { posixExec: true });
  await fs.copyFile(zip, path.join(out, 'SimMaster-v1-linux-x64.zip'));
  assert.equal((await writeSha256Sums(out)).length, 2);
  extractEngineArchive(zip, target);
  for (const name of names) {
    const file = path.join(target, name);
    assert.equal(await fs.readFile(file, 'utf8'), name);
    if (process.platform !== 'win32') assert.equal((await fs.stat(file)).mode & 0o777, 0o755);
  }
  if (process.platform !== 'win32') assert.equal(await fs.readlink(path.join(target, 'link')), 'render');
  const env = coldEnvironment(target, dir);
  assert.equal(env.DOTNET_BUNDLE_EXTRACT_BASE_DIR, target);
  assert.equal(env.DOTNET_ROOT, undefined);
  assert.equal(env.SIMMASTER_CONFIG_DIR, undefined);
  assert.equal(env.USERPROFILE, target);
  assert.equal(env.CFFIXED_USER_HOME, target);
});

test('both ZIP writers use level 6 for programs and store audio byte-for-byte', async t => {
  const dir = await workspace(t);
  const src = path.join(dir, 'payload');
  const audio = 'resources/app/web/assets/audio/fixture.wav';
  await fs.mkdir(path.dirname(path.join(src, audio)), { recursive: true });
  await fs.writeFile(path.join(src, audio), 'unaltered bytes');
  await fs.writeFile(path.join(src, 'SimMaster.Engine.dll'),
    Array.from({ length: 6000 }, (_, i) => 'program-' + (i % 271) + '-' + (i % 137)).join('\n'));
  // Use the writer's own Python zlib. Node may use a different zlib build.
  const verify = `
import struct, sys, zipfile, zlib
archive, audio = sys.argv[1:]
with zipfile.ZipFile(archive) as z, open(archive, 'rb') as stream:
    assert z.getinfo(audio).compress_type == zipfile.ZIP_STORED and z.read(audio) == b'unaltered bytes'
    item = z.getinfo('SimMaster.Engine.dll')
    assert item.compress_type == zipfile.ZIP_DEFLATED
    stream.seek(item.header_offset + 26)
    stream.seek(sum(struct.unpack('<HH', stream.read(4))), 1)
    compressor = zlib.compressobj(6, zlib.DEFLATED, -15)
    assert stream.read(item.compress_size) == compressor.compress(z.read(item)) + compressor.flush()
`;
  const python = resolvePythonCommand();
  for (const posixExec of [true, false]) {
    const zip = path.join(dir, (posixExec ? 'posix' : 'windows') + '.zip');
    await createZipArchive(src, zip, { posixExec });
    execFileSync(python.bin, [...python.prefixArgs, '-c', verify, zip, audio], { windowsHide: true });
  }
});
