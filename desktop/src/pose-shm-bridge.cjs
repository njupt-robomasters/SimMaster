'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  memoryBarrierAcquire,
  loadKoffiSafe,
  getWin32ShmBindings,
  getPosixShmBindings,
  resolvePosixTempDir,
} = require('./shm-ffi.cjs');

// SMP1, little endian. See backend/engine/physics/pose.hpp.
const HEADER = 64, SLOT = 384, SIZE = HEADER + 2 * SLOT;
const MAGIC = 0x31504d53, MAX_JOINTS = 32;

function mapReadOnly(name) {
  const koffi = loadKoffiSafe();
  if (!koffi) throw new Error('koffi native FFI module is unavailable');
  let ptr, copy, unmap;
  if (process.platform === 'win32') {
    const win32 = getWin32ShmBindings();
    if (!win32) throw new Error('Win32 shared memory bindings unavailable');
    unmap = win32.UnmapViewOfFile;
    copy = win32.RtlMoveMemory;
    const handle = win32.OpenFileMappingW(4, 0, name); // FILE_MAP_READ
    if (!handle) throw new Error('Cannot open pose mapping');
    try { ptr = win32.MapViewOfFile(handle, 4, 0, 0, SIZE); } finally { win32.CloseHandle(handle); }
  } else {
    const posix = getPosixShmBindings(process.platform);
    if (!posix) throw new Error('POSIX shared memory bindings unavailable');
    unmap = p => posix.munmap(p, SIZE);
    copy = posix.memcpy;
    const fd = fs.openSync(path.join(resolvePosixTempDir(process.env), name),
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size !== SIZE || stat.uid !== process.getuid()) {
        throw new Error('Invalid pose file');
      }
      ptr = posix.mmap(null, SIZE, 1, 1, fd, 0); // PROT_READ | MAP_SHARED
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
  constructor(map = mapReadOnly, { memoryBarrier = memoryBarrierAcquire } = {}) {
    this.map = map;
    this._memoryBarrier = typeof memoryBarrier === 'function' ? memoryBarrier : memoryBarrierAcquire;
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
      this._memoryBarrier();
      if (!validHeader(before, this.count) || !(before[8] | before[9])) return null;
      if (before[7] !== before[8]) continue;
      mapping.read(this.slot, HEADER + (before[8] & 1) * SLOT);
      this._memoryBarrier();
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

module.exports = { McuPoseReader, resolvePosixTempDir };
