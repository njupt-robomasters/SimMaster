#!/usr/bin/env node
/** Build one source archive for every platform from a verified pair of native products. */
import { readZipMetadata } from '../desktop/src/update-archive.cjs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { fetchArchive, qemuPlan, qemuSourcePlan, sourceArchiveName, sourceLink, sourceText } from './build-qemu.mjs';
import { createZipArchive, pruneOldDistArchives, writeSha256Sums } from './release-archive.mjs';
export { sourceArchiveName };

const root = fileURLToPath(new URL('..', import.meta.url));

async function packageNotice(archive) {
  const bytes = await readZipMetadata(archive, name => ('/' + name).endsWith('/licenses/qemu.txt'));
  return bytes.toString('utf8').split(/\r?\n\r?\n/, 1)[0].trim() + '\n';
}

async function stageSources(dir, plan, notice) {
  // GLib's COPYING is a symlink. Read its actual target without unpacking the dependency.
  const licenses = { ffi: 'LICENSE', glib: 'LICENSES/LGPL-2.1-or-later.txt', intl: 'COPYING', pcre: 'LICENCE.md', pkgconf: 'COPYING' };
  await fs.mkdir(path.join(dir, 'LICENSES'));
  for (const { name, sha256, key } of plan.manifest.files) {
    const dest = path.join(dir, name);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    if (key) await fs.copyFile(fetchArchive(key), dest);
    else await fs.writeFile(dest, sourceText(name));
    const actual = createHash('sha256').update(await fs.readFile(dest)).digest('hex');
    if (actual !== sha256) throw new Error('Source hash mismatch for ' + name);
    if (licenses[key]) {
      const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar';
      const member = path.basename(name).replace(/\.tar\.\w+$/, '') + '/' + licenses[key];
      const bytes = execFileSync(tar, ['-xOf', dest, member], { windowsHide: true });
      if (!bytes.length) throw Error('Missing license in ' + name);
      await fs.writeFile(path.join(dir, 'LICENSES', key + '.txt'), bytes);
    }
  }
  const runtime = qemuPlan(plan.rid).output;
  const nativeTests = (await fs.readdir(path.join(dir, 'scripts/__tests__')))
    .filter(name => /^qemu-[\w.-]+\.test\.mjs$/.test(name)).sort();
  for (const name of ['COPYING', 'COPYING.LIB', 'LICENSES/dtc.txt']) {
    await fs.copyFile(path.join(runtime, name), path.join(dir, name));
  }
  await fs.writeFile(path.join(dir, 'NOTICE'), notice.split('Source SHA-256 ')[0] + 'Source SHA-256 ' + plan.id + '\n');
  await fs.writeFile(path.join(dir, 'SOURCES.json'), JSON.stringify(plan.manifest, null, 2) + '\n');
  await fs.writeFile(path.join(dir, 'BUILDING.md'), [
    '# SimMaster STM32 machine for QEMU ' + plan.version,
    '',
    'This archive includes the upstream source tarballs, the SimMaster machine, build integration and tests.',
    'See COPYING, COPYING.LIB, LICENSES, the source file headers and the licenses within each archive.',
    'The SHA-256 manifest is SOURCES.json. The source identifier also appears in the application licenses/qemu.txt.',
    '',
    '## Native build',
    '',
    'Use Node.js 22 or later, tar and a C compiler. The builder verifies each source archive before extraction.',
    'Upstream configure requires a build directory without spaces or colons (except the Windows drive prefix).',
    'On Apple Silicon use Xcode command line tools and uv. The build creates an isolated Python environment and builds static GLib dependencies.',
    'On Linux use a native QEMU development environment with Python, Meson, Ninja, pkg-config, GLib and zlib.',
    'On Windows use MSYS2 UCRT64 build tools and static libraries on PATH. Meson also requires permission to create native file symlinks.',
    '',
    'Run from the unpacked directory on a native host (' + plan.manifest.platforms.join(', ') + ').',
    '',
    '    node scripts/build-qemu.mjs',
    '    node --test --test-concurrency=1 ' + nativeTests.map(name => 'scripts/__tests__/' + name).join(' '),
    '',
    'The executable and notices are in build/<rid>/qemu/. The tests use ephemeral loopback ports.',
  ].join('\n') + '\n');
}

export async function publishSourceArchive(staging, dist, id) {
  const name = sourceArchiveName(id);
  const archive = path.join(dist, name);
  await createZipArchive(staging, archive);
  await pruneOldDistArchives(dist, /^SimMaster-QEMU-Source-[\w.+-]+\.zip$/, name);
  await writeSha256Sums(dist);
  return archive;
}

export async function packageQemuSource({ rid, output = 'release' } = {}) {
  const plan = qemuSourcePlan(rid);
  const dist = path.resolve(root, output, 'dist');
  const archives = (await fs.readdir(dist)).filter(f =>
    /^SimMaster-(?:Desktop|Engine)-/.test(f) && f.endsWith('-' + plan.rid + '.zip'));
  const names = new Set(archives.map(file => file.replace(/^SimMaster-(?:Desktop|Engine)-/, '')));
  const hasDesktop = archives.some(f => f.startsWith('SimMaster-Desktop-'));
  const hasEngine = archives.some(f => f.startsWith('SimMaster-Engine-'));
  if (archives.length !== 2 || !hasDesktop || !hasEngine || names.size !== 1) {
    throw new Error('Expected one matching Desktop and Engine archive pair for ' + plan.rid + ' in ' + dist);
  }
  const notices = new Set(await Promise.all(archives.map(file => packageNotice(path.join(dist, file)))));
  const [notice] = notices;
  const lines = notice.split(/\r?\n/);
  if (notices.size !== 1 || !lines.includes('Source SHA-256 ' + plan.id) ||
      !lines.includes('Corresponding source: ' + sourceLink(plan.id))) {
    throw new Error('QEMU sources differ from the application archives. Rebuild QEMU and its packages together.');
  }
  const stagingRoot = path.join(root, 'build', plan.rid, 'qemu');
  await fs.mkdir(stagingRoot, { recursive: true });
  const staging = await fs.mkdtemp(path.join(stagingRoot, 'source-'));
  try {
    await stageSources(staging, plan, notice);
    return await publishSourceArchive(staging, dist, plan.id);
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
