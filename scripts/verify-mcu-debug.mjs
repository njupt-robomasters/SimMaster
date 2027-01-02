#!/usr/bin/env node
// node scripts/verify-mcu-debug.mjs [--package latest|path] [--backend qemu] [--profile wheel_leg --board up]
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { firmwareSets, lab, readJson, root, run, scenarioImages, seedFirmwareSlot, stringOption, writeJson } from './mcu-lab.mjs';
import { connectTcl, flashDifference, launchOpenOcd, openEngine, runtimeEnvironment, sampleScope, scopeCounter, sysTickProbe } from './mcu-debug-client.mjs';

const settings = lab('mcu-debug', { 'both-firmware': { type: 'boolean' }, 'gdb-repeat': stringOption });
const repeat = Number(settings.values['gdb-repeat'] ?? 1);
assert.ok(Number.isInteger(repeat) && repeat >= 1 && repeat <= 100, '--gdb-repeat requires 1 to 100 attaches');
const { engine, proxy, spec, env, out, gdb, values, scenarios, backends } = settings;
const openocd = path.join(proxy, 'bin', spec.openOcdBin);
const boardsRoot = path.join(root, 'backend', 'engine', 'manifests');
const chips = fs.readdirSync(boardsRoot).filter(f => f.startsWith('board-') && f.endsWith('.json')).map(f => readJson(path.join(boardsRoot, f)));
const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const hex = n => '0x' + n.toString(16);
const tclPath = file => '{' + file.replaceAll('\\', '/') + '}';
for (const file of [engine, openocd]) assert.ok(fs.existsSync(file), `Missing ${file}`);

async function breakpoint(dir, elf, port, log, probe) {
  const symbols = probe.tick === undefined;
  const commands = [
    'set pagination off', 'set confirm off', 'set remotetimeout 8',
    // Resolve both global symbols before GDB selects a possibly templated
    // C++ frame. In Thumb function pointers bit 0 denotes the instruction set.
    'set language c',
    'set $sm_handler = ' + (symbols ? '((unsigned int)&SysTick_Handler) & ~1u' : hex(probe.handler)),
    'set $sm_tick = ' + (symbols ? '(unsigned int)&uwTick' : hex(probe.tick)), 'set language auto',
    `target remote 127.0.0.1:${port}`, 'hbreak *$sm_handler', 'continue',
    'printf "SIMMASTER_HIT=0x%x TICK_ADDR=0x%x EXPECTED=0x%x\\n", (unsigned int)$pc, $sm_tick, $sm_handler',
    ...symbols ? [] : [
      'set $sm_before = *(unsigned int*)$sm_tick', 'continue',
      'printf "VERIFY_HIT=0x%x DELTA=%u\\n", (unsigned int)$pc, *(unsigned int*)$sm_tick - $sm_before',
    ],
    'delete breakpoints', 'detach',
  ];
  const result = await run(gdb, ['-nx', '-q', '-batch', '-iex', 'set auto-load off', elf,
    ...commands.flatMap(c => ['-ex', c])], { env, cwd: dir, log, timeout: 30000 });
  assert.match(result, symbols ? /Breakpoint 1, .*SysTick_Handler/i : /Breakpoint 1, /i);
  const m = result.match(/SIMMASTER_HIT=(0x[\da-f]+) TICK_ADDR=(0x[\da-f]+) EXPECTED=(0x[\da-f]+)/i);
  assert.ok(m && /detached/i.test(result), result);
  assert.equal(Number(m[1]), Number(m[3]), 'Stopped PC differs from the ELF SysTick handler');
  assert.equal(Number(m[1]), probe.handler, 'Stopped PC differs from the SysTick vector');
  if (!symbols) {
    const next = result.match(/VERIFY_HIT=(0x[\da-f]+) DELTA=(\d+)/i);
    assert.ok(next && Number(next[1]) === probe.handler && Number(next[2]) === 1, result);
  }
  return { pc: m[1], tickAddress: m[2] };
}

const results = [];
async function exercise(scenario, backend, board, record, alternate) {
  const { boardId, elf } = board;
  const chip = chips.find(c => c.platform === board.profile || c.model === board.type);
  assert.ok(chip, `Missing board description for ${board.type}`);
  const memory = chip.memory.find(m => m.name === 'flash');
  const flash = memory.base;
  const vectorRead = 'mdw ' + hex(flash) + ' 2';
  const cpuid = chip.peripherals.find(p => p.kind === 'nvic').base + 0xd00;
  const dwtCounter = chip.peripherals.find(p => p.kind === 'dwt').base + 4;
  const dir = path.join(out, record.firmwareSet, backend, scenario.profile, boardId);
  fs.mkdirSync(dir, { recursive: true });
  const log = path.join(dir, 'debug.log');
  const overrides = path.join(dir, 'config', 'robots', scenario.profile, 'boards');
  // In a two-set run only the selected board boots the opposite image.
  // Peers stay on the target version so the whole robot matches after program.
  const boot = alternate ? alternate.scenario.boards.find(b => b.boardId === boardId) : board;
  const bootSet = alternate?.firmwareSet ?? record.firmwareSet;
  for (const peer of scenario.boards) {
    const selected = peer.boardId === boardId;
    if ((selected ? bootSet : record.firmwareSet) !== 'factory')
      seedFirmwareSlot(path.join(overrides, peer.boardId), selected ? boot.elf : peer.elf);
  }
  const server = await openEngine(settings, dir);
  let tcl, ocd;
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
      assert.equal(capabilities.canUseNativeRender, true);
      assert.equal(capabilities.canBridgeWslSensors, false);
      assert.deepEqual(capabilities.availableRenderBackends.toSorted(), ['render-shm', 'three-webgl2', 'three-webgpu']);
      assert.deepEqual(capabilities.availableMcuBackends.toSorted(), ['qemu']);
    }
    // Exercise both the desktop switch on a running session and pre-armed debugging.
    const toggle = record.firmwareSet === 'factory';
    const setDebug = enabled => server.call('mcu.openOcdToggle', { enabled, boardId }, 'mcu.telemetry');
    let start = await server.call('mcu.startHil', {
      arenaId: 'lab_flat', profileId: scenario.profile, robotId: scenario.robotId,
      backend, boardId, publishHz: 100, gdbEnabled: !toggle,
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
    assert.equal(start.gdbPort, 0, 'Engine must stay decoupled from OpenOCD GDB ports');
    assert.equal(start.tclPort, 0, 'Engine must stay decoupled from OpenOCD Tcl ports');
    const endpoint = path.join(server.config, 'swd');
    const swdPort = Number(fs.readFileSync(endpoint, 'utf8'));
    assert.ok(swdPort > 0 && swdPort <= 65535);

    // Discovery must succeed from just the selected config folder, without
    // passing the SWD port through the environment to this external process.
    const discovered = await run(openocd, ['-s', path.join(proxy, 'scripts'),
      '-f', 'interface/simmaster.cfg', '-f', `target/${chip.debugTarget}.cfg`,
      '-c', 'init; transport select; targets; mdw ' + hex(cpuid) + '; shutdown'],
      { cwd: dir, env: { ...runtimeEnvironment(settings, dir), SIMMASTER_CONFIG_DIR: server.config }, log, timeout: 15000 });
    assert.ok(discovered.includes(`endpoint=127.0.0.1:${swdPort}`) && discovered.includes(chip.chip), discovered);
    assert.ok(discovered.includes(chip.cpuId.toString(16)), discovered);
    record.discovery = true;

    ocd = await launchOpenOcd(proxy, spec.openOcdBin, server.config, {
      cwd: dir, env: runtimeEnvironment(settings, dir), log,
    });
    record.gdbPort = ocd.gdbPort;
    record.tclPort = ocd.tclPort;
    assert.equal(new Set([swdPort, ocd.tclPort, ocd.gdbPort]).size, 3);
    tcl = await connectTcl(ocd.tclPort);
    const cmd = async command => {
      const result = await tcl.command(command);
      fs.appendFileSync(log, `\n> ${command}\n${result}\n`);
      return result;
    };
    assert.equal(await cmd('halt; poll'), 'halted');
    record.halt = true;
    const readVector = async () => {
      const vector = await cmd(vectorRead);
      assert.match(vector, /^0x[\da-f]+: [\da-f]{8} [\da-f]{8}$/i);
      assert.equal(Number(vector.split(':', 1)[0]), flash);
      assert.ok(!/ffffffff ffffffff|00000000 00000000/i.test(vector), vector);
      return vector;
    };
    const checkProbe = async phase => {
      const probe = record.crossProgram?.probe;
      if (!probe) return;
      const bytes = probe[phase];
      assert.equal(await cmd(`emberprobe_read_scatter {${hex(probe.address)} 8 ${bytes.length / 2}}`), bytes);
    };
    record.mdw = await readVector();
    if (alternate) {
      const initial = start.boards.find(b => b.boardId === boardId);
      assert.equal(initial.userFirmware, bootSet !== 'factory');
      const sha256 = hash(boot.elf);
      assert.equal(hash(initial.firmwarePath), sha256);
      const probe = flashDifference(fs.readFileSync(boot.elf), fs.readFileSync(elf), memory);
      record.crossProgram = { from: bootSet, sha256, probe };
      assert.equal(await cmd(`verify_image ${tclPath(boot.elf)}`), '');
      await checkProbe('before');
    }
    assert.equal(await cmd('resume; poll'), 'running');
    record.resume = true;

    const target = path.join(dir, '固件 verify.elf');
    fs.copyFileSync(elf, target);
    const escaped = tclPath(target);
    const before = performance.now();
    assert.match(await cmd(`program ${escaped} verify reset`), /Programming Finished/);
    assert.equal(await cmd(`verify_image ${escaped}`), '');
    record.mdwAfter = await readVector();
    if (!alternate) assert.equal(record.mdwAfter, record.mdw);
    await checkProbe('after');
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
    const tickProbe = sysTickProbe(fs.readFileSync(target), chip.memory);
    record.tickSource = tickProbe.tick === undefined ? 'symbols' : 'vector';
    const hit = await breakpoint(dir, target, ocd.gdbPort, log, tickProbe);
    record.breakpoint = hit.pc;
    record.gdbHits = 1;
    while (record.gdbHits < repeat) {
      await cmd('poll');
      await delay(60);
      assert.deepEqual(await breakpoint(dir, target, ocd.gdbPort, log, tickProbe), hit);
      record.gdbHits++;
    }
    assert.equal(await cmd('halt; poll'), 'halted');
    const saved = await cmd(`read_memory ${hit.tickAddress} 32 1`);
    const changed = Number(saved) ^ 1;
    assert.equal(await cmd(`mww ${hit.tickAddress} ${hex(changed)}`), '');
    assert.equal(Number(await cmd(`read_memory ${hit.tickAddress} 32 1`)), changed);
    await cmd(`mww ${hit.tickAddress} ${saved}`);
    const restoreCounter = await scopeCounter(cmd, chip.peripherals);
    record.scopeCounter = restoreCounter ? 'debugger' : 'firmware';
    assert.equal(await cmd('resume; poll'), 'running');
    record.liveMemory = true;

    try {
      record.scope = await sampleScope(tcl, hit.tickAddress, hex(dwtCounter), board.clockMHz * 1e6,
        samples => writeJson(path.join(dir, 'scope.json'), samples));
    } finally {
      if (restoreCounter) {
        assert.equal(await cmd('halt; poll'), 'halted');
        await restoreCounter();
        assert.equal(await cmd('resume; poll'), 'running');
      }
    }
    record.hostCpu = server.pose?.hostCpuPct;
    tcl.close();
    await ocd.stop().catch(() => {});
    ocd = null;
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
    await ocd?.stop().catch(() => {});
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
    const alternate = suites.find(s => s.firmwareSet !== firmwareSet && s.scenario.profile === scenario.profile);
    await exercise(scenario, backend, board, record, alternate);
    const probe = record.crossProgram?.probe;
    const proof = alternate ? ` · from ${alternate.firmwareSet} · ${probe ? 'flash ' + hex(probe.address) : 'no distinct shared flash bytes'}` : '';
    console.log(`PASS ${label}${proof} · SWD halt mdw resume · program/verify ${record.programMs.toFixed()} ms · GDB ${record.breakpoint} × ${record.gdbHits} · ${record.scope.hz.toFixed(2)} Hz`);
  } catch (err) {
    process.exitCode = 1;
    record.error = String(err);
    console.error(`FAIL ${label}`, err);
  }
  writeJson(path.join(out, 'results.json'), results);
}
