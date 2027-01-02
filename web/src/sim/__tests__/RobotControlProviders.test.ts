import { describe, expect, it, vi } from 'vitest';
import type { McuHilPosePayload } from '@/contracts';
import { DirectControlProvider } from '../control/DirectControlProvider';
import { McuHilControlProvider } from '../control/McuHilControlProvider';
import { RemotePeerControlProvider } from '../control/RemotePeerControlProvider';
import { EMPTY_DIRECT_INPUT } from '../sessionFrameAssembler';
import { WebLocalSession } from '../WebLocalSession';

function pose(): McuHilPosePayload {
  return {
    running: true, robotId: 3, arenaId: 'rmuc2027_7v7', profileId: 'wheel_leg',
    simTimeSec: 1.25, mcuTimeUs: 1250000, localRobotTimeScale: 0.7,
    position: { x: 3.2, y: 0, z: 0.7 }, orientation: { x: 0, y: 0, z: 0, w: 1 },
    linearVelocity: { x: -1, y: 0, z: 0 }, angularVelocity: { x: 0, y: 0, z: 0 },
    gimbalYawRad: 0.25, gimbalPitchRad: -0.1, joints: { yaw_joint: 0.25 }, isGrounded: true,
    physicsStepMs: 0.98, cpuLoadPct: 38, memoryMb: 200, circuitBreakerTrips: 0, boards: [],
    energy: {
      powerW: 71, bufferJ: 52, capacitorJ: 1440, capacityJ: 2000, thrustScale: 1,
      cutSeconds: 0, capacitorEnabled: true, limitEnabled: true, limitW: 80,
    },
    shots: [{ speedMps: 25, origin: { x: 3.1, y: 0, z: 0.8 }, velocity: { x: -25, y: 0, z: 0 } }],
    customUiGraphics: [{
      name: 1, type: 0, layer: 1, color: 6, width: 2, x: 10, y: 10, endX: 80, endY: 80,
      radius: 0, startAngle: 0, endAngle: 0, fontSize: 0, text: '',
    }],
  };
}

describe('WebLocalSession drive providers', () => {
  it('keeps WS poses on an unavailable mapping, wrong seat or malformed sample and reopens on restart', async () => {
    const session = new WebLocalSession({ enableWasmWorker: false });
    const bridge = {
      openMcuPoseShm: vi.fn(() => true).mockReturnValueOnce(false),
      pollMcuPoseShm: vi.fn<() => Float64Array | null>(),
      closeMcuPoseShm: vi.fn(),
    };
    const descriptor = { name: 'first', version: 1, joints: [] };
    const ws = { ...pose(), shots: [] };
    const sample = new Float64Array([1.265, 1265000, 3, 1, 4, 1, 0.4, 0, 0, 0, 1, 2, 0, 0, 0, 0, 1, 0.3, 0]);
    const x = () => {
      session.stepFrame(0.016);
      return session.getPhysicsBridge().getRobotState(3)?.position.x;
    };
    try {
      await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3);
      session.setControlSource('mcu');
      session.setMcuPoseSource(bridge, descriptor);
      session.ingestMcuHilPose(ws);
      expect(x()).toBe(ws.position.x);
      expect(bridge.pollMcuPoseShm).not.toHaveBeenCalled();
      session.setMcuPoseSource(bridge, descriptor);
      bridge.pollMcuPoseShm.mockReturnValue(sample);
      sample[2] = 4;
      expect(x()).toBe(ws.position.x);
      sample[2] = 3;
      bridge.pollMcuPoseShm.mockReturnValueOnce(sample.subarray(0, 18));
      expect(x()).toBe(ws.position.x);
      sample[4] = NaN;
      expect(x()).toBe(ws.position.x);
      sample[4] = 4;
      expect(x()).toBe(4);
      session.clearMcuHilPose();
      expect(bridge.closeMcuPoseShm).toHaveBeenCalledOnce();
      session.setMcuPoseSource(bridge, { ...descriptor, name: 'next' });
      session.ingestMcuHilPose({ ...ws, mcuTimeUs: 0 });
      sample[1] = 1000;
      sample[4] = -5;
      expect(x()).toBe(-5);
    } finally { session.dispose(); }
    expect(bridge.closeMcuPoseShm).toHaveBeenCalledTimes(2);
  });

  it('samples the latest MCU pose once before camera assembly without replaying socket events', async () => {
    const session = new WebLocalSession({ enableWasmWorker: false });
    const sample = new Float64Array([1.265, 1265000, 3, 1, 4, 1, 0.4, 0, 0, 0, 1, 2, 0, 0, 0, 0, 1, 0.3, 0, 0.6]);
    const bridge = {
      openMcuPoseShm: vi.fn(() => true),
      pollMcuPoseShm: vi.fn<() => Float64Array | null>(() => sample),
      closeMcuPoseShm: vi.fn(),
    };
    const descriptor = { name: 'test', version: 1, joints: ['gimbal_yaw_joint'] };
    try {
      await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3);
      session.setControlSource('mcu');
      session.setCameraMode(2);
      session.setMcuPoseSource(bridge, descriptor);
      session.setMcuPoseSource(bridge, descriptor);
      const ws = pose();
      const fired = vi.fn();
      session.subscribeShotFired(fired);
      session.ingestMcuHilPose(ws);
      session.stepFrame(0.016);
      expect(bridge.openMcuPoseShm).toHaveBeenCalledOnce();
      expect(bridge.pollMcuPoseShm).toHaveBeenCalledOnce();
      expect(session.getMcuHilTelemetry()).toBe(ws);
      const frame = session.getLatestRenderFrame();
      expect(frame.robots.find(r => r.robotId === 3)?.position.x).toBe(4);
      expect(session.getPhysicsBridge().getRobotState(3)).toMatchObject({
        position: { x: 4 }, linearVelocity: { x: 2 }, joints: { gimbal_yaw_joint: 0.6 },
      });
      sample[1] += 1000;
      sample[4] += 0.01;
      session.stepFrame(0.006);
      expect(session.getLatestRenderFrame().mainCamera.position.x - frame.mainCamera.position.x).toBeCloseTo(0.01, 7);
      bridge.pollMcuPoseShm.mockReturnValueOnce(null);
      session.ingestMcuHilPose({ ...ws, shots: [] });
      session.stepFrame(0.016);
      expect(session.getPhysicsBridge().getRobotState(3)?.position.x).toBe(4.01);
      expect(fired).toHaveBeenCalledOnce();
      session.ingestMcuHilPose({ ...ws, shots: [], mcuTimeUs: 1300000 });
      session.stepFrame(0.016);
      expect(session.getPhysicsBridge().getRobotState(3)?.position.x).toBe(ws.position.x);
      session.setControlSource('direct');
      expect(bridge.closeMcuPoseShm).toHaveBeenCalledOnce();
      session.stepFrame(0.016);
      expect(bridge.pollMcuPoseShm).toHaveBeenCalledTimes(4);
    } finally { session.dispose(); }
  });

  it('merges continuous HIL updates and projects a single immutable snapshot at the read boundary', async () => {
    const session = new WebLocalSession({ enableWasmWorker: false });
    try {
      await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3);
      session.setControlSource('mcu');
      const referee = session.getRefereeEngine();
      const projected = vi.spyOn(referee, 'getSnapshot');
      const sample = { ...pose(), shots: [] };
      session.ingestMcuHilPose(sample);
      session.ingestMcuHilPose({ ...sample, energy: { ...sample.energy!, powerW: 45 } });
      expect(projected).not.toHaveBeenCalled();
      const first = session.getLatestMatchSnapshot();
      expect(projected).toHaveBeenCalledTimes(1);
      expect(first.localChassisEnergy?.powerW).toBe(45);
      expect(first.customUiGraphics).toEqual(sample.customUiGraphics);
      session.ingestMcuHilPose({ ...pose(), shots: [], energy: { ...sample.energy!, powerW: 45 } });
      expect(session.getLatestMatchSnapshot()).toBe(first);
      expect(projected).toHaveBeenCalledTimes(1);

      projected.mockClear();
      session.ingestMcuHilPose({ ...sample, customUiGraphics: null });
      session.stepFrame(1 / 60);
      expect(projected).toHaveBeenCalledTimes(1);
      const second = session.getLatestMatchSnapshot();
      expect(second.customUiGraphics).toBe(first.customUiGraphics);
      expect(second.localChassisEnergy?.powerW).toBe(71);
      const graphic = sample.customUiGraphics![0];
      for (const field of Object.keys(graphic) as Array<keyof typeof graphic>) {
        const next = { ...graphic, [field]: field === 'text' ? 'abc' : graphic[field] + 1 };
        session.ingestMcuHilPose({ ...sample, customUiGraphics: [next] });
        const changed = session.getLatestMatchSnapshot().customUiGraphics;
        expect(changed[0]).toEqual(next);
        next.x = 999;
        expect(changed[0].x).not.toBe(999);
        session.ingestMcuHilPose({ ...sample });
        expect(session.getLatestMatchSnapshot().customUiGraphics[0]).toEqual(graphic);
      }
      session.ingestMcuHilPose({ ...sample, customUiGraphics: [] });
      expect(session.getLatestMatchSnapshot().customUiGraphics).toEqual([]);
      expect(first.customUiGraphics).toEqual([graphic]);
      session.clearMcuHilPose();
      expect(session.getLatestMatchSnapshot().localChassisEnergy).toBeUndefined();
    } finally {
      session.dispose();
    }
  });

  it('notifies the host with the updated HIL penalty and suppresses repeated cut telemetry', async () => {
    const session = new WebLocalSession({ enableWasmWorker: false });
    const penalties: number[] = [];
    session.subscribeOverpowerTripped((id) => {
      const robot = session.getLatestMatchSnapshot().robots.find(r => r.robotId === id)!;
      penalties.push(robot.overpowerRemainingSeconds);
    });
    try {
      await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3);
      session.applyRefereeCommand('start');
      session.setControlSource('mcu');
      const sample = pose();
      const tripped = { ...sample, shots: [], energy: { ...sample.energy!, cutSeconds: 5 } };
      session.ingestMcuHilPose(tripped);
      session.ingestMcuHilPose({ ...tripped });
      expect(penalties).toEqual([5]);
    } finally {
      session.dispose();
    }
  });

  it('uses one selected local provider alongside remote peers and excludes the local seat from peer motion', async () => {
    const direct = new DirectControlProvider();
    const mcu = new McuHilControlProvider();
    const remote = new RemotePeerControlProvider();
    const directStep = vi.spyOn(direct, 'step');
    const mcuStep = vi.spyOn(mcu, 'step');
    const remoteStep = vi.spyOn(remote, 'step');
    const session = new WebLocalSession({ enableWasmWorker: false, controlProviders: { direct, mcu, remote } });
    const inputSink = { sendVt13: vi.fn() };
    const fired = vi.fn();
    session.subscribeShotFired(fired);
    try {
      await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3);
      session.setRemotePlayerOnline(103, true, 'wheel_leg');
      const sample = vi.fn(() => [
        { robotId: 3, position: { x: 11, y: 0, z: 0.24 } },
        { robotId: 103, position: { x: -2, y: 2, z: 0.24 } },
      ]);
      session.setRemoteMotionProvider(sample);
      session.pushInput({ ...EMPTY_DIRECT_INPUT, moveForward: 1 }, inputSink);
      session.stepFrame(0.02);
      expect(directStep).toHaveBeenCalledOnce();
      expect(inputSink.sendVt13).not.toHaveBeenCalled();
      expect(remoteStep.mock.results[0].value).toHaveLength(1);

      const telemetry = pose();
      session.setControlSource('mcu');
      session.setAutoAimToggle(true);
      session.pushInput({ ...EMPTY_DIRECT_INPUT, firePrimary: true, jump: true, gimbalYawDeltaRad: 2 }, inputSink);
      expect(inputSink.sendVt13).toHaveBeenCalledOnce();
      expect(session.ingestMcuHilPose(telemetry)).toBe(true);
      expect(session.ingestMcuHilPose(telemetry)).toBe(false);
      for (let i = 0; i < 4; i++) session.stepFrame(0.02, { measuredStepMs: 200 });
      expect(directStep).toHaveBeenCalledOnce();
      expect(mcuStep).toHaveBeenCalledTimes(4);
      expect(remoteStep).toHaveBeenCalledTimes(5);
      expect(mcuStep.mock.calls[3][0].worldDtSec).toBe(0.02);
      expect(mcuStep.mock.calls[3][0].localDtSec).toBeLessThan(0.02);
      expect(fired).toHaveBeenCalledOnce();
      const physics = session.getPhysicsBridge();
      expect(physics.getRobotState(3)).toMatchObject({
        position: telemetry.position, joints: telemetry.joints, gimbalWorldYawRad: 0.25,
        chassisPowerWatts: 71, superCapEnergyRatio: 0.72,
      });
      expect(physics.getRobotState(103)?.position).toEqual(sample.mock.results[0].value[1].position);
      expect(session.getLatestMatchSnapshot().customUiGraphics).toHaveLength(1);
      expect(session.getLatestMatchSnapshot().localChassisEnergy?.powerW).toBe(71);
      expect(session.getLatestRenderFrame().robots.find((r) => r.robotId === 3)?.position).toEqual(telemetry.position);

      session.setRemoteMotionProvider(null);
      session.setControlSource('direct');
      session.ingestMcuHilPose(pose());
      session.stepFrame(0.02);
      expect(sample).toHaveBeenCalledTimes(5);
      expect(directStep).toHaveBeenCalledTimes(2);
      expect(session.getMcuHilTelemetry()).toBeNull();
      expect(session.getLatestMatchSnapshot().customUiGraphics ?? []).toHaveLength(0);
      expect(session.getLatestMatchSnapshot().localChassisEnergy?.powerW).not.toBe(71);
      expect(fired).toHaveBeenCalledOnce();
    } finally {
      session.dispose();
    }
  });

  it('releases stale HIL state on silence, stop and seat switches, and ignores late or cached events', async () => {
    const session = new WebLocalSession({ enableWasmWorker: false });
    const fired = vi.fn();
    session.subscribeShotFired(fired);
    try {
      await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3);
      session.setControlSource('mcu');
      const source = pose();
      session.ingestMcuHilPose(source, true);
      session.stepFrame(0.02);
      expect(fired).not.toHaveBeenCalled();
      expect(session.getMcuHilTelemetry()).toBe(source);
      for (let i = 0; i < 21; i++) session.stepFrame(0.05);
      expect(session.getMcuHilTelemetry()).toBeNull();
      expect(session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)?.rfidMask1).toBe(0);
      expect(session.getLatestMatchSnapshot().customUiGraphics ?? []).toHaveLength(0);
      expect(session.getLatestMatchSnapshot().localChassisEnergy).toBeUndefined();
      expect(session.getPhysicsBridge().getRobotState(3)?.position).toEqual(source.position);
      expect(session.ingestMcuHilPose(pose())).toBe(true);
      expect(fired).toHaveBeenCalledOnce();
      session.ingestMcuHilPose({ ...pose(), running: false });
      expect(session.getMcuHilTelemetry()).toBeNull();
      await session.setLocalPlayerSeat(4, 'wheel_leg');
      session.ingestMcuHilPose(pose());
      expect(session.getMcuHilTelemetry()).toBeNull();
      expect(fired).toHaveBeenCalledOnce();
      session.ingestMcuHilPose({ ...pose(), robotId: 4 });
      expect(fired).toHaveBeenCalledTimes(2);
      session.stepFrame(0.02);
      expect(session.getLatestMatchSnapshot().localChassisEnergy).toMatchObject({ robotId: 4, powerW: 71 });
      session.stopArena();
      expect(session.getMcuHilTelemetry()).toBeNull();
      expect(session.getLatestMatchSnapshot().customUiGraphics ?? []).toHaveLength(0);
    } finally {
      session.dispose();
    }
  });
});
