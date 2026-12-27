import assert from 'node:assert/strict';
import { test } from 'node:test';
import { boards, native, probe } from './qemu-harness.mjs';

function dmaFor(board, peripheral, register) {
  const basic = peripheral.mux === 2;
  const bank = basic ? 2 : ((peripheral.dma ?? (peripheral.revision === 1 ? 2 : 1)) - 1);
  const dma = board.peripherals.find(d => d.bank === bank);
  const mux = board.peripherals.find(d => d.kind === 'dmamux' && (d.revision ?? 1) === (peripheral.mux ?? 1));
  const memory = board.memory.find(m => m.name === (basic ? 'sram4' : 'axiSram')) ??
    board.memory.find(m => m.name === 'sram');
  async function arm(tx, offset, ram, length) {
    const number = tx ? peripheral.tx : peripheral.rx;
    const index = mux ? Number(tx) : (number ?? (tx ? 3 : 0));
    if (mux) {
      assert.ok(Number.isInteger(number));
      await register(mux.base + ((basic ? 0 : bank * 8) + index) * 4, number);
    }
    const base = dma.base + (basic ? 8 + index * 20 : 16 + index * 24);
    const shift = basic ? index * 4 : [0, 6, 16, 22][index % 4];
    const status = dma.base + (!basic && index >= 4 ? 4 : 0);
    const flag = (basic ? 2 : 32) << shift;
    const clear = status + (basic ? 4 : 8);
    const irq = dma.irq[index];
    const pending = board.peripherals.find(d => d.kind === 'nvic').base + 0x200 + (irq >>> 5) * 4;
    const irqBit = 1 << (irq & 31);
    await register(base, 0);
    await register(clear, (basic ? 15 : 61) << shift);
    await register(pending + 0x80, irqBit);
    await register(base + 4, length);
    await register(base + 8, peripheral.base + offset);
    await register(base + 12, ram);
    await register(base, basic ? 0x83 | (tx ? 16 : 0) : 0x411 | (tx ? 64 : 0));
    return {
      remaining: () => register(base + 4),
      async done() {
        assert.equal((await register(base)) & 1, 0, peripheral.name + ' EN');
        assert.equal(await register(base + 4), 0, peripheral.name + ' NDTR');
        assert.ok((await register(status)) & flag, peripheral.name + ' TC');
        assert.ok((await register(pending)) & irqBit, peripheral.name + ' DMA IRQ ' + irq);
        await register(clear, flag);
        assert.equal((await register(status)) & flag, 0, peripheral.name + ' W1C');
      },
    };
  }
  return { arm, ram: memory.base + 0x400 };
}

for (const board of boards) {
  test(board.platform + ' all exposed UARTs transmit, receive to idle and rearm DMA', native, async t => {
    const { step, register, uarts, read, write } = await probe(t, board);
    for (const [port, uart] of uarts.entries()) {
      const { base } = uart;
      const v2 = uart.revision === 2;
      const { arm, ram } = dmaFor(board, uart, register);
      const cr1 = base + (v2 ? 0 : 12);
      const enable = v2 ? 0x1d : 0x201c;
      await register(cr1, enable & ~8);
      await register(base + (v2 ? 8 : 20), 0xc0);
      const data = Buffer.from([port, 0xc3, 0x5a, 0, 0x3a]);
      await write(ram + 64, data);
      const tx = await arm(true, v2 ? 0x28 : 4, ram + 64, data.length);
      assert.equal(await tx.remaining(), data.length, 'DMA waits until TE is set');
      await register(cr1, enable);
      await tx.done();
      const rx = await arm(false, v2 ? 0x24 : 4, ram, 16);
      const tick = await step({ uart: [{ port, data }] });
      assert.deepEqual(tick.serial, [{ port, data }], uart.name + ' TX');
      assert.equal(await rx.remaining(), 16 - data.length);
      assert.deepEqual(await read(ram, data.length), data);
      const status = base + (v2 ? 0x1c : 0);
      assert.ok((await register(status)) & 16, uart.name + ' IDLE');
      if (v2) await register(base + 0x20, 16);
      else await register(base + 4);
      assert.equal((await register(status)) & 16, 0);
      const next = await arm(false, v2 ? 0x24 : 4, ram + 32, data.length);
      await step({ uart: [{ port, data }] });
      await next.done();
      assert.deepEqual(await read(ram + 32, data.length), data, uart.name + ' rearm');
    }
  });

  test(board.platform + ' Wire v7 fragmented request and large UART response', native, async t => {
    const { step, register, uarts, write } = await probe(t, board);
    const peripheral = uarts[0];
    const v2 = peripheral.revision === 2;
    const { arm, ram } = dmaFor(board, peripheral, register);
    await register(peripheral.base + (v2 ? 0 : 12), v2 ? 9 : 0x2008);
    await register(peripheral.base + (v2 ? 8 : 20), 128);
    const data = Buffer.alloc(32768, 0xea);
    await write(ram, data);
    const expected = [];
    for (let i = 0; i < 8; ++i) {
      const tx = await arm(true, v2 ? 0x28 : 4, ram, data.length);
      await tx.done();
      expected.push({ port: 0, data });
    }
    // Exercise both a short header and a body exceeding the receive buffer.
    const uart = [{ port: 0, data: Buffer.alloc(16381) }];
    const reply = await step({ fragment: true, uart });
    assert.equal(reply.serial.length, expected.length);
    assert.ok(reply.serial.every((s, i) => s.port === expected[i].port && s.data.equals(expected[i].data)));
    assert.deepEqual((await step()).serial, []);
  });

  for (const spi of board.peripherals.filter(p => p.kind === 'spi')) {
    test(board.platform + ' ' + spi.name + ' DMA, IRQ flags and completion', native, async t => {
      const { step, register, read, write } = await probe(t, board);
      const { arm, ram } = dmaFor(board, spi, register);
      const { base } = spi;
      const v2 = spi.revision === 2;
      const imu = Buffer.from([2, 1, 4, 3, 6, 5, 12, 11, 14, 13, 16, 15]);
      await step({ imu });
      if (spi.sensor) {
        for (const name of ['accelCs', 'gyroCs']) {
          const pin = board.peripherals.find(p => p[name] != null);
          await register(pin.base + 0x18, 1 << pin[name]);
        }
        const cs = board.peripherals.find(p => p.accelCs != null);
        await register(cs.base + 0x18, 1 << (16 + cs.accelCs));
      }
      const buf = spi.sensor ? Buffer.from([0x92, 0, 0, 0, 0, 0, 0, 0]) : Buffer.alloc(384, 0x96);
      await write(ram, buf);
      const rx = spi.sensor ? await arm(false, v2 ? 0x30 : 0x0c, ram + 64, buf.length) : null;
      const tx = await arm(true, v2 ? 0x20 : 0x0c, ram, buf.length);
      assert.equal(await tx.remaining(), buf.length, 'DMA must wait for SPI');
      if (v2) {
        await register(base + 4, buf.length);
        await register(base + 8, 7 | (rx ? 3 : 2) << 14);
        await register(base, 0x201);
        assert.equal((await register(base + 0x14)) & 0x18, 0x18, 'EOT + TXTF');
        assert.equal((await register(base)) & 0x200, 0, 'CSTART');
      } else {
        await register(base + 4, rx ? 3 : 2);
        await register(base, 0x44);
        assert.equal((await register(base + 8)) & 0x82, 2, 'TXE, no BSY');
      }
      await tx.done();
      if (rx) {
        await rx.done();
        assert.deepEqual(await read(ram + 66, 6), imu.subarray(0, 6), 'BMI088 accel with dummy byte');
      }
    });
  }
}
