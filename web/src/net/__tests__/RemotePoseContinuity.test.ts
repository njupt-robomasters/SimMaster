import { describe, expect, it } from 'vitest';
import { quatFromAxisAngle, vec3, yawFromQuat } from '@/sim/math3d';
import { ArenaBallisticsCollider, ArenaGeomType } from '@/sim/physics/ArenaBallisticsCollider';
import { RemoteRobotSyncAdapter } from '../RemoteRobotSyncAdapter';
import { slideRemotePrediction } from '../sync/RemoteMotion';

function frame(tick: number, x: number, velocity: number, yaw = 0) {
  return {
    robotId: 3, profileId: 'wheel_leg', clientTick: tick,
    position: vec3(x, 0, 0.25), orientation: quatFromAxisAngle(vec3(0, 0, 1), yaw),
    linearVelocity: vec3(velocity, 0, 0), angularVelocityZ: 0.4,
    gimbalWorldYawRad: yaw, gimbalPitchRad: yaw / 3, joints: { left_hip_joint: yaw },
  };
}

describe('Remote pose continuity', () => {
  it('moves a relocated pilot immediately without sweeping a collision proxy through other robots', () => {
    const host = new RemoteRobotSyncAdapter();
    const first = host.encodeLocalClientFrame({ ...frame(8, 10.34, 0, 0.3), position: vec3(10.34, 0.52, 0.27) });
    const next = host.encodeLocalClientFrame({
      ...frame(9, -7.8, 0), position: vec3(-7.8, -2.4, 0.217), includeJoints: false,
    });
    host.ingestClientFrame(first, 1000, 'pilot');
    const oldJoints = host.sampleRobot(3, 1000)!.joints;
    expect(oldJoints.left_hip_joint).toBeCloseTo(0.3, 3);
    host.ingestClientFrame(next, 1033, 'pilot');
    for (const ms of [1033, 1049, 1066]) {
      const [target] = host.toRemoteRobotMotionTargets(ms);
      expect(target.position.x).toBeCloseTo(-7.8, 3);
      expect(target.position.y).toBeCloseTo(-2.4, 3);
      expect(target.joints.left_hip_joint).toBe(oldJoints.left_hip_joint);
    }
    expect(host.ingestClientFrame(first, 1070, 'pilot')).toBeNull();
    const moving = { ...frame(10, -7.7, 0), position: vec3(-7.7, -2.4, 0.217) };
    host.ingestClientFrame(host.encodeLocalClientFrame(moving), 1073, 'pilot');
    expect(host.sampleRobot(3, 1093)!.position.x).toBeCloseTo(-7.75, 3);
  });

  it('snaps the relocated chassis and its supplied joints together, even during short loss recovery', () => {
    const guest = new RemoteRobotSyncAdapter();
    const publish = (tick: number, x: number, yaw: number, at: number) =>
      guest.ingestWorldFrame(guest.buildWorldFrame({ robots: [frame(tick, x, 0, yaw)], serverTimeUs: at * 1000 }), at, 'host');
    publish(1, -10, 0.3, 1000);
    publish(2, -9.8, 0.4, 1200);
    publish(3, 8, -0.9, 1230);
    const settled = guest.sampleRobot(3, 1230)!;
    expect(settled.position.x).toBeCloseTo(8, 3);
    expect(yawFromQuat(settled.orientation)).toBeCloseTo(-0.9, 3);
    expect(settled.gimbalWorldYawRad).toBeCloseTo(-0.9, 3);
    expect(settled.joints.left_hip_joint).toBeCloseTo(-0.9, 3);
    publish(4, 8.1, -0.9, 1260);
    expect(guest.sampleRobot(3, 1275)!.position.x).toBeCloseTo(8.05, 3);
  });

  it('isolates invalid duplicate joints and accepts a corrected frame after a complete rejection', () => {
    const adapter = new RemoteRobotSyncAdapter();
    const robots = [frame(1, 2, 0), { ...frame(1, 5, 0), robotId: 103 }];
    const world = adapter.buildWorldFrame({ robots, serverTimeUs: 1000 });
    const bad = { robotId: 3, packedAngles: new Uint8Array(3) };
    const mixed = { ...world, joints: [bad, ...world.joints!] };
    const partial = adapter.ingestWorldFrameChecked(mixed, 1000, 'host');
    expect(partial.accepted).toBe(true);
    expect(partial.robots.map(r => r.robotId)).toEqual([103]);
    expect(adapter.getLatestRobotPose(3, 1000)).toBeNull();

    const next = adapter.buildWorldFrame({ robots: [robots[0]], serverTimeUs: 2000 });
    expect(adapter.ingestWorldFrameChecked({ ...next, joints: [bad] }, 1033, 'host'))
      .toMatchObject({ accepted: false, reason: 'ALL_ROBOT_JOINTS_POISONED' });
    expect(adapter.getLatestWorldMeta()?.serverTimeUs).toBe(1000);
    expect(adapter.ingestWorldFrameChecked(next, 1034, 'host').accepted).toBe(true);
    expect(adapter.getLatestRobotPose(3, 1034)?.position.x).toBe(2);
  });

  it('interpolates with endpoint speeds and starts a jittered update at the displayed pose, gimbal and joint values', () => {
    const adapter = new RemoteRobotSyncAdapter();
    adapter.ingestClientFrame(adapter.encodeLocalClientFrame(frame(1, 0, 0)), 1000);
    adapter.ingestClientFrame(adapter.encodeLocalClientFrame(frame(2, 0.08, 4, 0.4)), 1040);
    const mid = adapter.sampleRobot(3, 1060)!;
    expect(mid.position.x).toBeCloseTo(0.02, 5);
    expect(yawFromQuat(mid.orientation)).toBeCloseTo(0.2, 3);
    adapter.ingestClientFrame(adapter.encodeLocalClientFrame(frame(3, 0.12, 2, 0.5)), 1060);
    const start = adapter.sampleRobot(3, 1060)!;
    expect(start.position).toEqual(mid.position);
    expect(start.orientation).toEqual(mid.orientation);
    expect(start.gimbalWorldYawRad).toBe(mid.gimbalWorldYawRad);
    expect(start.joints).toEqual(mid.joints);
    expect(adapter.getLatestRobotPose(3)?.position.x).toBeCloseTo(0.12, 4);
  });

  it('preserves the bounded extrapolation point across a loss and converges in at most 120ms without overshoot', () => {
    const adapter = new RemoteRobotSyncAdapter();
    adapter.ingestClientFrame(adapter.encodeLocalClientFrame(frame(1, 0, 2)), 1000);
    adapter.ingestClientFrame(adapter.encodeLocalClientFrame(frame(2, 0.08, 2, 0.4)), 1040);
    const lost = adapter.sampleRobot(3, 1300)!;
    expect(lost.extrapolationMs).toBe(150);
    expect(lost.position.x).toBeCloseTo(0.38, 5);
    adapter.ingestClientFrame(adapter.encodeLocalClientFrame(frame(3, 0.32, -0.1, 0.8)), 1300);
    expect(adapter.sampleRobot(3, 1300)!.position).toEqual(lost.position);
    expect(adapter.sampleRobot(3, 1300)!.orientation).toEqual(lost.orientation);
    let previous = lost.position.x;
    for (let ms = 10; ms <= 120; ms += 10) {
      const x = adapter.sampleRobot(3, 1300 + ms)!.position.x;
      expect(x).toBeLessThanOrEqual(previous);
      expect(x).toBeGreaterThanOrEqual(0.32 - 1e-6);
      previous = x;
    }
    expect(previous).toBeCloseTo(0.32, 5);
    adapter.ingestClientFrame(adapter.encodeLocalClientFrame(frame(4, 0.7, 0)), 1700);
    adapter.ingestClientFrame(adapter.encodeLocalClientFrame(frame(5, 0.7, 0)), 1733);
    expect(adapter.sampleRobot(3, 1766)!.position.x).toBeLessThan(0.7);
    expect(adapter.sampleRobot(3, 1820)!.position.x).toBeCloseTo(0.7, 5);
  });

  it('slides a prediction along the wall and clamps the arena perimeter while allowing an authoritative correction', () => {
    const collider = ArenaBallisticsCollider.fromSnapshot({
      arenaId: 'rmul2027_3v3', meshes: [],
      geoms: [{
        geomId: 1, name: 'wall', group: 0, type: ArenaGeomType.Box, meshIndex: -1, isDynamicProp: false,
        pos: [0.5, 0, 0.4], size: [0.05, 3, 0.4], mat: [1, 0, 0, 0, 1, 0, 0, 0, 1],
      }],
    });
    const adapter = new RemoteRobotSyncAdapter();
    adapter.setMotionConstraint((_id, start, goal) => slideRemotePrediction('rmul2027_3v3', collider, 0.2, start, goal));
    const moving = { ...frame(1, 0, 0), linearVelocity: vec3(4, 1, 0) };
    adapter.ingestClientFrame(adapter.encodeLocalClientFrame(moving), 1000);
    const blocked = adapter.sampleRobot(3, 1300)!;
    expect(blocked.position.x).toBeCloseTo(0.25, 4);
    expect(blocked.position.y).toBeCloseTo(0.15, 4);
    adapter.ingestClientFrame(adapter.encodeLocalClientFrame(frame(2, 2, 0)), 1300);
    expect(adapter.sampleRobot(3, 1300)!.position).toEqual(blocked.position);
    expect(adapter.sampleRobot(3, 1420)!.position.x).toBeCloseTo(2, 5);
    expect(slideRemotePrediction('rmul2027_1v1', null, 0.25, vec3(4.5, 2.5), vec3(5.5, 3.5)).x).toBeCloseTo(4.71, 4);
    expect(slideRemotePrediction('lab_flat', null, 0.25, vec3(32, 0), vec3(33, 1)).x).toBe(33);
  });

  it('keeps the displayed path as a spectator becomes host and the same pilot refreshes', () => {
    const adapter = new RemoteRobotSyncAdapter();
    const first = adapter.buildWorldFrame({ robots: [frame(1, 0, 0)], serverTimeUs: 1000 });
    const second = adapter.buildWorldFrame({ robots: [frame(2, 0.08, 4, 0.4)], serverTimeUs: 2000 });
    adapter.ingestWorldFrame(first, 1000, 'host');
    adapter.ingestWorldFrame(second, 1040, 'host');
    const before = adapter.sampleRobot(3, 1060)!;
    const direct = adapter.encodeLocalClientFrame(frame(42, 0.16, 4, 0.6));
    adapter.ingestClientFrame(direct, 1060, 'pilot');
    const after = adapter.sampleRobot(3, 1060)!;
    expect(after.position).toEqual(before.position);
    expect(after.gimbalWorldYawRad).toBe(before.gimbalWorldYawRad);
    expect(after.joints).toEqual(before.joints);
    expect(adapter.ingestClientFrame(direct, 1061, 'pilot')).toBeNull();
    adapter.resetPilotClock(3);
    const fresh = adapter.encodeLocalClientFrame(frame(1, 0.25, 4));
    expect(adapter.ingestClientFrame(fresh, 1080, 'pilot')).not.toBeNull();
    expect(adapter.ingestClientFrame(fresh, 1081, 'pilot')).toBeNull();
    expect(adapter.sampleRobot(3, 3000)?.isStale).toBe(true);
    const other = adapter.encodeLocalClientFrame(frame(1, 9, 0));
    expect(adapter.ingestClientFrame(other, 3020, 'fresh')?.position.x).toBe(9);
    expect(adapter.sampleRobot(3, 3020)?.position.x).toBe(9);
    adapter.removeRobot(3);
    expect(adapter.sampleRobot(3, 3020)).toBeNull();
  });

  it('keeps current Ch0 tracks and duplicate fences intact across explicit resets', () => {
    const adapter = new RemoteRobotSyncAdapter();
    const first = adapter.buildWorldFrame({ robots: [frame(1, 2, 0)], serverTimeUs: 1000 });
    const second = adapter.buildWorldFrame({ robots: [frame(2, 2.1, 0)], serverTimeUs: 2000 });
    adapter.ingestWorldFrame(first, 1000, 'host');
    adapter.ingestWorldFrame(second, 1040, 'host');
    expect(adapter.sampleRobot(3, 1060)?.position.x).toBeCloseTo(2.05, 4);
    expect(adapter.ingestWorldFrameChecked(first, 1062, 'host').accepted).toBe(false);
    adapter.resetTrackToPose(3, frame(3, 10, 0, 1), 1063);
    expect(adapter.sampleRobot(3, 1063)?.position.x).toBe(10);
    expect(adapter.sampleRobot(3, 4063)?.position.x).toBe(10);
  });

  it('accepts an earlier world clock after the same host UID changes devices without snapping', () => {
    const adapter = new RemoteRobotSyncAdapter();
    const host = 'host';
    const a = adapter.buildWorldFrame({ robots: [frame(1, 1, 0)], serverTimeUs: 9000 });
    const b = adapter.buildWorldFrame({ robots: [frame(2, 1.3, 1)], serverTimeUs: 1200 });
    expect(adapter.ingestWorldFrameChecked(a, 1000, host).accepted).toBe(true);
    expect(adapter.ingestWorldFrameChecked(b, 1030, host).accepted).toBe(false);
    const before = adapter.sampleRobot(3, 1040)!.position;
    adapter.resetWorldClock();
    expect(adapter.ingestWorldFrameChecked(b, 1040, host).accepted).toBe(true);
    expect(adapter.sampleRobot(3, 1040)?.position).toEqual(before);
    expect(adapter.getLatestRobotPose(3, 1040)?.position.x).toBeCloseTo(1.3);
    expect(adapter.ingestWorldFrameChecked(b, 1050, host).accepted).toBe(false);
  });

  it('does not renew a silent pilot on each host broadcast', () => {
    const host = new RemoteRobotSyncAdapter();
    const spectator = new RemoteRobotSyncAdapter();
    host.ingestClientFrame(host.encodeLocalClientFrame(frame(1, 1, 2)), 1000);
    spectator.ingestWorldFrame(host.buildWorldFrameFromTracks({ nowMs: 1000 }), 1000);
    spectator.ingestWorldFrame(host.buildWorldFrameFromTracks({ nowMs: 1250 }), 1250);
    expect(spectator.sampleRobot(3, 1250)).toMatchObject({ ageMs: 250, extrapolationMs: 150 });
    expect(spectator.sampleRobot(3, 1250)?.position.x).toBeCloseTo(1.3, 4);
    expect(spectator.sampleRobot(3, 2250)?.position.x).toBeCloseTo(1.3, 4);
    host.ingestClientFrame(host.encodeLocalClientFrame(frame(2, 5, 0)), 2300);
    spectator.ingestWorldFrame(host.buildWorldFrameFromTracks({ nowMs: 2430 }), 2430);
    expect(spectator.getLatestRobotPose(3, 2430)?.position.x).toBe(5);
  });
});
