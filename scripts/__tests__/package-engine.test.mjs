import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import {
  createZipArchive, resolvePythonCommand, writeSha256Sums,
} from '../release-archive.mjs';
import { copyEngine, packageEngine, parseEngineArgs, verifyEngineTree } from '../package-engine.mjs';
import { coldEnvironment, extractEngineArchive } from '../verify-engine-package.mjs';

const root = path.resolve(import.meta.dirname, '../..');
async function workspace(t) {
  const dir = path.join(root, 'tmp', 'native');
  await fs.mkdir(dir, { recursive: true });
  const run = await fs.mkdtemp(path.join(dir, 'test-'));
  t.after(() => fs.rm(run, { recursive: true, force: true, maxRetries: 3 }));
  return run;
}

for (const rid of ['macos-arm64', 'windows-x64', 'linux-x64']) {
  test('package engine uses target-native executables, no Electron, and no nested build outputs for ' + rid, () => {
    const parsed = parseEngineArgs(['--rid', rid, '--version=v1.0.1', '--dry-run', '-o', '中文 临时目录']);
    const ext = rid === 'windows-x64' ? '.exe' : '';
    assert.equal(parsed.spec.engineBin, 'SimMaster.Engine' + ext);
    assert.equal(parsed.spec.openOcdBin, 'openocd' + ext);
    assert.equal(parsed.spec.qemuBin, 'qemu-system-arm' + ext);
    assert.equal(parsed.publishDir, path.join(root, 'build', 'engine', rid, 'engine'));
    assert.equal(parsed.releaseDir, path.resolve('中文 临时目录'));
    assert.equal(parsed.versionOverride, 'v1.0.1');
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

test('package all freezes the version across all four products and supports the source subcommand', () => {
  const win = process.platform === 'win32';
  const command = win ? 'powershell.exe' : 'bash';
  const args = win ? ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', 'SimMaster.ps1'] : ['SimMaster.sh'];
  const run = (...extra) => execFileSync(command, [...args, 'package', ...extra], {
    cwd: root, windowsHide: true, encoding: 'utf8',
  });
  assert.match(run('qemu-source', '--help'), /package-qemu-source\.mjs/);
  const unpacked = run('all', '--dry-run', '--skip-zip', '--rid', 'linux-x64', '--version', 'v1.0.0');
  assert.deepEqual(unpacked.trim().split(/\r?\n/).map(file => path.basename(file)), [
    'SimMaster-Web-v1.0.0', 'SimMaster-Desktop-v1.0.0-linux-x64', 'SimMaster-Engine-v1.0.0-linux-x64',
  ]);
  for (const rid of ['windows-x64', 'linux-x64', 'macos-arm64']) {
    const tag = 'v2.3.4-rc.1+build';
    const lines = run('all', '--dry-run', '--rid', rid, '--version', tag).trim().split(/\r?\n/);
    assert.deepEqual(lines.map(file => path.basename(file)), [
      'SimMaster-Web-' + tag + '.zip', 'SimMaster-Desktop-' + tag + '-' + rid + '.zip',
      'SimMaster-Engine-' + tag + '-' + rid + '.zip', 'SimMaster-QEMU-Source-' + tag + '-' + rid + '.zip',
    ]);
  }
});

test('incomplete native inputs fail without kicking off a compiler or downloading tools', async () => {
  const options = parseEngineArgs(['--rid', 'macos-arm64']);
  await assert.rejects(verifyEngineTree({ ...options, publishDir: path.join(root, 'missing') }), /Missing prebuilt/);
  assert.throws(() => parseEngineArgs(['--rid', 'linux-arm64']), /Unsupported/);
  assert.throws(() => parseEngineArgs(['--web-only']), /Unknown option/);
  await assert.rejects(packageEngine(parseEngineArgs(['--version', 'v../../invalid'])), /Invalid Engine package version/);
});

test('desktop, standalone and ZIP contain identical binaries and exclude development profiles', async t => {
  const work = await workspace(t);
  const engine = path.join(work, 'engine');
  const target = path.join(work, 'desktop');
  await fs.mkdir(path.join(engine, 'user_data'), { recursive: true });
  await fs.writeFile(path.join(engine, 'user_data', 'config'), 'private');
  await fs.writeFile(path.join(engine, 'SimMaster.Engine'), 'C++');
  await copyEngine(engine, target);
  const zip = path.join(work, 'engine.zip');
  await createZipArchive(engine, zip);
  const unpacked = path.join(work, 'unpacked');
  extractEngineArchive(zip, unpacked);
  for (const root of [target, unpacked]) {
    assert.deepEqual(await fs.readdir(root), ['SimMaster.Engine']);
    assert.equal(await fs.readFile(path.join(root, 'SimMaster.Engine'), 'utf8'), 'C++');
  }
  assert.equal(await fs.readFile(path.join(engine, 'user_data', 'config'), 'utf8'), 'private');
});

test('DEFLATE archives preserve POSIX apphosts and coexist with desktop ZIPs in SHA256SUMS', async t => {
  const dir = await workspace(t);
  const src = path.join(dir, 'package');
  const out = path.join(dir, 'dist');
  const target = path.join(dir, '中文 空格');
  await fs.mkdir(src);
  await fs.mkdir(target);
  const names = ['SimMaster.Engine', 'openocd', 'render'];
  for (const name of names) await fs.writeFile(path.join(src, name), name, { mode: 0o644 });
  if (process.platform !== 'win32') await fs.symlink('render', path.join(src, 'link'));
  const zip = path.join(out, 'SimMaster-Engine-v1-linux-x64.zip');
  await createZipArchive(src, zip, { posixExec: true });
  await fs.copyFile(zip, path.join(out, 'SimMaster-Desktop-v1-linux-x64.zip'));
  assert.equal((await writeSha256Sums(out)).length, 2);
  extractEngineArchive(zip, target);
  for (const name of names) {
    const file = path.join(target, name);
    assert.equal(await fs.readFile(file, 'utf8'), name);
    if (process.platform !== 'win32') assert.equal((await fs.stat(file)).mode & 0o777, 0o755);
  }
  if (process.platform !== 'win32') assert.equal(await fs.readlink(path.join(target, 'link')), 'render');
  const env = coldEnvironment(target, dir);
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
  await fs.writeFile(path.join(src, 'SimMaster.Engine'),
    Array.from({ length: 6000 }, (_, i) => 'program-' + (i % 271) + '-' + (i % 137)).join('\n'));
  // Use the writer's own Python zlib. Node may use a different zlib build.
  const verify = `
import struct, sys, zipfile, zlib
archive, audio = sys.argv[1:]
with zipfile.ZipFile(archive) as z, open(archive, 'rb') as stream:
    assert z.getinfo(audio).compress_type == zipfile.ZIP_STORED and z.read(audio) == b'unaltered bytes'
    item = z.getinfo('SimMaster.Engine')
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
