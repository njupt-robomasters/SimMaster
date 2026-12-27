import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { boardDescriptionNames, renderBoardDescription } from '../board-repl.mjs';

const root = new URL('../../backend/SimMaster.Core/Boards/', import.meta.url);
for (const name of boardDescriptionNames()) {
  const file = name.replace(/\.repl$/, '.board.json');
  test('Renode platform follows hardware manifest ' + file, () => {
    const board = JSON.parse(fs.readFileSync(new URL(file, root), 'utf8'));
    const text = renderBoardDescription(board);
    assert.equal(name, board.platform + '.repl');
    assert.ok(text.includes('systickFrequency: ' + board.frequency));
    assert.ok(text.includes('frequency: ' + board.frequency));
    assert.ok(!text.includes('undefined'));
    for (const rcc of board.peripherals.filter(p => p.kind === 'rcc' && p.revision === 2)) {
      assert.ok(Number.isSafeInteger(rcc.hseFrequency) && rcc.hseFrequency > 0);
      assert.ok(text.includes('hseFrequency: ' + rcc.hseFrequency));
      const alternate = structuredClone(board);
      const oscillator = alternate.peripherals.find(p => p.name === rcc.name);
      oscillator.hseFrequency = 12345000;
      assert.ok(renderBoardDescription(alternate).includes('hseFrequency: 12345000'));
      delete oscillator.hseFrequency;
      assert.throws(() => renderBoardDescription(alternate), /hseFrequency/);
    }
    const ram = board.memory.find(m => m.name === 'flash');
    assert.equal(ram.size, board.sectorSizesKiB.reduce((sum, n) => sum + n * 1024, 0));
    for (const item of [...board.memory, ...board.peripherals]) {
      if (item.qemuOnly || (item.kind === 'syscfg' && item.revision === 1)) continue;
      assert.ok(text.includes((item.renode?.name ?? item.name) + ':'), item.name);
      assert.ok(text.includes('0x' + item.base.toString(16).toUpperCase()), item.name);
    }
    assert.deepEqual(board.highFreqTimerWhitelist, []);
    assert.ok(board.peripherals.every(p => p.enabled === true));
    assert.ok(board.peripherals.every(p => p.irq.every(n => Number.isInteger(n) && n >= 0)));
    for (const timer of board.peripherals.filter(p => p.kind === 'timer')) {
      assert.equal(timer.width === 32 ? 0xffffffff : 0xffff, timer.initialLimit, timer.name);
    }
    const otg = board.peripherals.find(p => p.kind === 'otg');
    const uart = board.peripherals.find(p => p.kind === 'uart');
    uart.irq[0] = 222;
    board.frequency = 123456789;
    otg.totalFifoWords = 555;
    const modified = renderBoardDescription(board);
    assert.ok(modified.includes('-> nvic@222'));
    assert.ok(modified.includes('systickFrequency: 123456789'));
    assert.ok(modified.includes('totalFifoWords: 555'));
    assert.throws(() => renderBoardDescription({
      ...board, peripherals: [{ kind: 'unknown', base: 0, size: 4, irq: [] }],
    }), /Unknown MCU device/);
  });
}
