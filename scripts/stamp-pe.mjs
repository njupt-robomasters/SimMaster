/** Stamp the packaged Electron executable with SimMaster's icon and Windows version resources. */
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const language = 0x0409;
const wide = s => Buffer.from(s + '\0', 'utf16le');
function words(values, size = 2) {
  const out = Buffer.alloc(values.length * size);
  values.forEach((v, i) => out.writeUIntLE(v, i * size, size));
  return out;
}

function node(key, text, value, children = []) {
  let data = Buffer.concat([words([0, value.length / (text ? 2 : 1), Number(text)]), wide(key)]);
  for (const item of [value, ...children]) {
    if (item.length) data = Buffer.concat([data, Buffer.alloc((4 - data.length % 4) % 4), item]);
  }
  data.writeUInt16LE(data.length);
  return data;
}

export function versionInfo(version) {
  const parts = (version.match(/\d+/g) ?? []).slice(0, 4).map(Number);
  while (parts.length < 4) parts.push(0);
  if (parts.some((v) => !Number.isSafeInteger(v) || v < 0 || v > 65535)) {
    throw Error('Version component exceeds 16-bit PE VERSIONINFO limit: ' + version);
  }
  const pair = i => parts[i] * 65536 + parts[i + 1];
  const fixed = words([0xfeef04bd, 0x10000, pair(0), pair(2), pair(0), pair(2), 63, 0, 0x40004, 1, 0, 0, 0], 4);
  const fields = {
    CompanyName: 'SimMaster Contributors', FileDescription: 'SimMaster', FileVersion: parts.join('.'),
    InternalName: 'SimMaster', LegalCopyright: 'Copyright (c) SimMaster Contributors',
    OriginalFilename: 'SimMaster.exe', ProductName: 'SimMaster', ProductVersion: version,
  };
  const strings = Object.entries(fields).map(([key, value]) => node(key, true, wide(value)));
  const empty = Buffer.alloc(0);
  return node('VS_VERSION_INFO', false, fixed, [
    node('StringFileInfo', true, empty, [node('040904B0', true, empty, strings)]),
    node('VarFileInfo', true, empty, [node('Translation', false, words([language, 1200]))]),
  ]);
}

export function resources(ico, version) {
  if (ico.length < 6 || ico.readUInt32LE() !== 0x10000) throw Error('Invalid ICO header');
  const count = ico.readUInt16LE(4);
  if (!count || ico.length < 6 + count * 16) throw Error('Invalid ICO frame count');
  const group = [words([0, 1, count])], entries = [];
  for (let i = 0; i < count; i++) {
    const offset = 6 + i * 16;
    const size = ico.readUInt32LE(offset + 8);
    const start = ico.readUInt32LE(offset + 12);
    if (!size || start < 6 + count * 16 || start + size > ico.length) throw Error('Invalid ICO frame: ' + i);
    const header = Buffer.from(ico.subarray(offset, offset + 12));
    header[3] = 0;
    header.writeUInt16LE(header.readUInt16LE(4) || 1, 4);
    header.writeUInt16LE(header.readUInt16LE(6) || 32, 6);
    group.push(header, words([i + 1]));
    entries.push([3, i + 1, ico.subarray(start, start + size)]);
  }
  return [...entries, [14, 1, Buffer.concat(group)], [16, 1, versionInfo(version)]];
}

function win32(koffi) {
  const lib = koffi.load('kernel32.dll');
  const fn = (ret, name, args) => lib.func(ret + ' __stdcall ' + name + '(' + args + ')');
  koffi.proto('int __stdcall SmName(void *, uintptr_t, void *, intptr_t)');
  koffi.proto('int __stdcall SmLang(void *, uintptr_t, void *, uint16_t, intptr_t)');
  const lastError = fn('uint32_t', 'GetLastError', 'void');
  function check(result, name) {
    if (!result) throw Error(name + ' failed (' + lastError() + ')');
    return result;
  }
  const open = fn('void *', 'LoadLibraryExW', 'str16, void *, uint32_t');
  const close = fn('int', 'FreeLibrary', 'void *');
  const names = fn('int', 'EnumResourceNamesW', 'void *, uintptr_t, SmName *, intptr_t');
  const languages = fn('int', 'EnumResourceLanguagesW', 'void *, uintptr_t, void *, SmLang *, intptr_t');
  const begin = fn('void *', 'BeginUpdateResourceW', 'str16, int');
  const update = fn('int', 'UpdateResourceW', 'void *, uintptr_t, uintptr_t, uint16_t, void *, uint32_t');
  const end = fn('int', 'EndUpdateResourceW', 'void *, int');
  const find = fn('void *', 'FindResourceW', 'void *, uintptr_t, uintptr_t');
  const length = fn('uint32_t', 'SizeofResource', 'void *, void *');
  const load = fn('void *', 'LoadResource', 'void *, void *');
  const lock = fn('void *', 'LockResource', 'void *');

  function inspect(file, read) {
    const module = check(open(file, null, 2), 'LoadLibraryExW'); // LOAD_LIBRARY_AS_DATAFILE
    try { return read(module); } finally { close(module); }
  }

  return (file, entries) => {
    const remove = [];
    inspect(file, module => {
      for (const type of [3, 14, 16]) {
        const ok = names(module, type, (_m, _t, name) => {
          // Named resource pointers are valid only during the callback.
          const address = name ? koffi.address(name) : 0n;
          const id = address < 65536n ? address : wide(koffi.decode(name, 'char16_t', -1));
          return languages(module, type, name, (_handle, _type, _name, lang) => {
            remove.push([type, id, lang]);
            return 1;
          }, 0);
        }, 0);
        if (!ok && lastError() !== 1813) check(ok, 'EnumResourceNamesW');
      }
    });
    const handle = check(begin(file, 0), 'BeginUpdateResourceW');
    let discard = true;
    try {
      for (const [type, name, lang] of remove) {
        const id = Buffer.isBuffer(name) ? koffi.address(name) : name;
        check(update(handle, type, id, lang, null, 0), 'Remove resource');
      }
      for (const [type, name, bytes] of entries) {
        check(update(handle, type, name, language, bytes, bytes.length), 'Write resource');
      }
      discard = false;
    } finally {
      if (discard) {
        end(handle, 1);
      } else {
        check(end(handle, 0), 'EndUpdateResourceW');
      }
    }
    inspect(file, module => {
      for (const [type, name, expected] of entries) {
        const info = check(find(module, name, type), 'FindResourceW');
        const size = check(length(module, info), 'SizeofResource');
        const ptr = check(lock(check(load(module, info), 'LoadResource')), 'LockResource');
        if (size !== expected.length || !Buffer.from(koffi.decode(ptr, 'uint8_t', size)).equals(expected)) {
          throw Error('Resource verification failed: ' + type + '/' + name);
        }
      }
    });
  };
}

export function stamp(file, ico, version) {
  const entries = resources(readFileSync(ico), version);
  const require = createRequire(new URL('../desktop/package.json', import.meta.url));
  win32(require('koffi'))(file, entries);
  console.log('Verified packaged executable version and ' + (entries.length - 2) + ' icon frames');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) stamp(...process.argv.slice(2));
