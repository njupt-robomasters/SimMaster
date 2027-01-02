// Shared Arm GCC + OpenOCD SWD readback harness for Cortex-M integration tests.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { connectTcl, launchOpenOcd, openEngine } from './mcu-debug-client.mjs';
import { archiveTool } from './engine-deps.mjs';
import { root, readJson, run, seedFirmwareSlot, writeJson } from './mcu-lab.mjs';

export const mcuSources = path.join(root, 'scripts', 'fixtures', 'mcu');

export async function digest(file) {
  const hash = createHash('sha256');
  for await (const bytes of fs.createReadStream(file)) hash.update(bytes);
  return hash.digest('hex');
}

export async function fetchFixture(cache, env, { repository, tag, sha256, files }) {
  const name = repository.split('/')[1];
  const folder = name + '-' + tag.replace(/^v(?=\d)/i, '');
  const archive = path.join(cache, name + '-' + tag + '.tar.gz');
  const source = path.join(cache, folder);
  const marker = path.join(source, '.simmaster-origin');
  fs.mkdirSync(cache, { recursive: true });
  if (!fs.existsSync(archive)) {
    const partial = archive + '.' + process.pid + '.part';
    try {
      await run('curl', ['-fLsS', '--retry', '2', '--output', partial,
        'https://codeload.github.com/' + repository + '/tar.gz/refs/tags/' + tag], { env, timeout: 300000 });
      assert.equal(await digest(partial), sha256, 'Unexpected upstream SHA-256: ' + name);
      fs.renameSync(partial, archive);
    } finally { fs.rmSync(partial, { force: true }); }
  } else {
    assert.equal(await digest(archive), sha256, 'Unexpected cached SHA-256: ' + name);
  }
  if (!fs.existsSync(marker) || fs.readFileSync(marker, 'utf8') !== sha256 ||
      files.some(rel => !fs.existsSync(path.join(source, rel)))) {
    await run(archiveTool, ['-xzf', archive, ...files.map(rel => folder + '/' + rel)], { cwd: cache, env, timeout: 120000 });
    fs.writeFileSync(marker, sha256);
  }
  return source;
}

export function targets(settings) {
  const dir = path.join(root, 'backend', 'engine', 'manifests');
  const profiles = fs.readdirSync(dir).filter(file => file.startsWith('board-') && file.endsWith('.json')).map(file => readJson(path.join(dir, file)));
  const selected = new Map();
  for (const scenario of settings.scenarios) for (const board of scenario.boards) {
    if (settings.values.board && board.boardId !== settings.values.board) continue;
    const chip = profiles.find(c => c.platform === board.profile || c.model === board.type);
    assert.ok(chip, 'Missing board definition for ' + board.boardId);
    if (!selected.has(chip.platform)) {
      selected.set(chip.platform, { scenario, board, chip: { ...chip, frequency: board.clockMHz * 1e6 } });
    }
  }
  assert.ok(selected.size, 'No matching Cortex-M targets');
  return [...selected.values()];
}

// ARMv7-M Code and SRAM regions. The actual origins and sizes come from the chip description.
function memory(chip) {
  const flash = chip.memory.find(m => m.name === 'flash');
  const ram = chip.memory.filter(m => m.base >= 0x20000000 && m.base < 0x40000000)
    .sort((a, b) => a.base - b.base)[0];
  assert.ok(flash && ram, 'Missing Flash/RAM mapping for ' + chip.platform);
  return { flash, ram };
}

export async function compileFixture(settings, { chip }, { name, sources, flags = [] }) {
  const { flash, ram } = memory(chip);
  const dir = path.join(settings.out, 'build', chip.platform, name);
  fs.mkdirSync(dir, { recursive: true });
  const elf = path.join(dir, name + '.elf');
  const gcc = 'arm-none-eabi-gcc' + (settings.spec.isPosix ? '' : '.exe');
  const tool = path.join(root, 'tools', 'arm-none-eabi', settings.rid, 'bin', gcc);
  const compiler = process.env.ARM_GCC || (fs.existsSync(tool) ? tool : gcc);
  const rcc = chip.peripherals.find(p => p.kind === 'rcc');
  const dwt = chip.peripherals.find(p => p.kind === 'dwt');
  assert.ok(dwt, 'Missing DWT on ' + chip.platform);
  // Generate weak vector entries so a fixture can supply just IRQ<n>_Handler.
  const vectors = Array.from({ length: 240 }, (_, i) => 'IRQ(' + i + ')');
  fs.writeFileSync(path.join(dir, 'irq-vectors.h'), vectors.join('\n') + '\n');
  const linker = { FLASH_BASE: flash.base, FLASH_LENGTH: flash.size, RAM_BASE: ram.base, RAM_LENGTH: ram.size };
  const args = [
    '-mcpu=' + chip.cpuType, '-mthumb', '-mfpu=fpv4-sp-d16', '-mfloat-abi=hard', '-O2', '-g',
    '-ffunction-sections', '-fdata-sections', '-fno-builtin', '-nostartfiles', '-Wl,--gc-sections',
    '--specs=nano.specs', '--specs=nosys.specs', '-DCORE_HZ=' + chip.frequency, '-DDWT_BASE=' + dwt.base,
    '-DTEST_RCC_BASE=' + rcc.base, '-DTEST_RCC_REVISION=' + rcc.revision,
    '-DTEST_UID=' + chip.uidAddress, '-DTEST_FLASH_SIZE=' + chip.flashSizeAddress,
    '-DTEST_DBGMCU=' + chip.memory.find(m => m.name === 'dbgmcu').base,
    '-I' + dir, '-I' + mcuSources,
    ...Object.entries(linker).map(([key, value]) => '-Wl,--defsym=' + key + '=' + value),
    '-T', path.join(mcuSources, 'link.ld'), ...flags, path.join(mcuSources, 'startup.c'), ...sources, '-o', elf,
  ];
  writeJson(path.join(dir, 'compile.json'), [compiler, ...args]);
  await run(compiler, args, { cwd: dir, env: settings.env, log: path.join(dir, 'compiler.log'), timeout: 60000 });
  return elf;
}

export async function runFixture(settings, target, backend, elf, {
  ticks = 300, readWords = 16, caseName = path.basename(elf, '.elf'),
} = {}) {
  const { scenario, board, chip } = target;
  const { ram } = memory(chip);
  assert.ok(Number.isInteger(readWords) && readWords > 0 && readWords <= 64);
  const dir = path.join(settings.out, backend, chip.platform, caseName);
  fs.mkdirSync(dir, { recursive: true });
  // Use real firmware slots with no modifications to the asset tree. Board peers
  // on the same chip receive the same test image, each in its own Flash slot.
  for (const peer of scenario.boards) {
    if (peer.profile !== board.profile) continue;
    const slot = path.join(dir, 'config', 'robots', scenario.profile, 'boards', peer.boardId);
    seedFirmwareSlot(slot, elf);
  }
  const server = await openEngine(settings, dir);
  let tcl, ocd;
  try {
    const start = await server.call('mcu.startHil', {
      arenaId: 'lab_flat', profileId: scenario.profile, robotId: scenario.robotId,
      backend, boardId: board.boardId, publishHz: 100, gdbEnabled: true,
    }, 'mcu.hilStatus');
    writeJson(path.join(dir, 'start.json'), start);
    const active = start.boards.find(b => b.boardId === board.boardId);
    assert.ok(start.running && start.backend === backend && active?.gdbEnabled && active?.gdbConnected, JSON.stringify(start));
    assert.equal(start.gdbPort, 0);
    assert.equal(start.tclPort, 0);
    ocd = await launchOpenOcd(settings.proxy, settings.spec.openOcdBin, server.config, {
      cwd: dir, env: settings.env, log: path.join(dir, 'openocd.log'),
    });
    tcl = await connectTcl(ocd.tclPort);
    const deadline = Date.now() + 20000;
    while (!(server.pose?.mcuTimeUs >= ticks * 1000) && Date.now() < deadline) await delay(10);
    assert.equal(await tcl.command('halt; poll'), 'halted');
    const pc = await tcl.command('reg pc');
    const raw = await tcl.command('read_memory ' + ram.base + ' 32 ' + readWords);
    const words = raw.trim().split(/\s+/).map(Number);
    const result = { words, mcuTimeUs: server.pose?.mcuTimeUs ?? 0, pc };
    writeJson(path.join(dir, 'report.json'), result);
    assert.ok(result.mcuTimeUs >= ticks * 1000, 'Simulation stalled: ' + JSON.stringify(result));
    assert.ok(words.length === readWords && words.every(Number.isInteger), raw);
    tcl.close();
    await ocd.stop().catch(() => {});
    ocd = null;
    await server.call('mcu.stopHil', {}, 'mcu.hilStatus');
    return result;
  } finally {
    tcl?.close();
    await ocd?.stop().catch(() => {});
    await server.close();
  }
}
