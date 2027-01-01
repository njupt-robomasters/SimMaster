'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const zlib = require('node:zlib');
const { pipeline } = require('node:stream/promises');

const ZIP_EOCD_SIG = 0x06054b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const ZIP_CD_SIG = 0x02014b50;
const ZIP_LFH_SIG = 0x04034b50;

let cachedCrcTable = null;

function getCrc32Table() {
  if (cachedCrcTable) return cachedCrcTable;
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  cachedCrcTable = table;
  return table;
}

function updateCrc32(currentCrc, chunk) {
  if (typeof zlib.crc32 === 'function') {
    return zlib.crc32(chunk, currentCrc) >>> 0;
  }
  const table = getCrc32Table();
  let crc = (currentCrc ^ 0xffffffff) >>> 0;
  for (let i = 0; i < chunk.length; i++) {
    crc = table[(crc ^ chunk[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function readUInt64LEAsNumber(buf, offset) {
  const val = buf.readBigUInt64LE(offset);
  if (val > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('ZIP64 offset/size exceeds safe integer range');
  }
  return Number(val);
}

function parseZip64Extra(extraBuf, uncompressedSize, compressedSize, localHeaderOffset) {
  let uSize = uncompressedSize;
  let cSize = compressedSize;
  let lOff = localHeaderOffset;
  let pos = 0;
  while (pos + 4 <= extraBuf.length) {
    const headerId = extraBuf.readUInt16LE(pos);
    const dataSize = extraBuf.readUInt16LE(pos + 2);
    pos += 4;
    if (pos + dataSize > extraBuf.length) break;
    if (headerId === 0x0001) {
      let cur = pos;
      if (uSize === 0xffffffff && cur + 8 <= pos + dataSize) {
        uSize = readUInt64LEAsNumber(extraBuf, cur);
        cur += 8;
      }
      if (cSize === 0xffffffff && cur + 8 <= pos + dataSize) {
        cSize = readUInt64LEAsNumber(extraBuf, cur);
        cur += 8;
      }
      if (lOff === 0xffffffff && cur + 8 <= pos + dataSize) {
        lOff = readUInt64LEAsNumber(extraBuf, cur);
      }
      break;
    }
    pos += dataSize;
  }
  return { uncompressedSize: uSize, compressedSize: cSize, localHeaderOffset: lOff };
}

function normalizeZipEntryName(rawName) {
  const normalized = rawName.replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = normalized.split('/').filter((seg) => seg.length > 0 && seg !== '.');
  for (const part of parts) {
    if (part === '..' || /^[A-Za-z]:$/.test(part)) {
      throw new Error(`Unsafe ZIP entry path rejected: ${rawName}`);
    }
  }
  const isDir = rawName.endsWith('/') || rawName.endsWith('\\');
  const joined = parts.join('/');
  return { normalized: isDir && joined ? `${joined}/` : joined, parts, isDir };
}

function detectSingleTopLevelDir(entries) {
  const relevant = entries.filter((e) => e.parts.length > 0 && e.parts[0] !== '__MACOSX');
  if (relevant.length === 0) return null;

  const firstSegment = relevant[0].parts[0];
  let hasChildInside = false;
  for (const entry of relevant) {
    if (entry.parts[0] !== firstSegment) {
      return null;
    }
    if (entry.parts.length > 1) {
      hasChildInside = true;
    } else if (!entry.isDir) {
      // A lone file at the archive root must not be stripped
      return null;
    }
  }
  return hasChildInside ? firstSegment : null;
}

async function readZipEntries(fh, fileSize) {
  if (fileSize < 22) {
    throw new Error('Invalid ZIP archive: file too small');
  }
  const tailSize = Math.min(fileSize, 65557);
  const tailOffset = fileSize - tailSize;
  const tailBuf = Buffer.alloc(tailSize);
  await fh.read(tailBuf, 0, tailSize, tailOffset);

  let eocdPos = -1;
  for (let i = tailSize - 22; i >= 0; i--) {
    if (tailBuf.readUInt32LE(i) === ZIP_EOCD_SIG) {
      const commentLen = tailBuf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === tailSize) {
        eocdPos = i;
        break;
      }
    }
  }
  if (eocdPos === -1) {
    throw new Error('Invalid ZIP archive: End of Central Directory record not found');
  }

  let totalEntries = tailBuf.readUInt16LE(eocdPos + 10);
  let cdSize = tailBuf.readUInt32LE(eocdPos + 12);
  let cdOffset = tailBuf.readUInt32LE(eocdPos + 16);

  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const eocdAbs = tailOffset + eocdPos;
    if (eocdAbs < 20) {
      throw new Error('Invalid ZIP64 archive: missing locator');
    }
    const locBuf = Buffer.alloc(20);
    await fh.read(locBuf, 0, 20, eocdAbs - 20);
    if (locBuf.readUInt32LE(0) !== ZIP64_LOCATOR_SIG) {
      throw new Error('Invalid ZIP64 archive: bad locator signature');
    }
    const zip64EocdOffset = readUInt64LEAsNumber(locBuf, 8);
    const z64Buf = Buffer.alloc(56);
    await fh.read(z64Buf, 0, 56, zip64EocdOffset);
    if (z64Buf.readUInt32LE(0) !== ZIP64_EOCD_SIG) {
      throw new Error('Invalid ZIP64 archive: bad EOCD signature');
    }
    totalEntries = readUInt64LEAsNumber(z64Buf, 32);
    cdSize = readUInt64LEAsNumber(z64Buf, 40);
    cdOffset = readUInt64LEAsNumber(z64Buf, 48);
  }

  if (cdOffset + cdSize > fileSize) {
    throw new Error('Invalid ZIP archive: Central Directory extends past end of file');
  }

  const cdBuf = Buffer.alloc(cdSize);
  await fh.read(cdBuf, 0, cdSize, cdOffset);

  const entries = [];
  let pos = 0;
  for (let i = 0; i < totalEntries && pos < cdSize; i++) {
    if (pos + 46 > cdSize || cdBuf.readUInt32LE(pos) !== ZIP_CD_SIG) {
      throw new Error(`Invalid ZIP archive: corrupt Central Directory entry #${i}`);
    }
    const versionMadeBy = cdBuf.readUInt16LE(pos + 4);
    const compressionMethod = cdBuf.readUInt16LE(pos + 10);
    const crc32 = cdBuf.readUInt32LE(pos + 16);
    let compressedSize = cdBuf.readUInt32LE(pos + 20);
    let uncompressedSize = cdBuf.readUInt32LE(pos + 24);
    const nameLen = cdBuf.readUInt16LE(pos + 28);
    const extraLen = cdBuf.readUInt16LE(pos + 30);
    const commentLen = cdBuf.readUInt16LE(pos + 32);
    const externalAttr = cdBuf.readUInt32LE(pos + 38);
    let localHeaderOffset = cdBuf.readUInt32LE(pos + 42);

    const nameStart = pos + 46;
    const extraStart = nameStart + nameLen;
    const rawName = cdBuf.subarray(nameStart, extraStart).toString('utf8');
    const extraBuf = cdBuf.subarray(extraStart, extraStart + extraLen);

    if (
      uncompressedSize === 0xffffffff ||
      compressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      const z64 = parseZip64Extra(extraBuf, uncompressedSize, compressedSize, localHeaderOffset);
      uncompressedSize = z64.uncompressedSize;
      compressedSize = z64.compressedSize;
      localHeaderOffset = z64.localHeaderOffset;
    }

    const norm = normalizeZipEntryName(rawName);
    const isUnix = (versionMadeBy >> 8) === 3;
    const unixMode = isUnix ? (externalAttr >>> 16) & 0o177777 : 0;
    const isSymlink = isUnix && (unixMode & 0o170000) === 0o120000;

    entries.push({
      rawName,
      normalized: norm.normalized,
      parts: norm.parts,
      isDir: norm.isDir || (isUnix && (unixMode & 0o170000) === 0o040000),
      isSymlink,
      unixPerm: isUnix ? unixMode & 0o777 : 0,
      compressionMethod,
      crc32,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });

    pos = extraStart + extraLen + commentLen;
  }

  return entries;
}

async function extractEntryStreamToFile(zipPath, dataStart, compressedSize, compressionMethod, targetPath, expectedCrc) {
  await fsp.mkdir(path.dirname(targetPath), { recursive: true });

  if (compressedSize === 0) {
    await fsp.writeFile(targetPath, Buffer.alloc(0));
    if (expectedCrc !== 0) {
      throw new Error(`ZIP CRC-32 mismatch for ${path.basename(targetPath)}`);
    }
    return;
  }

  if (compressionMethod !== 0 && compressionMethod !== 8) {
    throw new Error(`Unsupported ZIP compression method: ${compressionMethod}`);
  }

  const read = fs.createReadStream(zipPath, {
    start: dataStart,
    end: dataStart + compressedSize - 1,
  });
  const write = fs.createWriteStream(targetPath);
  const closed = [read, write].map(stream => new Promise(resolve => stream.once('close', resolve)));
  const inflate = compressionMethod === 8 ? [zlib.createInflateRaw()] : [];
  let crc = 0;
  async function* checksum(source) {
    for await (const chunk of source) {
      crc = updateCrc32(crc, chunk);
      yield chunk;
    }
  }

  try {
    await pipeline(read, ...inflate, checksum, write);
  } finally {
    // A damaged ZIP can fail while the destination is still opening.
    await Promise.all(closed);
  }
  if ((crc >>> 0) !== (expectedCrc >>> 0)) {
    throw new Error(
      `ZIP CRC-32 mismatch for ${path.basename(targetPath)}: expected ${expectedCrc.toString(16)}, got ${crc.toString(16)}`,
    );
  }
}

async function readEntryBuffer(fh, dataStart, compressedSize, compressionMethod) {
  if (compressedSize === 0) return Buffer.alloc(0);
  const raw = Buffer.alloc(compressedSize);
  await fh.read(raw, 0, compressedSize, dataStart);
  if (compressionMethod === 0) return raw;
  if (compressionMethod === 8) return zlib.inflateRawSync(raw);
  throw new Error(`Unsupported ZIP compression method: ${compressionMethod}`);
}

async function entryDataStart(fh, entry) {
  const header = Buffer.alloc(30);
  const { bytesRead } = await fh.read(header, 0, header.length, entry.localHeaderOffset);
  if (bytesRead !== header.length || header.readUInt32LE(0) !== ZIP_LFH_SIG ||
      header.readUInt16LE(8) !== entry.compressionMethod) {
    throw new Error(`Invalid ZIP local file header for ${entry.rawName}`);
  }
  return entry.localHeaderOffset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
}

/** Read one small metadata entry from a ZIP without extracting the application. */
async function readZipMetadata(zipPath, matches) {
  const fh = await fsp.open(zipPath, 'r');
  try {
    const entries = await readZipEntries(fh, (await fh.stat()).size);
    const selected = entries.filter(e => matches(e.normalized));
    const [entry] = selected;
    if (selected.length !== 1 || entry.isDir || entry.isSymlink ||
        entry.uncompressedSize > 1048576 || entry.compressedSize > 1048576) {
      throw new Error('Expected one ZIP metadata file under 1 MiB: ' + zipPath);
    }
    const start = await entryDataStart(fh, entry);
    const data = await readEntryBuffer(fh, start, entry.compressedSize, entry.compressionMethod);
    if (data.length !== entry.uncompressedSize || updateCrc32(0, data) !== entry.crc32) {
      throw new Error('ZIP metadata integrity check failed: ' + entry.rawName);
    }
    return data;
  } finally {
    await fh.close();
  }
}

/**
 * Pure-Node streaming ZIP extractor with CRC-32 verification, Zip-Slip protection,
 * POSIX mode restoration, and optional single top-level directory flattening.
 */
async function extractZipArchive(zipPath, destDir, { flattenSingleRoot = true, validateEntry } = {}) {
  const resolvedDest = path.resolve(destDir);
  await fsp.mkdir(resolvedDest, { recursive: true });

  const fh = await fsp.open(zipPath, 'r');
  let extractedFiles = 0;
  let flattenedRoot = null;
  try {
    const stat = await fh.stat();
    const entries = await readZipEntries(fh, stat.size);
    flattenedRoot = flattenSingleRoot ? detectSingleTopLevelDir(entries) : null;

    if (validateEntry) entries.forEach(validateEntry);
    for (const entry of entries) {
      if (entry.parts.length === 0 || entry.parts[0] === '__MACOSX') continue;
      const effectiveParts =
        flattenedRoot && entry.parts[0] === flattenedRoot ? entry.parts.slice(1) : entry.parts;
      if (effectiveParts.length === 0) continue;

      const targetPath = path.resolve(resolvedDest, ...effectiveParts);
      if (targetPath !== resolvedDest && !targetPath.startsWith(`${resolvedDest}${path.sep}`)) {
        throw new Error(`ZIP entry escapes extraction root: ${entry.rawName}`);
      }

      if (entry.isDir) {
        await fsp.mkdir(targetPath, { recursive: true });
        continue;
      }

      const dataStart = await entryDataStart(fh, entry);

      if (entry.isSymlink && process.platform !== 'win32') {
        const targetBuf = await readEntryBuffer(
          fh,
          dataStart,
          entry.compressedSize,
          entry.compressionMethod,
        );
        const linkTarget = targetBuf.toString('utf8');
        const resolvedLink = path.resolve(path.dirname(targetPath), linkTarget);
        if (
          resolvedLink !== resolvedDest &&
          !resolvedLink.startsWith(`${resolvedDest}${path.sep}`)
        ) {
          throw new Error(`ZIP symlink escapes extraction root: ${entry.rawName} -> ${linkTarget}`);
        }
        await fsp.mkdir(path.dirname(targetPath), { recursive: true });
        await fsp.rm(targetPath, { force: true }).catch(() => {});
        await fsp.symlink(linkTarget, targetPath);
        extractedFiles += 1;
        continue;
      }

      await extractEntryStreamToFile(
        zipPath,
        dataStart,
        entry.compressedSize,
        entry.compressionMethod,
        targetPath,
        entry.crc32,
      );

      if (process.platform !== 'win32' && entry.unixPerm > 0) {
        await fsp.chmod(targetPath, entry.unixPerm).catch(() => {});
      }
      extractedFiles += 1;
    }
  } finally {
    await fh.close();
  }

  return { destDir: resolvedDest, extractedFiles, flattenedRoot };
}

module.exports = { extractZipArchive, readZipMetadata };
