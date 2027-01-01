// @vitest-environment jsdom
import { expect, it, onTestFinished, vi } from 'vitest';
import type { McuHilPosePayload } from '@/contracts';
import { InputAdapter } from '@/input';
import { EngineState } from '@/net/engine/EngineState';
import { useAppStore } from '@/store';
import { SimMasterRuntime } from '../../SimMasterRuntime';
import { ViewportMcu } from '../viewport/ViewportMcu';
import { McuScopeBuffer } from '../ScopeSamples';
import { sanitizeMatchSnapshotForRefereeSync } from '../RefereeSnapshotForSync';
import { serialFrame } from './scopeFrameFixtures';

async function setup() {
  const arenaId = 'rmuc2027_7v7';
  const profileId = 'tunnel_sentry';
  const robotId = 7;
  const runtime = new SimMasterRuntime({ enableWasmWorker: false, registerGlobalDiag: false });
  const state = new EngineState('browser', () => {});
  vi.spyOn(runtime.localEngine, 'onMcuHilPose').mockImplementation(fn => state.onMcuHilPose(fn));
  vi.spyOn(runtime.localEngine, 'onMcuHilStatus').mockImplementation(fn => state.onMcuHilStatus(fn));
  vi.spyOn(runtime.localEngine, 'getLatestMcuHilPose').mockImplementation(() => state.getLatestMcuHilPose());
  const viewport = new ViewportMcu(runtime, new McuScopeBuffer());
  onTestFinished(async () => {
    viewport.dispose();
    await runtime.dispose();
    useAppStore.getState().resetStore();
    vi.restoreAllMocks();
  });

  await runtime.session.startArena(arenaId, 'default_studio', profileId, robotId);
  runtime.sessionBridge.start();
  runtime.session.applyRefereeCommand('skip-to-match');
  runtime.session.applyRefereeCommand('add-gold', 1, 500);
  const ref = runtime.session.getRefereeEngine();
  ref.updateField(new Map([[robotId, { x: 12, y: 5.5, z: 0 }]]));
  const reset = runtime.session.getLatestMatchSnapshot().resetSequence;
  const sentry = () => ref.getSnapshot().robots.find(r => r.robotId === robotId)!;
  const lease = (active: boolean) => ({ ...useAppStore.getState().lease, isSelfActiveController: active });
  useAppStore.setState({
    screen: 'arena', controlSource: 'mcu', selectedTeam: 'red', selectedRobotId: robotId,
    selectedProfileId: profileId, arenaId, lease: lease(true),
  });
  const emit = (time: number, commands: number[], override?: Partial<McuHilPosePayload>) => {
    const payload: McuHilPosePayload = {
      arenaId, profileId, robotId, running: true, simTimeSec: time / 1e6, mcuTimeUs: time, localRobotTimeScale: 1,
      position: { x: 12, y: 5.5, z: 0.2 }, orientation: { x: 0, y: 0, z: 0, w: 1 },
      linearVelocity: { x: 0, y: 0, z: 0 }, angularVelocity: { x: 0, y: 0, z: 0 },
      gimbalYawRad: 0, gimbalPitchRad: 0, joints: {}, isGrounded: true,
      physicsStepMs: 1, cpuLoadPct: 22, memoryMb: 100, circuitBreakerTrips: 0, boards: [],
      sentryCommands: commands, sentryResetSequence: reset, ...override,
    };
    state.receive('mcu.hilPose', JSON.parse(JSON.stringify(payload)));
  };
  return { runtime, viewport, state, emit, lease, reset, sentry, ref };
}

it('flushes VT13 input immediately when leaving the driver camera and discards pending mouse motion', async () => {
  const { runtime, viewport } = await setup();
  const adapter = new InputAdapter();
  const store = useAppStore.getState();
  store.setCameraMode(1);
  viewport.bind(adapter);
  vi.spyOn(runtime.localEngine, 'isConnected').mockReturnValue(true);
  const send = vi.spyOn(runtime.engineBridge, 'sendVt13Input').mockReturnValue(true);
  store.patchVt13State({ trigger: true, leftX: 1, pressedKeys: { KeyW: true } });
  adapter.injectKeyDown('KeyW');
  viewport.forwardVt13(100, adapter.poll(), true);
  adapter.injectMouseDelta(20, 30);
  viewport.forwardVt13(102, adapter.poll(), true);
  send.mockClear();
  adapter.setCameraMode(3);
  store.setCameraMode(3);
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ trigger: false, leftX: 0, pressedKeys: {} }));
  adapter.injectMouseButton(1, true);
  adapter.injectKeyDown('KeyD');
  viewport.forwardVt13(103, adapter.poll(), false);
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ pressedKeys: {} }), {
    keysMask: 0, mouseLeft: false, mouseRight: false, mouseMiddle: false, mouseX: 0, mouseY: 0, mouseZ: 0,
  });
});

it('applies an actual 0x0120 cumulative order through the local bridge once after loss and retransmission', async () => {
  const { runtime, viewport, emit, sentry, ref } = await setup();
  viewport.bind(new InputAdapter());
  const frame = serialFrame(0x0301);
  const data = new DataView(Uint8Array.from(frame).buffer);
  expect(data.getUint16(7, true)).toBe(0x120);
  expect(data.getUint16(9, true)).toBe(7);
  expect(data.getUint16(11, true)).toBe(0x8080);
  const request = data.getUint32(13, true);
  const route = vi.spyOn(runtime.sessionBridge, 'sendSentryCommand');
  const before = ref.getSnapshot();
  // The initial order was lost. A repeated cumulative request buys 10 locally and one remote batch.
  emit(10000, []);
  expect(route).not.toHaveBeenCalled();
  emit(50000, [request]);
  expect(route).toHaveBeenCalledExactlyOnceWith(7, request);
  expect(route.mock.results[0].value).toBe(true);
  expect(sentry().sentry).toMatchObject({ ammoPurchased: 10, remoteAmmoOrders: 1 });
  expect(ref.getSnapshot().redGold).toBe(before.redGold - 160);
  expect(ref.getSnapshot().redAmmoPurchased).toBe((before.redAmmoPurchased ?? 0) + 110);
  emit(50000, [request]);
  expect(route).toHaveBeenCalledTimes(1);
  emit(90000, [request]);
  expect(route).toHaveBeenCalledTimes(2);
  expect(ref.getSnapshot().redGold).toBe(before.redGold - 160);
  expect(ref.getSnapshot().redAmmoPurchased).toBe((before.redAmmoPurchased ?? 0) + 110);
  const sent = sanitizeMatchSnapshotForRefereeSync(runtime.session.getLatestMatchSnapshot());
  expect(sent.robots.find(r => r.robotId === 7)?.sentry).toMatchObject({ ammoPurchased: 10, remoteAmmoOrders: 1 });
});

it('ignores cached poses, old rounds, different seats and revoked controllers and retains accepted order', async () => {
  const { runtime, viewport, emit, sentry, lease, reset } = await setup();
  const route = vi.spyOn(runtime.sessionBridge, 'sendSentryCommand');
  const posture = 1 << 21;
  emit(10000, [posture]);
  viewport.bind(new InputAdapter());
  emit(10000, [posture]);
  emit(20000, [posture], { sentryResetSequence: reset + 1 });
  emit(30000, [posture], { robotId: 107 });
  emit(40000, [posture], { profileId: 'wheel_leg' });
  emit(50000, [posture], { arenaId: 'lab_flat' });
  emit(60000, [posture], { running: false });
  useAppStore.setState({ lease: lease(false) });
  emit(70000, [posture]);
  useAppStore.setState({ lease: lease(true) });
  emit(70000, [posture]);
  expect(route).not.toHaveBeenCalled();
  expect(sentry().sentry?.posture).toBe(3);
  emit(80000, [posture, 2 << 21]);
  expect(route.mock.calls).toEqual([[7, posture], [7, 2 << 21]]);
  expect(sentry().sentry?.posture).toBe(1);
  useAppStore.setState({ selectedTeam: 'spectator' });
  emit(90000, [posture]);
  expect(route).toHaveBeenCalledTimes(2);
});
