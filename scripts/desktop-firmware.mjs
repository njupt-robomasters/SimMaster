import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { detectHostRid } from './native-toolchain.mjs';
import { existsSync } from 'node:fs';
import { collectRobotBundles, firmwareFilename, LOCAL_ECU, publishedLocalProfiles } from './assets/robot-layers.mjs';

const json = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const serialize = value => JSON.stringify(value, null, 2) + '\n';
const size = files => files.reduce((total, file) => total + file.sizeBytes, 0);

const factoryLimit = 500000;

function stripTool() {
  if (process.env.ARM_STRIP) return process.env.ARM_STRIP;
  const binary = 'arm-none-eabi-strip' + (process.platform === 'win32' ? '.exe' : '');
  const tool = path.join(import.meta.dirname, '..', 'tools', 'arm-none-eabi', detectHostRid(), 'bin', binary);
  return existsSync(tool) ? tool : binary;
}

export function loadSegments(elf) {
  const start = elf.readUInt32LE(28);
  const stride = elf.readUInt16LE(42);
  const count = elf.readUInt16LE(44);
  if (!count || stride !== 32 || start + count * stride > elf.length) throw new Error('Invalid ELF32 program header table');
  const loads = [];
  for (let i = 0; i < count; i++) {
    const offset = start + i * stride;
    if (elf.readUInt32LE(offset) !== 1) continue; // PT_LOAD
    const header = elf.subarray(offset, offset + stride);
    const source = header.readUInt32LE(4);
    const length = header.readUInt32LE(16);
    if (source + length > elf.length) throw new Error('Truncated ELF32 PT_LOAD');
    loads.push({ header, data: elf.subarray(source, source + length) });
  }
  return loads;
}

// GNU strip can coalesce NOBITS sections that share a flash LMA (e.g. BSS and
// the heap), expanding their p_memsz. Keep each original zero-fill extent.
// Verify every load address, size, flag, alignment and byte after stripping.
export function preserveLoads(source, factory) {
  const before = loadSegments(source);
  const after = loadSegments(factory);
  if (!before.length || before.length !== after.length || source.readUInt32LE(24) !== factory.readUInt32LE(24)) {
    throw new Error('ELF entry point or PT_LOAD count changed during strip');
  }
  for (const [index, segment] of after.entries()) {
    const original = before[index];
    if (!segment.data.length) original.header.copy(segment.header, 20, 20, 24);
    if (!original.header.subarray(8).equals(segment.header.subarray(8)) || !original.data.equals(segment.data)) {
      throw new Error('ELF PT_LOAD ' + index + ' changed during strip');
    }
  }
}

async function factoryImage(source, bytes, dest) {
  const needsStrip = bytes.length >= factoryLimit || bytes.includes('.debug_info\0') || bytes.includes('.zdebug_info\0');
  if (!needsStrip) return bytes;
  const file = dest + '.stripped';
  try {
    // Keep the symbol table for named GDB breakpoints. Never mutate build/ or assets/.
    execFileSync(stripTool(), ['--strip-debug', '-o', file, source], { windowsHide: true });
    const factory = await fs.readFile(file);
    preserveLoads(bytes, factory);
    if (factory.length >= factoryLimit) throw new Error('Factory image exceeds 500 KB after strip: ' + source);
    return factory;
  } finally {
    await fs.rm(file, { force: true });
  }
}

async function* firmwareFiles(assets, firmwareDir, manifest) {
  // Only ECU-declared ELF images may enter the package. Never copy an entire
  // build tree (which may include source mirrors, link maps and object files).
  const profiles = new Set(await fs.readdir(firmwareDir));
  const robots = path.join(assets, 'robots');
  for (const [profileId, files] of publishedLocalProfiles(manifest)) {
    if (!profiles.has(profileId)) continue;
    const ecu = await json(path.join(robots, profileId, LOCAL_ECU));
    const installed = new Set();
    for (const { boardId, firmwarePath } of ecu.boards) {
      const relative = 'robots/' + profileId + '/' + firmwarePath;
      if (!files.has(firmwarePath)) {
        throw new Error('Invalid or unlisted board firmware path: ' + relative);
      }
      const name = firmwareFilename(firmwarePath);
      if (installed.has(name)) continue;
      installed.add(name);
      const source = path.join(firmwareDir, profileId, name);
      const bytes = await fs.readFile(source);
      if (bytes.length < 52 || !bytes.subarray(0, 6).equals(Buffer.from([127, 69, 76, 70, 1, 1])) ||
          bytes.readUInt16LE(18) !== 40) throw new Error('Expected a little-endian ARM ELF32 file: ' + source);
      yield { source, bytes, relative, profileId, boardId, name };
    }
  }
}

async function readOnlyFile(file, bytes) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, bytes, { flag: 'wx' });
  await fs.chmod(file, 0o444);
}

// Only the staged desktop assets receive stripped factory images. Extra firmware stays complete.
export async function stageDesktopFirmware(assets, firmwareDir, originalDir = null) {
  const manifestPath = path.join(assets, 'manifest.json');
  const manifest = await json(manifestPath);
  const entries = new Map(manifest.files.map(file => [file.path, file]));
  const files = [];
  const installed = [];
  for await (const item of firmwareFiles(assets, firmwareDir, manifest)) {
    const { source, relative, profileId, boardId, name } = item;
    const archivePath = profileId + '/' + name;
    const dest = originalDir ? path.join(originalDir, archivePath) : path.join(assets, relative);
    const bytes = originalDir ? item.bytes : await factoryImage(source, item.bytes, dest);
    const sizeBytes = bytes.length;
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    const info = { profileId, boardId, path: archivePath, sha256, sizeBytes };
    if (!originalDir) {
      await fs.rm(dest);
      Object.assign(entries.get(relative), { sizeBytes, sha256 });
    }
    await readOnlyFile(dest, bytes);
    files.push(info);
    installed.push(relative);
    console.log('[package-desktop] ' + (originalDir ? 'Original ' : 'Default ') + relative +
      ' (' + bytes.length + ' bytes, SHA-256 ' + info.sha256 + ')');
  }
  if (!installed.length) throw new Error('No ECU firmware matched ' + firmwareDir);
  if (originalDir) {
    const archive = { schemaVersion: 1, totalBytes: size(files), files };
    await readOnlyFile(path.join(originalDir, 'manifest.json'), serialize(archive));
  } else {
    manifest.totalBytes = size(manifest.files);
    manifest.maxSingleFileBytes = Math.max(...manifest.files.map(file => file.sizeBytes));
    for (const bundle of Object.values(manifest.bundles)) {
      bundle.totalBytes = size(manifest.files.filter(file => file.bundleId === bundle.id));
    }
    manifest.generatedAtIso = new Date().toISOString();
    await fs.writeFile(manifestPath, serialize(manifest));
  }
  return installed;
}

// Apply the same read-only contract to tracked factory files and partial overlays.
export async function lockFactoryImages(assets) {
  const manifest = await json(path.join(assets, 'manifest.json'));
  const entries = new Map(manifest.files.map(file => [file.path, file]));
  for (const [profileId, files] of publishedLocalProfiles(manifest)) {
    const root = 'robots/' + profileId + '/';
    const ecu = await json(path.join(assets, root, LOCAL_ECU));
    const images = new Set(ecu.boards.map(board => board.firmwarePath));
    for (const relative of files) {
      if (/\.elf$/i.test(relative) && !images.has(relative)) throw new Error('Undeclared firmware: ' + root + relative);
    }
    for (const relative of images) {
      firmwareFilename(relative);
      const item = entries.get(root + relative);
      if (!item) throw new Error('Unlisted factory ELF: ' + root + relative);
      const file = path.join(assets, item.path);
      const { size } = await fs.stat(file);
      if (!size || size >= factoryLimit || size !== item.sizeBytes) {
        throw new Error('Invalid factory ELF size or asset manifest: ' + item.path);
      }
      if (crypto.createHash('sha256').update(await fs.readFile(file)).digest('hex') !== item.sha256) {
        throw new Error('Factory ELF digest mismatch: ' + item.path);
      }
      await fs.chmod(file, 0o444);
    }
  }
}

// A custom body-only distribution may omit boards. An empty or damaged
// catalog must never be mistaken for that case.
export async function packagedRobotProfiles(assets, manifest) {
  const profiles = publishedLocalProfiles(manifest);
  const items = [];
  for (const file of manifest.files) {
    if (!file.path.startsWith('robots/')) continue;
    const fullPath = path.join(assets, file.path);
    const meta = await fs.lstat(fullPath);
    if (!meta.isFile() || !meta.size || meta.size !== file.sizeBytes) {
      throw new Error('Invalid packaged robot file: ' + file.path);
    }
    items.push({ relPath: file.path, fullPath });
  }
  if (!items.some(item => item.relPath.endsWith('/robot.json'))) throw new Error('Desktop verification requires at least one robot body.');
  await collectRobotBundles(items);
  return profiles;
}

// Exercise the staged host and real factory firmware through their normal
// loopback API. No synthetic firmware or pre-existing user storage is needed.
export async function verifyPackagedQemu(layout, spec) {
  const assets = path.join(layout.app, 'web', 'assets');
  const profiles = await packagedRobotProfiles(assets, await json(path.join(assets, 'manifest.json')));
  if (!profiles.size) {
    console.log('[package-desktop] Body-only package has no factory boards to start.');
    return;
  }
  const { openEngine } = await import('./mcu-debug-client.mjs');
  const { setTimeout: delay } = await import('node:timers/promises');
  const tmp = path.join(import.meta.dirname, '..', 'tmp', 'native');
  await fs.mkdir(tmp, { recursive: true });
  const dir = await fs.mkdtemp(path.join(tmp, 'package-qemu-'));
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, TMPDIR: dir, TEMP: dir, TMP: dir };
  for (const key of ['SIMMASTER_MEM_PORT', 'SIMMASTER_CONFIG_DIR']) delete env[key];
  const engine = path.join(layout.engine, spec.engineBin);
  let server;
  try {
    server = await openEngine({ engine, desk: layout, assets, env }, dir);
    for (const profileId of profiles.keys()) {
      const { boards } = await json(path.join(assets, 'robots', profileId, LOCAL_ECU));
      const start = await server.call('mcu.startHil', {
        profileId, arenaId: 'lab_flat', backend: 'qemu', gdbEnabled: false, gdbPort: 0, tclPort: 0,
      }, 'mcu.hilStatus');
      if (!start.running || start.backend !== 'qemu' || start.error) {
        throw new Error(profileId + ' QEMU failed to start: ' + (start.error || JSON.stringify(start)));
      }
      const end = Date.now() + 10000;
      while (Date.now() < end && (server.pose?.profileId !== profileId || !(server.pose.mcuTimeUs >= 1000))) {
        await delay(20);
      }
      const pose = server.pose;
      if (pose?.profileId !== profileId || pose.backend !== 'qemu' || !pose.running || pose.error ||
          !(pose.mcuTimeUs >= 1000) || !boards.length || boards.length !== pose.boards.length ||
          !boards.every(b => pose.boards.some(p => p.boardId === b.boardId && p.running &&
            !p.faultText && !p.userFirmware && p.uptimeUs > 0))) {
        throw new Error(profileId + ' QEMU did not advance every factory board: ' + JSON.stringify(pose?.boards));
      }
      await server.call('mcu.stopHil', {}, 'mcu.hilStatus');
      console.log('[package-desktop] Verified QEMU HIL ' + profileId + ': ' + boards.length +
        ' boards, ' + pose.mcuTimeUs + ' us');
    }
  } finally {
    try { await server?.close(); } finally { await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }); }
  }
}
