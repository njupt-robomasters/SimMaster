import { describe, expect, it } from 'vitest';
import { MAX_ENVELOPE_BYTES, MAX_JOINT_ANGLES, MAX_PACKED_ROBOTS, PACKED_ROBOT_POSE_BYTES, ProtoCodecError,
 decodeEnvelope, decodePackedRobotPose, decodePackedRobotPoseList, encodeEnvelope, encodePackedRobotPose, encodePackedRobotPoseList } from '../ProtoCodec';
import { MAX_REMOTE_EXTRAPOLATION_MS, RemoteRobotSyncAdapter } from '../RemoteRobotSyncAdapter';

describe('Adversarial Suite 3: 0.13.0 Protobuf Full Joints, 22B Packed Pose & Fuzz Hardening', () => {
  it('3.1: 22B PackedRobotPose precision across all 4 quaternion largest-index quadrants, negative Z-up bounds, and high velocities', () => {
    const testOrientations = [
      // largestIndex = 0 (|x| largest)
      { x: -0.92, y: 0.21, z: -0.25, w: 0.22 },
      // largestIndex = 1 (|y| largest)
      { x: 0.18, y: 0.94, z: -0.19, w: -0.22 },
      // largestIndex = 2 (|z| largest)
      { x: -0.12, y: 0.24, z: -0.93, w: 0.25 },
      // largestIndex = 3 (|w| largest)
      { x: 0.15, y: -0.17, z: 0.28, w: 0.93 },
    ];

    for (let i = 0; i < testOrientations.length; i++) {
      const q = testOrientations[i];
      const pose = {
        robotId: i === 0 ? 1 : i === 1 ? 3 : i === 2 ? 107 : 204,
        flags: 0x85,
        position: { x: -13.987 + i * 9.312, y: -7.456 + i * 4.911, z: -0.125 + i * 0.65 },
        orientation: q,
        linearVelocity: { x: -14.825 + i * 9.5, y: 8.125 - i * 5.25, z: -2.75 + i * 1.8 },
        angularVelocityZ: -11.45 + i * 7.6,
      };
      const bytes = encodePackedRobotPose(pose);
      expect(bytes.byteLength).toBe(PACKED_ROBOT_POSE_BYTES);

      const decoded = decodePackedRobotPose(bytes);
      expect(decoded.robotId).toBe(pose.robotId);
      expect(decoded.flags & 0xcf).toBe(0x85);
      expect(Math.abs(decoded.position.x - pose.position.x)).toBeLessThanOrEqual(0.0011);
      expect(Math.abs(decoded.position.y - pose.position.y)).toBeLessThanOrEqual(0.0011);
      expect(Math.abs(decoded.position.z - pose.position.z)).toBeLessThanOrEqual(0.0011);
      expect(Math.abs(decoded.linearVelocity.x - pose.linearVelocity.x)).toBeLessThanOrEqual(0.0015);
      expect(Math.abs(decoded.linearVelocity.y - pose.linearVelocity.y)).toBeLessThanOrEqual(0.0015);
      expect(Math.abs(decoded.linearVelocity.z - pose.linearVelocity.z)).toBeLessThanOrEqual(0.0015);
      expect(Math.abs(decoded.angularVelocityZ - pose.angularVelocityZ)).toBeLessThanOrEqual(0.0015);

      const len = Math.hypot(q.x, q.y, q.z, q.w);
      const dot = Math.abs(
        (q.x / len) * decoded.orientation.x +
          (q.y / len) * decoded.orientation.y +
          (q.z / len) * decoded.orientation.z +
          (q.w / len) * decoded.orientation.w
      );
      expect(dot).toBeGreaterThan(0.9999);
    }
  });

  it('3.2: wheel_leg (multi-leg + gimbal) & tunnel_sentry (fold + dual yaw + omni wheels + slide suspension + uwb_joint) full-joint precision & interpolation', () => {
    const adapter = new RemoteRobotSyncAdapter({ resolveProfileId: id => id === 107 ? 'tunnel_sentry' : 'wheel_leg' });

    // Frame 1: wheel_leg crouched + tunnel_sentry standing
    const wf1 = adapter.buildWorldFrame({
      serverTimeUs: 1_000_000,
      mapId: 3,
      robots: [
        {
          robotId: 3,
          profileId: 'wheel_leg',
          position: { x: -4.5, y: 2.25, z: 0.18 },
          orientation: { x: 0, y: 0, z: 0, w: 1 },
          linearVelocity: { x: 1.2, y: -0.4, z: 0 },
          angularVelocityZ: 0.5,
          gimbalWorldYawRad: -0.8,
          gimbalPitchRad: 0.25,
          joints: {
            left_hip_joint: 0.52,
            left_knee_joint: -1.04,
            left_wheel_joint: 3.1,
            right_hip_joint: 0.48,
            right_knee_joint: -0.98,
            right_wheel_joint: 3.05,
            gimbal_yaw_joint: -0.45,
            gimbal_pitch_joint: 0.25,
          },
        },
        {
          robotId: 107,
          profileId: 'tunnel_sentry',
          position: { x: 6.125, y: -3.75, z: 0.05 },
          orientation: { x: 0, y: 0, z: 0.7071, w: 0.7071 },
          linearVelocity: { x: -1.5, y: 0.8, z: 0 },
          angularVelocityZ: -0.9,
          gimbalWorldYawRad: 1.5,
          gimbalPitchRad: -0.1,
          joints: {
            wheel_fl_joint: 0.2,
            wheel_fr_joint: 0.3,
            wheel_rl_joint: 0.4,
            wheel_rr_joint: 0.5,
            yaw1_joint: 0.2,
            pitch1_joint: 1.145, // Standing posture
            yaw2_joint: 1.5708,
            pitch2_joint: -1.145,
            susp_fl_joint: 0.01,
            susp_fr_joint: 0.012,
            susp_rl_joint: 0.008,
            susp_rr_joint: 0.014,
          },
        },
      ],
    });

    const decoded1 = decodeEnvelope(encodeEnvelope({ worldFrame: wf1 }));
    const res1 = adapter.ingestWorldFrameChecked(decoded1.worldFrame!, 2000, 'host-1');
    expect(res1.accepted).toBe(true);
    expect(res1.robots).toHaveLength(2);

    const wl1 = adapter.getLatestRobotPose(3, 2000)!;
    expect(Object.keys(wl1.joints)).toHaveLength(8);
    expect(wl1.joints.left_hip_joint).toBeCloseTo(0.52, 5);
    expect(wl1.joints.right_knee_joint).toBeCloseTo(-0.98, 5);
    expect(wl1.joints.gimbal_yaw_joint).toBeCloseTo(-0.45, 5);

    const ts1 = adapter.getLatestRobotPose(107, 2000)!;
    expect(ts1.joints.pitch1_joint).toBeCloseTo(1.145, 5);
    expect(ts1.joints.yaw2_joint).toBeCloseTo(1.5708, 4);
    expect(ts1.joints.uwb_joint).toBeCloseTo(-1.145, 5); // Derived follower

    // Frame 2 (40ms later): tunnel_sentry folds down for tunnel transit!
    const wf2 = adapter.buildWorldFrame({
      serverTimeUs: 1_040_000,
      mapId: 3,
      robots: [
        {
          robotId: 107,
          profileId: 'tunnel_sentry',
          position: { x: 6.065, y: -3.718, z: 0.05 },
          orientation: { x: 0, y: 0, z: 0.7071, w: 0.7071 },
          linearVelocity: { x: -1.5, y: 0.8, z: 0 },
          angularVelocityZ: -0.9,
          gimbalWorldYawRad: 1.5,
          gimbalPitchRad: 0.0,
          joints: {
            wheel_fl_joint: 0.6,
            wheel_fr_joint: 0.7,
            wheel_rl_joint: 0.8,
            wheel_rr_joint: 0.9,
            yaw1_joint: 0.4,
            pitch1_joint: 0.145, // Folded posture
            yaw2_joint: 0.0,
            pitch2_joint: -0.145,
            susp_fl_joint: 0.03,
            susp_fr_joint: 0.032,
            susp_rl_joint: 0.028,
            susp_rr_joint: 0.034,
          },
        },
      ],
    });
    const res2 = adapter.ingestWorldFrameChecked(
      decodeEnvelope(encodeEnvelope({ worldFrame: wf2 })).worldFrame!,
      2040,
      'host-1'
    );
    expect(res2.accepted).toBe(true);

    // Midpoint sample (2060ms -> t = 0.5): fold pitch1 = 0.645, uwb_joint = -0.645, slide susp_fl = 0.02
    const mid = adapter.sampleRobot(107, 2060)!;
    expect(mid.joints.pitch1_joint).toBeCloseTo(0.645, 3);
    expect(mid.joints.uwb_joint).toBeCloseTo(-0.645, 3);
    expect(mid.joints.susp_fl_joint).toBeCloseTo(0.02, 4);

    // Extrapolation strictly clamped <= 150ms even at t + 5000ms
    const clamped = adapter.sampleRobot(107, 7040)!;
    expect(clamped.extrapolationMs).toBe(MAX_REMOTE_EXTRAPOLATION_MS);
  });

  it('3.3: Adversarial Fuzz — NaN, ±Infinity, oversized arrays, truncated/malformed wire buffers, and out-of-order/duplicate frames are 100% intercepted without polluting valid robot state', () => {
    const adapter = new RemoteRobotSyncAdapter({ resolveProfileId: id => id === 107 ? 'tunnel_sentry' : 'wheel_leg' });

    // Seed clean valid Robot 3 (wheel_leg) & Robot 107 (tunnel_sentry)
    const validClient = adapter.encodeLocalClientFrame({
      robotId: 3,
      clientTick: 10,
      profileId: 'wheel_leg',
      position: { x: 2.5, y: -1.25, z: 0.22 },
      orientation: { x: 0, y: 0, z: 0, w: 1 },
      linearVelocity: { x: 1.0, y: 0, z: 0 },
      angularVelocityZ: 0.2,
      gimbalWorldYawRad: 0.4,
      gimbalPitchRad: 0.1,
      joints: { left_hip_joint: 0.42, left_knee_joint: -0.84, gimbal_yaw_joint: 0.3 },
    });
    expect(adapter.ingestClientFrame(validClient, 1000, 'peer-3')).not.toBeNull();

    const validWorld = adapter.buildWorldFrame({
      serverTimeUs: 5_000_000,
      robots: [
        {
          robotId: 107,
          profileId: 'tunnel_sentry',
          position: { x: -3.2, y: 1.8, z: 0.05 },
          orientation: { x: 0, y: 0, z: 0, w: 1 },
          gimbalWorldYawRad: 1.1,
          gimbalPitchRad: -0.05,
          joints: { pitch1_joint: 1.145, yaw2_joint: 1.5708 },
        },
      ],
    });
    expect(adapter.ingestWorldFrameChecked(validWorld, 1000, 'host-1').accepted).toBe(true);

    // --- FUZZ A: NaN & ±Infinity in ClientFrame joints, tick, ores, receive time ---
    const badJointArrays = [
      [Number.NaN, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9],
      [0.1, Number.POSITIVE_INFINITY, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9],
      [0.1, 0.2, Number.NEGATIVE_INFINITY, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9],
      new Array<number>(MAX_JOINT_ANGLES + 500).fill(0.1), // Oversized array!
    ];
    for (const badJoints of badJointArrays) {
      const poisonedClientWire = encodeEnvelope({
        clientFrame: {
          clientTick: 11,
          packedRobot: encodePackedRobotPose({
            robotId: 3,
            flags: 0,
            position: { x: 25, y: 25, z: 5 },
            orientation: { x: 0, y: 0, z: 0, w: 1 },
            linearVelocity: { x: 0, y: 0, z: 0 },
            angularVelocityZ: 0,
          }),
          profileId: 'wheel_leg',
          joints: badJoints,
        },
      });
      const decodedPoison = decodeEnvelope(poisonedClientWire);
      expect(adapter.ingestClientFrame(decodedPoison.clientFrame!, 1040, 'peer-3')).toBeNull();
    }

    // Invalid ores (NaN position / oversized array) & invalid receive time
    expect(
      adapter.ingestClientFrame(
        {
          ...validClient,
          clientTick: 12,
          ores: [{ oreId: 1, position: { x: Number.NaN, y: 0, z: 0 } }],
        },
        1040,
        'peer-3'
      )
    ).toBeNull();
    expect(adapter.ingestClientFrame({ ...validClient, clientTick: 12 }, Number.NaN, 'peer-3')).toBeNull();

    // Truncated / oversized packedRobot
    expect(
      adapter.ingestClientFrame(
        { clientTick: 12, packedRobot: new Uint8Array(10), profileId: 'wheel_leg' },
        1040,
        'peer-3'
      )
    ).toBeNull();
    expect(
      adapter.ingestClientFrame(
        { clientTick: 12, packedRobot: new Uint8Array(44), profileId: 'wheel_leg' },
        1040,
        'peer-3'
      )
    ).toBeNull();

    // --- FUZZ B: Out-of-order & duplicate clientTick ---
    const staleClient = adapter.encodeLocalClientFrame({
      robotId: 3,
      clientTick: 7, // Older than 10!
      profileId: 'wheel_leg',
      position: { x: -10, y: -10, z: 0 },
      orientation: { x: 0, y: 0, z: 0, w: 1 },
    });
    const dupClient = adapter.encodeLocalClientFrame({
      robotId: 3,
      clientTick: 10, // Duplicate!
      profileId: 'wheel_leg',
      position: { x: 10, y: 10, z: 0 },
      orientation: { x: 0, y: 0, z: 0, w: 1 },
    });
    expect(adapter.ingestClientFrame(staleClient, 1050, 'peer-3')).toBeNull();
    expect(adapter.ingestClientFrame(dupClient, 1050, 'peer-3')).toBeNull();

    // Verify Robot 3 state is 100% UNPOLLUTED!
    const r3AfterFuzz = adapter.getLatestRobotPose(3, 1050)!;
    expect(r3AfterFuzz.position.x).toBeCloseTo(2.5, 3);
    expect(r3AfterFuzz.position.y).toBeCloseTo(-1.25, 3);
    expect(r3AfterFuzz.joints.left_hip_joint).toBeCloseTo(0.42, 5);
    expect(r3AfterFuzz.joints.left_knee_joint).toBeCloseTo(-0.84, 5);

    // --- FUZZ C: Poisoned WorldFrame (NaN/Infinity joints, oversized packedRobots, misaligned bytes, stale/duplicate serverTimeUs) ---
    const poisonedWorldWire = encodeEnvelope({
      worldFrame: {
        serverTimeUs: 5_040_000,
        packedRobots: encodePackedRobotPose({
          robotId: 107,
          flags: 0,
          position: { x: 20, y: 20, z: 4 },
          orientation: { x: 0, y: 0, z: 0, w: 1 },
          linearVelocity: { x: 0, y: 0, z: 0 },
          angularVelocityZ: 0,
        }),
        joints: [{ robotId: 107, profileId: 'tunnel_sentry', angles: [0, 0, Number.NaN, Number.POSITIVE_INFINITY] }],
      },
    });
    const resPoisonWorld = adapter.ingestWorldFrameChecked(
      decodeEnvelope(poisonedWorldWire).worldFrame!,
      1040,
      'host-1'
    );
    expect(resPoisonWorld.accepted).toBe(false);

    // Oversized packedRobots (> MAX_PACKED_ROBOTS) & misaligned packedRobots
    const hugePacked = new Uint8Array((MAX_PACKED_ROBOTS + 10) * PACKED_ROBOT_POSE_BYTES);
    expect(() => decodePackedRobotPoseList(hugePacked)).toThrow(ProtoCodecError);
    expect(
      adapter.ingestWorldFrameChecked({ serverTimeUs: 5_050_000, packedRobots: hugePacked }, 1050, 'host-1').accepted
    ).toBe(false);
    expect(
      adapter.ingestWorldFrameChecked({ serverTimeUs: 5_050_000, packedRobots: new Uint8Array(30) }, 1050, 'host-1').accepted
    ).toBe(false);

    // Out-of-order & duplicate WorldFrame serverTimeUs
    const staleWorld = adapter.buildWorldFrame({
      serverTimeUs: 4_500_000, // Older than 5_000_000!
      robots: [{ robotId: 107, profileId: 'tunnel_sentry', position: { x: 9, y: 9, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } }],
    });
    const dupWorld = adapter.buildWorldFrame({
      serverTimeUs: 5_000_000, // Duplicate!
      robots: [{ robotId: 107, profileId: 'tunnel_sentry', position: { x: 9, y: 9, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } }],
    });
    expect(adapter.ingestWorldFrameChecked(staleWorld, 1060, 'host-1').accepted).toBe(false);
    expect(adapter.ingestWorldFrameChecked(dupWorld, 1060, 'host-1').accepted).toBe(false);

    // Verify Robot 107 state is 100% UNPOLLUTED!
    const r107AfterFuzz = adapter.getLatestRobotPose(107, 1060)!;
    expect(r107AfterFuzz.position.x).toBeCloseTo(-3.2, 3);
    expect(r107AfterFuzz.position.y).toBeCloseTo(1.8, 3);
    expect(r107AfterFuzz.joints.pitch1_joint).toBeCloseTo(1.145, 5);
    expect(r107AfterFuzz.joints.uwb_joint).toBeCloseTo(-1.145, 5);

    // sampleRobot(NaN) must never produce NaN!
    const sampledNaNTime = adapter.sampleRobot(107, Number.NaN)!;
    expect(Number.isFinite(sampledNaNTime.position.x)).toBe(true);
    // --- FUZZ D: ProtoCodec low-level NaN/Infinity/Oversized bounds ---
    const nanEncoded = encodePackedRobotPose({
      robotId: 3,
      flags: 0,
      position: { x: Number.NaN, y: Number.POSITIVE_INFINITY, z: Number.NEGATIVE_INFINITY },
      orientation: { x: Number.NaN, y: Number.POSITIVE_INFINITY, z: 0, w: Number.NaN },
      linearVelocity: { x: Number.NaN, y: Number.POSITIVE_INFINITY, z: Number.NEGATIVE_INFINITY },
      angularVelocityZ: Number.NaN,
    });
    const nanDecoded = decodePackedRobotPose(nanEncoded);
    expect(nanDecoded.position.x).toBeCloseTo(0, 3); // NaN sanitized to 0m, NOT -32m!
    expect(Number.isFinite(nanDecoded.position.y)).toBe(true);
    expect(Number.isFinite(nanDecoded.position.z)).toBe(true);
    expect(Math.hypot(nanDecoded.orientation.x, nanDecoded.orientation.y, nanDecoded.orientation.z, nanDecoded.orientation.w)).toBeCloseTo(1, 5);
    expect(nanDecoded.linearVelocity.x).toBe(0);
    expect(nanDecoded.angularVelocityZ).toBe(0);

    expect(() => decodePackedRobotPose(nanEncoded, Number.NaN)).toThrow(ProtoCodecError);
    expect(() => decodePackedRobotPose(nanEncoded, -1)).toThrow(ProtoCodecError);
    expect(() => decodeEnvelope(new Uint8Array(0))).toThrow(ProtoCodecError);
    expect(() => decodeEnvelope(new Uint8Array(MAX_ENVELOPE_BYTES + 1))).toThrow(ProtoCodecError);
    expect(encodePackedRobotPoseList([]).byteLength).toBe(0);
  });
});
