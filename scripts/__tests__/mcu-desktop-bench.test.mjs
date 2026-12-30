import assert from 'node:assert/strict';
import { test } from 'node:test';
import { observeNativeRender, parseProcessTime, processDeltas, processRole, processTree, verifyNativeRender } from '../mcu-desktop-bench.mjs';

const quality = { maxFps: 60, preset: 'high', rayTracing: true };
const init = {
  protocolVersion: 2, switchEpoch: 7, surfaceSeq: 1, transport: 'shm', width: 1920, height: 1080,
  settings: { quality, appearance: { unused: 'private' } },
};
const ready = {
  protocolVersion: 2, backend: 'Render · D3D12', activeAdapterIndex: 0,
  adapterDetails: [{ name: 'adapter', hwRtCapable: true }],
};
const surface = { switchEpoch: 7, surfaceSeq: 1, kind: 'shm', format: 'BGRA8', width: 1920, height: 1080 };

function peer() {
  const state = {};
  const send = (method, params, socket = 'A') =>
    observeNativeRender(state, JSON.stringify({ jsonrpc: '2.0', method, params }), socket);
  send('session.init', init);
  return { state, send };
}

test('native benchmark requires balanced hardware RT, session.ready and a matching SHM surface', () => {
  const { state, send } = peer();
  observeNativeRender(state, JSON.stringify({ type: 'render.status', payload: { ticket: 'private' } }), 'engine');
  send('session.ready', ready);
  assert.throws(() => verifyNativeRender(state, true));
  send('surface.ready', { ...surface, switchEpoch: 6 });
  assert.throws(() => verifyNativeRender(state, true));
  send('surface.ready', surface);
  assert.equal(verifyNativeRender(state, true).width, 1920);
  assert.doesNotMatch(JSON.stringify(state), /private/);
  send('session.ready', { ...ready, backend: 'Vulkan' });
  assert.throws(() => verifyNativeRender(state, true));
  assert.equal(verifyNativeRender(state, false).maxFps, 60);
  send('session.ready', ready);
  for (const patch of [{ maxFps: 30 }, { rayTracing: false }, { preset: 'ultra' }, { rayTracing: 'off' }]) {
    send('settings.apply', { quality: { ...quality, ...patch } });
    assert.throws(() => verifyNativeRender(state, true));
  }
  send('settings.apply', { quality });
  send('session.ready', { ...ready, adapterDetails: [{ ...ready.adapterDetails[0], hwRtCapable: 'false' }] });
  assert.throws(() => verifyNativeRender(state, true));
  send('render.rayFallback', { reason: 'unsupported', hwRtCapable: false, rayTracing: 'off' });
  send('session.ready', ready);
  assert.throws(() => verifyNativeRender(state, true), /unsupported/);
});

test('resizes, overlapping native sessions, loss of RT and disconnection cannot leave a stale success', () => {
  const { state, send } = peer();
  send('session.ready', ready);
  send('surface.ready', surface);
  send('transport.select', { ...init, surfaceSeq: 2 });
  send('surface.ready', surface);
  assert.throws(() => verifyNativeRender(state, true));
  send('surface.ready', { ...surface, surfaceSeq: 2 });
  assert.equal(verifyNativeRender(state, true).kind, 'shm');
  send('session.init', init, 'B');
  send('surface.ready', surface);
  send('session.ready', ready, 'B');
  assert.throws(() => verifyNativeRender(state, true));
  send('session.shutdown', {});
  observeNativeRender(state, null, 'A');
  send('surface.ready', surface, 'B');
  assert.equal(verifyNativeRender(state, true).activeGpu, 'adapter');
  observeNativeRender(state, null, 'B');
  assert.throws(() => verifyNativeRender(state, true));
  for (const change of [{ adapterFallback: true }, { adapterDetails: [{ hwRtCapable: false }] }]) {
    send('session.init', init);
    send('session.ready', { ...ready, ...change });
    send('surface.ready', surface);
    assert.throws(() => verifyNativeRender(state, true));
  }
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
