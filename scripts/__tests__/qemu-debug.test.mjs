import assert from 'node:assert/strict';
import { once } from 'node:events';
import net from 'node:net';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { boards, native, probe, stream, u32 } from './qemu-harness.mjs';

const host = '127.0.0.1';
const board = boards[0];
const address = board.memory.find(m => m.name === 'sram' || m.name === 'axiSram').base;
const sample = Buffer.alloc(65535);
for (let i = 0; i < sample.length; ++i) sample[i] = (i * 157 + (i >>> 8)) & 255;
const u16 = n => Buffer.from([n, n >>> 8]);
const status = Buffer.from([0]);

async function checkProgress(target, bytes) {
  // The debugger is not consuming replies. The MCU and a second debug
  // connection must still make progress before that reader is unblocked.
  await delay(30);
  const watchdog = new AbortController();
  const expired = delay(900, false, { signal: watchdog.signal });
  const advance = async () => {
    for (let i = 0; i < 8; ++i) await target.step();
    assert.ok((await target.read(address, bytes.length)).equals(bytes));
    return true;
  };
  try {
    assert.ok(await Promise.race([advance(), expired]), 'slow debugger blocked Wire or another SWD client');
  } finally {
    watchdog.abort();
  }
}

function stalled(port) {
  const socket = net.createConnection({ host, port, highWaterMark: 1024 });
  socket.setNoDelay();
  socket.pause();
  const firstByte = once(socket, 'readable', { signal: AbortSignal.timeout(3000) });
  return { socket, firstByte };
}

async function openTcl(target, fallback = 0) {
  target.debug.send(Buffer.from([5]), u16(0), u16(fallback));
  assert.deepEqual(await target.debug.read(1), status);
  return (await target.debug.read(4)).readUInt32LE();
}

function hotRead() {
  const cmd = 'set _ep_rc [catch {emberprobe_read_scatter {' + address + ' 8 4096}} _ep_msg]; '
    + 'if {$_ep_rc} {set _ep_out "EP_ERR:${_ep_msg}"} else {set _ep_out "EP_OK:${_ep_msg}"}; '
    + 'return -code exit $_ep_out\x1a';
  return {
    request: Buffer.from(cmd),
    reply: Buffer.from('EP_OK:' + sample.subarray(0, 4096).toString('hex') + '\x1a'),
  };
}

test('SWD segmented maximum write and pipelined reads keep Wire running during backpressure', native, async t => {
  const target = await probe(t, board);
  target.debug.send(Buffer.from([2]), u32(address).subarray(0, 2));
  await delay(3);
  target.debug.send(u32(address).subarray(2), u16(sample.length), sample.subarray(0, 4017));
  await delay(3);
  target.debug.send(sample.subarray(4017));
  assert.deepEqual(await target.debug.read(1), status);
  const { socket, firstByte } = stalled(target.swdPort);
  const request = Buffer.concat([Buffer.from([1]), u32(address), u16(sample.length)]);
  const response = Buffer.concat([status, sample]);
  try {
    socket.write(Buffer.concat(Array(192).fill(request)));
    await firstByte;
    await checkProgress(target, sample);
    const reader = stream(socket);
    for (let i = 0; i < 192; ++i) {
      assert.ok((await reader.read(response.length)).equals(response), 'SWD reply ' + i);
    }
    reader.send(Buffer.from([8, 9]));
    assert.deepEqual(await reader.read(2), Buffer.from([0, 0]));
  } finally {
    socket.destroy();
  }
});

test('FastTcl pipelined scatter replies resume after the client stops reading', native, async t => {
  const target = await probe(t, board);
  await target.write(address, sample);
  const { socket, firstByte } = stalled(await openTcl(target));
  const { request, reply } = hotRead();
  try {
    socket.write(request.subarray(0, 7));
    await delay(3);
    socket.write(Buffer.concat([request.subarray(7), ...Array(1023).fill(request)]));
    await firstByte;
    await checkProgress(target, sample);
    const reader = stream(socket);
    for (let i = 0; i < 1024; ++i) {
      assert.ok((await reader.read(reply.length)).equals(reply), 'Tcl reply ' + i);
    }
    reader.send(request);
    assert.ok((await reader.read(reply.length)).equals(reply));
  } finally {
    socket.destroy();
  }
});

test('FastTcl fallback streams through stalled peers and preserves mixed command order', native, async t => {
  const target = await probe(t, board);
  await target.write(address, sample);
  const server = net.createServer({ pauseOnConnect: true });
  server.listen(0, host);
  await once(server, 'listening');
  const accepted = once(server, 'connection', { signal: AbortSignal.timeout(3000) });
  const { socket, firstByte } = stalled(await openTcl(target, server.address().port));
  const { request, reply } = hotRead();
  const command = Buffer.concat([Buffer.alloc(900 * 1024, 0x43), Buffer.from([0x1a])]);
  let shell;
  try {
    socket.write(Buffer.concat([command, request]));
    [shell] = await accepted;
    await checkProgress(target, sample);
    const reader = stream(shell);
    assert.ok((await reader.read(command.length)).equals(command));
    const chunk = Buffer.alloc(32768, 0x61);
    shell.write(Buffer.concat([...Array(256).fill(chunk), Buffer.from([0x1a])]));
    await firstByte;
    await checkProgress(target, sample);
    const client = stream(socket);
    for (let i = 0; i < 256; ++i) {
      assert.ok((await client.read(chunk.length)).equals(chunk), 'fallback chunk ' + i);
    }
    assert.deepEqual(await client.read(1), Buffer.from([0x1a]));
    assert.ok((await client.read(reply.length)).equals(reply));
  } finally {
    socket.destroy();
    shell?.destroy();
    server.close();
  }
});

test('reselecting a target cancels outstanding SWD and Tcl writes before the next probe', native, async t => {
  const target = await probe(t, board);
  await target.write(address, sample);
  const tcl = stalled(await openTcl(target));
  const swd = stalled(target.swdPort);
  const request = Buffer.concat([Buffer.from([1]), u32(address), u16(sample.length)]);
  let replacement;
  try {
    swd.socket.write(Buffer.concat(Array(192).fill(request)));
    tcl.socket.write(Buffer.concat(Array(1024).fill(hotRead().request)));
    await Promise.all([swd.firstByte, tcl.firstByte]);
    await checkProgress(target, sample);
    const port = await target.select(0);
    replacement = net.createConnection(port, host);
    const client = stream(replacement);
    client.send(request);
    assert.deepEqual(await client.read(1), status);
    assert.ok((await client.read(sample.length)).equals(sample));
    client.send(Buffer.from([8]));
    assert.deepEqual(await client.read(1), status);
    const held = await target.step({ fragment: true });
    assert.equal(held.offline, true);
    const next = await target.step({ fragment: true });
    assert.equal(next.instructions, held.instructions);
    client.send(Buffer.from([9]));
    assert.deepEqual(await client.read(1), status);
    assert.equal((await target.step()).offline, false);
    // Verify SWD opcode 14 returns board debug profile JSON directly from QEMU memory.
    client.send(Buffer.from([14]));
    assert.deepEqual(await client.read(1), status);
    let len = 0, shift = 0;
    for (;;) {
      const ch = (await client.read(1))[0];
      len |= (ch & 127) << shift;
      if (ch < 128) break;
      shift += 7;
    }
    const meta = JSON.parse((await client.read(len)).toString('utf8'));
    assert.equal(meta.platform, board.platform);
    assert.equal(meta.debugTarget, board.debugTarget);
    assert.deepEqual(meta.sectorSizesKiB, board.sectorSizesKiB);
  } finally {
    tcl.socket.destroy();
    swd.socket.destroy();
    replacement?.destroy();
  }
});
