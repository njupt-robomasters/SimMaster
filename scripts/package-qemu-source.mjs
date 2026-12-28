#!/usr/bin/env node
/** Companion sources for a desktop ZIP. Only the desktop archive is used as evidence of the shipped build. */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { qemuPlan, qemuSourcePlan } from './build-qemu.mjs';
import { createZipArchive, resolvePythonCommand, writeSha256Sums } from './package-desktop.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

function desktopNotice(archive) {
  const python = resolvePythonCommand();
  const read = [
    'import sys,zipfile',
    'with zipfile.ZipFile(sys.argv[1]) as z:',
    '    notices = [name for name in z.namelist() if name.endswith("/runtime/qemu/NOTICE")]',
    '    if len(notices) != 1: raise ValueError("No unique packaged QEMU notice")',
    '    sys.stdout.buffer.write(z.read(notices[0]))',
  ].join('\n');
  const p = spawnSync(python.bin, [...python.prefixArgs, '-c', read, archive],
    { encoding: 'utf8', windowsHide: true });
  if (p.error || p.status) throw new Error(p.error?.message ?? p.stderr);
  return p.stdout;
}

export function sourceArchiveName(desktop, rid) {
  const suffix = '-' + qemuPlan(rid).rid + '.zip';
  if (!/^SimMaster-[a-zA-Z0-9_.-]+\.zip$/.test(desktop) || !desktop.endsWith(suffix)) {
    throw new Error('Expected a SimMaster desktop archive ending in ' + suffix);
  }
  return desktop.slice(0, -suffix.length) + '-qemu-source.zip';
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
  const extra = ['backend/SimMaster.Core/Boards', 'scripts/__tests__'];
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
    'The SHA-256 manifest is SOURCES.json. The source identifier also appears in the desktop runtime NOTICE.',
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

export async function packageQemuSource({ rid, output = 'release' } = {}) {
  const plan = qemuSourcePlan(rid);
  const dist = path.resolve(root, output, 'dist');
  const archives = (await fs.readdir(dist)).filter(f =>
    f.startsWith('SimMaster-') && f.endsWith('-' + plan.rid + '.zip'));
  if (archives.length !== 1) throw new Error('Expected one desktop ZIP for ' + plan.rid + ' in ' + dist);
  const notice = desktopNotice(path.join(dist, archives[0]));
  if (!notice.split(/\r?\n/).includes('Source SHA-256 ' + plan.id)) {
    throw new Error('Desktop QEMU sources differ from this tree. Rebuild QEMU and its desktop package together.');
  }
  const archive = path.join(dist, sourceArchiveName(archives[0], plan.rid));
  const staging = await fs.mkdtemp(path.join(root, 'build', 'qemu', 'source-'));
  try {
    await stageSources(staging, plan, notice);
    await createZipArchive(staging, archive);
    await writeSha256Sums(dist);
    return archive;
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: {
    rid: { type: 'string' }, output: { type: 'string', short: 'o' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) console.log('node scripts/package-qemu-source.mjs [--rid osx-arm64|linux-x64|win-x64] [--output release]');
  else console.log(await packageQemuSource(values));
}
