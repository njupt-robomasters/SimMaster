'use strict';

// Electron renderer preload on file:// lacks COOP/COEP so SharedArrayBuffer may be unavailable;
// V8's Atomics.exchange on a 4-byte Int32Array still emits a full seq_cst hardware barrier
// (swpal / ldaxr+stlxr on ARM64, lock xchg on x86-64) on both SharedArrayBuffer and ArrayBuffer.
const FENCE_BUFFER = typeof SharedArrayBuffer === 'function'
  ? new SharedArrayBuffer(4)
  : new ArrayBuffer(4);
const FENCE_VIEW = new Int32Array(FENCE_BUFFER);

let cachedKoffi = undefined;
let cachedWin32Bindings = null;
const cachedPosixBindings = new Map();

/**
 * Emits an explicit hardware acquire-release / seq_cst memory barrier so shared-memory
 * slot reads cannot be reordered before the initial header sequence check or after the
 * post-copy verification read on weak-ordered CPUs (e.g. Apple Silicon ARM64).
 */
function memoryBarrierAcquire() {
  Atomics.exchange(FENCE_VIEW, 0, 0);
}

function loadKoffiSafe() {
  if (cachedKoffi !== undefined) return cachedKoffi;
  try {
    cachedKoffi = require('koffi');
  } catch {
    cachedKoffi = null;
  }
  return cachedKoffi;
}

function buildWin32Bindings(koffi) {
  const kernel32 = koffi.load('kernel32.dll');
  return Object.freeze({
    OpenFileMappingW: kernel32.func(
      'void* __stdcall OpenFileMappingW(uint32_t dwDesiredAccess, int bInheritHandle, str16 lpName)',
    ),
    MapViewOfFile: kernel32.func(
      'void* __stdcall MapViewOfFile(void* hFileMappingObject, uint32_t dwDesiredAccess, uint32_t dwFileOffsetHigh, uint32_t dwFileOffsetLow, size_t dwNumberOfBytesToMap)',
    ),
    UnmapViewOfFile: kernel32.func('int __stdcall UnmapViewOfFile(void* lpBaseAddress)'),
    CloseHandle: kernel32.func('int __stdcall CloseHandle(void* hObject)'),
    RtlMoveMemory: kernel32.func(
      'void __stdcall RtlMoveMemory(void* dst, uintptr_t src, size_t len)',
    ),
  });
}

function buildPosixBindings(koffi, platform) {
  let libc;
  if (platform === 'darwin') {
    try {
      libc = koffi.load('/usr/lib/libSystem.B.dylib');
    } catch {
      libc = koffi.load('libSystem.B.dylib');
    }
  } else {
    libc = koffi.load('libc.so.6');
  }
  let rt = libc;
  if (platform !== 'darwin') {
    try {
      rt = koffi.load('librt.so.1');
    } catch {
      rt = libc;
    }
  }
  return Object.freeze({
    shm_open: rt.func('int shm_open(const char* name, int oflag, uint32_t mode)'),
    mmap: libc.func(
      'void* mmap(void* addr, size_t length, int prot, int flags, int fd, int64_t offset)',
    ),
    munmap: libc.func('int munmap(void* addr, size_t length)'),
    close: libc.func('int close(int fd)'),
    memcpy: libc.func('void* memcpy(void* dst, uintptr_t src, size_t len)'),
  });
}

function getWin32ShmBindings(customKoffi = null) {
  if (customKoffi) return buildWin32Bindings(customKoffi);
  if (cachedWin32Bindings) return cachedWin32Bindings;
  const koffi = loadKoffiSafe();
  if (!koffi) return null;
  cachedWin32Bindings = buildWin32Bindings(koffi);
  return cachedWin32Bindings;
}

function getPosixShmBindings(platform = process.platform, customKoffi = null) {
  if (customKoffi) return buildPosixBindings(customKoffi, platform);
  const existing = cachedPosixBindings.get(platform);
  if (existing) return existing;
  const koffi = loadKoffiSafe();
  if (!koffi) return null;
  const built = buildPosixBindings(koffi, platform);
  cachedPosixBindings.set(platform, built);
  return built;
}

/**
 * Matches `sm::posixTempDir()` in `backend/common/mapping.hpp` (`TMPDIR` fallback `/tmp`,
 * stripping trailing slashes) so Electron and C++ Engine always agree even when `TMP`/`TEMP` are set.
 */
function resolvePosixTempDir(env = process.env) {
  const raw = env && typeof env.TMPDIR === 'string' && env.TMPDIR.length > 0
    ? env.TMPDIR
    : '/tmp';
  const trimmed = raw.replace(/\/+$/, '');
  return trimmed.length > 0 ? trimmed : '/';
}

module.exports = {
  memoryBarrierAcquire,
  loadKoffiSafe,
  getWin32ShmBindings,
  getPosixShmBindings,
  resolvePosixTempDir,
};
