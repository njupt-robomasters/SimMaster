'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  SHM_MAGIC,
  SHM_VERSION,
  SHM_FORMAT_BGRA8,
  SHM_HEADER_BYTES,
  MAX_SLOT_BYTES,
  HEADER_OFFSETS,
  computeSlotBytes,
  normalizePosixShmName,
  parseSharedFrameHeader,
  writeSharedFrameHeader,
  validateSharedFrameHeader,
  NativeSharedFramebufferReader,
} = require('../src/shm-bridge.cjs');
const {
  getWin32ShmBindings,
  getPosixShmBindings,
} = require('../src/shm-ffi.cjs');

function createMockMappedReader(mem, {
  width,
  height,
  stride = width * 4,
  slotBytes = computeSlotBytes(width, height),
  convertToRgba = false,
  onCopy = null,
  memoryBarrier = null,
} = {}) {
  const events = [];
  const reader = new NativeSharedFramebufferReader({
    ...(memoryBarrier ? { memoryBarrier } : { memoryBarrier: () => events.push('barrier') }),
  });
  reader._copyFromMapped = (dst, offset, size) => {
    events.push(offset === 0 ? 'hdr' : 'pixels');
    dst.set(mem.subarray(offset, offset + size));
    onCopy?.(offset, size, dst);
  };
  Object.assign(reader, {
    isOpen: true,
    _ptr: 1,
    _totalBytes: mem.length,
    _convertToRgba: convertToRgba,
    width,
    height,
    stride,
    slotBytes,
    lastFrameSeq: 0n,
    _slotBufs: [new Uint8Array(width * height * 4), new Uint8Array(width * height * 4)],
    _slotBufIdx: 0,
    _unpackSource: convertToRgba || stride !== width * 4 ? new Uint8Array(stride * height) : null,
  });
  return { reader, events };
}

test('SharedFrameHeader v2 constants and exact 64-byte offsets match native render', () => {
  assert.equal(SHM_MAGIC, 0x534d4642);
  assert.equal(SHM_VERSION, 2);
  assert.equal(SHM_FORMAT_BGRA8, 1);
  assert.equal(SHM_HEADER_BYTES, 64);
  assert.deepEqual(HEADER_OFFSETS, {
    magic: 0,
    version: 4,
    width: 8,
    height: 12,
    stride: 16,
    format: 20,
    slotBytes: 24,
    writeBeginSeq: 28,
    frameSeq: 32,
    activeSlot: 40,
    flags: 44,
    timestamp0: 48,
    timestamp1: 56,
  });
});

test('computeSlotBytes aligns width * 4 * height to 64-byte boundary', () => {
  assert.equal(computeSlotBytes(2, 2), 64);
  assert.equal(computeSlotBytes(4, 4), 64);
  assert.equal(computeSlotBytes(5, 4), 128);
  assert.equal(computeSlotBytes(1280, 720), 1280 * 720 * 4);
  assert.throws(() => computeSlotBytes(0, 4), RangeError);
});

test('parse/write/validate SharedFrameHeader roundtrip and rejection cases', () => {
  const buf = new Uint8Array(SHM_HEADER_BYTES);
  const slotBytes = computeSlotBytes(4, 2);
  writeSharedFrameHeader(buf, {
    magic: SHM_MAGIC,
    version: SHM_VERSION,
    width: 4,
    height: 2,
    stride: 16,
    format: SHM_FORMAT_BGRA8,
    slotBytes,
    writeBeginSeq: 8,
    frameSeq: 7n,
    activeSlot: 1,
    flags: 1,
    timestamp0: 111111n,
    timestamp1: 222222n,
  });

  const parsed = parseSharedFrameHeader(buf);
  assert.equal(parsed.magic, SHM_MAGIC);
  assert.equal(parsed.version, 2);
  assert.equal(parsed.width, 4);
  assert.equal(parsed.height, 2);
  assert.equal(parsed.stride, 16);
  assert.equal(parsed.format, 1);
  assert.equal(parsed.slotBytes, slotBytes);
  assert.equal(parsed.writeBeginSeq, 8);
  assert.equal(parsed.frameSeq, 7n);
  assert.equal(parsed.activeSlot, 1);
  assert.equal(parsed.flags, 1);
  assert.equal(parsed.timestamp0, 111111n);
  assert.equal(parsed.timestamp1, 222222n);

  assert.equal(validateSharedFrameHeader(parsed, 4, 2, slotBytes).ok, true);
  assert.equal(validateSharedFrameHeader({ ...parsed, magic: 0xdeadbeef }, 4, 2, slotBytes).ok, false);
  assert.equal(validateSharedFrameHeader({ ...parsed, version: 1 }, 4, 2, slotBytes).ok, false);
  assert.equal(validateSharedFrameHeader({ ...parsed, format: 9 }, 4, 2, slotBytes).ok, false);
  assert.equal(validateSharedFrameHeader(parsed, 8, 2, slotBytes).ok, false);
  assert.equal(validateSharedFrameHeader(parsed, 4, 2, slotBytes + 64).ok, false);
});

test('NativeSharedFramebufferReader emits Acquire memory barriers around pixel reads, converts BGRA->RGBA, and discards torn frames', () => {
  const width = 2;
  const height = 2;
  const stride = width * 4;
  const slotBytes = computeSlotBytes(width, height);
  const mem = new Uint8Array(SHM_HEADER_BYTES + slotBytes * 2);

  // Populate slot 0 with blue-dominant BGRA (B=200, G=50, R=10, A=255)
  const slot0 = SHM_HEADER_BYTES;
  mem.set([200, 50, 10, 255, 200, 50, 10, 255, 200, 50, 10, 255, 200, 50, 10, 255], slot0);

  // Populate slot 1 with red-dominant BGRA (B=15, G=40, R=240, A=255)
  const slot1 = SHM_HEADER_BYTES + slotBytes;
  mem.set([15, 40, 240, 255, 15, 40, 240, 255, 15, 40, 240, 255, 15, 40, 240, 255], slot1);

  writeSharedFrameHeader(mem, {
    magic: SHM_MAGIC,
    version: SHM_VERSION,
    width,
    height,
    stride,
    format: SHM_FORMAT_BGRA8,
    slotBytes,
    frameSeq: 1n,
    activeSlot: 1,
    flags: 1,
    timestamp0: 1000n,
    timestamp1: 2000n,
  });

  const { reader, events } = createMockMappedReader(mem, { width, height, convertToRgba: true });
  const frame1 = reader.tryReadLatestFrame();
  assert.ok(frame1);
  assert.equal(frame1.seq, '1');
  assert.equal(frame1.timestampNs, '2000');
  assert.deepEqual(Array.from(frame1.pixels.slice(0, 4)), [240, 40, 15, 255]);
  // Explicit Acquire barriers sandwich the pixel read between header sequence checks!
  assert.deepEqual(events, ['hdr', 'barrier', 'pixels', 'barrier', 'hdr']);

  // Unchanged sequence returns null
  assert.equal(reader.tryReadLatestFrame(), null);

  // Frame 2 published on slot 0
  writeSharedFrameHeader(mem, {
    magic: SHM_MAGIC,
    version: SHM_VERSION,
    width,
    height,
    stride,
    format: SHM_FORMAT_BGRA8,
    slotBytes,
    frameSeq: 2n,
    activeSlot: 0,
    flags: 1,
    timestamp0: 3000n,
    timestamp1: 2000n,
  });

  const frame2 = reader.tryReadLatestFrame();
  assert.ok(frame2);
  assert.equal(frame2.seq, '2');
  assert.equal(frame2.timestampNs, '3000');
  assert.deepEqual(Array.from(frame2.pixels.slice(0, 4)), [10, 50, 200, 255]);

  // Zero-swizzle BGRA8 passthrough when convertToRgba: false
  const raw = createMockMappedReader(mem, { width, height, convertToRgba: false }).reader;
  raw.lastFrameSeq = 1n;
  const frame2Raw = raw.tryReadLatestFrame();
  assert.ok(frame2Raw);
  assert.equal(frame2Raw.format, 'bgra8');
  assert.deepEqual(Array.from(frame2Raw.pixels.slice(0, 4)), [200, 50, 10, 255]);

  // Slot parity mismatch (activeSlot=0 but seq=3 odd) discarded
  writeSharedFrameHeader(mem, {
    magic: SHM_MAGIC,
    version: SHM_VERSION,
    width,
    height,
    stride,
    format: SHM_FORMAT_BGRA8,
    slotBytes,
    frameSeq: 3n,
    activeSlot: 0,
    flags: 1,
  });
  assert.equal(reader.tryReadLatestFrame(), null);
});

function copyAcrossPublication(seq, overwrite) {
  const slotBytes = computeSlotBytes(1, 1);
  const mem = new Uint8Array(SHM_HEADER_BYTES + 2 * slotBytes);
  function publish(frameSeq, writeBeginSeq) {
    const slot = Number(frameSeq & 1n);
    writeSharedFrameHeader(mem, {
      magic: SHM_MAGIC, version: SHM_VERSION, format: SHM_FORMAT_BGRA8,
      width: 1, height: 1, stride: 4, slotBytes, frameSeq, writeBeginSeq, activeSlot: slot,
      timestamp0: 100n, timestamp1: 200n,
    });
    mem[SHM_HEADER_BYTES + slot * slotBytes] = Number(frameSeq & 0xffn);
  }
  publish(seq);
  let copies = 0;
  function advance() {
    publish(seq + 1n, Number((seq + (overwrite ? 2n : 1n)) & 0xffffffffn));
    if (overwrite) mem[SHM_HEADER_BYTES + Number(seq & 1n) * slotBytes] = 99;
  }

  const { reader } = createMockMappedReader(mem, {
    width: 1,
    height: 1,
    slotBytes,
    convertToRgba: false,
    onCopy(offset) {
      if (offset >= SHM_HEADER_BYTES && ++copies === 1) advance();
    },
  });
  reader.lastFrameSeq = seq - 1n;
  const frame = reader.tryReadLatestFrame();
  assert.equal(reader.lastFrameSeq, BigInt(frame.seq));
  if (!overwrite) assert.equal(reader.tryReadLatestFrame().seq, String(seq + 1n));
  assert.equal(reader.tryReadLatestFrame(), null);
  return {
    seq: BigInt(frame.seq),
    timestamp: BigInt(frame.timestampNs),
    pixel: frame.pixels[0],
    retries: reader.getStatus().tearRetries,
  };
}

test('mapped reader keeps K when K+1 publishes during copy, including 32-bit wrap', () => {
  for (const seq of [7n, 0xffffffffn]) {
    assert.deepEqual(copyAcrossPublication(seq, false), {
      seq, timestamp: 200n, pixel: Number(seq & 0xffn), retries: 0,
    });
  }
});

test('mapped reader retries K once K+2 begins writing, before it publishes', () => {
  for (const seq of [7n, 0xffffffffn]) {
    assert.deepEqual(copyAcrossPublication(seq, true), {
      seq: seq + 1n, timestamp: 100n, pixel: Number((seq + 1n) & 0xffn), retries: 1,
    });
  }
});

test('ordered polls skip a previous slot as soon as the writer reclaims it', () => {
  const slotBytes = computeSlotBytes(1, 1);
  const mem = new Uint8Array(SHM_HEADER_BYTES + 2 * slotBytes);
  const header = {
    magic: SHM_MAGIC, version: SHM_VERSION, format: SHM_FORMAT_BGRA8,
    width: 1, height: 1, stride: 4, slotBytes, frameSeq: 3n, activeSlot: 1,
    timestamp0: 200n, timestamp1: 300n,
  };
  mem[SHM_HEADER_BYTES] = 2;
  mem[SHM_HEADER_BYTES + slotBytes] = 3;
  writeSharedFrameHeader(mem, header);

  const { reader } = createMockMappedReader(mem, { width: 1, height: 1, slotBytes, convertToRgba: false });
  reader.lastFrameSeq = 1n;
  const previous = reader.tryReadLatestFrame(true);
  assert.equal(previous.seq, '2');
  assert.equal(previous.timestampNs, '200');
  assert.equal(previous.pixels[0], 2);

  let racedOnce = false;
  const { reader: racedReader } = createMockMappedReader(mem, {
    width: 1,
    height: 1,
    slotBytes,
    convertToRgba: false,
    onCopy(offset) {
      if (offset >= SHM_HEADER_BYTES && !racedOnce) {
        racedOnce = true;
        writeSharedFrameHeader(mem, { ...header, writeBeginSeq: 4 });
      }
    },
  });
  racedReader.lastFrameSeq = 1n;
  const raced = racedReader.tryReadLatestFrame(true);
  assert.equal(raced.seq, '3');
  assert.equal(raced.timestampNs, '300');
  assert.equal(racedReader.getStatus().tearRetries, 1);
  assert.equal(raced.pixels[0], 3);
});

test('shm-ffi singleton reuses bindings without repeated koffi.load and declares RtlMoveMemory void', () => {
  const loaded = [];
  const sigs = [];
  const fakeKoffi = {
    load(lib) {
      loaded.push(lib);
      return {
        func(sig) {
          sigs.push(sig);
          return () => 0;
        },
      };
    },
  };
  getWin32ShmBindings(fakeKoffi);
  assert.ok(sigs.some(s => /^void __stdcall RtlMoveMemory\(/.test(s)), 'RtlMoveMemory must return void');
  assert.ok(!sigs.some(s => /void\* __stdcall RtlMoveMemory/.test(s)), 'RtlMoveMemory must not return void*');

  if (process.platform === 'win32') {
    const a = getWin32ShmBindings();
    const b = getWin32ShmBindings();
    assert.equal(a, b, 'process-wide Win32 FFI bindings must be singleton');
  } else {
    const a = getPosixShmBindings(process.platform);
    const b = getPosixShmBindings(process.platform);
    assert.equal(a, b, 'process-wide POSIX FFI bindings must be singleton');
  }
});

test('shm-ffi loads and executes memoryBarrierAcquire without SharedArrayBuffer (Electron file:// preload)', () => {
  const vm = require('node:vm');
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '../src/shm-ffi.cjs'), 'utf8');
  const mod = { exports: {} };
  const sandbox = {
    module: mod,
    exports: mod.exports,
    require,
    process,
    Int32Array,
    ArrayBuffer,
    Atomics,
    Map,
    Object,
    SharedArrayBuffer: undefined,
  };
  vm.runInNewContext(src, sandbox, { filename: 'shm-ffi.cjs' });
  assert.equal(typeof mod.exports.memoryBarrierAcquire, 'function');
  assert.doesNotThrow(() => mod.exports.memoryBarrierAcquire());
});

test('normalizePosixShmName sanitizes valid names and blocks traversal', () => {
  assert.equal(normalizePosixShmName('render_fb_1'), '/render_fb_1');
  assert.equal(normalizePosixShmName('/render_fb_2'), '/render_fb_2');
  assert.throws(() => normalizePosixShmName(''));
  assert.throws(() => normalizePosixShmName('..'));
  assert.throws(() => normalizePosixShmName('nested/name'));
});

test('NativeSharedFramebufferReader Linux fstat size check, bounds validation, and munmap ordering', () => {
  const width = 4;
  const height = 2;
  const slotBytes = computeSlotBytes(width, height);
  const totalBytes = SHM_HEADER_BYTES + slotBytes * 2;

  const boundsReader = new NativeSharedFramebufferReader({
    platform: 'linux',
    koffi: { address: () => 0n },
    posix: {
      shm_open: () => {
        throw new Error('shm_open should not be called on invalid parameters');
      },
      mmap: () => null,
      munmap: () => 0,
      close: () => 0,
      memcpy: () => null,
    },
  });
  assert.equal(boundsReader.open('fb_bad', width, height, MAX_SLOT_BYTES + 64), false);
  assert.equal(boundsReader.open('fb_bad', width, height, 1.5), false);
  assert.equal(boundsReader.open('fb_bad', width, height, Number.MAX_SAFE_INTEGER), false);
  assert.equal(boundsReader.open('fb_bad', width, height, NaN), false);
  assert.equal(boundsReader.open('fb_bad', 4.5, height, slotBytes), false);

  let closedFds = [];
  let mmapCalled = false;
  const shortReader = new NativeSharedFramebufferReader({
    platform: 'linux',
    koffi: { address: () => 0x1000n },
    fstatSync: (fd) => ({ size: totalBytes - 1, fd }),
    posix: {
      shm_open: () => 42,
      mmap: () => {
        mmapCalled = true;
        return { mockPtr: true };
      },
      munmap: () => 0,
      close: (fd) => {
        closedFds.push(fd);
        return 0;
      },
      memcpy: () => null,
    },
  });
  assert.equal(shortReader.open('simmaster_fb_short', width, height, slotBytes), false);
  assert.equal(mmapCalled, false, 'mmap must never be invoked when fstatSync reports size < totalBytes');
  assert.deepEqual(closedFds, [42], 'fd must be closed when fstatSync size check fails');
  assert.match(shortReader.lastError, /smaller than expected/i);

  const munmapCalls = [];
  const fakePtr = { tag: 'mapped' };
  let addressCallCount = 0;
  const orderReader = new NativeSharedFramebufferReader({
    platform: 'linux',
    koffi: {
      address: () => {
        addressCallCount += 1;
        if (addressCallCount === 1) return 0x2000n;
        throw new Error('simulated address lookup failure after _ptr assignment');
      },
    },
    fstatSync: () => ({ size: totalBytes }),
    posix: {
      shm_open: () => 77,
      mmap: () => fakePtr,
      munmap: (ptr, len) => {
        munmapCalls.push({ ptr, len });
        return 0;
      },
      close: () => 0,
      memcpy: () => null,
    },
  });
  assert.equal(orderReader.open('simmaster_fb_order', width, height, slotBytes), false);
  assert.equal(munmapCalls.length, 1, 'close() must unmap pointer after mid-open failure');
  assert.equal(munmapCalls[0].ptr, fakePtr);
  assert.equal(munmapCalls[0].len, totalBytes, 'munmap length must equal totalBytes, never 0');
});

test('NativeSharedFramebufferReader live Windows Win32 koffi roundtrip at 1080p', { skip: process.platform !== 'win32' }, () => {
  const koffi = require('koffi');
  const kernel32 = koffi.load('kernel32.dll');
  const CreateFileMappingW = kernel32.func(
    'void* __stdcall CreateFileMappingW(intptr_t hFile, void* lpAttr, uint32_t flProtect, uint32_t hi, uint32_t lo, str16 lpName)',
  );
  const MapViewOfFile = kernel32.func(
    'void* __stdcall MapViewOfFile(void* hMap, uint32_t dwAccess, uint32_t hi, uint32_t lo, size_t bytes)',
  );
  const UnmapViewOfFile = kernel32.func('int __stdcall UnmapViewOfFile(void* addr)');
  const CloseHandle = kernel32.func('int __stdcall CloseHandle(void* h)');
  const RtlMoveMemory = kernel32.func('void __stdcall RtlMoveMemory(void* dst, void* src, size_t len)');

  const width = 1920;
  const height = 1080;
  const stride = width * 4;
  const slotBytes = computeSlotBytes(width, height);
  const totalBytes = SHM_HEADER_BYTES + slotBytes * 2;
  const shmName = `Local\\SimMasterUnitTest_${process.pid}_${Date.now()}`;

  const hMap = CreateFileMappingW(-1, null, 0x04, 0, totalBytes, shmName);
  assert.ok(hMap, 'CreateFileMappingW returned valid handle');
  const ptr = MapViewOfFile(hMap, 0x0006, 0, 0, totalBytes);
  assert.ok(ptr, 'MapViewOfFile returned valid pointer');

  const reader = new NativeSharedFramebufferReader();
  try {
    const staging = new Uint8Array(totalBytes);
    const slot1 = SHM_HEADER_BYTES + slotBytes;
    for (let i = 0; i < width * height; i++) {
      staging[slot1 + i * 4 + 0] = 10;
      staging[slot1 + i * 4 + 1] = 20;
      staging[slot1 + i * 4 + 2] = 200;
      staging[slot1 + i * 4 + 3] = 255;
    }
    writeSharedFrameHeader(staging, {
      magic: SHM_MAGIC,
      version: SHM_VERSION,
      width,
      height,
      stride,
      format: SHM_FORMAT_BGRA8,
      slotBytes,
      frameSeq: 1n,
      activeSlot: 1,
      flags: 1,
      timestamp1: 999999n,
    });
    RtlMoveMemory(ptr, staging, totalBytes);

    const opened = reader.open(shmName, width, height, slotBytes, { convertToRgba: true });
    assert.equal(opened, true, reader.lastError || 'reader.open failed');

    const frame = reader.tryReadLatestFrame();
    assert.ok(frame);
    assert.equal(frame.seq, '1');
    assert.equal(frame.timestampNs, '999999');
    assert.equal(frame.format, 'rgba8');
    assert.deepEqual(Array.from(frame.pixels.slice(0, 4)), [200, 20, 10, 255]);
    assert.equal(reader.tryReadLatestFrame(), null);

    const openedRaw = reader.open(shmName, width, height, slotBytes, { convertToRgba: false });
    assert.equal(openedRaw, true, reader.lastError || 'reader.open(bgra8) failed');
    const rawFrame = reader.tryReadLatestFrame();
    assert.ok(rawFrame);
    assert.equal(rawFrame.format, 'bgra8');
    assert.deepEqual(Array.from(rawFrame.pixels.slice(0, 4)), [10, 20, 200, 255]);
    assert.equal(rawFrame.pixels.byteLength, stride * height);
    assert.deepEqual(Array.from(rawFrame.pixels.subarray(-4)), [10, 20, 200, 255]);
    assert.equal(reader.tryReadLatestFrame(), null);

    function publish(seq, slot) {
      writeSharedFrameHeader(staging, {
        magic: SHM_MAGIC, version: SHM_VERSION, width, height, stride, format: SHM_FORMAT_BGRA8,
        slotBytes, frameSeq: seq, activeSlot: slot, flags: 1, timestamp0: 1000000n, timestamp1: 1000001n,
      });
      RtlMoveMemory(ptr, staging, totalBytes);
    }
    staging.fill(77, SHM_HEADER_BYTES, slot1);
    publish(2n, 1);
    assert.equal(reader.tryReadLatestFrame(), null, 'slot switch has not completed');
    publish(2n, 0);
    const next = reader.tryReadLatestFrame();
    assert.equal(next.timestampNs, '1000000');
    assert.equal(next.pixels[0], 77);
    assert.equal(next.pixels.at(-1), 77);
    assert.notEqual(next.pixels.buffer, rawFrame.pixels.buffer);
    assert.equal(rawFrame.pixels[0], 10);
    staging.fill(88, slot1);
    publish(3n, 1);
    const third = reader.tryReadLatestFrame();
    assert.equal(third.timestampNs, '1000001');
    assert.equal(third.pixels[0], 88);
    assert.equal(third.pixels.at(-1), 88);
    assert.equal(third.pixels.buffer, rawFrame.pixels.buffer);
    assert.equal(reader.tryReadLatestFrame(), null);
  } finally {
    reader.close();
    UnmapViewOfFile(ptr);
    CloseHandle(hMap);
  }
});
