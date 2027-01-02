#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { isMainModule } from './lib/cli.mjs';
import { lab, readJson, writeJson } from './mcu-lab.mjs';
import { compileFixture, mcuSources, runFixture, targets } from './mcu-fixture.mjs';

function linkEntry(src, dst, isDir) {
  if (isDir) {
    fs.symlinkSync(src, dst, process.platform === 'win32' ? 'junction' : 'dir');
    return;
  }
  try {
    fs.linkSync(src, dst);
  } catch {
    fs.copyFileSync(src, dst);
  }
}

/**
 * Create a lightweight overlay of `assets/` using junctions/symlinks for all
 * untouched directories so overriding one `local/ecu.json` never copies hundreds
 * of megabytes of arena GLBs, textures, and audio on NTFS.
 */
export function createAssetsOverlay(srcAssets, dstAssets, targetProfiles) {
  const profiles = new Set(targetProfiles);
  fs.rmSync(dstAssets, { recursive: true, force: true });
  fs.mkdirSync(dstAssets, { recursive: true });

  for (const entry of fs.readdirSync(srcAssets, { withFileTypes: true })) {
    const src = path.join(srcAssets, entry.name);
    const dst = path.join(dstAssets, entry.name);
    if (entry.name !== 'robots' || !entry.isDirectory()) {
      linkEntry(src, dst, entry.isDirectory());
      continue;
    }
    fs.mkdirSync(dst, { recursive: true });
    for (const robot of fs.readdirSync(src, { withFileTypes: true })) {
      const robotSrc = path.join(src, robot.name);
      const robotDst = path.join(dst, robot.name);
      if (!profiles.has(robot.name) || !robot.isDirectory()) {
        linkEntry(robotSrc, robotDst, robot.isDirectory());
        continue;
      }
      fs.mkdirSync(robotDst, { recursive: true });
      for (const child of fs.readdirSync(robotSrc, { withFileTypes: true })) {
        const childSrc = path.join(robotSrc, child.name);
        const childDst = path.join(robotDst, child.name);
        if (child.name !== 'local' || !child.isDirectory()) {
          linkEntry(childSrc, childDst, child.isDirectory());
          continue;
        }
        fs.mkdirSync(childDst, { recursive: true });
        for (const localEntry of fs.readdirSync(childSrc, { withFileTypes: true })) {
          const localSrc = path.join(childSrc, localEntry.name);
          const localDst = path.join(childDst, localEntry.name);
          if (localEntry.name === 'ecu.json' && localEntry.isFile()) {
            fs.copyFileSync(localSrc, localDst);
          } else {
            linkEntry(localSrc, localDst, localEntry.isDirectory());
          }
        }
      }
    }
  }
  return dstAssets;
}

async function main() {
  const settings = lab('mcu-timers', { backend: { type: 'string', default: 'qemu' } });
  assert.deepEqual(settings.backends, ['qemu'], 'TIM integration requires the QEMU peripheral model');
  const plannedTargets = targets(settings);
  const assets = createAssetsOverlay(
    settings.assets,
    path.join(settings.out, 'assets'),
    plannedTargets.map((t) => t.scenario.profile),
  );

  for (const target of plannedTargets) {
    const { chip, scenario } = target;
    const timers = chip.peripherals.filter(p => p.kind === 'timer');
    const dma = chip.peripherals.find(p => p.kind === 'dma');
    const pwm = timers.findIndex(t => t.width === 32);
    assert.ok(dma && pwm >= 0 && timers.length <= 56);
    const cases = new Map([['tim3', 2000], ['tim4', 20000], ['tim5', 20000], ['tim8', 2500]]);
    const polledIndex = timers.findIndex(t => t.name === 'tim8');
    assert.ok(polledIndex >= 0);
    const fullRate = 'tim5';
    const file = path.join(assets, 'robots', scenario.profile, 'local', 'ecu.json');
    const ecu = readJson(file);
    for (const peer of ecu.boards) peer.highFreqTimerWhitelist = [fullRate];
    writeJson(file, ecu);
    const rows = [];
    const isrs = new Map();
    const expected = [];
    for (const [i, t] of timers.entries()) {
      const [irq] = t.irq;
      assert.equal(t.enabled, true);
      assert.ok(Number.isInteger(irq) && t.frequency % 1e6 === 0);
      const hz = cases.get(t.name) ?? 1000;
      const arr = i === pwm ? 0xffffffff : 1e6 / hz - 1;
      rows.push(`  { (volatile uint32_t*)${t.base}u, ${t.frequency / 1e6 - 1}, ${arr}u, ${irq} },`);
      isrs.set(irq, (isrs.get(irq) ?? '') + `service(${i}); `);
      expected.push(i === pwm ? 0 : (t.name === fullRate ? hz : Math.min(hz, 2000)) / 5);
    }
    const header = [
      `#define POLLED_INDEX ${polledIndex}`, `#define PWM_INDEX ${pwm}`, `#define DMA_BASE ${dma.base}u`,
      'static const Tim timers[] = {', ...rows, '};',
      ...Array.from(isrs, ([irq, body]) => `void IRQ${irq}_Handler(void) { ${body}}`),
    ];
    const dir = path.join(settings.out, 'build', chip.platform);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'timer-vector-table.h'), header.join('\n') + '\n');
    const elf = await compileFixture(settings, target, {
      name: 'timer-probe', sources: [path.join(mcuSources, 'timer-probe.c')], flags: ['-I' + dir],
    });
    const { words } = await runFixture({ ...settings, assets }, target, 'qemu', elf, { readWords: timers.length + 8 });
    const logDir = path.join(settings.out, 'qemu', chip.platform, 'timer-probe', 'log');
    const warnings = fs.readdirSync(logDir).filter(f => f.startsWith('SimMasterEngine_'))
      .flatMap(f => fs.readFileSync(path.join(logDir, f), 'utf8').split(/\r?\n/))
      .filter(line => line.includes('TIM update IRQ exceeds'));
    const peers = scenario.boards.filter(b => b.profile === target.board.profile);
    assert.equal(warnings.length, peers.length * 2, warnings.join('\n'));
    for (const peer of peers) {
      for (const name of ['tim4', 'tim8']) {
        assert.equal(warnings.filter(w => w.includes('[' + peer.boardId + ']') &&
          w.includes(name + ':') && w.includes('highFreqTimerWhitelist')).length, 1, warnings.join('\n'));
      }
    }
    const results = Object.fromEntries(timers.map((t, i) => [t.name, words[8 + i]]));
    console.log(chip.platform, { pwmCounter: words[1], dmaComplete: words[6], results });
    assert.equal(words[7], 0x54494d, 'Diagnostic did not finish');
    assert.equal(words[0], 200, 'Expected 200 SysTick events');
    assert.ok(Math.abs(words[1] - 200000) < 100, 'PWM CNT did not track the 1 MHz input');
    assert.deepEqual(words.slice(2, 6), [timers[pwm].frequency / 1e6 - 1, 0xffffffff, 0x1111, 406]);
    assert.equal(words[8 + pwm], 0, 'PWM generated spurious interrupts');
    expected.forEach((count, i) => assert.ok(Math.abs(words[8 + i] - count) <= 2,
      `${timers[i].name} expected ${count} interrupts, got ${words[8 + i]}`));
    assert.equal(words[6], 32, 'PWM DMA did not assert TCIF0');
  }
}

if (isMainModule(import.meta.url)) {
  await main();
}
