import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_LOBBY_RULES } from '@/contracts';
import { quatFromAxisAngle, vec3, wrapAngleRad, yawFromQuat } from '@/sim/math3d';
import { checkedManifest } from '@/sim/robotZip/manifest';
import { listBuiltinRobotManifests } from '@/sim/RobotManifestRegistry';
import { WebLocalSession } from '@/sim/WebLocalSession';
import {
  MAX_JOINT_ANGLES, ProtoCodecError, decodeEnvelope, encodeEnvelope,
} from '../ProtoCodec';
import {
  MAX_REMOTE_EXTRAPOLATION_MS,
  PACKED_JOINT_BYTES,
  RemoteRobotSyncAdapter,
  decodePackedJointAngles,
  encodePackedJointAngles,
} from '../RemoteRobotSyncAdapter';
import { layoutFromManifest } from '../remotePosePacking';
import { RoomMatchPublisher } from '../sync/RoomMatchPublisher';
import { RoomRobotSync } from '../sync/RoomRobotSync';
import type { MultiplayerSnapshot, UnifiedMultiplayerManager } from '../UnifiedMultiplayerManager';

const Z_AXIS = vec3(0, 0, 1);
const quatYaw = (yaw: number) => quatFromAxisAngle(Z_AXIS, yaw);

describe('Full-Configuration Smooth Multiplayer Sync (#85 Part 3)', () => {
  it('round-trips int16 quantized angular & slide joints, rejects malformed buffers, and fits 14 robots every frame within 1100 B', () => {
    const slideFlags = [false, false, false, false, true, true];
    const input = [3.14159, -3.14159, 3 * Math.PI - 0.25, -2.5 * Math.PI, 0.0145, -1.2345];
    const bytes = encodePackedJointAngles(input, slideFlags);
    expect(bytes.byteLength).toBe(input.length * PACKED_JOINT_BYTES);

    // Verify little-endian encoding on slide entry (0.0145 m * 10000 = 145 = 0x0091 LE -> [0x91, 0x00])
    expect(bytes[8]).toBe(145 & 0xff);
    expect(bytes[9]).toBe((145 >> 8) & 0xff);

    const decoded = decodePackedJointAngles(bytes, slideFlags);
    expect(decoded).toHaveLength(input.length);
    expect(Math.abs(wrapAngleRad(decoded[0] - input[0]))).toBeLessThan(1e-4);
    expect(Math.abs(wrapAngleRad(decoded[1] - input[1]))).toBeLessThan(1e-4);
    expect(Math.abs(wrapAngleRad(decoded[2] - input[2]))).toBeLessThan(1e-4);
    expect(Math.abs(wrapAngleRad(decoded[3] - input[3]))).toBeLessThan(1e-4);
    expect(decoded[4]).toBeCloseTo(0.0145, 4);
    expect(decoded[5]).toBeCloseTo(-1.2345, 4);

    // Slide clamping to +/-3.2767 m and NaN/Infinity sanitization
    const extreme = decodePackedJointAngles(
      encodePackedJointAngles([Number.NaN, Number.POSITIVE_INFINITY, 10, -10], [false, false, true, true]),
      [false, false, true, true],
    );
    expect(extreme).toEqual([0, 0, 3.2767, -3.2767]);

    // Raw -32768 int16 clamps cleanly inside [-pi, pi] and [-3.2767, 3.2767]
    const minI16 = new Uint8Array([0x00, 0x80, 0x00, 0x80]);
    const clampedMin = decodePackedJointAngles(minI16, [false, true]);
    expect(clampedMin[0]).toBeCloseTo(-Math.PI, 6);
    expect(clampedMin[1]).toBe(-3.2767);

    // Odd-length and oversized buffers rejected cleanly
    expect(() => decodePackedJointAngles(new Uint8Array(1))).toThrow(ProtoCodecError);
    expect(() => decodePackedJointAngles(new Uint8Array(3))).toThrow(ProtoCodecError);
    expect(() => decodePackedJointAngles(new Uint8Array(MAX_JOINT_ANGLES * 2 + 2))).toThrow(ProtoCodecError);

    // Full 7v7 (14 tunnel_sentry robots = worst case 14 int16 joints/robot + 22 B pose each) fits <= 1100 B on EVERY frame!
    const adapter = new RemoteRobotSyncAdapter({ resolveProfileId: () => 'tunnel_sentry' });
    const ids = [1, 2, 3, 4, 5, 6, 7, 101, 102, 103, 104, 105, 106, 107];
    const robots = ids.map((robotId, idx) => ({
      robotId,
      profileId: 'tunnel_sentry',
      position: vec3(-10 + idx * 1.4, (idx % 2 ? 3.5 : -3.5), 0.05),
      orientation: quatYaw(idx * 0.4 - 2.5),
      linearVelocity: vec3(2.5, -1.2, 0),
      angularVelocityZ: 9.0,
      gimbalWorldYawRad: 0.75,
      gimbalPitchRad: -0.12,
      joints: {
        wheel_fl_joint: idx * 0.5, wheel_fr_joint: idx * 0.5,
        wheel_rl_joint: idx * 0.5, wheel_rr_joint: idx * 0.5,
        yaw1_joint: 0.5, pitch1_joint: 1.145, yaw2_joint: 1.5708, pitch2_joint: -1.145,
        susp_fl_joint: 0.012, susp_fr_joint: 0.013, susp_rl_joint: 0.011, susp_rr_joint: 0.014,
      },
    }));
    const worldFrame = adapter.buildWorldFrame({
      serverTimeUs: 1_760_000_000_000,
      mapId: 3,
      manualOverrideMask: 0x3fff,
      baseOpenMask: 0x03,
      robots,
      includeJoints: true,
    });
    const wire = encodeEnvelope({ worldFrame });
    expect(wire.byteLength).toBeLessThanOrEqual(1100);

    const decodedEnv = decodeEnvelope(wire);
    const res = adapter.ingestWorldFrameChecked(decodedEnv.worldFrame!, 1000, 'host');
    expect(res.accepted).toBe(true);
    expect(res.robots).toHaveLength(14);
    expect(adapter.getLatestRobotPose(107, 1000)?.joints.susp_rr_joint).toBeCloseTo(0.014, 4);
  });

  it('RoomRobotSync sends joints on EVERY pose frame for both seated drivers and spectator hosts (zero 1/3 decimation)', async () => {
    const session = new WebLocalSession({ enableWasmWorker: false });
    await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3);
    try {
      const sentLocal: boolean[] = [];
      const sentHostSpectator: boolean[] = [];
      const snap: MultiplayerSnapshot = {
        roomCode: '123456',
        status: 'hosting',
        arenaId: 'rmuc2027_7v7',
        isHost: true,
        hostUid: 'host',
        epoch: 1,
        arenaEpoch: 0,
        metaRevision: 1,
        rules: DEFAULT_LOBBY_RULES,
        members: [{ uid: 'host', robotId: 3, role: 0, isOnline: true, isVerifiedIdentity: true, profileId: 'wheel_leg' }],
      } as unknown as MultiplayerSnapshot;

      const mp = {
        remoteSync: new RemoteRobotSyncAdapter(),
        getSnapshot: () => snap,
        getSelfPeerId: () => 'host',
        getSeatProfile: () => undefined,
        sendLocalRobotPose: vi.fn((input) => { sentLocal.push(Boolean(input.includeJoints)); return true; }),
        broadcastWorldFrame: vi.fn((includeJoints?: boolean) => { sentHostSpectator.push(Boolean(includeJoints)); return true; }),
      } as unknown as UnifiedMultiplayerManager;

      const publisher = { publishSnapshot: vi.fn(), publishTick: vi.fn() } as unknown as RoomMatchPublisher;
      const sync = new RoomRobotSync(mp, session, publisher, () => 1000, () => 'host');

      for (let i = 0; i < 12; i++) sync.publishPose(snap);
      expect(sentLocal).toEqual(Array.from({ length: 12 }, () => true));

      // Switch host to spectator role -> broadcastWorldFrame(true) on every pose frame
      snap.members = [{ uid: 'host', robotId: 0, role: 1, isOnline: true, isVerifiedIdentity: true }] as unknown as MultiplayerSnapshot['members'];
      for (let i = 0; i < 9; i++) sync.publishPose(snap);
      expect(sentHostSpectator).toEqual(Array.from({ length: 9 }, () => true));
    } finally {
      session.dispose();
    }
  });

  it('extrapolates regular angular/slide joints, fold followers, and sight angles across 0..150 ms packet loss and clamps strictly at 150 ms', () => {
    const adapter = new RemoteRobotSyncAdapter({ resolveProfileId: () => 'tunnel_sentry' });
    const sendAt = (tick: number, ms: number) => {
      const t = (ms - 1000) / 1000;
      const wheel = wrapAngleRad(2.9 + 12.0 * t); // Crosses +pi -> -pi seam!
      const pitch1 = 0.2 + 2.5 * t;
      const susp = 0.01 + 0.2 * t;
      const cf = adapter.encodeLocalClientFrame({
        robotId: 107,
        profileId: 'tunnel_sentry',
        clientTick: tick,
        position: vec3(t * 2, 0, 0.05),
        orientation: quatYaw(0),
        linearVelocity: vec3(2, 0, 0),
        angularVelocityZ: 0,
        gimbalWorldYawRad: wrapAngleRad(0.5 + 3.0 * t),
        gimbalPitchRad: -0.1 + 1.0 * t,
        joints: {
          wheel_fl_joint: wheel,
          pitch1_joint: pitch1,
          susp_fl_joint: susp,
          yaw1_joint: 0.3,
        },
      });
      adapter.ingestClientFrame(cf, ms, 'pilot');
    };

    sendAt(1, 1000);
    sendAt(2, 1033);
    sendAt(3, 1066);

    // At 1099 ms: ageJointMs = 33 ms === jDtMs -> jt = 1.0, jExtraSec = 0 (at frame 3 values)
    const atEnd = adapter.sampleRobot(107, 1099)!;
    expect(atEnd.joints.pitch1_joint).toBeCloseTo(0.2 + 2.5 * 0.066, 3);
    expect(atEnd.joints.susp_fl_joint).toBeCloseTo(0.01 + 0.2 * 0.066, 4);

    // During 0..150 ms packet loss (at 1149 ms -> 50 ms extra; 1199 ms -> 100 ms extra; 1249 ms -> 150 ms extra)
    for (const extraMs of [50, 100, 150]) {
      const sampleMs = 1099 + extraMs;
      const tPred = (1066 - 1000 + extraMs) / 1000;
      const s = adapter.sampleRobot(107, sampleMs)!;
      expect(Math.abs(wrapAngleRad(s.joints.wheel_fl_joint - (2.9 + 12.0 * tPred)))).toBeLessThan(0.015);
      expect(s.joints.pitch1_joint).toBeCloseTo(0.2 + 2.5 * tPred, 2);
      expect(s.joints.uwb_joint).toBeCloseTo(-(0.2 + 2.5 * tPred), 2);
      expect(s.joints.susp_fl_joint).toBeCloseTo(0.01 + 0.2 * tPred, 3);
      expect(Math.abs(wrapAngleRad(s.gimbalWorldYawRad - (0.5 + 3.0 * tPred)))).toBeLessThan(0.01);
      expect(s.gimbalPitchRad).toBeCloseTo(-0.1 + 1.0 * tPred, 2);
    }

    // Past 150 ms loss (e.g. 1600 ms & 2500 ms): strictly clamped at the 150 ms extrapolated state!
    const at150 = adapter.sampleRobot(107, 1099 + MAX_REMOTE_EXTRAPOLATION_MS)!;
    const at500 = adapter.sampleRobot(107, 1600)!;
    const at1500 = adapter.sampleRobot(107, 2500)!;
    expect(at500.joints.wheel_fl_joint).toBeCloseTo(at150.joints.wheel_fl_joint, 6);
    expect(at500.joints.pitch1_joint).toBeCloseTo(at150.joints.pitch1_joint, 6);
    expect(at500.joints.susp_fl_joint).toBeCloseTo(at150.joints.susp_fl_joint, 6);
    expect(at500.gimbalWorldYawRad).toBeCloseTo(at150.gimbalWorldYawRad, 6);
    expect(at500.gimbalPitchRad).toBeCloseTo(at150.gimbalPitchRad, 6);
    expect(at1500.joints.pitch1_joint).toBeCloseTo(at150.joints.pitch1_joint, 6);

    // Explicit resetTrackToPose zeroes joint velocities so reset robot does not drift
    adapter.resetTrackToPose(107, {
      position: vec3(0, 0, 0.05),
      orientation: quatYaw(0),
      gimbalWorldYawRad: 0.2,
      gimbalPitchRad: 0,
      joints: { pitch1_joint: 0.5, susp_fl_joint: 0.02, wheel_fl_joint: 0 },
    }, 3000);
    const afterReset = adapter.sampleRobot(107, 3150)!;
    expect(afterReset.joints.pitch1_joint).toBeCloseTo(0.5, 5);
    expect(afterReset.joints.susp_fl_joint).toBeCloseTo(0.02, 5);
    expect(afterReset.gimbalWorldYawRad).toBeCloseTo(0.2, 5);

    // Large gap (>= 500 ms) cleanly zeroes stale joint velocity instead of projecting across long silence
    adapter.ingestClientFrame(adapter.encodeLocalClientFrame({
      robotId: 107,
      profileId: 'tunnel_sentry',
      clientTick: 10,
      position: vec3(0.5, 0, 0.05),
      orientation: quatYaw(0),
      linearVelocity: vec3(0, 0, 0),
      angularVelocityZ: 0,
      gimbalWorldYawRad: 0.9,
      gimbalPitchRad: 0.2,
      joints: { pitch1_joint: 0.9, susp_fl_joint: 0.04, wheel_fl_joint: 1.0, yaw1_joint: 0.3 },
    }), 3700, 'pilot');
    const afterGap1 = adapter.sampleRobot(107, 3900)!;
    const afterGap2 = adapter.sampleRobot(107, 4050)!;
    expect(afterGap1.joints.pitch1_joint).toBeCloseTo(0.9, 4);
    expect(afterGap2.joints.pitch1_joint).toBeCloseTo(0.9, 4);
  });

  it('honors explicit worldStabilizedJoints: [] (0 stabilized joints) and validates manifest schemas', () => {
    const builtinWheelLeg = listBuiltinRobotManifests().find((m) => m.profileId === 'wheel_leg')!;
    const builtinSentry = listBuiltinRobotManifests().find((m) => m.profileId === 'tunnel_sentry')!;
    expect(builtinWheelLeg.worldStabilizedJoints).toEqual([{ joint: 'gimbal_yaw_joint', sign: 1 }]);
    expect(builtinSentry.worldStabilizedJoints).toEqual([{ joint: 'yaw1_joint', sign: 1 }]);

    // Validated via checkedManifest: empty array, valid chain, and invalid schemas rejected
    expect(checkedManifest({ ...builtinWheelLeg, worldStabilizedJoints: [] }, 'wheel_leg').worldStabilizedJoints).toEqual([]);
    expect(checkedManifest({
      ...builtinSentry,
      worldStabilizedJoints: [{ joint: 'yaw1_joint', sign: 1 }, { joint: 'yaw2_joint', parentJoint: 'yaw1_joint', sign: -1 }],
    }, 'tunnel_sentry').worldStabilizedJoints).toHaveLength(2);
    expect(() => checkedManifest({ ...builtinWheelLeg, worldStabilizedJoints: [{ joint: 'missing' }] }, 'wheel_leg')).toThrow();
    expect(() => checkedManifest({
      ...builtinSentry,
      worldStabilizedJoints: [{ joint: 'yaw1_joint', parentJoint: 'yaw2_joint' }, { joint: 'yaw2_joint', parentJoint: 'yaw1_joint' }],
    }, 'tunnel_sentry')).toThrow();
    expect(() => checkedManifest({ ...builtinWheelLeg, worldStabilizedJoints: [{ joint: 'gimbal_yaw_joint', sign: 0 }] }, 'wheel_leg')).toThrow();

    // Omitting worldStabilizedJoints backward-derives from joints.gimbalYaw
    const legacySpec = layoutFromManifest({
      profileId: 'legacy_bot',
      syncJoints: ['yaw_joint', 'pitch_joint'],
      joints: { gimbalYaw: { joint: 'yaw_joint', axisMj: [0, 0, -1] } },
    });
    expect(legacySpec.worldStabilizedJoints).toEqual([{ name: 'yaw_joint', sign: -1 }]);

    // Explicit worldStabilizedJoints: [] disables world stabilization completely even with joints.gimbalYaw present
    const adapter = new RemoteRobotSyncAdapter({ resolveProfileId: () => 'fixed_turret' });
    adapter.registerManifest({
      profileId: 'fixed_turret',
      syncJoints: ['yaw_joint', 'pitch_joint'],
      worldStabilizedJoints: [],
      joints: { gimbalYaw: { joint: 'yaw_joint', axisMj: [0, 0, 1] } },
    });
    expect(adapter.getProfileSpec('fixed_turret')?.worldStabilizedJoints).toEqual([]);

    const omega = 10.0;
    for (let i = 0; i < 6; i++) {
      const ms = i * 33;
      const chassisYaw = wrapAngleRad(omega * (ms / 1000));
      adapter.ingestClientFrame(adapter.encodeLocalClientFrame({
        robotId: 5,
        profileId: 'fixed_turret',
        clientTick: i + 1,
        position: vec3(0, 0, 0.2),
        orientation: quatYaw(chassisYaw),
        angularVelocityZ: omega,
        gimbalWorldYawRad: chassisYaw,
        gimbalPitchRad: 0,
        joints: { yaw_joint: 0.25, pitch_joint: 0.1 },
      }), ms, 'pilot');
    }
    // During a 100 ms packet drop, yaw_joint stays body-relative at 0.25 rad (NOT counter-rotated!)
    for (const ms of [180, 220, 265]) {
      const s = adapter.sampleRobot(5, ms)!;
      expect(s.joints.yaw_joint).toBeCloseTo(0.25, 3);
    }
  });

  it('keeps 1-level worldStabilizedJoint (wheel_leg) smooth with zero twitch/rewind at 12.5 rad/s spin + jitter + 100 ms packet drop', () => {
    const adapter = new RemoteRobotSyncAdapter({ resolveProfileId: () => 'wheel_leg' });
    const omega = 12.5;
    const turretRate = 1.6; // Continuously panning turret in world space while spinning at 12.5 rad/s!
    const targetWorld = (tSec: number) => wrapAngleRad(0.6 + turretRate * tSec);

    // Send 30 Hz frames with jitter, then a 100 ms packet blackout (ticks 6..8 dropped), then recover!
    const jitters = [0, 6, 18, 4, 14, 2, -1, -1, -1, 8, 12, 3, 0, 10, 4];
    const packets: { recvMs: number; frame: ReturnType<RemoteRobotSyncAdapter['encodeLocalClientFrame']> }[] = [];
    for (let i = 0; i < jitters.length; i++) {
      if (jitters[i] < 0) continue; // 100 ms packet drop!
      const sendMs = Math.round(i * (1000 / 30));
      const tSec = sendMs / 1000;
      const chassisYaw = wrapAngleRad(omega * tSec);
      const wYaw = targetWorld(tSec);
      packets.push({
        recvMs: sendMs + jitters[i],
        frame: adapter.encodeLocalClientFrame({
          robotId: 3,
          profileId: 'wheel_leg',
          clientTick: i + 1,
          position: vec3(1, 0, 0.2),
          orientation: quatYaw(chassisYaw),
          angularVelocityZ: omega,
          gimbalWorldYawRad: wYaw,
          gimbalPitchRad: 0.05,
          joints: { gimbal_yaw_joint: wrapAngleRad(wYaw - chassisYaw), gimbal_pitch_joint: 0.05 },
        }),
      });
    }
    packets.sort((a, b) => a.recvMs - b.recvMs);

    let nextPkt = 0;
    let prevWorldYaw: number | null = null;
    let minWorldVel = Infinity;
    let maxWorldVel = -Infinity;
    let maxErr = 0;

    for (let t = 0; t <= 460; t += 16) {
      while (nextPkt < packets.length && packets[nextPkt].recvMs <= t) {
        adapter.ingestClientFrame(packets[nextPkt].frame, packets[nextPkt].recvMs, 'pilot');
        nextPkt++;
      }
      const s = adapter.sampleRobot(3, t);
      if (!s || t < 64) continue;
      const sampledChassis = yawFromQuat(s.orientation);
      const sampledWorld = wrapAngleRad(sampledChassis + s.joints.gimbal_yaw_joint);
      // Playout lags by ~1 frame (33 ms); check smooth forward progression (zero rewind / twitch)
      if (prevWorldYaw !== null) {
        const vel = wrapAngleRad(sampledWorld - prevWorldYaw) / 0.016;
        minWorldVel = Math.min(minWorldVel, vel);
        maxWorldVel = Math.max(maxWorldVel, vel);
      }
      // Compare against true world heading at playout time (~t - 33 ms)
      maxErr = Math.max(maxErr, Math.abs(wrapAngleRad(sampledWorld - targetWorld((t - 33) / 1000))));
      prevWorldYaw = sampledWorld;
    }

    // Zero rewind (velocity stays strictly positive & smooth around 1.6 rad/s with no twitch/backtrack!)
    expect(minWorldVel).toBeGreaterThan(0);
    expect(maxWorldVel).toBeLessThan(3.0);
    expect(maxErr).toBeLessThan(0.08);

    // Stationary world target during 12.5 rad/s spin + jitter + 100 ms drop stays rock-steady (<0.005 rad)
    const steady = new RemoteRobotSyncAdapter({ resolveProfileId: () => 'wheel_leg' });
    const fixedWorld = -0.85;
    const steadyPkts: { recvMs: number; frame: ReturnType<RemoteRobotSyncAdapter['encodeLocalClientFrame']> }[] = [];
    for (let i = 0; i < jitters.length; i++) {
      if (jitters[i] < 0) continue;
      const sendMs = Math.round(i * (1000 / 30));
      const chassisYaw = wrapAngleRad(omega * (sendMs / 1000));
      steadyPkts.push({
        recvMs: sendMs + jitters[i],
        frame: steady.encodeLocalClientFrame({
          robotId: 3, profileId: 'wheel_leg', clientTick: i + 1,
          position: vec3(1, 0, 0.2), orientation: quatYaw(chassisYaw), angularVelocityZ: omega,
          gimbalWorldYawRad: fixedWorld, gimbalPitchRad: 0,
          joints: { gimbal_yaw_joint: wrapAngleRad(fixedWorld - chassisYaw) },
        }),
      });
    }
    steadyPkts.sort((a, b) => a.recvMs - b.recvMs);
    let sp = 0;
    let maxSteadyErr = 0;
    for (let t = 0; t <= 460; t += 16) {
      while (sp < steadyPkts.length && steadyPkts[sp].recvMs <= t) {
        steady.ingestClientFrame(steadyPkts[sp].frame, steadyPkts[sp].recvMs, 'pilot');
        sp++;
      }
      const s = steady.sampleRobot(3, t);
      if (!s) continue;
      const world = wrapAngleRad(yawFromQuat(s.orientation) + s.joints.gimbal_yaw_joint);
      maxSteadyErr = Math.max(maxSteadyErr, Math.abs(wrapAngleRad(world - fixedWorld)));
    }
    expect(maxSteadyErr).toBeLessThan(0.005);
  });

  it('keeps 2-level nested worldStabilizedJoints (yaw1 -> yaw2) rock-steady in world space at high spin + 100 ms packet drop', () => {
    const adapter = new RemoteRobotSyncAdapter({ resolveProfileId: () => 'dual_yaw_sentry' });
    // Intentionally declare child BEFORE parent & use sign: -1 on level 2 to exercise topological sort & sign handling!
    adapter.registerManifest({
      profileId: 'dual_yaw_sentry',
      syncJoints: ['wheel_l', 'wheel_r', 'yaw1_joint', 'yaw2_joint', 'pitch_joint'],
      worldStabilizedJoints: [
        { joint: 'yaw2_joint', parentJoint: 'yaw1_joint', sign: -1 },
        { joint: 'yaw1_joint', sign: 1 },
      ],
    });
    expect(adapter.getProfileSpec('dual_yaw_sentry')?.worldStabilizedJoints).toEqual([
      { name: 'yaw1_joint', sign: 1 },
      { name: 'yaw2_joint', parentJoint: 'yaw1_joint', sign: -1 },
    ]);

    const omega = 12.5;
    const yaw1Rate = 2.0; // Level-1 base turret sweeps at 2.0 rad/s in world space
    const world1At = (tSec: number) => wrapAngleRad(0.4 + yaw1Rate * tSec);
    const targetWorld2 = -1.15; // Level-2 head turret stays locked at -1.15 rad in world space!

    // Frames 0..5 at 30 Hz, then 100 ms packet drop (skip frames 6..8), then frames 9..13!
    const sendFrames = [0, 1, 2, 3, 4, 5, 9, 10, 11, 12, 13];
    const packets = sendFrames.map((idx) => {
      const ms = Math.round(idx * (1000 / 30));
      const tSec = ms / 1000;
      const chassisYaw = wrapAngleRad(omega * tSec);
      const w1 = world1At(tSec);
      const relYaw1 = wrapAngleRad(1 * (w1 - chassisYaw));
      const relYaw2 = wrapAngleRad(-1 * (targetWorld2 - w1)); // sign = -1 -> world2 = w1 - relYaw2
      return {
        recvMs: ms,
        frame: adapter.encodeLocalClientFrame({
          robotId: 7,
          profileId: 'dual_yaw_sentry',
          clientTick: idx + 1,
          position: vec3(0, 0, 0.2),
          orientation: quatYaw(chassisYaw),
          angularVelocityZ: omega,
          gimbalWorldYawRad: targetWorld2,
          gimbalPitchRad: 0.1,
          joints: { yaw1_joint: relYaw1, yaw2_joint: relYaw2, pitch_joint: 0.1 },
        }),
      };
    });

    let nextPkt = 0;
    let maxErr1 = 0;
    let maxErr2 = 0;
    for (let t = 0; t <= 448; t += 16) {
      while (nextPkt < packets.length && packets[nextPkt].recvMs <= t) {
        adapter.ingestClientFrame(packets[nextPkt].frame, packets[nextPkt].recvMs, 'pilot');
        nextPkt++;
      }
      const s = adapter.sampleRobot(7, t);
      if (!s || t < 48) continue;
      const chassis = yawFromQuat(s.orientation);
      const actualWorld1 = wrapAngleRad(chassis + 1 * s.joints.yaw1_joint);
      const actualWorld2 = wrapAngleRad(actualWorld1 + (-1) * s.joints.yaw2_joint);
      maxErr1 = Math.max(maxErr1, Math.abs(wrapAngleRad(actualWorld1 - world1At((t - 33.333) / 1000))));
      maxErr2 = Math.max(maxErr2, Math.abs(wrapAngleRad(actualWorld2 - targetWorld2)));
    }

    expect(maxErr1).toBeLessThan(0.015);
    expect(maxErr2).toBeLessThan(0.005);

    // Relay via buildWorldFrameFromTracks -> observer preserves BOTH stabilized levels cleanly!
    const wf = adapter.buildWorldFrameFromTracks({ includeJoints: true, nowMs: 440 });
    const observer = new RemoteRobotSyncAdapter({ resolveProfileId: () => 'dual_yaw_sentry' });
    observer.registerProfile(adapter.getProfileSpec('dual_yaw_sentry')!);
    observer.ingestWorldFrame(decodeEnvelope(encodeEnvelope({ worldFrame: wf })).worldFrame!, 440, 'host');
    const relayed = observer.getLatestRobotPose(7, 440)!;
    const relayedChassis = yawFromQuat(relayed.orientation);
    const relayedW1 = wrapAngleRad(relayedChassis + relayed.joints.yaw1_joint);
    const relayedW2 = wrapAngleRad(relayedW1 - relayed.joints.yaw2_joint);
    expect(Math.abs(wrapAngleRad(relayedW1 - world1At(13 / 30)))).toBeLessThan(0.005);
    expect(Math.abs(wrapAngleRad(relayedW2 - targetWorld2))).toBeLessThan(0.005);

    // Also verify stabilized joint whose parentJoint is a non-stabilized joint in syncJoints
    const hybrid = new RemoteRobotSyncAdapter({ resolveProfileId: () => 'hybrid_turret' });
    hybrid.registerManifest({
      profileId: 'hybrid_turret',
      syncJoints: ['arm_yaw', 'head_yaw'],
      worldStabilizedJoints: [{ joint: 'head_yaw', parentJoint: 'arm_yaw', sign: 1 }],
    });
    const headTarget = 1.0;
    for (let i = 0; i < 4; i++) {
      const ms = i * 33;
      const chassisYaw = wrapAngleRad(8.0 * (ms / 1000));
      const armYaw = 0.35;
      hybrid.ingestClientFrame(hybrid.encodeLocalClientFrame({
        robotId: 9,
        profileId: 'hybrid_turret',
        clientTick: i + 1,
        position: vec3(0, 0, 0.2),
        orientation: quatYaw(chassisYaw),
        angularVelocityZ: 8.0,
        gimbalWorldYawRad: headTarget,
        gimbalPitchRad: 0,
        joints: { arm_yaw: armYaw, head_yaw: wrapAngleRad(headTarget - (chassisYaw + armYaw)) },
      }), ms, 'pilot');
    }
    const hybridExtrap = hybrid.sampleRobot(9, 200)!;
    const hybridWorldHead = wrapAngleRad(yawFromQuat(hybridExtrap.orientation) + hybridExtrap.joints.arm_yaw + hybridExtrap.joints.head_yaw);
    expect(Math.abs(wrapAngleRad(hybridWorldHead - headTarget))).toBeLessThan(0.01);
  });
});
