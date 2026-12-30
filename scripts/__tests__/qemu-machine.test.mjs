import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { checkQemuBuildPath, qemuPlan } from '../build-qemu.mjs';
import { boards, elfImage, native, probe, u32 } from './qemu-harness.mjs';

for (const rid of ['macos-arm64', 'linux-x64', 'windows-x64']) {
  test('minimal native QEMU build for ' + rid, () => {
    const plan = qemuPlan(rid);
    const base = rid === 'windows-x64' ? 'C:/work' : '/work';
    checkQemuBuildPath(base + '/单片机', rid);
    assert.throws(() => checkQemuBuildPath(base + '/source build', rid), /spaces or colons/);
    assert.throws(() => checkQemuBuildPath(base + '/source:build', rid), /spaces or colons/);
    assert.equal(plan.exe, rid === 'windows-x64' ? 'qemu-system-arm.exe' : 'qemu-system-arm');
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

  test(name + ' every optional peripheral can be removed before boot', native, async t => {
    const manifest = structuredClone(board);
    for (const d of manifest.peripherals) d.enabled = d.kind === 'nvic';
    const { uarts, can, register, step } = await probe(t, manifest);
    assert.deepEqual(uarts, []);
    assert.deepEqual(can, []);
    for (const d of manifest.peripherals) {
      // QEMU's ARMv7M maps the private peripheral bus independently of DWT.
      if (d.kind === 'nvic' || d.kind === 'dwt') continue;
      await assert.rejects(register(d.base), /Read failed/, d.name);
    }
    const state = await step();
    assert.deepEqual(state.arrivals, []);
    assert.deepEqual(state.serial, []);
    assert.equal(state.instructions, 1);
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

  test(name + ' DWT counter wraps at non-integer clocks across linked translation blocks', native, async t => {
    const manifest = { ...board, defaultMips: 97 };
    const dwt = board.peripherals.find(d => d.kind === 'dwt');
    const nvic = board.peripherals.find(d => d.kind === 'nvic');
    const ram = board.memory.find(m => m.name === 'axiSram' || m.name === 'sram');
    const code = Buffer.concat([Buffer.from([
      4, 0x48, 5, 0x49,       // ldr r0, =CYCCNT; ldr r1, =samples
      32, 0x23,               // movs r3, #32
      2, 0x68, 0x0a, 0x60,   // ldr r2, [r0]; str r2, [r1]
      4, 0x31, 1, 0x3b,      // adds r1, #4; subs r3, #1
      0xfa, 0xd1,             // bne to counter read
      0x30, 0xbf, 0xfd, 0xe7, // wfi; b .-2
    ]), u32(dwt.base + 4), u32(ram.base)]);
    const { register, read, step } = await probe(t, manifest, { store: { code } });
    const seed = 0xfffffff0;
    await register(nvic.base + 0xdfc, 1 << 24);
    if (dwt.lockAccess) await register(dwt.base + 0xfb0, 0xc5acce55);
    await register(dwt.base + 4, seed);
    await register(dwt.base, 1);
    assert.equal((await step()).instructions, 164);
    const samples = await read(ram.base, 128);
    for (let i = 0; i < 32; ++i) {
      const elapsed = Math.floor((4 + i * 5) * board.frequency / (manifest.defaultMips * 1e6));
      assert.equal(samples.readUInt32LE(4 * i), (seed + elapsed) >>> 0, 'iteration ' + i);
    }
    assert.equal(await register(dwt.base + 4), (seed + board.frequency / 1000) >>> 0);
  });

  test(name + ' oscillator switching and GPIO edges through SYSCFG, EXTI and NVIC', native, async t => {
    const byKind = kind => board.peripherals.find(d => d.kind === kind);
    const { register } = await probe(t, board);
    const clock = byKind('rcc');
    const power = byKind('pwr');
    const hsePll = (1 << 16) | (1 << 24);
    await register(clock.base, hsePll);
    assert.equal((await register(clock.base)) & (hsePll << 1), hsePll << 1);
    await register(clock.base, 1);
    assert.equal((await register(clock.base)) & (hsePll << 1), 0);
    if (power.revision === 2) assert.ok((await register(power.base + 0x18)) & 0x2000);

    const exti = byKind('exti');
    const pin = 7;
    const mask = 1 << pin;
    const v2 = exti.revision === 2;
    const pending = exti.base + (v2 ? 0x88 : 0x14);
    const gpio = board.peripherals.find(d => d.kind === 'gpio' && d.syscfg === 2);
    const irq = exti.irq[5]; // grouped lines 5 through 9
    const ispr = byKind('nvic').base + 0x200 + (irq >>> 5) * 4;
    const bit = 1 << (irq % 32);
    await register(exti.base + (v2 ? 0x80 : 0), mask);
    await register(exti.base + (v2 ? 0 : 8), mask);
    await register(exti.base + (v2 ? 4 : 12), mask);
    await register(gpio.base + 0x18, mask);
    assert.equal((await register(pending)) & mask, 0, 'unselected GPIO must not raise the line');
    await register(byKind('syscfg').base + 12, gpio.syscfg << 12);
    for (const high of [false, true]) {
      await register(gpio.base + 0x18, high ? mask : mask << 16);
      assert.equal((await register(gpio.base + 0x10)) & mask, high ? mask : 0, 'IDR');
      assert.ok((await register(pending)) & mask);
      assert.ok((await register(ispr)) & bit);
      await register(pending, mask);
      await register(ispr + 0x80, bit);
      assert.equal((await register(ispr)) & bit, 0);
    }
  });

  test(name + ' Wire UTF-8 paths preserve programmed firmware across a cold start and factory reset', native, async t => {
    const address = board.memory.find(m => m.name === 'sram' || m.name === 'axiSram').base;
    const store = { address, value: 0x12345678 };
    const factory = await probe(t, board, { store });
    assert.match(factory.dir, /qemu 测试-/);
    await factory.step();
    assert.equal(await factory.register(address), store.value);

    const programmed = 0xabcdef01;
    const elf = elfImage(board, { address, value: programmed });
    const override = path.join(factory.dir, 'firmware.elf');
    factory.debug.send(Buffer.from([6, 1]), u32(elf.length), elf);
    assert.deepEqual(await factory.debug.read(1), Buffer.from([0]));
    assert.deepEqual(fs.readFileSync(override), elf);
    await factory.step();
    assert.equal(await factory.register(address), programmed);
    await factory.close();

    const reboot = await probe(t, board, { directory: factory.dir, store });
    await reboot.step();
    assert.equal(await reboot.register(address), programmed);
    assert.equal(await reboot.select(0xa0), 1);
    assert.equal(fs.existsSync(override), false);
    await reboot.step();
    assert.equal(await reboot.register(address), store.value);
    await reboot.close();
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
    const v2 = controller.revision === 2;
    const eop = v2 ? 1 << 16 : 1;
    const sr = controller.base + (v2 ? 0x10 : 12);
    await image.register(cr, pg | (v2 ? 1 << 16 : 1 << 24));
    await image.register(addr, 0x11223344);
    const irq = controller.irq[0];
    const ispr = board.peripherals.find(d => d.kind === 'nvic').base + 0x200 + (irq >>> 5) * 4;
    assert.ok((await image.register(sr)) & eop, 'flash EOP');
    assert.ok((await image.register(ispr)) & (1 << (irq % 32)), 'flash IRQ');
    await image.register(controller.base + (v2 ? 0x14 : 12), eop);
    assert.equal((await image.register(sr)) & eop, 0);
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
