#!/usr/bin/env node
// node scripts/verify-mcu-rtos.mjs [--package latest|path] [--backend qemu] [--kernel bare|freertos|rt-thread]
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { lab, root, run, stringOption, writeJson } from './mcu-lab.mjs';
import { compileFixture, mcuSources, runFixture, targets } from './mcu-fixture.mjs';

const settings = lab('mcu-rtos', { kernel: stringOption });
const { env, out, backends, values } = settings;
const cache = path.join(root, 'tools', 'cache', 'rtos');
const upstreams = {
  freertos: {
    repository: 'FreeRTOS/FreeRTOS-Kernel', tag: 'V11.2.0',
    sha256: 'e148d3a442ac7652c998e0a932c4cc2a3c6abff66a3a0a96a7678c0cd092d41c',
    files: ['include', 'portable/GCC/ARM_CM4F', 'portable/GCC/ARM_CM7', 'tasks.c', 'queue.c', 'list.c', 'LICENSE.md'],
  },
  'rt-thread': {
    repository: 'RT-Thread/rt-thread', tag: 'v5.2.2',
    sha256: '4449e87c59a7337a803625ad0f047ef8f934ad81e4c7c669adabd1289cf9813e',
    files: ['include', 'src', 'libcpu/arm/cortex-m4', 'libcpu/arm/cortex-m7', 'libcpu/arm/common', 'LICENSE'],
  },
};
async function digest(file) {
  const hash = createHash('sha256');
  for await (const bytes of fs.createReadStream(file)) hash.update(bytes);
  return hash.digest('hex');
}

async function fetchKernel({ repository, tag, sha256, files }) {
  const name = repository.split('/')[1];
  const folder = name + '-' + tag.slice(1);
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
  if (!fs.existsSync(marker) || fs.readFileSync(marker, 'utf8') !== sha256) {
    await run('tar', ['-xzf', archive, ...files.map(rel => folder + '/' + rel)], { cwd: cache, env, timeout: 120000 });
    fs.writeFileSync(marker, sha256);
  }
  return source;
}

async function recipe(name) {
  const flags = ['-DVECTOR_SVC=trace_svc', '-DVECTOR_PENDSV=trace_pendsv'];
  const sources = [path.join(mcuSources, 'rtos.c')];
  if (name === 'bare') return () => ({ name, flags, sources });
  const dir = await fetchKernel(upstreams[name]);
  flags.push('-I' + path.join(dir, 'include'));
  if (name === 'freertos') {
    // The Cortex-M4F port is shared by ARMv7E-M FP cores except M7 r0p1
    // (see upstream portable/GCC/ARM_CM7/ReadMe.txt).
    const port = path.join(dir, 'portable', 'GCC', 'ARM_CM4F');
    flags.push('-DTEST_FREERTOS', '-I' + port);
    sources.push(...['tasks.c', 'queue.c', 'list.c'].map(f => path.join(dir, f)), path.join(port, 'port.c'));
    return () => ({ name, flags, sources });
  }
  flags.push('-DTEST_RTTHREAD', '-D__RTTHREAD__', '-D__RT_KERNEL_SOURCE__');
  sources.push(...['clock', 'cpu_up', 'defunct', 'idle', 'ipc', 'irq', 'kservice', 'object', 'scheduler_comm',
    'scheduler_up', 'thread', 'timer', 'klibc/kerrno', 'klibc/kstdio', 'klibc/kstring', 'klibc/rt_vsnprintf_tiny']
    .map(f => path.join(dir, 'src', f + '.c')));
  return chip => {
    const port = path.join(dir, 'libcpu', 'arm', chip.cpuType);
    return { name, flags: [...flags, '-I' + port],
      sources: [...sources, path.join(port, 'cpuport.c'), path.join(port, 'context_gcc.S')] };
  };
}

function verify(chip, kernel, backend, { words, mcuTimeUs, pc }) {
  const [magic, ticks, svc, pendsv, wfi, fast, slow, fpErrors, first, last,
    minCycles, maxCycles, checksA, checksB, fault, mpuRegions, resetLock, openLock,
    closedLock, lockedWrite, gatedDelta, wrapped, pausedDelta, mpuValid, debugId, flashSize, ...uid] = words;
  const cycles = ((last - first) >>> 0) / (ticks - 1);
  const result = { ticks, svc, pendsv, wfi, fast, slow, fpErrors, checksA, checksB,
    cycles, minCycles, maxCycles, mpuRegions, fault, mcuTimeUs, pc,
    resetLock, openLock, closedLock, lockedWrite, gatedDelta, wrapped, pausedDelta, mpuValid, debugId, flashSize, uid };
  const details = JSON.stringify(result);
  assert.equal(magic, 0x534d5254, details);
  assert.ok(!fault && !fpErrors && svc >= 1 && ticks >= 250 && pendsv >= 1 && wfi >= 200, details);
  assert.ok(Math.abs(1000 * cycles / chip.frequency - 1) < .01 && minCycles > 0, details);
  assert.ok(checksA >= 100 && (!chip.mpuRegions || mpuRegions === chip.mpuRegions), details);
  assert.ok(mpuValid && pausedDelta === 0 && wrapped > 0 && wrapped < chip.frequency / 10, details);
  // Legacy portable Renode's DWT exposes LSR without enforcing write locks.
  // Match the exact hardware contract on the accelerated machine.
  if (backend === 'qemu') {
    const lockAccess = chip.peripherals.find(p => p.kind === 'dwt').lockAccess;
    assert.deepEqual([resetLock, openLock, closedLock], lockAccess ? [3, 1, 3] : [0, 0, 0], details);
    assert.equal(lockedWrite, lockAccess ? 0x55aa : 0xffff, details);
    assert.equal(gatedDelta, 0, details);
  }
  assert.equal(debugId, chip.debugId, details);
  assert.equal(flashSize, chip.memory.find(m => m.name === 'flash').size / 1024, details);
  assert.deepEqual(uid, chip.uid, details);
  if (kernel !== 'bare') {
    assert.ok(Math.abs(fast - ticks / 2) <= 2 && Math.abs(slow - ticks / 5) <= 2, details);
    assert.ok(checksA >= fast - 1 && checksB >= slow - 1 && pendsv >= fast, details);
  }
  return result;
}

const kernels = values.kernel ? [values.kernel] : ['bare', ...Object.keys(upstreams)];
const results = [];
for (const name of kernels) {
  assert.ok(name === 'bare' || Object.hasOwn(upstreams, name), 'Unknown kernel: ' + name);
  const build = await recipe(name);
  for (const target of targets(settings)) {
    const { chip } = target;
    const elf = await compileFixture(settings, target, build(chip));
    for (const backend of backends) {
      const record = { kernel: name, chip: chip.chip, backend, sha256: await digest(elf) };
      const label = [name, chip.chip, backend].join(' ');
      try {
        const captured = await runFixture(settings, target, backend, elf, { ticks: 450, readWords: 29 });
        record.result = verify(chip, name, backend, captured);
        console.log('PASS', label, JSON.stringify(record.result));
      } catch (err) {
        process.exitCode = 1;
        record.error = String(err);
        console.error('FAIL', label, err.message);
      }
      results.push(record);
      writeJson(path.join(out, 'results.json'), results);
    }
  }
}
