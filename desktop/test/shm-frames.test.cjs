'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const {
  NativeSharedFramebufferReader, SHM_HEADER_BYTES, SHM_MAGIC, SHM_VERSION,
  SHM_FORMAT_BGRA8, computeSlotBytes, writeSharedFrameHeader,
} = require('../src/shm-bridge.cjs');

// Use the actual reader and preload. Replace only the OS mapping and the Electron host.
const name = 'simmaster_fb_0123456789abcdef';
const other = 'simmaster_fb_fedcba9876543210';
const options = { switchEpoch: 17, minCameraSeq: 1, maxCameraSeq: 1000 };
const stamp = seq => (17n << 32n) | seq;

function fixture(stride, flags = 3) {
  const width = 2, height = 2, slotBytes = computeSlotBytes(width, height);
  const mem = new Uint8Array(SHM_HEADER_BYTES + 2 * slotBytes);
  let transfers = 0;
  const publish = (frameSeq, slot = Number(frameSeq & 1n)) => {
    writeSharedFrameHeader(mem, {
      magic: SHM_MAGIC, version: SHM_VERSION, format: SHM_FORMAT_BGRA8,
      frameSeq, width, height, stride, slotBytes, activeSlot: slot, flags,
      timestamp0: stamp(frameSeq & ~1n), timestamp1: stamp(frameSeq % 2n ? frameSeq : frameSeq - 1n),
    });
    const base = SHM_HEADER_BYTES + slot * slotBytes;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        mem.set([Number(frameSeq), 10 + x, 20 + y, 255], base + y * stride + x * 4);
      }
    }
  };
  publish(0n);
  class Reader extends NativeSharedFramebufferReader {
    constructor() {
      super({
        platform: 'win32', koffi: { address: () => 1n },
        win32: {
          OpenFileMappingW: () => 1, MapViewOfFile: () => 1,
          CloseHandle() {}, UnmapViewOfFile() {},
          RtlMoveMemory(dst, src, length) {
            const start = Number(src - 1n);
            if (start >= SHM_HEADER_BYTES) transfers++;
            dst.set(mem.subarray(start, start + length));
          },
        },
      });
    }
  }
  const uploads = [];
  class Canvas {
    getContext() {
      return {
        texImage2D: (...args) => uploads.push(['allocate', args.at(-1)]),
        texSubImage2D: (...args) => uploads.push(['update', args.at(-1)]),
      };
    }
  }
  let bridge;
  const contextBridge = { exposeInMainWorld(_key, value) { bridge = value; } };
  vm.runInNewContext(fs.readFileSync(require.resolve('../src/preload.cjs'), 'utf8'), {
    process: { env: { USER: 'test' } },
    HTMLCanvasElement: Canvas,
    require(id) {
      if (id === 'electron') return { contextBridge, ipcRenderer: { sendSync: () => null } };
      if (id === './pose-shm-bridge.cjs') return require('../src/pose-shm-bridge.cjs');
      return { NativeSharedFramebufferReader: Reader };
    },
  });
  return { bridge, publish, transfers: () => transfers, uploads, canvas: new Canvas(), width, height, slotBytes };
}

test('preload uploads once per verified sequence without cloning pixels', () => {
  const { bridge, publish, transfers, canvas, uploads, width, height, slotBytes } = fixture(8);
  assert.ok(bridge.openDirectRenderShm(name, width, height, slotBytes).ok);
  assert.equal(bridge.pollRenderFrame(name, options, canvas), null);
  publish(1n);
  canvas.getContext = () => { throw new Error('untrusted page override'); };
  const first = bridge.pollRenderFrame(name, { ...options, replayIfNoNew: true }, canvas);
  assert.equal(first.textureUploaded, true);
  assert.equal(first.timestampNs, stamp(1n).toString());
  assert.equal(first.format, 'bgra8');
  assert.equal('pixels' in first, false);
  assert.equal(bridge.pollRenderFrame(name, options, canvas), null);
  publish(2n, 1);
  assert.equal(bridge.pollRenderFrame(name, options, canvas), null);
  assert.equal(transfers(), 1);
  publish(2n);
  const next = bridge.pollRenderFrame(name, { ...options, textureWidth: width, textureHeight: height }, canvas);
  assert.equal(next.textureUploaded, true);
  assert.equal(transfers(), 2);
  assert.deepEqual(uploads.map(([op, pixels]) => [op, pixels[0]]), [['allocate', 1], ['update', 2]]);
  bridge.closeDirectRenderShm(name);
  assert.equal(bridge.pollRenderFrame(name, { ...options, replayIfNoNew: true }, canvas), null);
});

test('direct polls keep consecutive frames across a 2/0 publication cadence and catch up after a stall', () => {
  const { bridge, publish, width, height, slotBytes } = fixture(8);
  assert.ok(bridge.openDirectRenderShm(name, width, height, slotBytes).ok);
  publish(1n);
  assert.equal(bridge.pollRenderFrame(name, options).seq, '1');
  for (let seq = 2n; seq <= 10n; seq += 2n) {
    publish(seq);
    publish(seq + 1n);
    const first = bridge.pollRenderFrame(name, options);
    assert.equal(first.seq, String(seq));
    assert.equal(first.pixels[0], Number(seq));
    assert.equal(bridge.pollRenderFrame(name, options).seq, String(seq + 1n));
  }
  assert.equal(bridge.pollRenderFrame(name, options), null);
  publish(15n);
  assert.equal(bridge.pollRenderFrame(name, options).seq, '15');
  publish(16n);
  publish(17n);
  assert.equal(bridge.pollRenderFrame(name, { ...options, replayIfNoNew: true }).seq, '17');
  bridge.closeDirectRenderShm(name);
});

test('preload does not call getContext on a page object masquerading as a canvas', () => {
  const { bridge, publish, width, height, slotBytes, uploads } = fixture(8);
  assert.ok(bridge.openDirectRenderShm(name, width, height, slotBytes).ok);
  publish(1n);
  const frame = bridge.pollRenderFrame(name, options, { getContext: () => assert.fail('unexpected callback') });
  assert.equal(frame.pixels[0], 1); // Existing raw fallback, never a pointer into mapped memory.
  assert.equal(uploads.length, 0);
  bridge.closeDirectRenderShm(name);
});

test('direct reads preserve packed rows, ping-pong buffers and the last complete frame', () => {
  const { bridge, publish, width, height, slotBytes } = fixture(12);
  assert.ok(bridge.openDirectRenderShm(name, width, height, slotBytes).ok);
  publish(1n);
  const first = bridge.pollRenderFrame(name, options);
  assert.equal(first.pixels.byteLength, width * height * 4);
  assert.deepEqual([...first.pixels.slice(-4)], [1, 11, 21, 255]);
  publish(2n);
  const second = bridge.pollRenderFrame(name, options);
  assert.notEqual(second.pixels, first.pixels);
  publish(3n);
  assert.equal(bridge.pollRenderFrame(name, options).pixels, first.pixels);
  assert.deepEqual([...second.pixels.slice(-4)], [2, 11, 21, 255]);
  bridge.closeDirectRenderShm(name);
});

test('v2 surfaces have independent read positions and reject stale stamps before upload', () => {
  const { bridge, publish, width, height, slotBytes, uploads, canvas } = fixture(8);
  assert.equal(bridge.openDirectRenderShm('not-a-render-surface', width, height, slotBytes).ok, false);
  assert.ok(bridge.openDirectRenderShm(name, width, height, slotBytes).ok);
  assert.ok(bridge.openDirectRenderShm(other, width, height, slotBytes).ok);
  publish(1n);
  assert.equal(bridge.pollRenderFrame(name, { ...options, switchEpoch: 18 }, canvas), null);
  assert.equal(bridge.pollRenderFrame(other, { ...options, minCameraSeq: 2 }, canvas), null);
  assert.equal(uploads.length, 0);
  publish(2n);
  assert.ok(bridge.pollRenderFrame(name, options, canvas).textureUploaded);
  assert.ok(bridge.pollRenderFrame(other, options, canvas).textureUploaded);
  assert.equal(bridge.pollRenderFrame(name, { ...options, replayIfNoNew: true, minCameraSeq: 3 }, canvas), null);
  assert.equal(uploads.length, 2);
  bridge.closeDirectRenderShm(name);
  publish(3n);
  assert.equal(bridge.pollRenderFrame(name, options), null);
  assert.equal(bridge.pollRenderFrame(other, options).seq, '3');
  bridge.closeDirectRenderShm(other);
  const unstamped = fixture(8, 1).bridge;
  assert.equal(unstamped.openDirectRenderShm(name, width, height, slotBytes).ok, false);
});

test('rejected readbacks cannot replay recycled pixels under an older camera stamp', () => {
  const { bridge, publish, width, height, slotBytes } = fixture(8);
  assert.ok(bridge.openDirectRenderShm(name, width, height, slotBytes).ok);
  const firstOnly = { ...options, maxCameraSeq: 1, replayIfNoNew: true };
  publish(1n);
  const first = bridge.pollRenderFrame(name, firstOnly);
  assert.equal(first.timestampNs, stamp(1n).toString());
  assert.equal(first.pixels[0], 1);
  assert.equal(bridge.pollRenderFrame(name, firstOnly).pixels[0], 1);
  for (const seq of [2n, 3n]) {
    publish(seq);
    assert.equal(bridge.pollRenderFrame(name, firstOnly), null);
  }
  assert.equal(bridge.pollRenderFrame(name, firstOnly), null);
  bridge.closeDirectRenderShm(name);
});
