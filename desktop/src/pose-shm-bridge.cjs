'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// SMP1, little endian. See SimMaster.Core/McuPoseShm.cs.
const HEADER = 64, SLOT = 384, SIZE = HEADER + 2 * SLOT;
const MAGIC = 0x31504d53, MAX_JOINTS = 32;

function mapReadOnly(name) {
  const koffi = require('koffi');
  let ptr, copy, unmap;
  if (process.platform === 'win32') {
    const dll = koffi.load('kernel32.dll');
    const open = dll.func('void* __stdcall OpenFileMappingW(uint32_t, int, str16)');
    const map = dll.func('void* __stdcall MapViewOfFile(void*, uint32_t, uint32_t, uint32_t, size_t)');
    const close = dll.func('int __stdcall CloseHandle(void*)');
    unmap = dll.func('int __stdcall UnmapViewOfFile(void*)');
    copy = dll.func('void __stdcall RtlMoveMemory(void*, uintptr_t, size_t)');
    const handle = open(4, 0, name); // FILE_MAP_READ
    if (!handle) throw new Error('Cannot open pose mapping');
    try { ptr = map(handle, 4, 0, 0, SIZE); } finally { close(handle); }
  } else {
    const libc = koffi.load(process.platform === 'darwin' ? 'libSystem.B.dylib' : 'libc.so.6');
    const map = libc.func('void* mmap(void*, size_t, int, int, int, int64_t)');
    const munmap = libc.func('int munmap(void*, size_t)');
    unmap = p => munmap(p, SIZE);
    copy = libc.func('void* memcpy(void*, uintptr_t, size_t)');
    const fd = fs.openSync(path.join(os.tmpdir(), name),
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size !== SIZE || stat.uid !== process.getuid()) {
        throw new Error('Invalid pose file');
      }
      ptr = map(null, SIZE, 1, 1, fd, 0); // PROT_READ | MAP_SHARED
    } finally { fs.closeSync(fd); }
  }
  if (!ptr || koffi.address(ptr) === 0xffffffffffffffffn) throw new Error('Cannot map pose');
  const base = koffi.address(ptr);
  // Electron's V8 sandbox cannot expose the mapped address as an external ArrayBuffer.
  return {
    read(dst, offset) { copy(dst, base + BigInt(offset), dst.byteLength); },
    close() { unmap(ptr); },
  };
}

function validHeader(h, count) {
  return h[0] === MAGIC && h[1] === 1 && h[2] === SLOT && h[3] === count;
}

class McuPoseReader {
  constructor(map = mapReadOnly) {
    this.map = map;
    this.before = new Uint32Array(10);
    this.after = new Uint32Array(10);
    this.slot = new Uint8Array(SLOT);
    this.data = new DataView(this.slot.buffer);
    this.mapping = null;
  }

  open(desc) {
    this.close();
    if (desc?.version !== 1 || typeof desc.name !== 'string' ||
        !/^simmaster-pose-[0-9a-f]{32}$/.test(desc.name) ||
        !Array.isArray(desc.joints) || desc.joints.length > MAX_JOINTS) return false;
    try {
      this.mapping = this.map(desc.name);
      this.mapping.read(this.before, 0);
      this.count = desc.joints.length;
      if (!validHeader(this.before, this.count)) throw new Error('Invalid pose header');
      this.values = new Float64Array(19 + this.count);
      return true;
    } catch (error) {
      this.close();
      console.warn('MCU pose mapping unavailable:', error.message);
      return false;
    }
  }

  poll() {
    if (!this.mapping) return null;
    const { mapping, before, after, data, values } = this;
    // An overlapping 1 kHz publish may invalidate one attempt. Never wait for the writer.
    for (let attempt = 0; attempt < 3; attempt++) {
      mapping.read(before, 0);
      if (!validHeader(before, this.count) || !(before[8] | before[9])) return null;
      if (before[7] !== before[8]) continue;
      mapping.read(this.slot, HEADER + (before[8] & 1) * SLOT);
      mapping.read(after, 0);
      if (after[7] !== before[8] || after[8] !== before[8] || after[9] !== before[9]) continue;
      values[0] = data.getFloat64(0, true);
      values[1] = data.getUint32(8, true) + data.getUint32(12, true) * 4294967296;
      values[2] = data.getInt32(16, true);
      values[3] = data.getUint32(20, true);
      for (let i = 0; i < 15; i++) values[4 + i] = data.getFloat32(24 + i * 4, true);
      for (let i = 0; i < this.count; i++) values[19 + i] = data.getFloat64(88 + i * 8, true);
      return values;
    }
    return null;
  }

  close() {
    this.mapping?.close();
    this.mapping = null;
  }
}

module.exports = { McuPoseReader };
