import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const json = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const serialize = value => JSON.stringify(value, null, 2) + '\n';
const size = files => files.reduce((total, file) => total + file.sizeBytes, 0);

async function* firmwareFiles(assets, firmwareDir, entries) {
  // Only ECU-declared ELF images may enter the package. Never copy an entire
  // build tree (which may include source mirrors, link maps and object files).
  const profiles = new Set(await fs.readdir(firmwareDir));
  const robots = path.join(assets, 'robots');
  for (const profileId of await fs.readdir(robots)) {
    if (!profiles.has(profileId)) continue;
    const ecu = await json(path.join(robots, profileId, 'ecu.json'));
    for (const { boardId, firmwarePath } of ecu.boards) {
      const relative = 'robots/' + profileId + '/' + firmwarePath;
      if (!entries.has(relative) || !/^firmware\/[\w.-]+\.elf$/i.test(firmwarePath)) {
        throw new Error('Invalid or unlisted board firmware path: ' + relative);
      }
      const name = path.basename(firmwarePath);
      const source = path.join(firmwareDir, profileId, name);
      const bytes = await fs.readFile(source);
      if (bytes.length > 25 * 1024 * 1024) throw new Error('ELF exceeds 25 MiB: ' + source);
      if (bytes.length < 52 || !bytes.subarray(0, 6).equals(Buffer.from([127, 69, 76, 70, 1, 1])) ||
          bytes.readUInt16LE(18) !== 40) throw new Error('Expected a little-endian ARM ELF32 file: ' + source);
      const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
      yield { bytes, relative, info: { profileId, boardId, path: profileId + '/' + name, sha256, sizeBytes: bytes.length } };
    }
  }
}

async function readOnlyFile(file, bytes) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, bytes, { flag: 'wx' });
  await fs.chmod(file, 0o444);
}

// Only the desktop staging copy receives debug ELF images. Neither tracked
// assets nor the independently packaged browser bundle are touched.
export async function stageDesktopFirmware(assets, firmwareDir, originalDir = null) {
  const manifestPath = path.join(assets, 'manifest.json');
  const manifest = await json(manifestPath);
  const entries = new Map(manifest.files.map(file => [file.path, file]));
  const files = [];
  const installed = [];
  for await (const { bytes, relative, info } of firmwareFiles(assets, firmwareDir, entries)) {
    const dest = originalDir ? path.join(originalDir, info.path) : path.join(assets, relative);
    if (originalDir) {
      await readOnlyFile(dest, bytes);
    } else {
      await fs.writeFile(dest, bytes);
      Object.assign(entries.get(relative), { sizeBytes: info.sizeBytes, sha256: info.sha256 });
    }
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
