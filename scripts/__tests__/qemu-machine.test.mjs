import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { qemuPlan } from '../build-qemu.mjs';
import { boards, native, probe, u32 } from './qemu-harness.mjs';

for (const rid of ['osx-arm64', 'linux-x64', 'win-x64']) {
  test('minimal native QEMU build for ' + rid, () => {
    const plan = qemuPlan(rid);
    assert.equal(plan.exe, rid === 'win-x64' ? 'qemu-system-arm.exe' : 'qemu-system-arm');
    assert.ok(plan.output.endsWith(path.join('build', 'qemu', rid)));
    assert.deepEqual(plan.configure.filter(k => k.startsWith('--target-list=')), ['--target-list=arm-softmmu']);
    for (const flag of ['--enable-tcg', '--without-default-devices', '--disable-plugins']) {
      assert.ok(plan.configure.includes(flag));
    }
  });
}

for (const board of boards) {
  const name = board.platform;
  test(name + ' native CPU, ID ROMs, WFI and startup peripheral selection', native, async t => {
    const manifest = structuredClone(board);
    const timer = manifest.peripherals.find(d => d.kind === 'timer');
    timer.enabled = false;
    // Deliberately unsupported device confirms disabled descriptors are not parsed or mounted.
    manifest.peripherals.push({ kind: 'unused', enabled: false });
    const { register, read, write, step } = await probe(t, manifest);
    const debug = board.memory.find(m => m.name === 'dbgmcu');
    const nvic = board.peripherals.find(d => d.kind === 'nvic');
    assert.equal(await register(nvic.base + 0xd00), board.cpuId);
    assert.equal(await register(nvic.base + 0xd90) >>> 8 & 255, board.mpuRegions);
    assert.equal(await register(debug.base), board.debugId);
    assert.deepEqual(await read(board.uidAddress, 12), Buffer.concat(board.uid.map(u32)));
    assert.equal((await read(board.flashSizeAddress, 2)).readUInt16LE(), board.sectorSizesKiB.reduce((x, y) => x + y));
    for (const address of [debug.base, board.uidAddress, board.flashSizeAddress]) {
      const saved = await read(address, 2);
      await write(address, Buffer.alloc(2)).catch(e => assert.match(e.message, /Write failed/));
      assert.deepEqual(await read(address, 2), saved);
    }
    await assert.rejects(register(timer.base + 0x2c), /Read failed/);
    const first = await step();
    const second = await step();
    assert.ok(first.instructions <= 3, 'the WFI loop must warp to the boundary');
    assert.equal(first.instructions, second.instructions);
  });

  test(name + ' precise CYCCNT at successive loads inside one translation block', native, async t => {
    const dwt = board.peripherals.find(d => d.kind === 'dwt');
    const nvic = board.peripherals.find(d => d.kind === 'nvic');
    const ram = board.memory.find(m => m.name === 'axiSram' || m.name === 'sram');
    const code = Buffer.concat([Buffer.from([
      4, 0x48, 5, 0x49,       // ldr r0, =CYCCNT; ldr r1, =samples
      2, 0x68, 0x0a, 0x60,   // ldr r2, [r0]; str r2, [r1]
      2, 0x68, 0x4a, 0x60,   // ldr r2, [r0]; str r2, [r1, #4]
      2, 0x68, 0x8a, 0x60,   // ldr r2, [r0]; str r2, [r1, #8]
      0x30, 0xbf, 0xfd, 0xe7, // wfi; b .-2
    ]), u32(dwt.base + 4), u32(ram.base)]);
    const { register, read, step } = await probe(t, board, { store: { code } });
    await register(nvic.base + 0xdfc, 1 << 24);
    if (dwt.lockAccess) await register(dwt.base + 0xfb0, 0xc5acce55);
    await register(dwt.base, 1);
    const tick = await step();
    assert.equal(tick.instructions, 9);
    const samples = await read(ram.base, 12);
    assert.deepEqual([0, 4, 8].map(i => samples.readUInt32LE(i)),
      [3, 5, 7].map(n => Math.floor(n * board.frequency / (board.defaultMips * 1e6))));
    assert.equal(await register(dwt.base + 4), board.frequency / 1000);
  });

  test(name + ' flash sectors persist across exits and support board erase', native, async t => {
    const controller = board.peripherals.find(p => p.kind === 'flash');
    const flash = board.memory.find(m => m.name === 'flash');
    const addr = flash.base + flash.size - 4;
    const cr = controller.base + (controller.revision === 2 ? 12 : 16);
    const pg = controller.revision === 2 ? 2 : 1;
    const image = await probe(t, board);
    const file = path.join(image.dir, 'flash_nv.bin');
    assert.equal(await image.register(addr), 0xffffffff);
    await image.register(addr, 0);
    assert.equal(await image.register(addr), 0xffffffff, 'locked flash');
    await image.register(controller.base + 4, 0x45670123);
    await image.register(controller.base + 4, 0xcdef89ab);
    await image.register(cr, pg);
    await image.register(addr, 0x11223344);
    await image.register(addr, 0xffffffff);
    assert.equal(await image.register(addr), 0x11223344, 'program cannot set erased bits');
    await image.register(cr, 0);
    await image.step();
    assert.equal(fs.readFileSync(file).subarray(0, 4).toString(), 'SMF1');
    await image.close();
    const reboot = await probe(t, board, { directory: image.dir });
    assert.equal(await reboot.register(addr), 0x11223344);
    await reboot.register(controller.base + 4, 0x45670123);
    await reboot.register(controller.base + 4, 0xcdef89ab);
    const sector = board.sectorSizesKiB.length - 1;
    await reboot.register(cr, controller.revision === 2 ? 0x84 | (sector << 8) : 0x10002 | (sector << 3));
    assert.equal(await reboot.register(addr), 0xffffffff, 'sector erase');
    await reboot.step();
    assert.equal(await reboot.select(0xc0), 1);
    assert.equal(await reboot.register(addr), 0xffffffff);
    assert.equal(fs.existsSync(file), false);
    await reboot.close();
  });

  const spi = board.peripherals.find(p => p.kind === 'octospi');
  if (spi) test(name + ' OCTOSPI W25Q64 JEDEC, program, erase and cold restart', native, async t => {
    const b = spi.base;
    const address = 0x345678;
    async function command(chip, opcode, len = 0, addr) {
      await chip.register(b + 0x100, 1 | (len ? 1 << 24 : 0) | (addr == null ? 0 : 0x100));
      await chip.register(b + 0x40, len ? len - 1 : 0);
      await chip.register(b + 0x110, opcode);
      if (addr != null) await chip.register(b + 0x48, addr);
    }
    const first = await probe(t, board);
    const file = path.join(first.dir, 'w25q64.bin');
    await command(first, 0x9f, 3);
    assert.equal(await first.register(b + 0x50), 0x1740ef);
    await command(first, 6);
    await command(first, 2, 4, address);
    await first.register(b + 0x50, 0x25f03812);
    await first.step();
    assert.equal(fs.statSync(file).size, 8 * 1024 * 1024);
    await first.close();
    const reboot = await probe(t, board, { directory: first.dir });
    await command(reboot, 3, 4, address);
    assert.equal(await reboot.register(b + 0x50), 0x25f03812);
    await command(reboot, 6);
    await command(reboot, 0x20, 0, address);
    await command(reboot, 3, 4, address);
    assert.equal(await reboot.register(b + 0x50), 0xffffffff);
    await reboot.step();
    assert.equal(fs.readFileSync(file).readUInt32LE(address), 0xffffffff);
    assert.equal(await reboot.select(0xc0), 1);
    assert.equal(fs.existsSync(file), false);
    await reboot.close();
  });
}
