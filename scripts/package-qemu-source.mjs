#!/usr/bin/env node
/** Match the source bundle against the actual desktop and standalone engine ZIPs for one platform. */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { qemuPlan, qemuSourcePlan } from './build-qemu.mjs';
import { archiveStem, createZipArchive, pruneOldDistArchives, resolvePythonCommand, writeSha256Sums } from './release-archive.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

function packageNotice(archive) {
  const python = resolvePythonCommand();
  const read = [
    'import sys,zipfile',
    'with zipfile.ZipFile(sys.argv[1]) as z:',
    '    notices = [name for name in z.namelist() if name == "runtime/qemu/NOTICE" or name.endswith("/runtime/qemu/NOTICE")]',
    '    if len(notices) != 1: raise ValueError("No unique packaged QEMU notice")',
    '    sys.stdout.buffer.write(z.read(notices[0]))',
  ].join('\n');
  const p = spawnSync(python.bin, [...python.prefixArgs, '-c', read, archive],
    { encoding: 'utf8', windowsHide: true });
  if (p.error || p.status) throw new Error(p.error?.message ?? p.stderr);
  return p.stdout;
}

export function sourceArchiveName(app, rid) {
  const suffix = '-' + qemuPlan(rid).rid + '.zip';
  const match = /^SimMaster-(?:Desktop|Engine)-([\w.+-]+)$/.exec(app.slice(0, -suffix.length));
  if (!match || !app.endsWith(suffix)) {
    throw new Error('Expected a SimMaster application archive ending in ' + suffix);
  }
  return archiveStem('QEMU-Source', match[1], rid) + '.zip';
}

async function stageSources(dir, plan, notice) {
  for (const { name, sha256 } of plan.files) {
    const src = path.join(root, name);
    const dest = path.join(dir, name);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.copyFile(src, dest);
    const actual = createHash('sha256').update(await fs.readFile(dest)).digest('hex');
    if (actual !== sha256) throw new Error('Source hash mismatch for ' + name);
  }
  const extra = ['backend/engine/boards', 'scripts/__tests__'];
  for (const folder of extra) {
    const from = path.join(root, folder);
    const to = path.join(dir, folder);
    await fs.mkdir(to, { recursive: true });
    for (const name of await fs.readdir(from)) {
      if (/\.board\.json$|^qemu-[\w.-]+\.mjs$/.test(name)) {
        await fs.copyFile(path.join(from, name), path.join(to, name));
      }
    }
  }
  const runtime = qemuPlan(plan.rid).output;
  const nativeTests = (await fs.readdir(path.join(dir, 'scripts/__tests__')))
    .filter(name => /^qemu-[\w.-]+\.test\.mjs$/.test(name)).sort();
  for (const name of ['COPYING', 'COPYING.LIB', 'LICENSES']) {
    await fs.cp(path.join(runtime, name), path.join(dir, name), { recursive: true });
  }
  await fs.writeFile(path.join(dir, 'NOTICE'), notice);
  await fs.writeFile(path.join(dir, 'SOURCES.json'), JSON.stringify(plan, null, 2) + '\n');
  await fs.writeFile(path.join(dir, 'BUILDING.md'), [
    '# SimMaster STM32 machine for QEMU ' + plan.version,
    '',
    'This archive includes the upstream source tarballs, the SimMaster machine, build integration and tests.',
    'See COPYING, COPYING.LIB, LICENSES, the source file headers and the licenses within each archive.',
    'The SHA-256 manifest is SOURCES.json. The source identifier also appears in the application runtime NOTICE.',
    '',
    '## Native build',
    '',
    'Use Node.js 22 or later, tar and a C compiler. The builder verifies each source archive before extraction.',
    'Upstream configure requires a build directory without spaces or colons (except the Windows drive prefix).',
    'On Apple Silicon use Xcode command line tools and uv. The build creates an isolated Python environment and builds static GLib dependencies.',
    'On Linux use a native QEMU development environment with Python, Meson, Ninja, pkg-config, GLib and zlib.',
    'On Windows use MSYS2 UCRT64 build tools and static libraries on PATH. Meson also requires permission to create native file symlinks.',
    '',
    'Run from the unpacked directory on a ' + plan.rid + ' host.',
    '',
    '    node scripts/build-qemu.mjs --rid ' + plan.rid,
    '    node --test --test-concurrency=1 ' + nativeTests.map(name => 'scripts/__tests__/' + name).join(' '),
    '',
    'The executable and notices are in build/qemu/' + plan.rid + '/. The tests use ephemeral loopback ports.',
  ].join('\n') + '\n');
}

export async function publishSourceArchive(staging, dist, app, rid) {
  const name = sourceArchiveName(app, rid);
  const archive = path.join(dist, name);
  await createZipArchive(staging, archive);
  // Keep other platforms intact when local builds reuse the same dist directory.
  await pruneOldDistArchives(dist, new RegExp('^SimMaster-QEMU-Source-[\\w.+-]+-' + rid + '\\.zip$', 'i'), name);
  await writeSha256Sums(dist);
  return archive;
}

export async function packageQemuSource({ rid, output = 'release' } = {}) {
  const plan = qemuSourcePlan(rid);
  const dist = path.resolve(root, output, 'dist');
  const archives = (await fs.readdir(dist)).filter(f =>
    /^SimMaster-(?:Desktop|Engine)-/.test(f) && f.endsWith('-' + plan.rid + '.zip'));
  const names = new Set(archives.map(file => sourceArchiveName(file, plan.rid)));
  if (names.size !== 1) throw new Error('Expected one release version for ' + plan.rid + ' in ' + dist);
  const notices = new Set(archives.map(file => packageNotice(path.join(dist, file))));
  const [notice] = notices;
  if (notices.size !== 1 || !notice.split(/\r?\n/).includes('Source SHA-256 ' + plan.id)) {
    throw new Error('QEMU sources differ from the application archives. Rebuild QEMU and its packages together.');
  }
  const staging = await fs.mkdtemp(path.join(root, 'build', 'qemu', 'source-'));
  try {
    await stageSources(staging, plan, notice);
    return await publishSourceArchive(staging, dist, archives[0], plan.rid);
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: {
    rid: { type: 'string' }, output: { type: 'string', short: 'o' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) console.log('node scripts/package-qemu-source.mjs [--rid macos-arm64|linux-x64|windows-x64] [--output release]');
  else console.log(await packageQemuSource(values));
}
