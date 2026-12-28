import assert from 'node:assert/strict';
import { test } from 'node:test';
import { observeNativeRender, parseProcessTime, processDeltas, processRole, processTree, verifyNativeRender } from '../mcu-desktop-bench.mjs';

test('native benchmark requires a running renderer and a balanced hardware RT request without fallback', () => {
  const state = {};
  const send = (type, payload) => observeNativeRender(state, JSON.stringify({ type, payload }));
  const quality = { maxFps: 60, preset: 'high', rayTracing: true };
  const status = { running: true, backendName: 'Render · D3D12', width: 1920, height: 1080, activeGpu: 'adapter' };
  send('render.configure', { enabled: true, quality });
  send('render.configure', { enabled: true, frame: {} });
  assert.throws(() => verifyNativeRender(state, true));
  send('render.status', status);
  assert.equal(verifyNativeRender(state, true).width, 1920);
  send('render.status', { ...status, backendName: 'Render · Vulkan' });
  assert.throws(() => verifyNativeRender(state, true));
  assert.equal(verifyNativeRender(state, false).maxFps, 60);
  send('render.status', status);
  for (const patch of [{ maxFps: 30 }, { rayTracing: false }, { preset: 'ultra' }, { rayTracingMode: 'off' }]) {
    send('render.configure', { enabled: true, quality: { ...quality, ...patch } });
    assert.throws(() => verifyNativeRender(state, true));
  }
  send('render.configure', { enabled: true, quality });
  send('render.status', { ...status, event: 'render.rayFallback', rayFallback: { reason: 'unsupported' } });
  send('render.status', status);
  assert.throws(() => verifyNativeRender(state, true), /unsupported/);
});

test('desktop process times handle Darwin fractions and procps days', () => {
  assert.equal(parseProcessTime('1:02.25'), 62.25);
  assert.equal(parseProcessTime('01:02:03'), 3723);
  assert.equal(parseProcessTime('1-01:02:03.5'), 90123.5);
  assert.throws(() => parseProcessTime('00:0x'));
});

test('isolates one Electron tree and distinguishes both vCPU processes from GPU and Render', () => {
  const rows = [
    [82, 13, 'qemu-system-arm'], [83, 13, 'qemu-system-arm.exe'], [13, 10, 'SimMaster.Engine.exe'],
    [99, 1, 'qemu-system-arm'], [120, 1, 'SimMaster'], [10, 1, 'SimMaster'],
    [11, 10, '--type=renderer'], [12, 10, 'SimMaster Helper (GPU)'], [23, 13, 'render.exe'],
  ].map(([pid, parent, name]) => ({ pid, parent, role: processRole(name, pid, 10), cpu: 2 }));
  const tree = processTree(rows, 10);
  assert.deepEqual(tree.map(p => p.role), ['qemu', 'qemu', 'engine', 'electron', 'renderer', 'gpu', 'render']);
  const delta = end => processDeltas({ at: 0, tree }, { at: 60000, tree: end }, 'qemu', 'render-shm');
  assert.deepEqual(delta(tree.map(p => ({ ...p, cpu: 32 }))).map(p => p.cores), Array(7).fill(.5));
  assert.throws(() => delta(tree.slice(1)), /Lost desktop CPU/);
  assert.throws(() => processDeltas({ at: 0, tree }, { at: 1000, tree }, 'renode', 'three-webgpu'), /renode/);
  assert.equal(processRole('SimMaster.Engin', 5, 3), 'engine');
  assert.equal(processRole('/usr/bin/renode', 5, 3), 'renode');
  assert.equal(processRole('SimMaster Helper (Renderer)', 5, 3), 'renderer');
  assert.equal(processRole('--type=gpu-process', 5, 3), 'gpu');
});
