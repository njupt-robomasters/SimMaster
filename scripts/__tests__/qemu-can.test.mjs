import assert from 'node:assert/strict';
import { test } from 'node:test';
import { boards, native, probe, u32 } from './qemu-harness.mjs';

for (const board of boards) {
  const bx = board.peripherals.find(p => p.kind === 'can' && !p.master);
  if (bx) test(board.platform + ' simultaneous bxCAN submissions arbitrate once at both endpoints', native, async t => {
    const base = bx.base;
    const ids = [0x501, 0x210]; // the second sender wins
    const peers = await Promise.all(ids.map(id => probe(t, board, {
      store: { address: base + 0x180, value: (id << 21) | 1 }, linked: 1,
    })));
    for (const [i, peer] of peers.entries()) {
      await peer.register(base, 0);
      await peer.register(base + 0x20c, 1); // 32-bit mask, FIFO0
      await peer.register(base + 0x21c, 1);
      await peer.register(base + 0x184, 4);
      await peer.register(base + 0x188, 0xabcdef00 | i);
    }
    const first = await Promise.all(peers.map(peer => peer.step()));
    for (const [i, state] of first.entries()) {
      assert.equal(state.arrivals.length, 0);
      assert.deepEqual(state.submitted, [{
        port: 0, id: ids[i], extended: 0, time: 0, data: u32(0xabcdef00 | i),
      }]);
    }
    const second = await Promise.all(peers.map((peer, i) => peer.step({ can: first[1 - i].submitted })));
    for (const [i, peer] of peers.entries()) {
      const { arrivals, submitted } = second[i];
      assert.equal(submitted.length, 0, 'forwarded frame must not be re-emitted');
      assert.equal(arrivals.length, 1);
      assert.equal(arrivals[0].id, ids[i]);
      assert.equal(arrivals[0].time, 1000 + (2 - i) * (47 + 4 * 8));
      assert.equal((await peer.register(base + 12)) & 3, 1);
      assert.equal((await peer.register(base + 0x1b0)) >>> 21, ids[1 - i]);
      assert.deepEqual(await peer.read(base + 0x1b8, 4), u32(0xabcdef00 | (1 - i)));
      await peer.register(base + 12, 0x20);
      const next = await peer.step();
      assert.equal(next.arrivals.length, 0);
      assert.equal(next.submitted.length, 0);
      assert.equal((await peer.register(base + 12)) & 3, 0, 'no delayed duplicate');
    }
  });

  const ram = board.memory.find(m => m.name === 'canMessageRAM');
  if (ram) test(board.platform + ' all FDCAN controllers share one 10 KiB RAM and independent FIFOs', native, async t => {
    assert.equal(ram.size, 10 * 1024);
    const { register, can, read, step } = await probe(t, board);
    const packets = [];
    const offset = i => ram.size - 64 * (i + 1);
    for (const [i, d] of can.entries()) {
      const rx = offset(i);
      const tx = rx + 32;
      await register(d.base + 0xa0, (2 << 16) | rx);
      await register(d.base + 0xc0, (1 << 16) | tx);
      await register(d.base + 0x18, 0);
      await register(ram.base + tx, (0x300 + i) << 18);
      await register(ram.base + tx + 4, 4 << 16);
      await register(ram.base + tx + 8, 0xcafe0000 | i);
      await register(d.base + 0xd0, 1);
      assert.equal(await register(d.base + 0xd8), 1);
      packets.push({ port: i, id: 0x01234560 | i, extended: 1, data: u32(0xdef10000 | i) });
    }
    const { arrivals } = await step({ can: packets });
    assert.equal(arrivals.length, can.length);
    for (const [i, d] of can.entries()) {
      const frame = arrivals.find(f => f.port === i);
      assert.equal(frame.id, 0x300 + i);
      assert.deepEqual(frame.data, u32(0xcafe0000 | i));
      const slot = ram.base + offset(i);
      assert.equal(await register(slot), packets[i].id | (1 << 30));
      assert.deepEqual(await read(slot + 8, 4), packets[i].data);
      assert.equal((await register(d.base + 0xa4)) & 0x7f, 1);
      await register(d.base + 0xa8, 0);
      assert.equal((await register(d.base + 0xa4)) & 0x7f, 0);
    }
  });
}
