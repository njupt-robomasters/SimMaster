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

  if (!ram) continue;
  const ispr = board.peripherals.find(p => p.kind === 'nvic').base + 0x200;
  test(board.platform + ' equal-ID same-epoch CAN fragments retain byte-stream order', native, async t => {
    const { register, can, step, read } = await probe(t, board);
    const { base } = can[0];
    const data = [Buffer.alloc(8, 0xf5), Buffer.alloc(8, 0x45), Buffer.alloc(3, 0x05)];
    await register(base + 0xa0, (8 << 16) | 0x100);
    await register(base + 0xc0, 1 << 16);
    await register(base + 0x18, 0);
    // All three fragments of each stream have the same arbitration field.
    // Neither DLC nor payload participates in CAN arbitration.
    for (const bytes of data) {
      await register(ram.base, 0x123 << 18);
      await register(ram.base + 4, bytes.length << 16);
      await register(ram.base + 8, bytes[0] * 0x01010101);
      await register(ram.base + 12, bytes[0] * 0x01010101);
      await register(base + 0xd0, 1);
    }
    const { arrivals } = await step({ can: data.map(bytes => ({ port: 0, id: 0, data: bytes })) });
    assert.deepEqual(arrivals.map(f => f.data), data, 'TX fragments');
    for (const [i, bytes] of data.entries()) {
      assert.deepEqual(await read(ram.base + 0x108 + 16 * i, bytes.length), bytes, 'RX fragment ' + i);
    }
  });

  test(board.platform + ' FDCAN TX events, watermark, overflow and acknowledgements', native, async t => {
    const { register, can, step } = await probe(t, board);
    const { base, irq } = can[0];
    const slot = ram.base + 0x200;
    const events = ram.base + 0x80;
    await register(base + 0xc0, (1 << 16) | 0x200);
    await register(base + 0xf0, (1 << 24) | (2 << 16) | 0x80);
    await register(base + 0x54, 0x1000);
    await register(base + 0x58, 0x1000);
    await register(base + 0x5c, 3);
    await register(base + 0x18, 0);
    async function send(id, marker, request = true) {
      await register(slot, id << 18);
      await register(slot + 4, (marker << 24) | (request ? 1 << 23 : 0) | (4 << 16));
      await register(slot + 8, marker);
      await register(base + 0xd0, 1);
    }
    await send(0x303, 7, false);
    assert.equal(await register(base + 0xf4), 0, 'no event requested');
    await send(0x301, 0xa5);
    assert.equal(await register(base + 0xf4), 0x10001);
    assert.equal(await register(events), 0x301 << 18);
    assert.equal(await register(events + 4), 0xa5440000);
    assert.equal((await register(base + 0x50)) & 0xf000, 0x3000);
    for (const [line, n] of irq.entries()) {
      const pending = await register(ispr + (n >>> 5) * 4);
      assert.equal((pending >>> (n % 32)) & 1, line, 'TX event routed to line 1');
    }
    await send(0x302, 0xb6);
    await send(0x304, 0xc7);
    assert.equal(await register(base + 0xf4), 0x3000002);
    assert.equal((await register(base + 0x50)) & 0xf000, 0xf000);
    assert.equal(await register(events + 8), 0x302 << 18);
    assert.equal(await register(events), 0x301 << 18, 'full FIFO must preserve oldest event');
    await register(base + 0x50, 0xf000);
    await register(base + 0xf8, 0);
    assert.equal(await register(base + 0xf4), 0x101);
    await register(base + 0xf8, 1);
    assert.equal(await register(base + 0xf4), 0);
    const { arrivals } = await step();
    assert.deepEqual(arrivals.map(f => f.id), [0x301, 0x302, 0x303, 0x304]);
  });

  test(board.platform + ' FDCAN dedicated buffers, high priority and global filters', native, async t => {
    const { register, can, step } = await probe(t, board);
    const { base, irq } = can.at(-1);
    const port = can.length - 1;
    const buffer = ram.base + 0x100 + 35 * 16;
    const fifo = ram.base + 0x800;
    await register(base + 0x80, 0x28); // reject non-matching standard + extended
    await register(base + 0x84, (1 << 16) | 0x40);
    await register(base + 0x88, (1 << 16) | 0x48);
    await register(base + 0x90, 0x1ffffff0);
    await register(base + 0xac, 0x100);
    await register(base + 0xb0, (4 << 16) | 0x800);
    await register(ram.base + 0x40, (7 << 27) | (0x201 << 16) | 35);
    await register(ram.base + 0x48, (6 << 29) | 0x12340);
    await register(ram.base + 0x4c, 0x12340);
    await register(base + 0x54, 1 << 19); // dedicated receive interrupt
    await register(base + 0x5c, 1);
    await register(base + 0x18, 0);
    await step({ can: [
      { port, id: 0x201, data: u32(0x1234) },
      { port, id: 0x202, data: u32(0x4321) },
      { port, id: 0x1234f, extended: 1, data: u32(0x5678) },
    ] });
    assert.equal(await register(buffer), 0x201 << 18);
    assert.equal(await register(buffer + 8), 0x1234);
    assert.equal(await register(base + 0x9c), 8);
    assert.equal(await register(base + 0x50), (1 << 19) | 0x110);
    assert.equal(await register(base + 0x94), 0x80c0); // list 1, filter 0, FIFO1, slot 0
    assert.equal(await register(fifo), 0x4001234f);
    assert.equal(await register(fifo + 8), 0x5678);
    assert.ok((await register(ispr + (irq[0] >>> 5) * 4)) & (1 << (irq[0] % 32)));
    await step({ can: [{ port, id: 0x201, data: u32(0x2222) }] });
    assert.equal(await register(buffer + 8), 0x1234, 'occupied RX buffer is locked');
    await register(base + 0x9c, 8);
    await register(base + 0xb8, 0);
    await register(base + 0x50, 0xffffffff);
    await step({ can: [{ port, id: 0x201, data: u32(0x3333) }] });
    assert.equal(await register(buffer + 8), 0x3333);
    assert.equal(await register(base + 0x50), 1 << 19);
  });

  test(board.platform + ' CAN arbitration and serialisation span 1 ms boundaries without repeats', native, async t => {
    const { register, can, step } = await probe(t, board);
    const { base } = can[0];
    await register(base + 0xc0, 1 << 16);
    await register(base + 0x18, 0);
    await register(ram.base + 4, 8 << 16);
    const ids = Array.from({ length: 10 }, (_, i) => 0x210 + i);
    const ext = (ids.at(-1) << 18) | 0x1234;
    await register(ram.base, (1 << 30) | ext);
    await register(base + 0xd0, 1);
    for (const id of ids.slice().reverse()) {
      await register(ram.base, id << 18);
      await register(base + 0xd0, 1);
    }
    const first = await step();
    const second = await step();
    assert.equal(first.arrivals.length, 9);
    assert.equal(second.arrivals.length, 2);
    const all = first.arrivals.concat(second.arrivals);
    assert.deepEqual(all.map(f => f.id), [...ids, ext]);
    assert.deepEqual(all.map(f => f.time), [...ids.map((_, i) => (i + 1) * 111), 1241]);
    assert.deepEqual((await step()).arrivals, []);
  });
}
