/** Release ZIP writer. Stream the staged tree once, then backfill each local header. */
import { createReadStream } from 'node:fs';
import { lstat, open, readdir, readlink, realpath } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { crc32, createDeflateRaw } from 'node:zlib';

const programs = new Set(['SimMaster', 'SimMaster.Engine', 'SimMaster Engine', 'openocd', 'render',
  'qemu', 'chrome_crashpad_handler', 'chrome-sandbox', 'dxc', 'glslangValidator']);
const binaries = new Set(['7f454c46', 'feedface', 'feedfacf', 'cefaedfe', 'cffaedfe', 'cafebabe']);
export const ZIP_STORED = 0, ZIP_DEFLATED = 8;

export function packageMethod(name, symlink) {
  return symlink || ('/' + name).includes('/assets/audio/') ? ZIP_STORED : ZIP_DEFLATED;
}

function unixMode(name, mode, prefix) {
  const file = path.posix.basename(name);
  if (/(?:^|\/)firmware\/(?:original\/|.*\.elf$)/i.test(name)) return 0o100444;
  if (programs.has(file) || file.endsWith('.sh') || ('/' + name).includes('/Contents/MacOS/') ||
      (process.platform !== 'win32' && (mode & 0o111)) || (!file.includes('.') && prefix &&
        (prefix.toString('ascii', 0, 2) === '#!' || binaries.has(prefix.toString('hex', 0, 4))))) return 0o100755;
  return 0o100644;
}

async function* tree(root, prefix = '') {
  const directory = path.join(root, prefix);
  for (const part of (await readdir(directory)).sort()) {
    if (!prefix && part === 'user_data') continue;
    const name = prefix + part;
    const file = path.join(directory, part);
    const st = await lstat(file);
    if (st.isDirectory()) yield* tree(root, name + '/');
    else if (st.isFile() || st.isSymbolicLink()) yield { name, file, st };
    else throw Error('Unsupported release entry: ' + name);
  }
}

async function symlinkData(root, file) {
  const link = await readlink(file);
  const rel = path.relative(root, await realpath(file));
  if (path.isAbsolute(link) || path.isAbsolute(rel) || rel.split(path.sep)[0] === '..') {
    throw Error('Unsafe archive symlink: ' + file);
  }
  return Buffer.from(link);
}

// Single-disk ZIP32. Reject sentinel offsets instead of silently producing an invalid archive.
function zipSize(n) {
  if (n >= 0xffffffff) throw Error('Package exceeds ZIP32 size limit');
  return n;
}

async function writeAt(out, position, data) {
  let offset = 0;
  while (offset < data.length) {
    const { bytesWritten } = await out.write(data, offset, data.length - offset, position + offset);
    if (!bytesWritten) throw Error('Incomplete write to release archive');
    offset += bytesWritten;
  }
}

async function writeEntry(out, root, start, { file, st, name }, posix) {
  const label = Buffer.from(name);
  const symlink = st.isSymbolicLink();
  if (symlink && !posix) throw Error('Unexpected link in a non-POSIX release: ' + name);
  const method = packageMethod(name, symlink);
  const source = symlink ? [await symlinkData(root, file)] : createReadStream(file, { highWaterMark: 262144 });
  let crc = 0, size = 0, packed = 0, prefix;
  const dataStart = start + 30 + label.length;
  async function* measure(chunks) {
    for await (const chunk of chunks) {
      prefix ??= chunk.subarray(0, 4);
      crc = crc32(chunk, crc);
      size += chunk.length;
      yield chunk;
    }
  }
  const codec = method === ZIP_DEFLATED ? [createDeflateRaw({ level: 6, chunkSize: 131072 })] : [];
  await pipeline(source, measure, ...codec, async chunks => {
    for await (const chunk of chunks) {
      await writeAt(out, dataStart + packed, chunk);
      packed += chunk.length;
    }
  });
  if (!symlink && size !== st.size) throw Error('File changed during packaging: ' + name);

  const date = st.mtime;
  const year = Math.min(2107, Math.max(1980, date.getUTCFullYear()));
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0x800, 6); // UTF-8
  local.writeUInt16LE(method, 8);
  local.writeUInt16LE((date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | (date.getUTCSeconds() >> 1), 10);
  local.writeUInt16LE(((year - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate(), 12);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(zipSize(packed), 18);
  local.writeUInt32LE(zipSize(size), 22);
  local.writeUInt16LE(label.length, 26);
  await writeAt(out, start, Buffer.concat([local, label]));

  const record = Buffer.alloc(46);
  const mode = symlink ? 0o120777 : unixMode(name, st.mode, prefix);
  const writeUnixMode = posix || mode === 0o100444;
  record.writeUInt32LE(0x02014b50);
  // Declare Unix host OS (0x0314) whenever Unix permissions populate the high 16 bits
  // of external_attr, avoiding mixed MS-DOS/Unix headers on read-only factory ELFs.
  record.writeUInt16LE(writeUnixMode ? 0x0314 : 20, 4);
  local.copy(record, 6, 4);
  if (writeUnixMode) record.writeUInt16LE(mode, 40);
  if (mode === 0o100444) record.writeUInt16LE(1, 38); // DOS read-only for Windows extractors
  record.writeUInt32LE(zipSize(start), 42);
  return { end: dataStart + packed, record: Buffer.concat([record, label]) };
}

export async function writePackageZip(directory, destination, posix) {
  const root = await realpath(directory);
  const out = await open(destination, 'wx');
  try {
    let offset = 0;
    const records = [];
    for await (const item of tree(root)) {
      const { record, end } = await writeEntry(out, root, offset, item, posix);
      records.push(record);
      offset = end;
    }
    if (!records.length || records.length >= 65535) throw Error('Invalid ZIP32 entry count: ' + records.length);
    const catalog = Buffer.concat(records);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50);
    end.writeUInt16LE(records.length, 8);
    end.writeUInt16LE(records.length, 10);
    end.writeUInt32LE(zipSize(catalog.length), 12);
    end.writeUInt32LE(zipSize(offset), 16);
    await writeAt(out, offset, catalog);
    await writeAt(out, offset + catalog.length, end);
  } finally {
    await out.close();
  }
}
