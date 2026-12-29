'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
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
  readLatestFrameFromMemory,
  NativeSharedFramebufferReader,
} = require('../src/shm-bridge.cjs');

const {
  MANAGED_GPU_ENV_KEYS,
  parseCliArgs,
  resolveDotnetExecutable,
  bundledMcuArgs,
  parseDeepLinkUrl,
  buildRelaunchArgs,
  parseEngineListeningPort,
  buildGpuChromiumSwitches,
  buildGpuEnv,
  applyGpuEnv,
  resolveEffectiveGpuPreference,
  normalizeGpuAdapters,
  loadDesktopConfig,
  saveDesktopConfig,
  resolveWindowIconPath,
} = require('../src/config.cjs');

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

  // Zero-swizzle BGRA8 passthrough when convertToRgba: false
  const outBgra = new Uint8Array(width * height * 4);
  const frame2Raw = readLatestFrameFromMemory(mem, 1n, outBgra, { convertToRgba: false });
  assert.ok(frame2Raw);
  assert.equal(frame2Raw.format, 'bgra8');
  assert.deepEqual(Array.from(outBgra.slice(0, 4)), [200, 50, 10, 255]);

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

// Advance the real header between the pixel copy and its verification in both readers.
function copyAcrossPublication(seq, overwrite, native) {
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
  function advance() {
    publish(seq + 1n, Number((seq + (overwrite ? 2n : 1n)) & 0xffffffffn));
    if (overwrite) mem[SHM_HEADER_BYTES + Number(seq & 1n) * slotBytes] = 99;
  }
  if (!native) {
    const pixels = new Uint8Array(4);
    const frame = readLatestFrameFromMemory(mem, seq - 1n, pixels, {
      convertToRgba: false,
      readSeqOverride(attempt, phase) {
        if (attempt === 0 && phase === 'after') advance();
        return parseSharedFrameHeader(mem).frameSeq;
      },
    });
    return { seq: frame.seq, timestamp: frame.timestampNs, pixel: pixels[0], retries: frame.droppedTearRetries };
  }

  const reader = new NativeSharedFramebufferReader();
  let copies = 0;
  reader._copyFromMapped = (dst, offset, size) => {
    dst.set(mem.subarray(offset, offset + size));
    if (offset >= SHM_HEADER_BYTES && ++copies === 1) advance();
  };
  Object.assign(reader, {
    isOpen: true, _ptr: 1, _totalBytes: mem.length, _convertToRgba: false,
    width: 1, height: 1, stride: 4, slotBytes, lastFrameSeq: seq - 1n,
    _slotBufs: [new Uint8Array(4), new Uint8Array(4)],
  });
  const frame = reader.tryReadLatestFrame();
  assert.equal(reader.lastFrameSeq, BigInt(frame.seq));
  if (!overwrite) assert.equal(reader.tryReadLatestFrame().seq, String(seq + 1n));
  assert.equal(reader.tryReadLatestFrame(), null);
  return { seq: BigInt(frame.seq), timestamp: BigInt(frame.timestampNs), pixel: frame.pixels[0], retries: reader.getStatus().tearRetries };
}

for (const native of [false, true]) {
  const reader = native ? 'mapped' : 'memory';
  test(reader + ' reader keeps K when K+1 publishes during copy, including 32-bit wrap', () => {
    for (const seq of [7n, 0xffffffffn]) {
      assert.deepEqual(copyAcrossPublication(seq, false, native), {
        seq, timestamp: 200n, pixel: Number(seq & 0xffn), retries: 0,
      });
    }
  });
  test(reader + ' reader retries K once K+2 begins writing, before it publishes', () => {
    for (const seq of [7n, 0xffffffffn]) {
      assert.deepEqual(copyAcrossPublication(seq, true, native), {
        seq: seq + 1n, timestamp: 100n, pixel: Number((seq + 1n) & 0xffn), retries: 1,
      });
    }
  });
}

test('ordered polls skip a previous slot as soon as the writer reclaims it', () => {
  const slotBytes = computeSlotBytes(1, 1);
  const mem = new Uint8Array(SHM_HEADER_BYTES + 2 * slotBytes);
  const pixels = new Uint8Array(4);
  const header = {
    magic: SHM_MAGIC, version: SHM_VERSION, format: SHM_FORMAT_BGRA8,
    width: 1, height: 1, stride: 4, slotBytes, frameSeq: 3n, activeSlot: 1,
    timestamp0: 200n, timestamp1: 300n,
  };
  mem[SHM_HEADER_BYTES] = 2;
  mem[SHM_HEADER_BYTES + slotBytes] = 3;
  writeSharedFrameHeader(mem, header);
  const options = { preferNext: true, convertToRgba: false };
  const previous = readLatestFrameFromMemory(mem, 1n, pixels, options);
  assert.equal(previous.seq, 2n);
  assert.equal(previous.timestampNs, 200n);
  assert.equal(pixels[0], 2);
  assert.equal(readLatestFrameFromMemory(mem, 1n, pixels).seq, 3n);

  const raced = readLatestFrameFromMemory(mem, 1n, pixels, {
    ...options,
    readSeqOverride(attempt, phase) {
      if (attempt === 0 && phase === 'after') writeSharedFrameHeader(mem, { ...header, writeBeginSeq: 4 });
      return 3n;
    },
  });
  assert.equal(raced.seq, 3n);
  assert.equal(raced.timestampNs, 300n);
  assert.equal(raced.droppedTearRetries, 1);
  assert.equal(pixels[0], 3);
  assert.equal(readLatestFrameFromMemory(mem, 1n, pixels, options).droppedTearRetries, 0);
});

test('normalizePosixShmName sanitizes valid names and blocks traversal', () => {
  assert.equal(normalizePosixShmName('render_fb_1'), '/render_fb_1');
  assert.equal(normalizePosixShmName('/render_fb_2'), '/render_fb_2');
  assert.throws(() => normalizePosixShmName(''));
  assert.throws(() => normalizePosixShmName('..'));
  assert.throws(() => normalizePosixShmName('nested/name'));
});

test('parseDeepLinkUrl handles zero-parameter simmaster://launch, join, and rejects unsupported actions/schemes', () => {
  const launch = parseDeepLinkUrl('simmaster://launch');
  assert.ok(launch);
  assert.equal(launch.url, 'simmaster://launch');
  assert.equal(launch.raw, 'simmaster://launch');
  assert.equal(launch.action, 'launch');
  assert.equal(launch.code, null);
  assert.deepEqual(launch.params, {});
  assert.equal('backgroundEngine' in launch, false);

  // Any stray query parameters on simmaster://launch are stripped so launch stays zero-parameter
  const launchWithStrayParams = parseDeepLinkUrl('simmaster://launch?foo=1&bar=2');
  assert.ok(launchWithStrayParams);
  assert.equal(launchWithStrayParams.url, 'simmaster://launch');
  assert.equal(launchWithStrayParams.action, 'launch');
  assert.deepEqual(launchWithStrayParams.params, {});

  const join = parseDeepLinkUrl('simmaster://join?code=ab12cd&arena=rmuc2027_7v7&bg=1');
  assert.ok(join);
  assert.equal(join.url, 'simmaster://join?code=ab12cd&arena=rmuc2027_7v7&bg=1');
  assert.equal(join.action, 'join');
  assert.equal(join.code, 'AB12CD');
  assert.equal(join.arena, 'rmuc2027_7v7');
  assert.equal('backgroundEngine' in join, false);

  assert.equal(parseDeepLinkUrl('simmaster://handoff?id=h-42&mode=local'), null);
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
      'simmaster://join?code=XYZ123',
      'simmaster://launch',
      '--engine-port=18741',
    ]),
    ['--config-dir', 'C:\\tmp\\cfg', '--engine-port=18741'],
  );
});

test('headless desktop sessions stay hidden and only smoke checks exit on load', () => {
  const session = parseCliArgs(['--headless=new', '--mute-audio', '--engine-port=0']);
  assert.equal(session.headless, true);
  assert.equal(session.headlessCheck, false);
  assert.equal(session.enginePort, 0);
  assert.equal(parseCliArgs(['--headless-check']).headless, true);
  assert.equal(parseCliArgs([]).headless, false);
});

test('CLI arg parsing, GPU switches/env, and adapter normalization', () => {
  const parsed = parseCliArgs([
    '--config-dir', 'tmp/cfg',
    '--log-dir=tmp/logs',
    'simmaster://join?code=XYZ999',
    'SIMMASTER://launch',
  ]);
  assert.ok(parsed.configDir.endsWith('cfg'));
  assert.ok(parsed.logDir.endsWith('logs'));
  assert.equal('backgroundEngine' in parsed, false);
  assert.deepEqual(parsed.deepLinks, ['simmaster://join?code=XYZ999', 'SIMMASTER://launch']);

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

test('applyGpuEnv cleans and overwrites all managed GPU env keys across preference transitions', () => {
  assert.deepEqual(MANAGED_GPU_ENV_KEYS, [
    'SHIM_MCCOMPAT',
    'DXGI_GPU_PREFERENCE',
    'DRI_PRIME',
    '__NV_PRIME_RENDER_OFFLOAD',
    '__GLX_VENDOR_LIBRARY_NAME',
  ]);

  // Windows: high-performance -> low-power -> auto (zero SHIM_MCCOMPAT / DXGI_GPU_PREFERENCE / DRI_PRIME leak)
  const winEnv = {
    KEEP_UNRELATED: 'preserved',
    SHIM_MCCOMPAT: 'stale',
    DRI_PRIME: '1',
    __NV_PRIME_RENDER_OFFLOAD: '1',
  };
  applyGpuEnv(winEnv, 'high-performance', 'win32');
  assert.equal(winEnv.SHIM_MCCOMPAT, '0x800000001');
  assert.equal(winEnv.DXGI_GPU_PREFERENCE, 'high-performance');
  assert.equal('DRI_PRIME' in winEnv, false);
  assert.equal('__NV_PRIME_RENDER_OFFLOAD' in winEnv, false);
  assert.equal('__GLX_VENDOR_LIBRARY_NAME' in winEnv, false);
  assert.equal(winEnv.KEEP_UNRELATED, 'preserved');

  applyGpuEnv(winEnv, 'low-power', 'win32');
  assert.equal('SHIM_MCCOMPAT' in winEnv, false);
  assert.equal(winEnv.DXGI_GPU_PREFERENCE, 'minimum-power');
  assert.equal('DRI_PRIME' in winEnv, false);
  assert.equal(winEnv.KEEP_UNRELATED, 'preserved');

  applyGpuEnv(winEnv, 'auto', 'win32');
  for (const key of MANAGED_GPU_ENV_KEYS) {
    assert.equal(key in winEnv, false, `expected ${key} to be deleted on auto`);
  }
  assert.equal(winEnv.KEEP_UNRELATED, 'preserved');

  // Linux: high-performance -> low-power -> auto (zero stale PRIME/NVIDIA env leak)
  const linuxEnv = {
    KEEP_UNRELATED: 'preserved',
    SHIM_MCCOMPAT: '0x800000001',
    DXGI_GPU_PREFERENCE: 'high-performance',
  };
  applyGpuEnv(linuxEnv, 'high-performance', 'linux');
  assert.equal(linuxEnv.DRI_PRIME, '1');
  assert.equal(linuxEnv.__NV_PRIME_RENDER_OFFLOAD, '1');
  assert.equal(linuxEnv.__GLX_VENDOR_LIBRARY_NAME, 'nvidia');
  assert.equal('SHIM_MCCOMPAT' in linuxEnv, false);
  assert.equal('DXGI_GPU_PREFERENCE' in linuxEnv, false);

  applyGpuEnv(linuxEnv, 'low-power', 'linux');
  assert.equal(linuxEnv.DRI_PRIME, '0');
  assert.equal('__NV_PRIME_RENDER_OFFLOAD' in linuxEnv, false);
  assert.equal('__GLX_VENDOR_LIBRARY_NAME' in linuxEnv, false);

  applyGpuEnv(linuxEnv, 'auto', 'linux');
  for (const key of MANAGED_GPU_ENV_KEYS) {
    assert.equal(key in linuxEnv, false, `expected ${key} to be deleted on linux auto`);
  }
  assert.equal(linuxEnv.KEEP_UNRELATED, 'preserved');
});

test('resolveEffectiveGpuPreference derives boot preference from selectedAdapterId and persists cached adapters', () => {
  const adapters = normalizeGpuAdapters({
    gpuDevice: [
      { vendorId: 0x10de, deviceId: 0x2684, deviceString: 'NVIDIA GeForce RTX 4090', active: true },
      { vendorId: 0x8086, deviceId: 0xa780, deviceString: 'Intel UHD Graphics 770', active: false },
      { vendorId: 0x1414, deviceId: 0x008c, deviceString: 'Microsoft Basic Render Driver', active: false },
    ],
  });

  // Discrete adapter overrides fallback to high-performance
  assert.equal(
    resolveEffectiveGpuPreference(
      { gpuPreference: 'auto', selectedAdapterId: adapters[0].id, cachedGpuAdapters: adapters },
    ),
    'high-performance',
  );
  // Integrated adapter overrides fallback to low-power
  assert.equal(
    resolveEffectiveGpuPreference(
      { gpuPreference: 'high-performance', selectedAdapterId: adapters[1].id, cachedGpuAdapters: adapters },
    ),
    'low-power',
  );
  // Software / unknown / unmatched adapter falls back to gpuPreference
  assert.equal(
    resolveEffectiveGpuPreference(
      { gpuPreference: 'auto', selectedAdapterId: adapters[2].id, cachedGpuAdapters: adapters },
    ),
    'auto',
  );
  assert.equal(
    resolveEffectiveGpuPreference(
      { gpuPreference: 'low-power', selectedAdapterId: 'ffff:ffff:9', cachedGpuAdapters: adapters },
    ),
    'low-power',
  );
  assert.equal(
    resolveEffectiveGpuPreference({ gpuPreference: 'auto', selectedAdapterId: null, cachedGpuAdapters: adapters }),
    'auto',
  );

  // Persist and reload cached adapters across boot
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'simmaster-desktop-cfg-'));
  try {
    saveDesktopConfig(tmpDir, {
      version: 1,
      gpuPreference: 'high-performance',
      selectedAdapterId: adapters[1].id,
      cachedGpuAdapters: adapters,
      windowBounds: { width: 1440, height: 900 },
      lastEnginePort: 18740,
    });
    const reloaded = loadDesktopConfig(tmpDir);
    assert.equal(reloaded.selectedAdapterId, adapters[1].id);
    assert.equal(reloaded.cachedGpuAdapters.length, 3);
    assert.equal(resolveEffectiveGpuPreference(reloaded), 'low-power');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

for (const [platform, folder, suffix] of [['win32', 'windows', '.exe'], ['darwin', 'macos', ''], ['linux', 'linux', '']]) {
  test(`${platform} uses only the host SDK and bundled emulators, preferring packaged dotnet`, () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop engine '));
    const resources = path.join(root, 'Resources');
    const touch = (...parts) => {
      const file = path.join(...parts) + suffix;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '');
      return file;
    };
    try {
      assert.equal(resolveDotnetExecutable(root, resources, platform), 'dotnet');
      const sdk = touch(root, 'tools', folder, 'dotnet', 'dotnet');
      assert.equal(resolveDotnetExecutable(root, resources, platform), sdk);
      const packaged = touch(resources, 'runtime', 'dotnet', 'dotnet');
      assert.equal(resolveDotnetExecutable(root, resources, platform), packaged);
      assert.deepEqual(bundledMcuArgs(resources, platform), []);
      const qemu = touch(resources, 'runtime', 'qemu', 'qemu-system-arm');
      assert.deepEqual(bundledMcuArgs(resources, platform), ['--qemu-dir', path.dirname(qemu)]);
      const renode = touch(resources, 'runtime', 'renode', 'renode');
      assert.deepEqual(bundledMcuArgs(resources, platform), [
        '--renode-dir', path.dirname(renode), '--qemu-dir', path.dirname(qemu),
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

test('desktop/src/main.cjs, preload.cjs, config.cjs and logger.cjs pass syntax check and P1 regression invariants', () => {
  const mainPath = path.resolve(__dirname, '../src/main.cjs');
  const preloadPath = path.resolve(__dirname, '../src/preload.cjs');
  const configPath = path.resolve(__dirname, '../src/config.cjs');
  const loggerPath = path.resolve(__dirname, '../src/logger.cjs');
  execFileSync(process.execPath, ['--check', mainPath], { stdio: 'pipe' });
  execFileSync(process.execPath, ['--check', preloadPath], { stdio: 'pipe' });
  execFileSync(process.execPath, ['--check', configPath], { stdio: 'pipe' });
  execFileSync(process.execPath, ['--check', loggerPath], { stdio: 'pipe' });

  const mainSrc = fs.readFileSync(mainPath, 'utf8');
  const preloadSrc = fs.readFileSync(preloadPath, 'utf8');
  const configSrc = fs.readFileSync(configPath, 'utf8');
  assert.doesNotMatch(mainSrc, /['"]\.\.['"],\s*['"]SimMaster['"]/);
  assert.match(mainSrc, /require\('\.\/logger\.cjs'\)/);
  assert.match(mainSrc, /createDesktopLogger\(\{\s*logDir\s*\}\)/);
  assert.match(mainSrc, /const ENGINE_GRACEFUL_SHUTDOWN_TIMEOUT_MS = 4000;/);
  assert.match(mainSrc, /applyGpuEnv\(process\.env,\s*effectiveGpuPreference,\s*process\.platform\)/);
  assert.match(mainSrc, /applyGpuEnv\(process\.env,\s*nextEffectivePref,\s*process\.platform\)/);
  assert.doesNotMatch(mainSrc, /if\s*\(\s*process\.env\[key\]\s*===\s*undefined\s*\)/);
  assert.doesNotMatch(mainSrc, /launchedSilentBg/);
  assert.doesNotMatch(configSrc, /--background-engine|backgroundEngine/);
  assert.doesNotMatch(mainSrc, /process\.kill\(pid,\s*'SIGTERM'\)[\s\S]{0,120}process\.kill\(pid,\s*'SIGKILL'\)/);
  assert.match(mainSrc, /simmaster:render-frame-state/);
  assert.match(mainSrc, /simmaster:render-configure/);
  assert.match(mainSrc, /simmaster:shm-frame-ack/);
  assert.match(mainSrc, /simmaster:shm-frame-replay/);
  assert.match(mainSrc, /reused:\s*true/);
  assert.match(mainSrc, /convertToRgba:\s*false/);
  assert.match(mainSrc, /const SHM_MAX_IN_FLIGHT = 2;/);
  assert.match(mainSrc, /contextIsolation:\s*true/);
  assert.match(mainSrc, /nodeIntegration:\s*false/);
  assert.match(mainSrc, /sandbox:\s*false/);
  assert.match(mainSrc, /payload\.relaunch !== false/);
  assert.match(mainSrc, /stripUpdatedFromArgs\(buildRelaunchArgs\(process\.argv\.slice\(1\)\)\)/);
  assert.match(mainSrc, /detached:\s*process\.platform === 'linux'/);
  assert.match(mainSrc, /process\.kill\(-pid,\s*'SIGKILL'\)/);
  assert.doesNotMatch(mainSrc, /lastRenderFrameState/);
  assert.doesNotMatch(mainSrc, /path\.join\(resourcesPath,\s*'app',\s*'resources'\)/);
  assert.match(mainSrc, /resolveWindowIconPathFromRoots/);
  assert.doesNotMatch(mainSrc, /simmaster:incoming-handoff|simmaster:handoff-ack|pendingIncomingHandoffs/);
  assert.doesNotMatch(preloadSrc, /sendHandoffAck|onIncomingHandoff|simmaster:incoming-handoff|simmaster:handoff-ack/);
  assert.match(preloadSrc, /hasDirectRenderShm:/);
  assert.match(preloadSrc, /openDirectRenderShm/);
  assert.match(preloadSrc, /closeDirectRenderShm/);
  assert.match(preloadSrc, /pollRenderFrame/);
  assert.match(preloadSrc, /saveGpuPreference:/);
  assert.match(preloadSrc, /sendRenderFrameState:/);
  assert.match(preloadSrc, /configureRender:/);
  assert.match(preloadSrc, /ackRenderFrame:/);
  assert.match(preloadSrc, /requestRenderFrameReplay:/);
  assert.match(preloadSrc, /onRenderRayFallback:/);
});

test('resolveWindowIconPath prefers packaged resources/app/icons over repo dev fallback resources/', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'simmaster-icon-test-'));
  try {
    // 1. Packaged layout: resources/app/icons/icon.ico & icon.png (zero resources/app/resources/)
    const resourcesPath = path.join(tmpRoot, 'packaged', 'resources');
    const appDir = path.join(resourcesPath, 'app');
    const iconsDir = path.join(appDir, 'icons');
    const srcDir = path.join(appDir, 'src');
    fs.mkdirSync(iconsDir, { recursive: true });
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(path.join(iconsDir, 'icon.ico'), 'ICO', 'utf8');
    fs.writeFileSync(path.join(iconsDir, 'icon.png'), 'PNG', 'utf8');

    assert.equal(
      resolveWindowIconPath({ resourcesPath, desktopRoot: appDir, srcDir, platform: 'win32' }),
      path.join(iconsDir, 'icon.ico'),
    );
    assert.equal(
      resolveWindowIconPath({ resourcesPath, desktopRoot: appDir, srcDir, platform: 'linux' }),
      path.join(iconsDir, 'icon.png'),
    );

    // 2. Repo dev fallback: desktop/resources/icon.* used when icons/ is absent
    const devDesktopRoot = path.join(tmpRoot, 'repo', 'desktop');
    const devResourcesDir = path.join(devDesktopRoot, 'resources');
    const devSrcDir = path.join(devDesktopRoot, 'src');
    fs.mkdirSync(devResourcesDir, { recursive: true });
    fs.mkdirSync(devSrcDir, { recursive: true });
    fs.writeFileSync(path.join(devResourcesDir, 'icon.ico'), 'DEV-ICO', 'utf8');
    fs.writeFileSync(path.join(devResourcesDir, 'icon.png'), 'DEV-PNG', 'utf8');

    assert.equal(
      resolveWindowIconPath({
        resourcesPath: path.join(tmpRoot, 'electron', 'resources'),
        desktopRoot: devDesktopRoot,
        srcDir: devSrcDir,
        platform: 'win32',
      }),
      path.join(devResourcesDir, 'icon.ico'),
    );
    assert.equal(
      resolveWindowIconPath({
        resourcesPath: path.join(tmpRoot, 'electron', 'resources'),
        desktopRoot: devDesktopRoot,
        srcDir: devSrcDir,
        platform: 'linux',
      }),
      path.join(devResourcesDir, 'icon.png'),
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('NativeSharedFramebufferReader startFrameLoop honors backpressure canSend gate', async () => {
  const reader = new NativeSharedFramebufferReader();
  reader.isOpen = true;
  let readCalls = 0;
  let allowSend = false;
  const received = [];
  reader.tryReadLatestFrame = () => {
    readCalls += 1;
    return { seq: String(readCalls), width: 2, height: 2, stride: 8, format: 'bgra8', timestampNs: '1', pixels: new Uint8Array(16) };
  };

  reader.startFrameLoop(
    (frame) => {
      received.push(frame);
      allowSend = false;
    },
    100,
    { canSend: () => allowSend },
  );

  await new Promise((r) => setTimeout(r, 45));
  assert.equal(readCalls, 0, 'tryReadLatestFrame must not run while canSend() is false');
  assert.equal(received.length, 0);

  // Immediate event-driven pumpNow() dispatches right away once canSend() flips true
  allowSend = true;
  assert.equal(reader.pumpNow(), true);
  reader.stopFrameLoop();
  reader.isOpen = false;
  assert.equal(readCalls, 1, 'exactly one frame should be read before backpressure closes the gate again');
  assert.equal(received.length, 1);
});

test('NativeSharedFramebufferReader Linux fstat size check, bounds validation, and munmap ordering', () => {
  const width = 4;
  const height = 2;
  const slotBytes = computeSlotBytes(width, height);
  const totalBytes = SHM_HEADER_BYTES + slotBytes * 2;

  // 1. Rejects non-safe-integer or oversized expectedSlotBytes before touching native FFI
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

  // 2. Rejects undersized POSIX SHM via fstatSync BEFORE mmap() and closes fd cleanly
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

  // 3. Assigns _totalBytes BEFORE _ptr so close() passes exact totalBytes (never 0) to munmap
  const munmapCalls = [];
  const fakePtr = { tag: 'mapped' };
  let addressCallCount = 0;
  const orderReader = new NativeSharedFramebufferReader({
    platform: 'linux',
    koffi: {
      address: () => {
        addressCallCount += 1;
        if (addressCallCount === 1) return 0x2000n; // post-mmap null/MAP_FAILED check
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

    // Tightly packed BGRA8 skips CPU swizzle and the unpack buffer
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
