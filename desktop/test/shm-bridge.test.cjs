'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  SHM_MAGIC,
  SHM_VERSION,
  SHM_FORMAT_BGRA8,
  SHM_HEADER_BYTES,
  HEADER_OFFSETS,
  computeSlotBytes,
  normalizePosixShmName,
  parseSharedFrameHeader,
  writeSharedFrameHeader,
  validateSharedFrameHeader,
  readLatestFrameFromMemory,
  NativeSharedFramebufferReader,
} = require('../src/shm-bridge.cjs');

const {
  parseCliArgs,
  parseDeepLinkUrl,
  buildRelaunchArgs,
  parseEngineListeningPort,
  buildGpuChromiumSwitches,
  buildGpuEnv,
  normalizeGpuAdapters,
} = require('../src/config.cjs');

test('SharedFrameHeader v2 constants and exact 64-byte offsets match SimRender', () => {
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
    reserved0: 28,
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
    reserved0: 0,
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

test('readLatestFrameFromMemory reads double buffers, converts BGRA->RGBA, and discards torn frames', () => {
  const width = 2;
  const height = 2;
  const stride = width * 4;
  const slotBytes = computeSlotBytes(width, height);
  const mem = new Uint8Array(SHM_HEADER_BYTES + slotBytes * 2);
  const out = new Uint8Array(width * height * 4);

  // Populate slot 0 with blue-dominant BGRA (B=200, G=50, R=10, A=255)
  const slot0 = SHM_HEADER_BYTES;
  mem.set([200, 50, 10, 255, 200, 50, 10, 255, 200, 50, 10, 255, 200, 50, 10, 255], slot0);

  // Populate slot 1 with red-dominant BGRA (B=15, G=40, R=240, A=255)
  const slot1 = SHM_HEADER_BYTES + slotBytes;
  mem.set([15, 40, 240, 255, 15, 40, 240, 255, 15, 40, 240, 255, 15, 40, 240, 255], slot1);

  // Frame 1 published on slot 1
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

  const frame1 = readLatestFrameFromMemory(mem, 0n, out, { convertToRgba: true });
  assert.ok(frame1);
  assert.equal(frame1.seq, 1n);
  assert.equal(frame1.slot, 1);
  assert.equal(frame1.timestampNs, 2000n);
  assert.deepEqual(Array.from(out.slice(0, 4)), [240, 40, 15, 255]); // RGBA converted

  // Unchanged sequence returns null
  assert.equal(readLatestFrameFromMemory(mem, 1n, out), null);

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

  const frame2 = readLatestFrameFromMemory(mem, 1n, out, { convertToRgba: true });
  assert.ok(frame2);
  assert.equal(frame2.seq, 2n);
  assert.equal(frame2.slot, 0);
  assert.equal(frame2.timestampNs, 3000n);
  assert.deepEqual(Array.from(out.slice(0, 4)), [10, 50, 200, 255]);

  // Torn frame: seq changes mid-read on attempt 0, succeeds on attempt 1
  const frameRetried = readLatestFrameFromMemory(mem, 1n, out, {
    readSeqOverride: (attempt, phase) => {
      if (attempt === 0) return phase === 'before' ? 2n : 4n; // mismatch -> torn!
      return 2n;
    },
  });
  assert.ok(frameRetried);
  assert.equal(frameRetried.droppedTearRetries, 1);

  // Persistent tear discards frame completely
  const torn = readLatestFrameFromMemory(mem, 1n, out, {
    readSeqOverride: (_attempt, phase) => (phase === 'before' ? 2n : 4n),
  });
  assert.equal(torn, null);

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
  assert.equal(readLatestFrameFromMemory(mem, 2n, out), null);
});

test('normalizePosixShmName sanitizes valid names and blocks traversal', () => {
  assert.equal(normalizePosixShmName('simrender_fb_1'), '/simrender_fb_1');
  assert.equal(normalizePosixShmName('/simrender_fb_2'), '/simrender_fb_2');
  assert.throws(() => normalizePosixShmName(''));
  assert.throws(() => normalizePosixShmName('..'));
  assert.throws(() => normalizePosixShmName('nested/name'));
});

test('parseDeepLinkUrl handles simmaster://launch, join, and rejects invalid schemes', () => {
  const launch = parseDeepLinkUrl('simmaster://launch');
  assert.ok(launch);
  assert.equal(launch.url, 'simmaster://launch');
  assert.equal(launch.raw, 'simmaster://launch');
  assert.equal(launch.action, 'launch');
  assert.equal(launch.code, null);

  const join = parseDeepLinkUrl('simmaster://join?code=ab12cd&arena=rmuc2027_7v7&bg=1');
  assert.ok(join);
  assert.equal(join.url, 'simmaster://join?code=ab12cd&arena=rmuc2027_7v7&bg=1');
  assert.equal(join.action, 'join');
  assert.equal(join.code, 'AB12CD');
  assert.equal(join.arena, 'rmuc2027_7v7');
  assert.equal(join.backgroundEngine, true);

  assert.equal(parseDeepLinkUrl('https://example.com/join?code=123456'), null);
  assert.equal(parseDeepLinkUrl('javascript:alert(1)'), null);
  assert.equal(parseDeepLinkUrl('not a url'), null);
});

test('parseEngineListeningPort and buildRelaunchArgs handle fallback ports and strip one-shot flags', () => {
  assert.equal(
    parseEngineListeningPort(
      'SimMaster.Engine v0.13.0 listening on http://127.0.0.1:18742 (WS: ws://127.0.0.1:18742/ws, PID: 42)',
    ),
    18742,
  );
  assert.equal(parseEngineListeningPort('[INFO] unrelated engine log'), null);
  assert.equal(parseEngineListeningPort('listening on http://127.0.0.1:99999'), null);

  assert.deepEqual(
    buildRelaunchArgs([
      '--config-dir',
      'C:\\tmp\\cfg',
      '--background-engine',
      'simmaster://join?code=XYZ123',
      '--engine-port=18741',
    ]),
    ['--config-dir', 'C:\\tmp\\cfg', '--engine-port=18741'],
  );
});

test('CLI arg parsing, GPU switches/env, and adapter normalization', () => {
  const parsed = parseCliArgs([
    '--config-dir', 'tmp/cfg',
    '--log-dir=tmp/logs',
    '--background-engine',
    'simmaster://join?code=XYZ999',
  ]);
  assert.ok(parsed.configDir.endsWith('cfg'));
  assert.ok(parsed.logDir.endsWith('logs'));
  assert.equal(parsed.backgroundEngine, true);
  assert.deepEqual(parsed.deepLinks, ['simmaster://join?code=XYZ999']);

  assert.deepEqual(buildGpuChromiumSwitches('high-performance'), ['force_high_performance_gpu']);
  assert.deepEqual(buildGpuChromiumSwitches('low-power'), ['force_low_power_gpu']);
  assert.deepEqual(buildGpuChromiumSwitches('auto'), []);

  const linuxEnv = buildGpuEnv('high-performance', 'linux');
  assert.equal(linuxEnv.DRI_PRIME, '1');
  assert.equal(linuxEnv.__NV_PRIME_RENDER_OFFLOAD, '1');

  const adapters = normalizeGpuAdapters({
    gpuDevice: [
      { vendorId: 0x10de, deviceId: 0x2684, deviceString: 'NVIDIA GeForce RTX 4090', active: true },
      { vendorId: 0x8086, deviceId: 0xa780, deviceString: 'Intel UHD Graphics 770', active: false },
    ],
  });
  assert.equal(adapters.length, 2);
  assert.equal(adapters[0].kind, 'discrete');
  assert.equal(adapters[0].vendor, 'NVIDIA');
  assert.equal(adapters[0].isActive, true);
  assert.equal(adapters[1].kind, 'integrated');
  assert.equal(adapters[1].vendor, 'Intel');
});

test('NativeSharedFramebufferReader live Windows Win32 koffi roundtrip', { skip: process.platform !== 'win32' }, () => {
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

  const width = 4;
  const height = 2;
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
    // Write BGRA pixels into slot 1: (B=10, G=20, R=200, A=255)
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
    // V8-sandbox-safe copy into OS-mapped shared memory (works identically in Node and Electron 35+)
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
  } finally {
    reader.close();
    UnmapViewOfFile(ptr);
    CloseHandle(hMap);
  }
});
