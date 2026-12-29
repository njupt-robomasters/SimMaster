import assert from 'node:assert/strict';
import { test } from 'node:test';
import { boards, elfImage, native, probe, u32 } from './qemu-harness.mjs';

for (const board of boards) {
  test(board.platform + ' profiling preserves WFI and the Wire watcher across 1000 steps', native, async t => {
    const target = await probe(t, board, { profile: true });
    for (let i = 0; i < 1000; ++i) {
      if (i === 73 || i === 390) {
        target.debug.send(Buffer.from([i === 73 ? 8 : 9]));
        assert.equal((await target.debug.read(1))[0], 0);
      }
      const frame = await target.step({ fragment: i % 251 === 0 });
      assert.equal(frame.instructions, 1);
      assert.equal(frame.offline, i >= 73 && i < 390);
    }
    await target.close();
    const prefix = 'SIMMASTER_QEMU_PROFILE ';
    const rows = target.stderr.join('').split(/\r?\n/).filter(s => s.startsWith(prefix));
    assert.equal(rows.length, 1);
    const record = JSON.parse(rows[0].slice(prefix.length));
    assert.equal(record.tick, 1000);
    assert.equal(record.instructions, 1);
    assert.equal(record.send[0], 1 + 2 * 1000);
    assert.ok(record.poll[0] > 0);
    // Windows may suspend and restore the read watcher on four split requests.
    assert.ok(record.fd[0] >= 1 && record.fd[0] <= 1 + 2 * 4);
  });

  test(board.platform + ' WFI skips multiple non-waking CAN events up to the fence', native, async t => {
    const { register, step } = await probe(t, board);
    const dwt = board.peripherals.find(p => p.kind === 'dwt');
    const nvic = board.peripherals.find(p => p.kind === 'nvic');
    await register(nvic.base + 0xdfc, 1 << 24);
    if (dwt.lockAccess) await register(dwt.base + 0xfb0, 0xc5acce55);
    await register(dwt.base, 1);
    // A sleeping controller observes bus traffic without asserting RX IRQ.
    const can = Array.from({ length: 9 }, (_, i) => ({ port: 0, id: i, data: Buffer.alloc(8) }));
    for (let i = 1; i <= 16; ++i) {
      const frame = await step({ can, fragment: i === 4 });
      assert.equal(frame.instructions, 1);
      assert.equal(await register(dwt.base + 4), i * board.frequency / 1000);
    }
  });

  test(board.platform + ' busy CPU observes exact quanta across SWD stops and reset', native, async t => {
    const code = [0, 0x20, 1, 0x30, 0xfd, 0xe7]; // movs r0,#0; adds r0,#1; b .-2
    const { debug, step } = await probe(t, board, { store: { code } });
    const command = async (...bytes) => {
      debug.send(Buffer.from(bytes));
      assert.equal((await debug.read(1))[0], 0);
    };
    const budget = board.defaultMips * 1000;
    let active = 0;
    for (let i = 0; i < 32; ++i) {
      if (i === 7) await command(8);
      if (i === 11) await command(9);
      const frame = await step({ fragment: i % 7 === 0 });
      const held = i >= 7 && i < 11;
      if (!held) ++active;
      assert.equal(frame.offline, held);
      assert.equal(frame.instructions, active * budget);
    }
    await command(7, 0); // reset halt
    assert.equal((await step()).offline, true);
    await command(11);
    await command(11);
    await command(10, 0, 0);
    assert.equal((await debug.read(4)).readUInt32LE(), 1);
    const held = await step();
    assert.equal(held.offline, true);
    await command(9);
    const resumed = await step({ fragment: true });
    assert.equal(resumed.offline, false);
    assert.equal(resumed.instructions - held.instructions, budget);
  });

  test(board.platform + ' in-block CAN reads preserve values and exact instruction count', native, async t => {
    const ram = board.memory.find(m => m.name === 'axiSram' || m.name === 'sram');
    const port = board.peripherals.find(p => p.kind === 'can' || p.kind === 'fdcan');
    const address = port.base + (port.kind === 'can' ? 8 : 4);
    const code = Buffer.concat([Buffer.from([
      3, 0x48, 4, 0x49,       // ldr r0,=status; ldr r1,=samples
      2, 0x68, 0x0a, 0x60,   // ldr r2,[r0]; str r2,[r1]
      2, 0x68, 0x4a, 0x60,   // ldr r2,[r0]; str r2,[r1,#4]
      0x30, 0xbf, 0xfd, 0xe7, // wfi; b .-2
    ]), u32(address), u32(ram.base)]);
    const { register, step, read } = await probe(t, board, { store: { code } });
    const value = await register(address);
    assert.notEqual(value, 0);
    assert.equal((await step()).instructions, 7);
    assert.deepEqual(await read(ram.base, 8), Buffer.concat([u32(value), u32(value)]));
    assert.equal((await step()).instructions, 7);
  });

  test(board.platform + ' SysTick wraps and ICSR match ordinary MMIO at each load', native, async t => {
    const ram = board.memory.find(m => m.name === 'axiSram' || m.name === 'sram');
    const nvic = board.peripherals.find(p => p.kind === 'nvic');
    const base = nvic.base + 0x10;
    const code = Buffer.concat([Buffer.from([
      9, 0x48, 10, 0x49, 10, 0x4c, // r0 = SysTick, r1 = samples, r4 = ICSR
      32, 0x23,                     // movs r3,#32
      0x42, 0x68, 0x0a, 0x60,       // RVR
      0x82, 0x68, 0x4a, 0x60,       // CVR
      0x82, 0x68, 0x8a, 0x60,       // CVR again within the same TB
      0x22, 0x68, 0xca, 0x60,       // ICSR
      16, 0x31, 1, 0x3b, 0xf4, 0xd1, // adds r1,#16; subs r3,#1; bne loop
      0, 0x22, 2, 0x60,             // disable SysTick
      0x30, 0xbf, 0xfd, 0xe7, 0, 0xbf,
    ]), u32(base), u32(ram.base), u32(nvic.base + 0xd04)]);
    const sample = async trace => {
      const target = await probe(t, board, { store: { code }, trace });
      await target.register(base + 4, 71);
      await target.register(base + 8, 0);
      await target.register(base, 5);
      assert.equal((await target.step()).instructions, 4 + 32 * 11 + 3);
      const bytes = await target.read(ram.base, 32 * 16);
      await target.close();
      assert.equal(bytes.readUInt32LE(), 71);
      assert.notEqual(bytes.readUInt32LE(4), bytes.readUInt32LE(8));
      return bytes;
    };
    // Tracing routes every load through QEMU's normal I/O recompile path.
    assert.deepEqual(await sample(false), await sample(true));
  });

  test(board.platform + ' ICSR tracks disabled pending IRQs, nested handlers and reset', native, async t => {
    const { base } = board.peripherals.find(p => p.kind === 'nvic');
    const { register, debug } = await probe(t, board);
    const pending = 1 << 22;
    const toBase = 1 << 11;
    const summary = async () => (await register(base + 0xd04)) & (pending | toBase);
    assert.equal(await summary(), toBase);
    await register(base + 0x200, 1); // NVIC_ISPR0, disabled external IRQ
    assert.equal(await summary(), pending | toBase);
    await register(base + 0x280, 1); // NVIC_ICPR0
    assert.equal(await summary(), toBase);
    await register(base + 0xd24, 3); // SHCSR, MemManage and BusFault active
    assert.equal(await summary(), 0);
    await register(base + 0xd24, 1);
    assert.equal(await summary(), toBase);
    await register(base + 0x200, 1);
    assert.equal(await summary(), pending | toBase);
    debug.send(Buffer.from([7, 0]));
    assert.equal((await debug.read(1))[0], 0);
    assert.equal(await summary(), toBase);
  });

  test(board.platform + ' reprogramming invalidates in-block clock sample positions', native, async t => {
    const dwt = board.peripherals.find(p => p.kind === 'dwt');
    const nvic = board.peripherals.find(p => p.kind === 'nvic');
    const ram = board.memory.find(m => m.name === 'axiSram' || m.name === 'sram');
    const target = await probe(t, board);
    let executed = 0;
    for (const padding of [0, 7, 2, 5, 0]) {
      // The first load has an identical prefix, but the block length changes.
      const code = Buffer.alloc(40);
      code.set([7, 0x48, 8, 0x49, 2, 0x68, 0x0a, 0x60]);
      for (let i = 0; i < padding; ++i) code.set([0, 0xbf], 8 + i * 2);
      code.set([2, 0x68, 0x4a, 0x60, 0x30, 0xbf, 0xfd, 0xe7], 8 + padding * 2);
      code.set(u32(dwt.base + 4), 32);
      code.set(u32(ram.base), 36);
      const elf = elfImage(board, { code });
      target.debug.send(Buffer.from([6, 1]), u32(elf.length), elf);
      assert.equal((await target.debug.read(1))[0], 0);
      await target.register(nvic.base + 0xdfc, 1 << 24);
      if (dwt.lockAccess) await target.register(dwt.base + 0xfb0, 0xc5acce55);
      await target.register(dwt.base, 1);
      executed += 7 + padding;
      assert.equal((await target.step()).instructions, executed);
      const samples = await target.read(ram.base, 8);
      assert.deepEqual([samples.readUInt32LE(0), samples.readUInt32LE(4)],
        [3, 5 + padding].map(n => Math.floor(n * board.frequency / (board.defaultMips * 1e6))));
    }
  });

  const spi = board.peripherals.find(p => p.kind === 'spi' && p.revision === 1);
  if (spi) test(board.platform + ' DR consumes FIFO and the next SR read clears OVR exactly once', native, async t => {
    const ram = board.memory.find(m => m.name === 'sram');
    const code = Buffer.concat([Buffer.from([
      5, 0x48, 6, 0x49,          // ldr r0,=SPI_SR; ldr r1,=samples
      2, 0x68, 0x0a, 0x60,      // SR before DR
      0x42, 0x68, 0x4a, 0x60,   // DR
      2, 0x68, 0x8a, 0x60,      // SR clears OVR on read
      2, 0x68, 0xca, 0x60,      // SR after acknowledgement
      0x30, 0xbf, 0xfd, 0xe7,
    ]), u32(spi.base + 8), u32(ram.base)]);
    const { register, step, read } = await probe(t, board, { store: { code } });
    for (let i = 0; i < 3; ++i) await register(spi.base + 12, i);
    assert.equal((await step()).instructions, 11);
    const result = await read(ram.base, 16);
    assert.deepEqual([0, 4, 8, 12].map(i => result.readUInt32LE(i)), [0x43, 0xffff, 0x42, 2]);
  });
}
