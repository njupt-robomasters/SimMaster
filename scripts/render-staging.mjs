import fs from 'node:fs';
import path from 'node:path';

const PE_MAGIC = Buffer.from([0x4d, 0x5a]); // "MZ"
const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]); // "\x7fELF"

export function isSamePath(a, b) {
  const pa = path.resolve(a);
  const pb = path.resolve(b);
  return process.platform === 'win32' ? pa.toLowerCase() === pb.toLowerCase() : pa === pb;
}

function syncFile(src, dst) {
  if (isSamePath(src, dst)) return false;
  const srcStat = fs.statSync(src);
  if (fs.existsSync(dst)) {
    const dstStat = fs.statSync(dst);
    if (
      dstStat.isFile() &&
      dstStat.size === srcStat.size &&
      Math.abs(dstStat.mtimeMs - srcStat.mtimeMs) < 2
    ) {
      return false;
    }
  }
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  try {
    fs.utimesSync(dst, srcStat.atime, srcStat.mtime);
  } catch {
    // Ignore timestamp preservation errors on restricted filesystems
  }
  return true;
}

function readMagicHeader(filePath, length) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(length);
    const bytesRead = fs.readSync(fd, buf, 0, length, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    fs.closeSync(fd);
  }
}

function locateBuiltFile(buildDir, configuration, fileName, isMultiConfig) {
  const candidates = isMultiConfig
    ? [path.join(buildDir, configuration, fileName), path.join(buildDir, fileName)]
    : [path.join(buildDir, fileName), path.join(buildDir, configuration, fileName)];
  return candidates.find((p) => fs.existsSync(p) && fs.statSync(p).isFile()) || null;
}

export function stageAndVerifyOutputs(opts, isMultiConfig) {
  const { rid, spec, buildDir, outDir, configuration } = opts;
  fs.mkdirSync(outDir, { recursive: true });

  const staged = [];
  for (const fileName of spec.requiredFiles) {
    const src = locateBuiltFile(buildDir, configuration, fileName, isMultiConfig);
    if (!src) {
      throw new Error(
        `Built Render artifact "${fileName}" not found under ${buildDir} (configuration=${configuration}).`,
      );
    }
    const dst = path.join(outDir, fileName);
    syncFile(src, dst);

    if (spec.isPosix && fileName === spec.binaryName && process.platform !== 'win32') {
      fs.chmodSync(dst, 0o755);
    }

    if (!fs.existsSync(dst)) {
      throw new Error(`Staged artifact missing after copy: ${dst}`);
    }
    const st = fs.statSync(dst);
    if (!st.isFile() || st.size === 0) {
      throw new Error(`Staged artifact is empty or not a regular file: ${dst}`);
    }

    if (rid === 'windows-x64') {
      const magic = readMagicHeader(dst, 2);
      if (!magic.equals(PE_MAGIC)) {
        throw new Error(`Staged Windows binary ${dst} failed PE magic verification (expected MZ).`);
      }
    } else if (rid === 'macos-arm64') {
      const header = readMagicHeader(dst, 8);
      if (header.length !== 8 || header.readUInt32LE(0) !== 0xfeedfacf || header.readUInt32LE(4) !== 0x0100000c) {
        throw new Error(`Staged macOS binary ${dst} must be an arm64 Mach-O executable.`);
      }
    } else if (rid === 'linux-x64') {
      const magic = readMagicHeader(dst, 4);
      if (!magic.equals(ELF_MAGIC)) {
        throw new Error(`Staged Linux binary ${dst} failed ELF magic verification (expected \\x7fELF).`);
      }
      if (process.platform !== 'win32' && (st.mode & 0o111) === 0) {
        throw new Error(`Staged Linux binary ${dst} is missing POSIX executable bits (+x).`);
      }
    }

    staged.push({ fileName, path: dst, size: st.size });
  }

  return staged;
}
