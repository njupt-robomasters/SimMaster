import { describe, expect, it } from 'vitest';
import { RenderFrameEncoder, RENDER_FRAME_MAGIC } from '../RenderFrameEncoder';
import { createSampleFrame } from './renderFrameFixture';

describe('SRF2 scene data', () => {
  it('keeps the heat lock bit independent of the cooling ratio', () => {
    const frame = createSampleFrame();
    const robot = frame.robots[0];
    robot.isHeatLocked = true;
    robot.heatRatio = .375;
    const bytes = new RenderFrameEncoder().encode(frame, 1, 1);
    const start = 24 + 48;
    const view = new DataView(bytes.buffer, bytes.byteOffset);
    expect(view.getUint8(start + 2) & 16).toBe(16);
    const ratio = start + 7 + view.getUint16(start + 5, true) + 11 * 4;
    expect(view.getFloat32(ratio, true)).toBe(.375);
  });

  it('preserves velocity and limits the exposure to simulated flight in the projectile flags', () => {
    const encoder = new RenderFrameEncoder();
    const frame = createSampleFrame();
    frame.robots = [];
    const shot = frame.projectiles[0];
    const offset = 24 + 48 + 4;
    for (const [i, age] of [0, 0.001, 0.016, 0.05, 4].entries()) {
      shot.ageSeconds = age;
      shot.luminous = i % 2 === 0;
      const bytes = encoder.encode(frame, 1, i + 1);
      expect(bytes[offset + 3]).toBe([1, 2, 33, 100, 101][i]);
      expect(new DataView(bytes.buffer, bytes.byteOffset).getFloat32(offset + 16, true)).toBe(24);
    }
  });

  it('carries the first full camera, sensor and named joints as Z-up floats', () => {
    const frame = createSampleFrame();
    frame.industrialCamera = { ...frame.mainCamera, fovDeg: 55 };
    const bytes = new RenderFrameEncoder().encode(frame, 18, 23);
    const d = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    expect(d.getUint32(0, true)).toBe(RENDER_FRAME_MAGIC);
    expect(d.getUint32(4, true)).toBe(18);
    expect(d.getUint32(8, true)).toBe(23);
    expect(d.getUint8(12)).toBe(3);
    expect(d.getUint8(13)).toBe(1);
    expect(d.getUint16(14, true)).toBe(1);
    expect(d.getFloat64(16, true)).toBe(frame.timestampMs);
    expect(d.getFloat32(24, true)).toBe(8);
    expect(d.getFloat32(28, true)).toBe(-6);
    expect(d.getFloat32(32, true)).toBe(4);
    expect(d.getFloat32(24 + 48 + 36, true)).toBe(55);
    const text = new TextDecoder().decode(bytes);
    expect(text).toContain('gimbal_yaw_joint');
    expect(text).toContain('gimbal_pitch_joint');
    expect(text).toContain('"redBaseOpening":0.5');
    expect(text).not.toContain('showOverheadHealthBars');
    expect(text).not.toContain('quality');
  });

  it('keeps the spectator camera mount separate from the local driver', () => {
    const frame = createSampleFrame();
    const encoder = new RenderFrameEncoder();
    const flags = (seq: number) => encoder.encode(frame, 10, seq)[24 + 48 + 2];
    expect(flags(1)).toBe(2 | 4 | 8);
    frame.viewedRobotId = 107;
    expect(flags(2)).toBe(2 | 4);
    const viewed = frame.robots[0];
    viewed.robotId = 107;
    viewed.team = 'blue';
    viewed.isLocalPlayer = false;
    expect(flags(3)).toBe(1 | 4 | 8);
  });

  it('resets delta state on arena changes and observes in-place mutations of sleeping balls', () => {
    const encoder = new RenderFrameEncoder();
    const frame = createSampleFrame();
    frame.robots = [];
    const ball = frame.projectiles[0];
    ball.caliberMm = 42;
    ball.isResting = true;
    ball.luminous = true;
    const offset = 24 + 48;
    const full = encoder.encode(frame, 1, 1).slice();
    expect(Array.from(full.slice(offset, offset + 8))).toEqual([1, 0, 1, 0, 0, 0, 42, 1]);
    expect(encoder.encode(frame, 1, 2).length).toBe(offset + 4 + 2);
    ball.position.y = 3;
    expect(encoder.encode(frame, 1, 3).length).toBe(offset + 4 + 16 + 2);
    ball.luminous = false;
    expect(Array.from(encoder.encode(frame, 1, 4).slice(offset + 6, offset + 8))).toEqual([42, 0]);
    encoder.reset();
    expect(encoder.encode(frame, 2, 1).length).toBe(full.length);
    frame.projectiles = [];
    expect(encoder.encode(frame, 2, 2)[offset]).toBe(0);
  });

  it('rejects sizes outside the transport budget instead of wrapping field lengths', () => {
    const encoder = new RenderFrameEncoder();
    const frame = createSampleFrame();
    frame.robots[0].profileId = 'x'.repeat(65536);
    expect(() => encoder.encode(frame, 1, 1)).toThrow('Render string too long');
    frame.robots = [];
    const oversized = Array.from({ length: 1501 }, () => ({ ...frame.projectiles[0], isResting: true }));
    frame.projectiles = oversized;
    expect(() => encoder.encode(frame, 1, 2)).toThrow('Render projectile capacity exceeded');
    oversized.length = 1;
    expect(encoder.encode(frame, 1, 3)[24 + 48 + 2]).toBe(1);
  });

  it('keeps the latest prop pose authoritative and sends each stop exactly once', () => {
    const encoder = new RenderFrameEncoder();
    const frame = createSampleFrame();
    frame.robots = [];
    frame.projectiles = [];
    const offset = 24 + 48 + 4;
    const snapshot = (seq: number) => {
      const bytes = encoder.encode(frame, 19, seq);
      const size = new DataView(bytes.buffer).getUint16(offset, true);
      expect(bytes.length).toBe(offset + 2 + size);
      return size ? JSON.parse(new TextDecoder().decode(bytes.subarray(offset + 2))) : null;
    };
    frame.props = {
      ...frame.props,
      redBaseOpening: .65, redBaseCrownOffsetMm: 116, blueBaseHp: 4100,
      stationDoorOpenRed: .55, stationDoorOpenBlue: 1,
      redOutpostAngleRad: 1.25, redOutpostHp: 640, redOutpostOwner: 'blue',
      redOutpostSpinning: true, redOutpostAngularSpeedRadS: -4,
      blueOutpostSpinning: false, blueOutpostAngularSpeedRadS: .54,
      powerRuneAngleRad: -.87, powerRuneDirection: -1,
      redPowerRuneStage: 1, redPowerRuneLitMask: 3, redPowerRuneLockedMask: 4,
      bluePowerRuneStage: 2, bluePowerRuneLargeMode: true, bluePowerRuneProgress: 5,
      redCoreTurnDeg: 25, redCorePose: [-100, 180, 600, 0, 90, 0],
      redCoreJoints: { shoulder: 12, elbow: -34, wrist: 10, yaw: 40, spin: 50, lift: 60, pitch: 70, roll: 80 },
      redCoreStage: 6, redCoreLevel: 3, redCoreTargetDeg: -30,
      blueCoreStage: 7, blueCoreColor: [0, 2, 3], blueCoreJoints: { lift: 97, roll: 45 },
    };
    expect(snapshot(1)).toMatchObject({
      authoritative: true, redBaseOpening: .65, redBaseOffsetMm: 116, blueBaseHp: 4100,
      redStationDoor: .55, blueStationDoor: 1,
      redOutpostAngle: 1.25, redOutpostHp: 640, redOutpostColor: 1,
      redOutpostSpin: 1, redOutpostAngularSpeed: -4, blueOutpostSpin: 0, blueOutpostAngularSpeed: .54,
      runeAngle: -.87, runeDirection: -1, redRuneStage: 1, redRuneMask: 3, redRuneCompleted: 4,
      blueRuneStage: 2, blueRuneLarge: true, blueRuneGroups: 5,
      redCorePose: [-100, 180, 600, 0, 90, 0], redCoreJointDegrees: [25, 12, -34, 10, 40, 50],
      redCoreTracks: [60, 70, 80], redCoreStage: 6, redCoreLevel: 3, redCoreTarget: -30,
      blueCoreColor: [0, 2, 3], blueCoreStage: 7, blueCoreTracks: [97, 0, 45],
    });
    expect(snapshot(2)).toBeNull();
    frame.props.redOutpostSpinning = false;
    expect(snapshot(3)).toMatchObject({ redOutpostAngle: 1.25, redOutpostSpin: 0 });
    expect(snapshot(4)).toBeNull();
    frame.props = { ...createSampleFrame().props, powerRuneTeam: 'blue', powerRuneLitMask: 4, powerRuneLockedMask: 1 };
    expect(snapshot(5)).toMatchObject({
      redRuneStage: 0, blueRuneStage: 1, blueRuneMask: 4, blueRuneCompleted: 1,
      redOutpostSpin: 0, redCoreJointDegrees: [0, 0, 0, 0, 0, 0], blueCoreTracks: [0, 0, 0],
    });
    expect(snapshot(6)).toBeNull();
    encoder.reset();
    expect(snapshot(7)).toMatchObject({ blueRuneMask: 4 });
  });

  it('coalesces before encoding, reuses the scratch buffer and retries full state after failed delivery', () => {
    const encoder = new RenderFrameEncoder();
    const frame = createSampleFrame();
    frame.robots = [];
    const shot = frame.projectiles[0];
    const projectiles: (typeof shot)[] = Array.from({ length: 1500 }, (_, id) => ({
      ...shot, id, position: { x: id / 10, y: 0, z: .0084 }, isResting: true,
    }));
    frame.projectiles = projectiles;
    const first = encoder.encode(frame, 1, 1);
    const offset = 24 + 48;
    const view = new DataView(first.buffer);
    expect(view.getUint16(offset, true)).toBe(1500);
    expect(view.getUint16(offset + 2, true)).toBe(1500);
    projectiles.push(shot);
    projectiles[111].position.y = 1; // intermediate frame skipped under pressure
    projectiles[111].position.y = 2;
    const delta = encoder.encode(frame, 1, 3);
    expect(delta.buffer).toBe(first.buffer);
    expect(delta.length).toBe(offset + 4 + 16 + 28 + 2);
    expect(view.getUint16(offset + 2, true)).toBe(2);
    expect(view.getUint16(offset + 4, true)).toBe(111);
    expect(view.getFloat32(offset + 12, true)).toBe(2);
    expect(view.getUint16(offset + 20, true)).toBe(65535);
    expect(view.getFloat32(offset + 36, true)).toBe(24);
    encoder.reset(); // WebSocket.send failed
    expect(encoder.encode(frame, 1, 4).length).toBe(first.length + 28);
    expect(view.getUint16(offset + 2, true)).toBe(1501);
    projectiles.length = 53;
    expect(encoder.encode(frame, 1, 5).length).toBe(offset + 6);
    expect(view.getUint16(offset, true)).toBe(53);
    projectiles.push({ ...shot, isResting: true });
    expect(encoder.encode(frame, 1, 6).length).toBe(offset + 6 + 16);
    expect(view.getUint16(offset + 4, true)).toBe(53);
  });
});
