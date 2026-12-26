'use strict';

const fs = require('node:fs');

/**
 * Cross-platform native shared memory framebuffer reader for render.
 * Uses `koffi` FFI to map Windows named file mappings (`OpenFileMappingW` / `MapViewOfFile`)
 * and Linux POSIX shared memory (`shm_open` / `mmap`) with zero native compilation.
 *
 * Matches the byte-exact 64-byte v2 `SharedFrameHeader` in `backend/render/platform/platform.hpp`:
 *   0..3:   uint32 magic      = 0x534D4642 ('SMFB')
 *   4..7:   uint32 version    = 2
 *   8..11:  uint32 width
 *   12..15: uint32 height
 *   16..19: uint32 stride     (width * 4)
 *   20..23: uint32 format     (1 = BGRA8_UNORM)
 *   24..27: uint32 slotBytes  (stride * height aligned to 64 bytes)
 *   28..31: uint32 reserved0
 *   32..39: uint64 frameSeq   (atomic monotonic sequence)
 *   40..43: uint32 activeSlot (0 or 1; matches frameSeq & 1)
 *   44..47: uint32 flags
 *   48..55: uint64 timestamp0 (simulation ns for slot 0)
 *   56..63: uint64 timestamp1 (simulation ns for slot 1)
 */

const SHM_MAGIC = 0x534d4642;
const SHM_VERSION = 2;
const SHM_FORMAT_BGRA8 = 1;
const SHM_FORMAT_RGBA8 = 2;
const SHM_HEADER_BYTES = 64;
const MAX_SLOT_BYTES = 0x7fffffc0;

const HEADER_OFFSETS = Object.freeze({
  magic: 0,
  version: 4,
  width: 8,
  height: 12,
  stride: 16,
  format: 20,
  slotBytes: 24,
  reserved0: 28,
  frameSeq: 32,
  activeSlot: 40,
  flags: 44,
  timestamp0: 48,
  timestamp1: 56,
});

const FILE_MAP_READ = 0x0004;
const POSIX_O_RDONLY = 0;
const POSIX_PROT_READ = 1;
const POSIX_MAP_SHARED = 1;
const MAP_FAILED_UINT64 = 0xffffffffffffffffn;

function computeSlotBytes(width, height) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new RangeError('Invalid framebuffer dimensions.');
  }
  const raw = width * 4 * height;
  if (raw > 0x7fffffc0) {
    throw new RangeError('Framebuffer slot exceeds 2 GiB limit.');
  }
  return (raw + 63) & ~63;
}

function normalizePosixShmName(name) {
  if (typeof name !== 'string') throw new TypeError('Shared memory name must be a string.');
  const leaf = name.replace(/^\/+/, '');
  if (!leaf || leaf === '.' || leaf === '..' || leaf.includes('/')) {
    throw new Error(`Invalid POSIX shared memory name: "${name}"`);
  }
  return `/${leaf}`;
}

function parseSharedFrameHeader(input) {
  let dv;
  if (input instanceof DataView) {
    dv = input;
  } else if (ArrayBuffer.isView(input)) {
    dv = new DataView(input.buffer, input.byteOffset, input.byteLength);
  } else if (input instanceof ArrayBuffer) {
    dv = new DataView(input);
  } else {
    throw new TypeError('Header source must be an ArrayBuffer, TypedArray, or DataView.');
  }
  if (dv.byteLength < SHM_HEADER_BYTES) {
    throw new RangeError(`Header buffer too small: ${dv.byteLength} < ${SHM_HEADER_BYTES}`);
  }
  return {
    magic: dv.getUint32(HEADER_OFFSETS.magic, true),
    version: dv.getUint32(HEADER_OFFSETS.version, true),
    width: dv.getUint32(HEADER_OFFSETS.width, true),
    height: dv.getUint32(HEADER_OFFSETS.height, true),
    stride: dv.getUint32(HEADER_OFFSETS.stride, true),
    format: dv.getUint32(HEADER_OFFSETS.format, true),
    slotBytes: dv.getUint32(HEADER_OFFSETS.slotBytes, true),
    reserved0: dv.getUint32(HEADER_OFFSETS.reserved0, true),
    frameSeq: dv.getBigUint64(HEADER_OFFSETS.frameSeq, true),
    activeSlot: dv.getUint32(HEADER_OFFSETS.activeSlot, true),
    flags: dv.getUint32(HEADER_OFFSETS.flags, true),
    timestamp0: dv.getBigUint64(HEADER_OFFSETS.timestamp0, true),
    timestamp1: dv.getBigUint64(HEADER_OFFSETS.timestamp1, true),
  };
}

function writeSharedFrameHeader(target, header) {
  const dv =
    target instanceof DataView
      ? target
      : ArrayBuffer.isView(target)
        ? new DataView(target.buffer, target.byteOffset, target.byteLength)
        : new DataView(target);
  if (dv.byteLength < SHM_HEADER_BYTES) {
    throw new RangeError(`Header buffer too small: ${dv.byteLength} < ${SHM_HEADER_BYTES}`);
  }
  dv.setUint32(HEADER_OFFSETS.magic, header.magic >>> 0, true);
  dv.setUint32(HEADER_OFFSETS.version, header.version >>> 0, true);
  dv.setUint32(HEADER_OFFSETS.width, header.width >>> 0, true);
  dv.setUint32(HEADER_OFFSETS.height, header.height >>> 0, true);
  dv.setUint32(HEADER_OFFSETS.stride, header.stride >>> 0, true);
  dv.setUint32(HEADER_OFFSETS.format, header.format >>> 0, true);
  dv.setUint32(HEADER_OFFSETS.slotBytes, header.slotBytes >>> 0, true);
  dv.setUint32(HEADER_OFFSETS.reserved0, (header.reserved0 || 0) >>> 0, true);
  dv.setBigUint64(HEADER_OFFSETS.frameSeq, BigInt(header.frameSeq || 0), true);
  dv.setUint32(HEADER_OFFSETS.activeSlot, (header.activeSlot || 0) >>> 0, true);
  dv.setUint32(HEADER_OFFSETS.flags, (header.flags || 0) >>> 0, true);
  dv.setBigUint64(HEADER_OFFSETS.timestamp0, BigInt(header.timestamp0 || 0), true);
  dv.setBigUint64(HEADER_OFFSETS.timestamp1, BigInt(header.timestamp1 || 0), true);
}

function validateSharedFrameHeader(hdr, expectedWidth, expectedHeight, expectedSlotBytes) {
  if (!hdr) return { ok: false, reason: 'Header missing.' };
  if (hdr.magic !== SHM_MAGIC) {
    return { ok: false, reason: `Invalid magic: 0x${hdr.magic.toString(16)}` };
  }
  if (hdr.version !== SHM_VERSION) {
    return { ok: false, reason: `Unsupported header version: ${hdr.version}` };
  }
  if (hdr.format !== SHM_FORMAT_BGRA8) {
    return { ok: false, reason: `Unsupported pixel format: ${hdr.format}` };
  }
  if (expectedWidth > 0 && hdr.width !== expectedWidth) {
    return { ok: false, reason: `Width mismatch: ${hdr.width} != ${expectedWidth}` };
  }
  if (expectedHeight > 0 && hdr.height !== expectedHeight) {
    return { ok: false, reason: `Height mismatch: ${hdr.height} != ${expectedHeight}` };
  }
  if (hdr.width === 0 || hdr.height === 0) {
    return { ok: false, reason: 'Zero framebuffer dimensions.' };
  }
  if (hdr.stride < hdr.width * 4) {
    return { ok: false, reason: `Invalid stride: ${hdr.stride} < ${hdr.width * 4}` };
  }
  if (expectedSlotBytes > 0 && hdr.slotBytes !== expectedSlotBytes) {
    return { ok: false, reason: `slotBytes mismatch: ${hdr.slotBytes} != ${expectedSlotBytes}` };
  }
  if (hdr.stride * hdr.height > hdr.slotBytes) {
    return { ok: false, reason: 'Surface size exceeds slotBytes.' };
  }
  return { ok: true, reason: null };
}

function convertBgraToRgba(src, srcOffset, dst, dstOffset, pixelCount) {
  for (let i = 0; i < pixelCount; i++) {
    const s = srcOffset + i * 4;
    const d = dstOffset + i * 4;
    const b = src[s];
    const g = src[s + 1];
    const r = src[s + 2];
    const a = src[s + 3];
    dst[d] = r;
    dst[d + 1] = g;
    dst[d + 2] = b;
    dst[d + 3] = a;
  }
}

/**
 * Lock-free double-buffered frame reader using double-sequence verification.
 * Discards torn frames whenever `seqBefore !== seqAfter` or `(seqAfter & 1n) !== BigInt(slot)`.
 *
 * `options.readSeqOverride(attempt)` is an optional test hook simulating concurrent producer updates.
 */
function readLatestFrameFromMemory(memBytes, lastSeq, destBytes, options = {}) {
  if (!(memBytes instanceof Uint8Array)) {
    throw new TypeError('memBytes must be a Uint8Array.');
  }
  if (memBytes.byteLength < SHM_HEADER_BYTES) return null;

  const dv = new DataView(memBytes.buffer, memBytes.byteOffset, memBytes.byteLength);
  const hdr = parseSharedFrameHeader(dv);
  const width = options.width ?? hdr.width;
  const height = options.height ?? hdr.height;
  const stride = options.stride ?? hdr.stride;
  const slotBytes = options.slotBytes ?? hdr.slotBytes;
  const convertToRgba = options.convertToRgba !== false;
  const maxAttempts = options.maxAttempts ?? 3;
  const seqReader = options.readSeqOverride || null;
  const checkSlotParity = options.checkSlotParity !== false;

  const neededBytes = stride * height;
  if (neededBytes <= 0 || destBytes.byteLength < width * height * 4) {
    return null;
  }

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const seqBefore = seqReader
      ? BigInt(seqReader(attempt, 'before'))
      : dv.getBigUint64(HEADER_OFFSETS.frameSeq, true);
    if (seqBefore === 0n || seqBefore === BigInt(lastSeq)) {
      return null;
    }

    // Read active slot index and matching simulation timestamp
    const slot = dv.getUint32(HEADER_OFFSETS.activeSlot, true) & 1;
    const slotOffset = SHM_HEADER_BYTES + slot * slotBytes;
    if (slotOffset + neededBytes > memBytes.byteLength) {
      return null;
    }
    const tsOffset = slot === 0 ? HEADER_OFFSETS.timestamp0 : HEADER_OFFSETS.timestamp1;
    const timestampNs = dv.getBigUint64(tsOffset, true);

    if (convertToRgba) {
      if (stride === width * 4) {
        convertBgraToRgba(memBytes, slotOffset, destBytes, 0, width * height);
      } else {
        for (let y = 0; y < height; y++) {
          convertBgraToRgba(memBytes, slotOffset + y * stride, destBytes, y * width * 4, width);
        }
      }
    } else if (stride === width * 4) {
      destBytes.set(memBytes.subarray(slotOffset, slotOffset + neededBytes), 0);
    } else {
      const rowBytes = width * 4;
      for (let y = 0; y < height; y++) {
        destBytes.set(
          memBytes.subarray(slotOffset + y * stride, slotOffset + y * stride + rowBytes),
          y * rowBytes,
        );
      }
    }

    const seqAfter = seqReader
      ? BigInt(seqReader(attempt, 'after'))
      : dv.getBigUint64(HEADER_OFFSETS.frameSeq, true);

    const parityOk = !checkSlotParity || Number(seqAfter & 1n) === slot;
    if (seqAfter === seqBefore && parityOk) {
      return {
        seq: seqAfter,
        slot,
        width,
        height,
        stride: width * 4,
        format: convertToRgba ? 'rgba8' : 'bgra8',
        timestampNs,
        droppedTearRetries: attempt,
      };
    }
  }

  return null;
}

function loadKoffiSafe() {
  try {
    return require('koffi');
  } catch {
    return null;
  }
}

class NativeSharedFramebufferReader {
  constructor(deps = {}) {
    this._koffi = deps.koffi || null;
    this._win32 = deps.win32 || null;
    this._posix = deps.posix || null;
    this._fstatSync = typeof deps.fstatSync === 'function' ? deps.fstatSync : fs.fstatSync;

    this._handle = null;
    this._fd = -1;
    this._ptr = null;
    this._baseAddr = 0n;
    this._hdrBytes = new Uint8Array(SHM_HEADER_BYTES);
    this._hdrDv = new DataView(this._hdrBytes.buffer);
    this._slotBuf = null;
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
    this._frameBuf = null;
    this._timer = null;
    this._onFrame = null;
    this._canSend = null;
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

    if (this.platform === 'linux') {
      if (!this._posix) {
        const libc = this._koffi.load('libc.so.6');
        let rt;
        try {
          rt = this._koffi.load('librt.so.1');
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
    } else if (this.platform === 'linux' && this._posix) {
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
      } else if (this.platform === 'linux') {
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

      this.name = name;
      this.width = hdr.width;
      this.height = hdr.height;
      this.stride = hdr.stride;
      this.slotBytes = hdr.slotBytes;
      this.lastFrameSeq = 0n;
      const slotNeeded = hdr.stride * hdr.height;
      // Pre-allocate 2-slot ping-pong staging buffers to eliminate per-frame multi-MB .slice() copies & GC churn.
      this._slotBufs = [new Uint8Array(slotNeeded), new Uint8Array(slotNeeded)];
      this._slotBufIdx = 0;
      this._slotBuf = this._slotBufs[0];
      const tightBytes = hdr.width * hdr.height * 4;
      // Only allocate secondary conversion buffer when CPU swizzle or row-unpack is needed.
      this._frameBuf =
        this._convertToRgba || hdr.stride !== hdr.width * 4 ? new Uint8Array(tightBytes) : null;
      this.isOpen = true;
      return true;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.close();
      return false;
    }
  }

  tryReadLatestFrame() {
    if (!this.isOpen || !this._ptr || !this._slotBufs) return null;

    const neededBytes = this.stride * this.height;
    const rowBytes = this.width * 4;
    const stagingBuf = this._slotBufs[this._slotBufIdx];

    for (let attempt = 0; attempt < 3; attempt++) {
      // Check sequence before reading pixels
      this._copyFromMapped(this._hdrBytes, 0, SHM_HEADER_BYTES);
      const seqBefore = this._hdrDv.getBigUint64(HEADER_OFFSETS.frameSeq, true);
      if (seqBefore === 0n || seqBefore === this.lastFrameSeq) {
        return null;
      }

      const slot = this._hdrDv.getUint32(HEADER_OFFSETS.activeSlot, true) & 1;
      const slotOffset = SHM_HEADER_BYTES + slot * this.slotBytes;
      if (slotOffset + neededBytes > this._totalBytes) {
        return null;
      }
      const tsOffset = slot === 0 ? HEADER_OFFSETS.timestamp0 : HEADER_OFFSETS.timestamp1;
      const timestampNs = this._hdrDv.getBigUint64(tsOffset, true);

      // Copy pixels out of shared memory into pre-allocated V8-managed ping-pong buffer
      this._copyFromMapped(stagingBuf, slotOffset, neededBytes);

      // Re-read header to confirm sequence did not advance mid-copy (torn-frame guard)
      this._copyFromMapped(this._hdrBytes, 0, SHM_HEADER_BYTES);
      const seqAfter = this._hdrDv.getBigUint64(HEADER_OFFSETS.frameSeq, true);
      if (seqAfter === seqBefore && Number(seqAfter & 1n) === slot) {
        let pixels;
        if (!this._convertToRgba && this.stride === rowBytes) {
          // Zero-swizzle, zero-allocation path: hand off pre-allocated ping-pong buffer directly.
          pixels = stagingBuf;
          this._slotBufIdx ^= 1;
          this._slotBuf = this._slotBufs[this._slotBufIdx];
        } else {
          if (!this._frameBuf) {
            this._frameBuf = new Uint8Array(rowBytes * this.height);
          }
          if (this._convertToRgba) {
            if (this.stride === rowBytes) {
              convertBgraToRgba(stagingBuf, 0, this._frameBuf, 0, this.width * this.height);
            } else {
              for (let y = 0; y < this.height; y++) {
                convertBgraToRgba(
                  stagingBuf,
                  y * this.stride,
                  this._frameBuf,
                  y * rowBytes,
                  this.width,
                );
              }
            }
          } else {
            for (let y = 0; y < this.height; y++) {
              this._frameBuf.set(
                stagingBuf.subarray(y * this.stride, y * this.stride + rowBytes),
                y * rowBytes,
              );
            }
          }
          pixels = this._frameBuf.slice();
        }

        this.lastFrameSeq = seqAfter;
        this._stats.framesRead += 1;
        this._stats.tearRetries += attempt;
        this._stats.lastTimestampNs = timestampNs;

        return {
          seq: seqAfter.toString(),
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

  pumpNow() {
    if (!this.isOpen || typeof this._onFrame !== 'function') return false;
    if (this._canSend && !this._canSend()) return false;
    const frame = this.tryReadLatestFrame();
    if (!frame) return false;
    this._onFrame(frame);
    return true;
  }

  startFrameLoop(onFrame, targetFps = 60, options = {}) {
    this.stopFrameLoop();
    const clampedFps = Math.max(15, Math.min(144, Math.round(targetFps || 60)));
    // Poll SHM 64-byte header at 2x target rate (min 4ms) so ready frames never miss a VSync notch.
    const intervalMs = Math.max(4, Math.floor(1000 / Math.min(144, clampedFps * 2)));
    const canSend = typeof options?.canSend === 'function' ? options.canSend : null;
    this._onFrame = onFrame;
    this._canSend = canSend;
    this._timer = setInterval(() => {
      if (!this.isOpen) {
        this.stopFrameLoop();
        return;
      }
      this.pumpNow();
    }, intervalMs);
    if (typeof this._timer.unref === 'function') {
      this._timer.unref();
    }
  }

  stopFrameLoop() {
    if (this._timer !== null) {
      clearInterval(this._timer);
      this._timer = null;
    }
    this._onFrame = null;
    this._canSend = null;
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
    this.stopFrameLoop();
    this._slotBuf = null;
    this._slotBufs = null;
    this._slotBufIdx = 0;
    this._frameBuf = null;
    this._baseAddr = 0n;

    if (this._ptr) {
      try {
        if (this.platform === 'win32' && this._win32) {
          this._win32.UnmapViewOfFile(this._ptr);
        } else if (this.platform === 'linux' && this._posix) {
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

    this._fd = -1;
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
