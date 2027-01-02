'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { McuPoseReader, resolvePosixTempDir } = require('../src/pose-shm-bridge.cjs');

function fixture() {
  const desc = { name: 'simmaster-pose-' + randomUUID().replaceAll('-', ''), version: 1, joints: ['yaw', 'pitch'] };
  const bytes = Buffer.alloc(832);
  [0x31504d53, 1, 384, 2].forEach((x, i) => bytes.writeUInt32LE(x, 4 * i));
  function publish(seq) {
    const low = Number(seq & 0xffffffffn);
    bytes.writeUInt32LE(low, 28);
    const start = 64 + (low & 1) * 384;
    bytes.writeDoubleLE(2.25, start);
    bytes.writeBigInt64LE(seq * 1000n, start + 8);
    bytes.writeInt32LE(103, start + 16);
    bytes.writeUInt32LE(1, start + 20);
    for (let i = 0; i < 15; i++) bytes.writeFloatLE(i - 7.5, start + 24 + i * 4);
    bytes.writeDoubleLE(Math.PI, start + 88);
    bytes.writeDoubleLE(-1, start + 96);
    bytes.writeBigUInt64LE(seq, 32);
  }
  return { desc, bytes, publish };
}

test('SMP1 emits Acquire barriers, retries concurrent writes, checks full sequence across low-word wrap and closes once', () => {
  const { bytes, desc, publish } = fixture();
  let closes = 0, change;
  const trace = [];
  const reader = new McuPoseReader(
    () => ({
      read(dst, off) {
        trace.push(off === 0 ? 'hdr' : 'slot');
        Buffer.from(dst.buffer, dst.byteOffset, dst.byteLength).set(bytes.subarray(off, off + dst.byteLength));
        if (off) change?.();
      },
      close() { closes++; },
    }),
    { memoryBarrier: () => trace.push('barrier') },
  );
  assert.equal(reader.open(desc), true);
  assert.equal(reader.poll(), null);
  publish(0xffffffffn);
  trace.length = 0;
  assert.deepEqual([...reader.poll()], [2.25, 4294967295000, 103, 1,
    ...Array.from({ length: 15 }, (_, i) => i - 7.5), Math.PI, -1]);
  assert.deepEqual(trace, ['hdr', 'barrier', 'slot', 'barrier', 'hdr']);

  change = () => { publish(0x100000000n); change = null; };
  assert.deepEqual([...reader.poll()], [2.25, 4294967296000, 103, 1,
    ...Array.from({ length: 15 }, (_, i) => i - 7.5), Math.PI, -1]);
  change = () => publish(bytes.readBigUInt64LE(32) + 0x100000000n);
  assert.equal(reader.poll(), null);
  change = null;
  bytes.writeUInt32LE(1, 28);
  assert.equal(reader.poll(), null);
  reader.close();
  reader.close();
  assert.equal(closes, 1);
  assert.equal(reader.poll(), null);
  assert.equal(reader.open({ ...desc, name: '../' + desc.name }), false);
  assert.equal(reader.open({ ...desc, joints: Array(33).fill('x') }), false);
});

test('resolvePosixTempDir matches C++ mapping.hpp (TMPDIR fallback /tmp, ignoring TMP/TEMP)', () => {
  assert.equal(resolvePosixTempDir({}), '/tmp');
  assert.equal(resolvePosixTempDir({ TMP: '/var/tmp', TEMP: '/other' }), '/tmp');
  assert.equal(resolvePosixTempDir({ TMPDIR: '/run/user/1000///', TMP: '/ignored' }), '/run/user/1000');
  assert.equal(resolvePosixTempDir({ TMPDIR: '/' }), '/');
});

test('SMP1 rejects invalid layout or joint count before reading either slot', t => {
  const { bytes, desc } = fixture();
  const warn = t.mock.method(console, 'warn', () => {});
  const close = t.mock.fn();
  const reader = new McuPoseReader(() => ({
    read(dst, off) {
      assert.equal(off, 0);
      Buffer.from(dst.buffer, dst.byteOffset, dst.byteLength).set(bytes.subarray(0, dst.byteLength));
    },
    close,
  }));
  for (const offset of [0, 4, 8, 12]) {
    bytes[offset] ^= 1;
    assert.equal(reader.open(desc), false);
    assert.equal(reader.poll(), null);
    bytes[offset] ^= 1;
  }
  assert.equal(close.mock.callCount(), 4);
  assert.equal(warn.mock.callCount(), 4);
});

test('Unix real file mapping rejects truncation, follows both slots and survives unlink',
  { skip: process.platform === 'win32' }, t => {
    const warn = t.mock.method(console, 'warn', () => {});
    const { bytes, desc, publish } = fixture();
    const file = path.join(resolvePosixTempDir(process.env), desc.name);
    const reader = new McuPoseReader();
    const fd = fs.openSync(file, 'wx', 0o600);
    try {
      fs.writeSync(fd, bytes, 0, 831, 0);
      assert.equal(reader.open(desc), false);
      assert.match(warn.mock.calls[0].arguments[1], /Invalid pose file/);
      publish(1n);
      fs.writeSync(fd, bytes, 0, bytes.length, 0);
      assert.equal(reader.open(desc), true);
      assert.equal(reader.poll()[1], 1000);
      publish(2n);
      fs.writeSync(fd, bytes, 0, bytes.length, 0);
      fs.unlinkSync(file);
      assert.equal(reader.poll()[1], 2000);
    } finally {
      reader.close();
      fs.closeSync(fd);
      if (fs.existsSync(file)) fs.unlinkSync(file);
    }
  });

test('Windows real named mapping follows the writer across low-word wrap',
  { skip: process.platform !== 'win32' }, () => {
    const { bytes, desc, publish } = fixture();
    const dll = require('koffi').load('kernel32.dll');
    const create = dll.func('void* __stdcall CreateFileMappingW(intptr_t, void*, uint32_t, uint32_t, uint32_t, str16)');
    const map = dll.func('void* __stdcall MapViewOfFile(void*, uint32_t, uint32_t, uint32_t, size_t)');
    const copy = dll.func('void __stdcall RtlMoveMemory(void*, void*, size_t)');
    const unmap = dll.func('int __stdcall UnmapViewOfFile(void*)');
    const close = dll.func('int __stdcall CloseHandle(void*)');
    const reader = new McuPoseReader();
    const handle = create(-1, null, 4, 0, bytes.length, desc.name);
    assert.ok(handle);
    const ptr = map(handle, 6, 0, 0, bytes.length);
    try {
      assert.ok(ptr);
      publish(0xffffffffn);
      copy(ptr, bytes, bytes.length);
      assert.ok(reader.open(desc));
      assert.equal(reader.poll()[1], 4294967295000);
      publish(0x100000000n);
      copy(ptr, bytes, bytes.length);
      assert.equal(reader.poll()[1], 4294967296000);
    } finally {
      reader.close();
      if (ptr) unmap(ptr);
      close(handle);
    }
  });
