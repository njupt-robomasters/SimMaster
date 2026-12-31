'use strict';

const fs = require('node:fs');
const {
  SHM_MAGIC,
  SHM_VERSION,
  SHM_FORMAT_BGRA8,
  SHM_FORMAT_RGBA8,
  SHM_HEADER_BYTES,
  MAX_SLOT_BYTES,
  HEADER_OFFSETS,
  computeSlotBytes,
  parseSharedFrameHeader,
  writeSharedFrameHeader,
  validateSharedFrameHeader,
  convertBgraToRgba,
  readLatestFrameFromMemory,
  packRows,
  slotStillValid,
  selectFrameSeq,
} = require('./shm-frame.cjs');

const FILE_MAP_READ = 0x0004;
const POSIX_O_RDONLY = 0;
const POSIX_PROT_READ = 1;
const POSIX_MAP_SHARED = 1;
const MAP_FAILED_UINT64 = 0xffffffffffffffffn;

function normalizePosixShmName(name) {
  if (typeof name !== 'string') throw new TypeError('Shared memory name must be a string.');
  const leaf = name.replace(/^\/+/, '');
  if (!leaf || leaf === '.' || leaf === '..' || leaf.includes('/')) {
    throw new Error(`Invalid POSIX shared memory name: "${name}"`);
  }
  return `/${leaf}`;
}

function loadKoffiSafe() {
  try {
    return require('koffi');
  } catch {
    return null;
  }
}

/**
 * Cross-platform native shared memory framebuffer reader for render.
 * Uses `koffi` FFI to map Windows named file mappings (`OpenFileMappingW` / `MapViewOfFile`)
 * and Linux/macOS POSIX shared memory (`shm_open` / `mmap`) with zero native compilation.
 */
class NativeSharedFramebufferReader {
  constructor(deps = {}) {
    this._koffi = deps.koffi || null;
    this._win32 = deps.win32 || null;
    this._posix = deps.posix || null;
    this._fstatSync = typeof deps.fstatSync === 'function' ? deps.fstatSync : fs.fstatSync;

    this._handle = null;
    this._ptr = null;
    this._baseAddr = 0n;
    this._hdrBytes = new Uint8Array(SHM_HEADER_BYTES);
    this._hdrDv = new DataView(this._hdrBytes.buffer);
    this._slotBufs = null;
    this._slotBufIdx = 0;
    this._totalBytes = 0;

    this.name = '';
    this.width = 0;
    this.height = 0;
    this.stride = 0;
    this.slotBytes = 0;
    this.lastFrameSeq = 0n;
    this.lastError = null;
    this.isOpen = false;
    this.platform = deps.platform || process.platform;
    this._convertToRgba = true;
    this._unpackSource = null;
    this._stats = {
      framesRead: 0,
      tearRetries: 0,
      lastTimestampNs: 0n,
    };
  }

  _ensureBindings() {
    if (!this._koffi) {
      this._koffi = loadKoffiSafe();
      if (!this._koffi) {
        this.lastError = 'koffi native FFI module is unavailable.';
        return false;
      }
    }

    if (this.platform === 'win32') {
      if (!this._win32) {
        const kernel32 = this._koffi.load('kernel32.dll');
        this._win32 = {
          OpenFileMappingW: kernel32.func(
            'void* __stdcall OpenFileMappingW(uint32_t dwDesiredAccess, int bInheritHandle, str16 lpName)',
          ),
          MapViewOfFile: kernel32.func(
            'void* __stdcall MapViewOfFile(void* hFileMappingObject, uint32_t dwDesiredAccess, uint32_t dwFileOffsetHigh, uint32_t dwFileOffsetLow, size_t dwNumberOfBytesToMap)',
          ),
          UnmapViewOfFile: kernel32.func('int __stdcall UnmapViewOfFile(void* lpBaseAddress)'),
          CloseHandle: kernel32.func('int __stdcall CloseHandle(void* hObject)'),
          RtlMoveMemory: kernel32.func(
            'void* __stdcall RtlMoveMemory(void* dst, uintptr_t src, size_t len)',
          ),
        };
      }
      return true;
    }

    if (this.platform === 'linux' || this.platform === 'darwin') {
      if (!this._posix) {
        const libc = this._koffi.load(this.platform === 'darwin' ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6');
        let rt;
        try {
          rt = this.platform === 'darwin' ? libc : this._koffi.load('librt.so.1');
        } catch {
          rt = libc;
        }
        this._posix = {
          shm_open: rt.func('int shm_open(const char* name, int oflag, uint32_t mode)'),
          mmap: libc.func(
            'void* mmap(void* addr, size_t length, int prot, int flags, int fd, int64_t offset)',
          ),
          munmap: libc.func('int munmap(void* addr, size_t length)'),
          close: libc.func('int close(int fd)'),
          memcpy: libc.func('void* memcpy(void* dst, uintptr_t src, size_t len)'),
        };
      }
      return true;
    }

    this.lastError = `Native shared memory interface is reserved on platform: ${this.platform}`;
    return false;
  }

  _copyFromMapped(dstUint8, byteOffset, byteLength) {
    const srcAddr = this._baseAddr + BigInt(byteOffset);
    if (this.platform === 'win32' && this._win32) {
      this._win32.RtlMoveMemory(dstUint8, srcAddr, byteLength);
    } else if (this._posix) {
      this._posix.memcpy(dstUint8, srcAddr, byteLength);
    }
  }

  open(name, expectedWidth, expectedHeight, expectedSlotBytes, options = {}) {
    this.close();
    this.lastError = null;
    this._convertToRgba = options.convertToRgba !== false;

    if (
      !name ||
      !Number.isSafeInteger(expectedWidth) ||
      !Number.isSafeInteger(expectedHeight) ||
      !Number.isSafeInteger(expectedSlotBytes) ||
      expectedWidth <= 0 ||
      expectedHeight <= 0 ||
      expectedSlotBytes <= 0 ||
      expectedSlotBytes > MAX_SLOT_BYTES
    ) {
      this.lastError = 'Invalid shared framebuffer parameters.';
      return false;
    }
    const totalBytes = SHM_HEADER_BYTES + expectedSlotBytes * 2;
    if (!Number.isSafeInteger(totalBytes) || totalBytes <= SHM_HEADER_BYTES) {
      this.lastError = 'Invalid shared framebuffer size.';
      return false;
    }
    if (!this._ensureBindings()) {
      return false;
    }

    try {
      let ptr = null;
      if (this.platform === 'win32') {
        const handle = this._win32.OpenFileMappingW(FILE_MAP_READ, 0, name);
        if (!handle) {
          this.lastError = `OpenFileMappingW failed for "${name}".`;
          return false;
        }
        ptr = this._win32.MapViewOfFile(handle, FILE_MAP_READ, 0, 0, totalBytes);
        if (!ptr) {
          this._win32.CloseHandle(handle);
          this.lastError = `MapViewOfFile failed for "${name}".`;
          return false;
        }
        this._handle = handle;
      } else if (this.platform === 'linux' || this.platform === 'darwin') {
        const posixName = normalizePosixShmName(name);
        const fd = this._posix.shm_open(posixName, POSIX_O_RDONLY, 0);
        if (fd < 0) {
          this.lastError = `shm_open failed for "${posixName}" (fd=${fd}).`;
          return false;
        }
        try {
          const st = this._fstatSync(fd);
          if (!st || typeof st.size !== 'number' || st.size < totalBytes) {
            throw new Error(
              `POSIX shared memory "${posixName}" is smaller than expected (${st ? st.size : 'unknown'} < ${totalBytes} bytes).`,
            );
          }
          ptr = this._posix.mmap(null, totalBytes, POSIX_PROT_READ, POSIX_MAP_SHARED, fd, 0);
        } finally {
          this._posix.close(fd);
        }
        const addr = ptr ? BigInt(this._koffi.address(ptr)) : 0n;
        if (!ptr || addr === 0n || addr === MAP_FAILED_UINT64) {
          this.lastError = `mmap failed for "${posixName}".`;
          return false;
        }
      } else {
        return false;
      }

      this._totalBytes = totalBytes;
      this._ptr = ptr;
      this._baseAddr = BigInt(this._koffi.address(ptr));

      // V8-sandbox-safe copy of the 64-byte header (avoids napi_create_external_arraybuffer in Electron 35+)
      this._copyFromMapped(this._hdrBytes, 0, SHM_HEADER_BYTES);
      const hdr = parseSharedFrameHeader(this._hdrDv);
      const valid = validateSharedFrameHeader(hdr, expectedWidth, expectedHeight, expectedSlotBytes);
      if (!valid.ok) {
        this.lastError = valid.reason;
        this.close();
        return false;
      }

      if (options.requireCameraStamp && !(hdr.flags & 2)) {
        this.lastError = 'SMFB has no camera stamp.';
        this.close();
        return false;
      }
      this.name = name;
      this.width = hdr.width;
      this.height = hdr.height;
      this.stride = hdr.stride;
      this.slotBytes = hdr.slotBytes;
      this.lastFrameSeq = 0n;
      // Keep the last complete frame alive for replay even while retrying a torn copy.
      const tightBytes = hdr.width * hdr.height * 4;
      this._slotBufs = [new Uint8Array(tightBytes), new Uint8Array(tightBytes)];
      this._slotBufIdx = 0;
      this._unpackSource = this._convertToRgba || hdr.stride !== hdr.width * 4
        ? new Uint8Array(hdr.stride * hdr.height) : null;
      this.isOpen = true;
      return true;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.close();
      return false;
    }
  }

  tryReadLatestFrame(preferNext = false) {
    if (!this.isOpen || !this._ptr || !this._slotBufs) return null;

    const neededBytes = this.stride * this.height;
    const rowBytes = this.width * 4;
    const pixels = this._slotBufs[this._slotBufIdx];

    for (let attempt = 0; attempt < 3; attempt++) {
      // Check sequence before reading pixels
      this._copyFromMapped(this._hdrBytes, 0, SHM_HEADER_BYTES);
      const seqBefore = this._hdrDv.getBigUint64(HEADER_OFFSETS.frameSeq, true);
      if (seqBefore === 0n || seqBefore === this.lastFrameSeq) {
        return null;
      }

      const activeSlot = this._hdrDv.getUint32(HEADER_OFFSETS.activeSlot, true) & 1;
      if (Number(seqBefore & 1n) !== activeSlot) continue;
      const copiedSeq = selectFrameSeq(this._hdrDv, seqBefore, this.lastFrameSeq, preferNext && attempt === 0);
      const slot = copiedSeq === seqBefore ? activeSlot : 1 - activeSlot;
      const slotOffset = SHM_HEADER_BYTES + slot * this.slotBytes;
      if (slotOffset + neededBytes > this._totalBytes) {
        return null;
      }
      const tsOffset = slot === 0 ? HEADER_OFFSETS.timestamp0 : HEADER_OFFSETS.timestamp1;
      const timestampNs = this._hdrDv.getBigUint64(tsOffset, true);

      // Copy pixels out of shared memory into pre-allocated V8-managed ping-pong buffer
      this._copyFromMapped(this._unpackSource ?? pixels, slotOffset, neededBytes);

      // Validate the copied slot and leave a concurrent publication for the next poll.
      this._copyFromMapped(this._hdrBytes, 0, SHM_HEADER_BYTES);
      const seqAfter = this._hdrDv.getBigUint64(HEADER_OFFSETS.frameSeq, true);
      if (slotStillValid(copiedSeq, seqAfter, this._hdrDv)) {
        if (this._unpackSource) {
          packRows(this._unpackSource, 0, pixels, this.width, this.height, this.stride, this._convertToRgba);
        }
        this._slotBufIdx ^= 1;

        this.lastFrameSeq = copiedSeq;
        this._stats.framesRead += 1;
        this._stats.tearRetries += attempt;
        this._stats.lastTimestampNs = timestampNs;

        return {
          seq: copiedSeq.toString(),
          width: this.width,
          height: this.height,
          stride: rowBytes,
          format: this._convertToRgba ? 'rgba8' : 'bgra8',
          timestampNs: timestampNs.toString(),
          pixels,
        };
      }
    }

    return null;
  }

  getStatus() {
    return {
      isOpen: this.isOpen,
      platform: this.platform,
      name: this.name,
      width: this.width,
      height: this.height,
      stride: this.stride,
      slotBytes: this.slotBytes,
      lastFrameSeq: this.lastFrameSeq.toString(),
      framesRead: this._stats.framesRead,
      tearRetries: this._stats.tearRetries,
      lastError: this.lastError,
    };
  }

  close() {
    this._slotBufs = null;
    this._slotBufIdx = 0;
    this._unpackSource = null;
    this._baseAddr = 0n;

    if (this._ptr) {
      try {
        if (this.platform === 'win32' && this._win32) {
          this._win32.UnmapViewOfFile(this._ptr);
        } else if (this._posix) {
          this._posix.munmap(this._ptr, this._totalBytes);
        }
      } catch {
        // Ignore unmap cleanup errors on shutdown
      }
      this._ptr = null;
    }

    if (this._handle) {
      try {
        if (this.platform === 'win32' && this._win32) {
          this._win32.CloseHandle(this._handle);
        }
      } catch {
        // Ignore close cleanup errors
      }
      this._handle = null;
    }

    this._totalBytes = 0;
    this.name = '';
    this.width = 0;
    this.height = 0;
    this.stride = 0;
    this.slotBytes = 0;
    this.lastFrameSeq = 0n;
    this.isOpen = false;
  }
}

module.exports = {
  SHM_MAGIC,
  SHM_VERSION,
  SHM_FORMAT_BGRA8,
  SHM_FORMAT_RGBA8,
  SHM_HEADER_BYTES,
  MAX_SLOT_BYTES,
  HEADER_OFFSETS,
  computeSlotBytes,
  normalizePosixShmName,
  parseSharedFrameHeader,
  writeSharedFrameHeader,
  validateSharedFrameHeader,
  convertBgraToRgba,
  readLatestFrameFromMemory,
  NativeSharedFramebufferReader,
};
