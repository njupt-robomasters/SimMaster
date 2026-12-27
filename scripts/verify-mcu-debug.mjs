#!/usr/bin/env node
// node scripts/verify-mcu-debug.mjs [--package latest|path] [--backend qemu] [--profile wheel_leg --board up]
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { firmwareSets, lab, readJson, root, run, scenarioImages, seedFirmwareSlot, stringOption, writeJson } from './mcu-lab.mjs';
import { connectTcl, openEngine, runtimeEnvironment, sampleScope } from './mcu-debug-client.mjs';

const settings = lab('mcu-debug', { 'both-firmware': { type: 'boolean' }, 'gdb-repeat': stringOption });
const repeat = Number(settings.values['gdb-repeat'] ?? 1);
assert.ok(Number.isInteger(repeat) && repeat >= 1 && repeat <= 100, '--gdb-repeat requires 1 to 100 attaches');
const { engine, proxy, spec, env, out, gdb, values, scenarios, backends } = settings;
const openocd = path.join(proxy, 'bin', spec.openOcdBin);
const boardsRoot = path.join(root, 'backend', 'SimMaster.Core', 'Boards');
const chips = fs.readdirSync(boardsRoot).filter(f => f.endsWith('.board.json')).map(f => readJson(path.join(boardsRoot, f)));
const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const hex = n => '0x' + n.toString(16);
for (const file of [engine, openocd]) assert.ok(fs.existsSync(file), `Missing ${file}`);

async function breakpoint(dir, elf, port, log) {
  const commands = [
    'set pagination off', 'set confirm off', 'set remotetimeout 8',
    // Resolve both global symbols before GDB selects a possibly templated
    // C++ frame. In Thumb function pointers bit 0 denotes the instruction set.
    'set language c', 'set $sm_handler = ((unsigned int)&SysTick_Handler) & ~1u',
    'set $sm_tick = (unsigned int)&uwTick', 'set language auto',
    `target remote 127.0.0.1:${port}`, 'hbreak *$sm_handler', 'continue',
    'printf "SIMMASTER_HIT=0x%x TICK_ADDR=0x%x EXPECTED=0x%x\\n", (unsigned int)$pc, $sm_tick, $sm_handler',
    'delete breakpoints', 'detach',
  ];
  const result = await run(gdb, ['-nx', '-q', '-batch', '-iex', 'set auto-load off', elf,
    ...commands.flatMap(c => ['-ex', c])], { env, cwd: dir, log, timeout: 30000 });
  assert.match(result, /Breakpoint 1, .*SysTick_Handler/i);
  const m = result.match(/SIMMASTER_HIT=(0x[\da-f]+) TICK_ADDR=(0x[\da-f]+) EXPECTED=(0x[\da-f]+)/i);
  assert.ok(m && /detached/i.test(result), result);
  assert.equal(Number(m[1]), Number(m[3]), 'Stopped PC differs from the ELF SysTick handler');
  return { pc: m[1], tickAddress: m[2] };
}

const results = [];
async function exercise(scenario, backend, board, record) {
  const { boardId, elf } = board;
  const chip = chips.find(c => c.platform === board.profile || c.model === board.type);
  assert.ok(chip, `Missing board description for ${board.type}`);
  const flash = chip.memory.find(m => m.name === 'flash').base;
  const vectorRead = 'mdw ' + hex(flash) + ' 2';
  const cpuid = chip.peripherals.find(p => p.kind === 'nvic').base + 0xd00;
  const dwtCounter = chip.peripherals.find(p => p.kind === 'dwt').base + 4;
  const dir = path.join(out, record.firmwareSet, backend, scenario.profile, boardId);
  fs.mkdirSync(dir, { recursive: true });
  const log = path.join(dir, 'debug.log');
  const overrides = path.join(dir, 'config', 'user_data', 'robots', scenario.profile, 'boards');
  // Dev runs import all peer ELFs, packaged runs boot the shipped defaults.
  if (record.firmwareSet !== 'factory') {
    for (const target of scenario.boards) {
      seedFirmwareSlot(path.join(overrides, target.boardId), target.elf);
    }
  }
  const server = await openEngine(settings, dir);
  let tcl;
  try {
    const { osPlatform, capabilities } = server.welcome;
    Object.assign(record, { osPlatform, capabilities, runtimeDiscovery: settings.desk ? 'package' : 'explicit' });
    assert.equal(osPlatform, spec.platformDir);
    assert.equal(capabilities.canUseOpenOcd, true);
    assert.ok(capabilities.availableMcuBackends.includes(backend), JSON.stringify(capabilities));
    if (settings.desk?.bundle) {
      assert.equal(capabilities.localEngineConnected, true);
      assert.equal(capabilities.isElectronShell, true);
      assert.equal(capabilities.hasWebGpu, true);
      assert.equal(capabilities.canUseNativeRender, false);
      assert.equal(capabilities.canBridgeWslSensors, false);
      assert.deepEqual(capabilities.availableRenderBackends.toSorted(), ['three-webgl2', 'three-webgpu']);
      assert.deepEqual(capabilities.availableMcuBackends.toSorted(), ['qemu', 'renode']);
    }
    // Exercise both the desktop switch on a running session and pre-armed debugging.
    const toggle = record.firmwareSet === 'factory';
    const setDebug = enabled => server.call('mcu.openOcdToggle',
      { enabled, boardId, tclPort: 0, gdbPort: 0 }, 'mcu.telemetry');
    let start = await server.call('mcu.startHil', {
      arenaId: 'lab_flat', profileId: scenario.profile, robotId: scenario.robotId,
      backend, boardId, publishHz: 100, gdbEnabled: !toggle, tclPort: 0, gdbPort: 0,
    }, 'mcu.hilStatus');
    if (toggle) {
      assert.ok(start.running && !start.gdbEnabled, JSON.stringify(start));
      const enabled = await setDebug(true);
      assert.ok(enabled.boards.find(b => b.boardId === boardId)?.gdbConnected, JSON.stringify(enabled));
      const deadline = performance.now() + 5000;
      while (!server.status?.gdbEnabled && performance.now() < deadline) await delay(10);
      start = server.status;
      assert.equal(start?.gdbBoardId, boardId);
    }
    record.debugMode = toggle ? 'toggle' : 'start';
    writeJson(path.join(dir, 'start.json'), start);
    assert.equal(start.backend, backend);
    assert.ok(start.running && start.boards.find(b => b.boardId === boardId)?.gdbConnected, JSON.stringify(start));
    record.gdbPort = start.gdbPort;
    record.tclPort = start.tclPort;
    const endpoint = path.join(server.config, 'user_data', 'swd');
    const swdPort = Number(fs.readFileSync(endpoint, 'utf8'));
    assert.ok(swdPort > 0 && start.tclPort > 0 && start.gdbPort > 0);
    assert.equal(new Set([swdPort, start.tclPort, start.gdbPort]).size, 3);

    // Discovery must succeed from just the selected config folder, without
    // passing the SWD port through the environment to this second process.
    const discovered = await run(openocd, ['-s', path.join(proxy, 'scripts'),
      '-f', 'interface/simmaster.cfg', '-f', `target/${chip.debugTarget}.cfg`,
      '-c', 'init; transport select; targets; mdw ' + hex(cpuid) + '; shutdown'],
      { cwd: dir, env: { ...runtimeEnvironment(settings, dir), SIMMASTER_CONFIG_DIR: server.config }, log, timeout: 15000 });
    assert.ok(discovered.includes(`endpoint=127.0.0.1:${swdPort}`) && discovered.includes(chip.chip), discovered);
    assert.ok(discovered.includes(chip.cpuId.toString(16)), discovered);
    record.discovery = true;
    tcl = await connectTcl(start.tclPort);
    const cmd = async command => {
      const result = await tcl.command(command);
      fs.appendFileSync(log, `\n> ${command}\n${result}\n`);
      return result;
    };
    assert.equal(await cmd('halt; poll'), 'halted');
    record.halt = true;
    const vector = await cmd(vectorRead);
    assert.match(vector, /^0x[\da-f]+: [\da-f]{8} [\da-f]{8}$/i);
    assert.equal(Number(vector.split(':', 1)[0]), flash);
    assert.ok(!/ffffffff ffffffff|00000000 00000000/i.test(vector), vector);
    record.mdw = vector;
    assert.equal(await cmd('resume; poll'), 'running');
    record.resume = true;

    const target = path.join(dir, '固件 verify.elf');
    fs.copyFileSync(elf, target);
    const escaped = '{' + target.replaceAll('\\', '/') + '}';
    const before = performance.now();
    assert.match(await cmd(`program ${escaped} verify reset`), /Programming Finished/);
    assert.equal(await cmd(`verify_image ${escaped}`), '');
    assert.equal(await cmd(vectorRead), vector);
    record.sha256 = hash(target);
    assert.equal(hash(path.join(overrides, boardId, 'firmware.elf')), record.sha256);
    record.programMs = performance.now() - before;
    assert.equal(await cmd('resume; poll'), 'running');
    await delay(350);
    const slot = path.join(overrides, boardId, 'firmware.elf');
    const deadline = performance.now() + 5000;
    let active;
    do {
      active = server.boards?.find(b => b.boardId === boardId);
      if (active?.userFirmware && active.firmwarePath && !path.relative(slot, active.firmwarePath)) break;
      await delay(20);
    } while (performance.now() < deadline);
    assert.ok(active?.userFirmware, JSON.stringify(active));
    assert.equal(path.relative(slot, active.firmwarePath), '', 'SWD flash left a stale firmware path');
    record.firmwareTelemetry = true;
    const hit = await breakpoint(dir, target, start.gdbPort, log);
    record.breakpoint = hit.pc;
    record.gdbHits = 1;
    while (record.gdbHits < repeat) {
      await cmd('poll');
      await delay(60);
      assert.deepEqual(await breakpoint(dir, target, start.gdbPort, log), hit);
      record.gdbHits++;
    }
    assert.equal(await cmd('halt; poll'), 'halted');
    const saved = await cmd(`read_memory ${hit.tickAddress} 32 1`);
    const changed = Number(saved) ^ 1;
    assert.equal(await cmd(`mww ${hit.tickAddress} ${hex(changed)}`), '');
    assert.equal(Number(await cmd(`read_memory ${hit.tickAddress} 32 1`)), changed);
    await cmd(`mww ${hit.tickAddress} ${saved}`);
    assert.equal(await cmd('resume; poll'), 'running');
    record.liveMemory = true;

    record.scope = await sampleScope(tcl, hit.tickAddress, hex(dwtCounter), chip.frequency,
      samples => writeJson(path.join(dir, 'scope.json'), samples));
    record.hostCpu = server.pose?.hostCpuPct;
    tcl.close();
    if (toggle) {
      const disabled = await setDebug(false);
      assert.ok(disabled.boards.every(b => !b.gdbEnabled && !b.gdbConnected));
      assert.equal(fs.existsSync(endpoint), false, 'Stale SWD endpoint after disabling debug');
    }
    const stop = await server.call('mcu.stopHil', {}, 'mcu.hilStatus');
    assert.equal(stop.running, false);
    assert.equal(fs.existsSync(endpoint), false, 'Stale SWD endpoint after stop');
    record.stopped = true;
  } finally {
    tcl?.close();
    await server.close();
  }
}

const suites = firmwareSets(settings).flatMap(set => scenarios.map(scenario =>
  ({ firmwareSet: set.name, scenario: scenarioImages(scenario, set) })));
for (const { firmwareSet, scenario } of suites) for (const backend of backends) for (const board of scenario.boards) {
  if (values.board && values.board !== board.boardId) continue;
  const record = { firmwareSet, backend, profile: scenario.profile, boardId: board.boardId };
  const label = `${firmwareSet} ${backend} ${record.profile}/${record.boardId}`;
  results.push(record);
  try {
    await exercise(scenario, backend, board, record);
    console.log(`PASS ${label} · SWD halt mdw resume · program/verify ${record.programMs.toFixed()} ms · GDB ${record.breakpoint} × ${record.gdbHits} · ${record.scope.hz.toFixed(2)} Hz`);
  } catch (err) {
    process.exitCode = 1;
    record.error = String(err);
    console.error(`FAIL ${label}`, err);
  }
  writeJson(path.join(out, 'results.json'), results);
}
