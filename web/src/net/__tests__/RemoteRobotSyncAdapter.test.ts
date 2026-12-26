import { describe, expect, it } from 'vitest';
import {
  APP_VERSION,
  FieldDevice,
  FieldOperation,
  PACKED_ROBOT_POSE_BYTES,
  decodeEnvelope,
  decodePackedRobotPose,
  encodeEnvelope,
  encodePackedRobotPose,
  type WorldFrameMsg,
} from '../ProtoCodec';
import {
  MAX_REMOTE_EXTRAPOLATION_MS,
  RemoteRobotSyncAdapter,
  type NormalizedRemoteRobotPose,
} from '../RemoteRobotSyncAdapter';
import { IdentityService, type StorageLike } from '@/identity/IdentityService';
import { LocalEngineClient, type EngineWebSocketLike } from '../LocalEngineClient';
import { encodeLanChannelFrame, decodeLanChannelFrame } from '../LanWsClient';
import { UnifiedMultiplayerManager } from '../UnifiedMultiplayerManager';

class MemoryStorage implements StorageLike {
  private readonly map = new Map<string, string>();
  getItem(k: string): string | null {
    return this.map.get(k) ?? null;
  }
  setItem(k: string, v: string): void {
    this.map.set(k, v);
  }
  removeItem(k: string): void {
    this.map.delete(k);
  }
}

describe('RemoteRobotSyncAdapter & 0.13.0 Cross-End Joint/Pose Interop', () => {
  it('bit-accurately round-trips 22-byte PackedRobotPose (centered negative Z-up coords, smallest-three quat, velocities)', () => {
    const yaw = 1.234;
    const pose = {
      robotId: 103,
      flags: 0x05,
      position: { x: -6.425, y: -3.185, z: 0.342 },
      orientation: { x: 0.04, y: -0.08, z: Math.sin(yaw / 2), w: Math.cos(yaw / 2) },
      linearVelocity: { x: -2.45, y: 1.825, z: -0.35 },
      angularVelocityZ: 7.25,
    };

    const bytes = encodePackedRobotPose(pose);
    expect(bytes.byteLength).toBe(PACKED_ROBOT_POSE_BYTES);
    expect(bytes[0]).toBe(103);

    const decoded = decodePackedRobotPose(bytes);
    expect(decoded.robotId).toBe(103);
    expect(decoded.flags & 0xcf).toBe(0x05);
    expect(decoded.position.x).toBeCloseTo(-6.425, 3);
    expect(decoded.position.y).toBeCloseTo(-3.185, 3);
    expect(decoded.position.z).toBeCloseTo(0.342, 3);

    // Normalize expected quaternion for dot-product comparison (q == -q)
    const len = Math.hypot(
      pose.orientation.x,
      pose.orientation.y,
      pose.orientation.z,
      pose.orientation.w
    );
    const dot = Math.abs(
      (pose.orientation.x / len) * decoded.orientation.x +
        (pose.orientation.y / len) * decoded.orientation.y +
        (pose.orientation.z / len) * decoded.orientation.z +
        (pose.orientation.w / len) * decoded.orientation.w
    );
    expect(dot).toBeGreaterThan(0.9999);

    expect(decoded.linearVelocity.x).toBeCloseTo(-2.45, 3);
    expect(decoded.linearVelocity.y).toBeCloseTo(1.825, 3);
    expect(decoded.linearVelocity.z).toBeCloseTo(-0.35, 3);
    expect(decoded.angularVelocityZ).toBeCloseTo(7.25, 3);
  });

  it('Test 6: Decodes native 0.13.0 WorldFrame & ClientFrame robot poses + full articulated joint arrays for both wheel_leg and tunnel_sentry (including derived uwb_joint)', () => {
    const adapter = new RemoteRobotSyncAdapter();

    // Build wire-encoded 0.13.0 WorldFrame containing BOTH a wheel_leg (Red-3) and a tunnel_sentry (Blue-107)
    const wheelLegJoints: Record<string, number> = {
      left_hip_joint: 0.42,
      left_knee_joint: -0.78,
      left_wheel_joint: 1.55,
      right_hip_joint: 0.44,
      right_knee_joint: -0.76,
      right_wheel_joint: 1.61,
      gimbal_yaw_joint: -0.35,
      gimbal_pitch_joint: 0.18,
    };
    const tunnelSentryJoints: Record<string, number> = {
      wheel_fl_joint: 2.1,
      wheel_fr_joint: 2.05,
      wheel_rl_joint: 2.08,
      wheel_rr_joint: 2.12,
      yaw1_joint: 0.65,
      pitch1_joint: 1.145,
      yaw2_joint: 1.5708,
      pitch2_joint: -1.145,
      susp_fl_joint: 0.012,
      susp_fr_joint: 0.014,
      susp_rl_joint: 0.011,
      susp_rr_joint: 0.013,
    };

    const rawWorld = adapter.buildWorldFrame({
      serverTimeUs: 1_760_000_123_000,
      mapId: 3,
      manualOverrideMask: 0b0101,
      baseOpenMask: 0b10,
      robots: [
        {
          robotId: 3,
          profileId: 'wheel_leg',
          position: { x: 4.25, y: -1.5, z: 0.22 },
          orientation: { x: 0, y: 0, z: 0, w: 1 },
          linearVelocity: { x: 1.5, y: -0.5, z: 0 },
          angularVelocityZ: 0.8,
          gimbalWorldYawRad: 0.92,
          gimbalPitchRad: -0.14,
          joints: wheelLegJoints,
        },
        {
          robotId: 107,
          profileId: 'tunnel_sentry',
          position: { x: -5.8, y: 2.4, z: 0.05 },
          orientation: { x: 0, y: 0, z: 1, w: 0 },
          linearVelocity: { x: -2.0, y: 0.4, z: 0 },
          angularVelocityZ: -1.2,
          gimbalWorldYawRad: -1.85,
          gimbalPitchRad: 0.22,
          joints: tunnelSentryJoints,
        },
      ],
    });

    // Verify canonical 0.13.0 wire joint array lengths: syncJoints.length + 2
    expect(rawWorld.joints?.[0].angles).toHaveLength(8 + 2);
    expect(rawWorld.joints?.[1].angles).toHaveLength(12 + 2);

    // Round-trip through full Proto3 NetEnvelope wire serialization!
    const wireBytes = encodeEnvelope({ worldFrame: rawWorld });
    const decodedEnv = decodeEnvelope(wireBytes);
    expect(decodedEnv.payload).toBe('worldFrame');

    const ingested = adapter.ingestWorldFrame(decodedEnv.worldFrame!, 1000, 'lan-ws', 'lan-host');
    expect(ingested).toHaveLength(2);

    const red3 = adapter.getLatestRobotPose(3, 1000);
    expect(red3).not.toBeNull();
    expect(red3?.profileId).toBe('wheel_leg');
    expect(red3?.source).toBe('lan-ws');
    expect(red3?.position.x).toBeCloseTo(4.25, 3);
    expect(red3?.position.y).toBeCloseTo(-1.5, 3);
    expect(red3?.gimbalWorldYawRad).toBeCloseTo(0.92, 5);
    expect(red3?.gimbalPitchRad).toBeCloseTo(-0.14, 5);
    expect(red3?.joints.left_hip_joint).toBeCloseTo(0.42, 5);
    expect(red3?.joints.left_knee_joint).toBeCloseTo(-0.78, 5);
    expect(red3?.joints.right_wheel_joint).toBeCloseTo(1.61, 5);
    expect(red3?.joints.gimbal_yaw_joint).toBeCloseTo(-0.35, 5);
    expect(red3?.joints.gimbal_pitch_joint).toBeCloseTo(0.18, 5);

    const blue107 = adapter.getLatestRobotPose(107, 1000);
    expect(blue107).not.toBeNull();
    expect(blue107?.profileId).toBe('tunnel_sentry');
    expect(blue107?.position.x).toBeCloseTo(-5.8, 3);
    expect(blue107?.gimbalWorldYawRad).toBeCloseTo(-1.85, 5);
    expect(blue107?.gimbalPitchRad).toBeCloseTo(0.22, 5);
    expect(blue107?.joints.yaw1_joint).toBeCloseTo(0.65, 5);
    expect(blue107?.joints.pitch1_joint).toBeCloseTo(1.145, 5);
    expect(blue107?.joints.yaw2_joint).toBeCloseTo(1.5708, 4);
    expect(blue107?.joints.pitch2_joint).toBeCloseTo(-1.145, 5);
    expect(blue107?.joints.wheel_fl_joint).toBeCloseTo(2.1, 5);
    expect(blue107?.joints.susp_fr_joint).toBeCloseTo(0.014, 5);
    // Derived kinematic fold follower joint from manifest (`uwb_joint = -pitch1_joint`)!
    expect(blue107?.joints.uwb_joint).toBeCloseTo(-1.145, 5);

    // Also verify ClientFrame encoding/decoding round-trip through Proto3 wire
    const clientFrame = adapter.encodeLocalClientFrame({
      robotId: 4,
      clientTick: 90,
      profileId: 'wheel_leg',
      position: { x: 1.2, y: 0.8, z: 0.2 },
      orientation: { x: 0, y: 0, z: 0, w: 1 },
      linearVelocity: { x: 0.5, y: 0, z: 0 },
      angularVelocityZ: 0.2,
      gimbalWorldYawRad: 0.5,
      gimbalPitchRad: -0.1,
      joints: wheelLegJoints,
    });
    const clientWire = encodeEnvelope({ clientFrame });
    const decodedClient = decodeEnvelope(clientWire);
    const ingestedClient = adapter.ingestClientFrame(
      decodedClient.clientFrame!,
      1050,
      'webrtc',
      'peer-4'
    );
    expect(ingestedClient?.robotId).toBe(4);
    expect(ingestedClient?.joints.left_hip_joint).toBeCloseTo(0.42, 5);
    expect(ingestedClient?.gimbalWorldYawRad).toBeCloseTo(0.5, 5);
  });

  it('smoothly interpolates poses & joints and strictly clamps velocity extrapolation to <= 150 ms', () => {
    const adapter = new RemoteRobotSyncAdapter();

    // Frame 1 at t = 1000ms
    adapter.ingestClientFrame(
      adapter.encodeLocalClientFrame({
        robotId: 3,
        clientTick: 1,
        profileId: 'tunnel_sentry',
        position: { x: 0, y: 0, z: 0.05 },
        orientation: { x: 0, y: 0, z: 0, w: 1 },
        linearVelocity: { x: 2.0, y: 0, z: 0 },
        angularVelocityZ: 0,
        gimbalWorldYawRad: 0,
        gimbalPitchRad: 0,
        joints: { pitch1_joint: 0.2, susp_fl_joint: 0.01 },
      }),
      1000
    );

    // Frame 2 at t = 1040ms (40ms interval)
    adapter.ingestClientFrame(
      adapter.encodeLocalClientFrame({
        robotId: 3,
        clientTick: 2,
        profileId: 'tunnel_sentry',
        position: { x: 0.08, y: 0, z: 0.05 },
        orientation: { x: 0, y: 0, z: 0, w: 1 },
        linearVelocity: { x: 2.0, y: 0, z: 0 },
        angularVelocityZ: 0,
        gimbalWorldYawRad: 0.4,
        gimbalPitchRad: 0.1,
        joints: { pitch1_joint: 0.6, susp_fl_joint: 0.03 },
      }),
      1040
    );

    // Halfway through 40ms interpolation window (now = 1060ms -> t = 0.5, extra = 0)
    const mid = adapter.sampleRobot(3, 1060)!;
    expect(mid.position.x).toBeCloseTo(0.04, 3);
    expect(mid.extrapolationMs).toBe(0);
    expect(mid.joints.pitch1_joint).toBeCloseTo(0.4, 3);
    expect(mid.joints.uwb_joint).toBeCloseTo(-0.4, 3);
    expect(mid.joints.susp_fl_joint).toBeCloseTo(0.02, 4);

    // 50ms past interpolation window (now = 1130ms -> t = 1.0, extra = 50ms)
    const extrap50 = adapter.sampleRobot(3, 1130)!;
    expect(extrap50.extrapolationMs).toBe(50);
    expect(extrap50.position.x).toBeCloseTo(0.08 + 2.0 * 0.05, 3);

    // Way past 150ms (now = 1800ms -> extra MUST be clamped strictly to 150ms!)
    const extrapClamped = adapter.sampleRobot(3, 1800)!;
    expect(extrapClamped.extrapolationMs).toBe(MAX_REMOTE_EXTRAPOLATION_MS);
    expect(extrapClamped.extrapolationMs).toBeLessThanOrEqual(150);
    expect(extrapClamped.position.x).toBeCloseTo(0.08 + 2.0 * 0.15, 3);

    // Exports RemoteRobotMotionTarget-compatible list cleanly
    const targets = adapter.toRemoteRobotMotionTargets(1060);
    expect(targets).toHaveLength(1);
    expect(targets[0].robotId).toBe(3);
    expect(targets[0].joints.uwb_joint).toBeCloseTo(-0.4, 3);
  });

  it('round-trips complete 0.13.0 Proto3 MatchTick (controlRemainder + rfidMask1/rfidMask2), RoomMeta (LobbyRules + RobotParameters), and PropOverride including re-encoding decoded objects', () => {
    const matchWire = encodeEnvelope({
      matchTick: {
        stage: 4,
        phaseRemainingSeconds: 210,
        redGold: 600,
        blueGold: 550,
        redBaseHp: 4500,
        blueBaseHp: 4100,
        redOutpostHp: 1500,
        blueOutpostHp: 750,
        red: { control: 88, damage: 1500, minimumBaseHp: 4500, controlRemainder: 0.8125 },
        blue: { control: 72, damage: 1200, minimumBaseHp: 4100, controlRemainder: 0.3125 },
        robots: [
          {
            robotId: 3,
            hp: 185,
            maxHp: 200,
            ammoRemaining: 42,
            currentHeat: 55.5,
            rfidMask1: 0x0000_005a,
            rfidMask2: 0x0000_00a5,
            yellowCards: 1,
            penaltyPercent: 15,
            online: true,
          },
        ],
      },
    });
    const decodedMatch = decodeEnvelope(matchWire);
    expect(decodedMatch.matchTick?.red?.controlRemainder).toBeCloseTo(0.8125, 6);
    expect(decodedMatch.matchTick?.blue?.controlRemainder).toBeCloseTo(0.3125, 6);
    expect(decodedMatch.matchTick?.robots?.[0].rfidMask1).toBe(0x5a);
    expect(decodedMatch.matchTick?.robots?.[0].rfidMask2).toBe(0xa5);

    // Re-encoding decoded object (with proto3 optional synthetic fields) must succeed cleanly!
    const reEncodedMatch = decodeEnvelope(encodeEnvelope({ matchTick: decodedMatch.matchTick }));
    expect(reEncodedMatch.matchTick?.red?.controlRemainder).toBeCloseTo(0.8125, 6);
    expect(reEncodedMatch.matchTick?.robots?.[0].rfidMask1).toBe(0x5a);

    const metaWire = encodeEnvelope({
      roomMeta: {
        roomId: 'room_999',
        roomName: 'Interop 7V7',
        roomCode: '112233',
        rules: {
          allowDirectControl: false,
          allowExtraCameras: true,
          followHostRobotParams: true,
        },
        robotParameters: {
          directControlMoveSpeedMps: 4.3,
          projectileMuzzleSpeedMps: 28.0,
          wheelFriction: 1.15,
          superCapEnabled: true,
          autoAimMode: 1,
          autoAimFovDeg: 24.5,
        },
      },
    });
    const decodedMeta = decodeEnvelope(metaWire);
    expect(decodedMeta.roomMeta?.rules?.allowDirectControl).toBe(false);
    expect(decodedMeta.roomMeta?.robotParameters?.directControlMoveSpeedMps).toBeCloseTo(4.3, 4);
    expect(decodedMeta.roomMeta?.robotParameters?.wheelFriction).toBeCloseTo(1.15, 6);
    const reEncodedMeta = decodeEnvelope(encodeEnvelope({ roomMeta: decodedMeta.roomMeta }));
    expect(reEncodedMeta.roomMeta?.robotParameters?.autoAimFovDeg).toBeCloseTo(24.5, 4);

    const propWire = encodeEnvelope({
      propOverride: {
        state: {
          team: 0,
          device: FieldDevice.OUTPOST,
          operation: FieldOperation.EDIT,
          revision: 4,
          outpostHp: 900,
          outpostSpin: 1,
        },
      },
    });
    const decodedProp = decodeEnvelope(propWire);
    expect(decodedProp.propOverride?.state?.outpostHp).toBe(900);
    const reEncodedProp = decodeEnvelope(encodeEnvelope({ propOverride: decodedProp.propOverride }));
    expect(reEncodedProp.propOverride?.state?.outpostHp).toBe(900);
  });

  it('wires UnifiedMultiplayerManager.onWorldFrame & sendLocalRobotPose cleanly for native desktop LAN-WS peers', async () => {
    const adapter = new RemoteRobotSyncAdapter();
    const receivedFrames: Array<{ frame: WorldFrameMsg; robots: NormalizedRemoteRobotPose[]; source: string }> = [];
    const clientFramesSentToServer: Uint8Array[] = [];

    class FakeDesktopLanWs implements EngineWebSocketLike {
      readyState = 0;
      binaryType = 'arraybuffer';
      onopen: ((ev: unknown) => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      onclose: ((ev: unknown) => void) | null = null;

      constructor(_url: string) {
        queueMicrotask(() => {
          this.readyState = 1;
          this.onopen?.({});
          // Native .NET host pushes a 0.13.0 WorldFrame with an articulated tunnel_sentry on Ch0 after handshake
          setTimeout(() => {
            const wf = adapter.buildWorldFrame({
              serverTimeUs: 555_000_000,
              mapId: 1,
              robots: [
                {
                  robotId: 7,
                  profileId: 'tunnel_sentry',
                  position: { x: 2.3, y: -0.2, z: 0.05 },
                  orientation: { x: 0, y: 0, z: 0, w: 1 },
                  gimbalWorldYawRad: 1.1,
                  gimbalPitchRad: -0.05,
                  joints: { pitch1_joint: 0.9, yaw2_joint: 1.2 },
                },
              ],
            });
            const wire = encodeEnvelope({ worldFrame: wf });
            this.onmessage?.({ data: encodeLanChannelFrame(0, wire) });
          }, 5);
        });
      }

      send(data: string | Uint8Array | ArrayBuffer): void {
        if (data instanceof Uint8Array) {
          const frame = decodeLanChannelFrame(data);
          if (frame && frame.channel === 0) {
            clientFramesSentToServer.push(frame.payload);
          }
        }
      }

      close(): void {
        this.readyState = 3;
      }
    }

    // Temporarily inject fake WebSocket global for joinDirectoryRoom's internal LanWsClient
    const origWs = globalThis.WebSocket;
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeDesktopLanWs;

    try {
      const idService = new IdentityService({ storage: new MemoryStorage() });
      await idService.createIdentity('WebPilot');
      const mgr = new UnifiedMultiplayerManager({
        identityService: idService,
        localEngineClient: new LocalEngineClient(),
      });

      mgr.onWorldFrame((frame, robots, source) => {
        receivedFrames.push({ frame, robots, source });
      });

      await mgr.joinDirectoryRoom({
        roomId: 'lan_native_01',
        roomCode: '123456',
        roomName: 'Native Desktop Room',
        hostName: 'DesktopHost',
        arenaId: 'rmul2027_3v3',
        venueId: 'default_studio',
        format: '3V3',
        memberCount: 2,
        maxMembers: 6,
        hasPassword: false,
        allowDirectControl: true,
        source: 'lan-ws',
        lanAddress: '192.168.1.99',
        lanPort: 18090,
        lastSeenMs: Date.now(),
      });

      await new Promise((r) => setTimeout(r, 30));

      expect(receivedFrames).toHaveLength(1);
      expect(receivedFrames[0].source).toBe('lan-ws');
      expect(receivedFrames[0].robots[0].robotId).toBe(7);
      expect(receivedFrames[0].robots[0].joints.pitch1_joint).toBeCloseTo(0.9, 5);
      expect(receivedFrames[0].robots[0].joints.uwb_joint).toBeCloseTo(-0.9, 5);

      // Web client transmits its local robot pose + full wheel_leg joints back to native desktop host on Ch0
      const sent = mgr.sendLocalRobotPose({
        robotId: 3,
        clientTick: 12,
        profileId: 'wheel_leg',
        position: { x: 4.0, y: -1.2, z: 0.22 },
        orientation: { x: 0, y: 0, z: 0, w: 1 },
        gimbalWorldYawRad: 0.3,
        gimbalPitchRad: 0.05,
        joints: { left_hip_joint: 0.33, left_knee_joint: -0.66 },
      });
      expect(sent).toBe(true);
      expect(clientFramesSentToServer).toHaveLength(1);

      const decodedSent = decodeEnvelope(clientFramesSentToServer[0]);
      expect(decodedSent.payload).toBe('clientFrame');
      expect(decodedSent.clientFrame?.profileId).toBe('wheel_leg');
      expect(decodedSent.clientFrame?.joints).toHaveLength(10);
      expect(APP_VERSION).toBe('0.13.0');

      await mgr.dispose();
    } finally {
      (globalThis as unknown as { WebSocket: unknown }).WebSocket = origWs;
    }
  });
});
