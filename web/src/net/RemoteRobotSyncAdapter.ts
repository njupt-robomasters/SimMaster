import type { QuatTuple, Vec3Tuple } from '@/contracts';
import {
  MAX_JOINT_ANGLES,
  MAX_ORES_PER_FRAME,
  MAX_PACKED_ROBOTS,
  PACKED_ROBOT_POSE_BYTES,
  decodePackedRobotPose,
  decodePackedRobotPoseList,
  encodePackedRobotPose,
  encodePackedRobotPoseList,
  type ClientFrameMsg,
  type JointFrameMsg,
  type OrePoseStateProto,
  type PackedRobotPose,
  type WorldFrameMsg,
} from './ProtoCodec';

/** Maximum velocity/angular-velocity extrapolation window in milliseconds (strictly <= 150 ms). */
export const MAX_REMOTE_EXTRAPOLATION_MS = 150;
export const MAX_JOINT_ANGLES_PER_ROBOT = MAX_JOINT_ANGLES;
export const MAX_ROBOTS_PER_WORLD_FRAME = MAX_PACKED_ROBOTS;
export const MAX_ORES_PER_WORLD_FRAME = MAX_ORES_PER_FRAME;

const DEFAULT_POSE_INTERVAL_MS = 1000 / 30;
const DEFAULT_JOINT_INTERVAL_MS = 100;
const MIN_POSE_INTERVAL_MS = 16;
const MAX_POSE_INTERVAL_MS = 120;
const MIN_JOINT_INTERVAL_MS = 30;
const MAX_JOINT_INTERVAL_MS = 180;
const DEFAULT_STALE_THRESHOLD_MS = 1000;

export type RemoteSyncSource = 'webrtc' | 'lan-ws';

/**
 * Pure data-driven joint layout specification derived from `robot.json` manifests.
 * Avoids any hardcoded vehicle ID or chassis type branches.
 */
export interface RobotJointLayoutSpec {
  profileId: string;
  /** Exact ordered `syncJoints` array from `robot.json`. */
  syncJoints: readonly string[];
  /** Optional kinematic fold follower linkage (`robot.json` -> `kinematics.fold`). */
  foldFollower?: {
    pitchJoint: string;
    followerJoint: string;
    /** Multiplier from pitch joint to follower joint (default `-1`, matching MuJoCo `root[follower] = -pitch`). */
    scale?: number;
  };
  /** Optional prismatic/slide joint names (interpolated linearly instead of angular wrapping). */
  slideJoints?: readonly string[];
}

/**
 * Built-in data-driven layouts mirroring `assets/robots/<profileId>/robot.json` (`0.13.0`).
 * Custom imported robot ZIP packages register via `RemoteRobotSyncAdapter.registerProfile()`.
 */
export const DEFAULT_ROBOT_JOINT_LAYOUTS: Readonly<Record<string, RobotJointLayoutSpec>> = {
  wheel_leg: {
    profileId: 'wheel_leg',
    syncJoints: [
      'left_hip_joint',
      'left_knee_joint',
      'left_wheel_joint',
      'right_hip_joint',
      'right_knee_joint',
      'right_wheel_joint',
      'gimbal_yaw_joint',
      'gimbal_pitch_joint',
    ],
  },
  tunnel_sentry: {
    profileId: 'tunnel_sentry',
    syncJoints: [
      'wheel_fl_joint',
      'wheel_fr_joint',
      'wheel_rl_joint',
      'wheel_rr_joint',
      'yaw1_joint',
      'pitch1_joint',
      'yaw2_joint',
      'pitch2_joint',
      'susp_fl_joint',
      'susp_fr_joint',
      'susp_rl_joint',
      'susp_rr_joint',
    ],
    foldFollower: {
      pitchJoint: 'pitch1_joint',
      followerJoint: 'uwb_joint',
      scale: -1,
    },
    slideJoints: [
      'susp_fl_joint',
      'susp_fr_joint',
      'susp_rl_joint',
      'susp_rr_joint',
    ],
  },
};

export interface DecodedJointPayload {
  profileId: string;
  gimbalWorldYawRad: number;
  gimbalPitchRad: number;
  joints: Record<string, number>;
}

export interface NormalizedRemoteRobotPose {
  robotId: number;
  profileId: string;
  flags: number;
  /** World position in MuJoCo right-handed Z-up meters */
  position: Vec3Tuple;
  /** Unit orientation quaternion `(x, y, z, w)` */
  orientation: QuatTuple;
  /** Linear velocity in Z-up meters/second */
  linearVelocity: Vec3Tuple;
  /** Angular velocity around Z (rad/s); x/y are 0 in 22B packed wire pose */
  angularVelocity: Vec3Tuple;
  angularVelocityZ: number;
  gimbalWorldYawRad: number;
  gimbalPitchRad: number;
  /** Named articulated joints (`syncJoints` + derived follower joints like `uwb_joint`) */
  joints: Record<string, number>;
  /** Local timestamp (ms) when the latest pose sample arrived */
  receivedAtMs: number;
  /** Server timestamp (us) from the latest `WorldFrame`, if available */
  serverTimeUs: number;
  /** Milliseconds elapsed since last received pose */
  ageMs: number;
  /** Active velocity extrapolation duration in ms (strictly clamped to `<= 150`) */
  extrapolationMs: number;
  isStale: boolean;
  source: RemoteSyncSource;
  peerId?: string;
}

/**
 * Structurally compatible with `RemoteRobotMotionTarget` in `web/src/sim/physics/KinematicFallbackWorld.ts`.
 */
export interface NormalizedRobotMotionTarget {
  robotId: number;
  position: Vec3Tuple;
  orientation: QuatTuple;
  linearVelocity: Vec3Tuple;
  angularVelocity: Vec3Tuple;
  gimbalWorldYawRad: number;
  gimbalPitchRad: number;
  joints: Record<string, number>;
}

export interface LocalRobotPoseInput {
  robotId: number;
  clientTick: number;
  profileId: string;
  position: Vec3Tuple;
  orientation: QuatTuple;
  linearVelocity?: Vec3Tuple;
  angularVelocityZ?: number;
  gimbalWorldYawRad?: number;
  gimbalPitchRad?: number;
  joints?: Readonly<Record<string, number>>;
  /** When `true` (default), includes the full `[yaw, pitch, ...syncJoints]` array in `ClientFrame.joints`. */
  includeJoints?: boolean;
  ores?: OrePoseStateProto[];
  flags?: number;
}

export interface WorldFrameRobotInput {
  robotId: number;
  profileId: string;
  position: Vec3Tuple;
  orientation: QuatTuple;
  linearVelocity?: Vec3Tuple;
  angularVelocityZ?: number;
  gimbalWorldYawRad?: number;
  gimbalPitchRad?: number;
  joints?: Readonly<Record<string, number>>;
  flags?: number;
}

export interface BuildWorldFrameInput {
  serverTimeUs?: number;
  mapId?: number;
  manualOverrideMask?: number;
  baseOpenMask?: number;
  ores?: OrePoseStateProto[];
  robots: readonly WorldFrameRobotInput[];
  includeJoints?: boolean;
}

export interface WorldFrameMetaState {
  serverTimeUs: number;
  mapId: number;
  manualOverrideMask: number;
  baseOpenMask: number;
  ores: OrePoseStateProto[];
  receivedAtMs: number;
  source: RemoteSyncSource;
}

export interface RemoteRobotSyncSnapshotEntry {
  robotId: number;
  profileId: string;
  position: Vec3Tuple;
  orientation: QuatTuple;
  linearVelocity: Vec3Tuple;
  angularVelocityZ: number;
  gimbalWorldYawRad: number;
  gimbalPitchRad: number;
  joints: Record<string, number>;
}

export interface RemoteRobotSyncAdapterOptions {
  /** Clamp for velocity extrapolation in ms (capped to `MAX_REMOTE_EXTRAPOLATION_MS = 150`). */
  maxExtrapolationMs?: number;
  staleThresholdMs?: number;
  nowFn?: () => number;
}

export interface WorldFrameIngestResult {
  accepted: boolean;
  robots: NormalizedRemoteRobotPose[];
  reason?: string;
}

interface RobotTrackState {
  robotId: number;
  profileId: string;
  source: RemoteSyncSource;
  peerId?: string;
  prevPose: PackedRobotPose;
  currPose: PackedRobotPose;
  hasPrevPose: boolean;
  poseReceivedMs: number;
  poseIntervalMs: number;
  serverTimeUs: number;
  lastClientTick: number;
  prevGimbalYawRad: number;
  currGimbalYawRad: number;
  prevGimbalPitchRad: number;
  currGimbalPitchRad: number;
  prevJoints: Record<string, number>;
  currJoints: Record<string, number>;
  hasPrevJoints: boolean;
  jointReceivedMs: number;
  jointIntervalMs: number;
  latestClientFrame?: ClientFrameMsg;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function isFiniteVec3(v: Vec3Tuple | { x?: number; y?: number; z?: number } | undefined): boolean {
  if (!v) return false;
  return isFiniteNumber(v.x) && isFiniteNumber(v.y) && isFiniteNumber(v.z);
}

function isFiniteQuat(q: QuatTuple | { x?: number; y?: number; z?: number; w?: number } | undefined): boolean {
  if (!q) return false;
  return isFiniteNumber(q.x) && isFiniteNumber(q.y) && isFiniteNumber(q.z) && isFiniteNumber(q.w);
}

function validateJointAnglesArray(
  angles: readonly number[] | undefined
): 'empty' | 'valid' | 'invalid' {
  if (!angles || angles.length === 0) return 'empty';
  if (angles.length > MAX_JOINT_ANGLES_PER_ROBOT) return 'invalid';
  for (let i = 0; i < angles.length; i++) {
    if (!isFiniteNumber(angles[i])) return 'invalid';
  }
  return 'valid';
}

function areOresValid(ores: readonly OrePoseStateProto[] | undefined): boolean {
  if (!ores) return true;
  if (ores.length > MAX_ORES_PER_WORLD_FRAME) return false;
  for (const ore of ores) {
    if (!ore || typeof ore !== 'object') return false;
    if (ore.position) {
      if (
        (ore.position.x !== undefined && !isFiniteNumber(ore.position.x)) ||
        (ore.position.y !== undefined && !isFiniteNumber(ore.position.y)) ||
        (ore.position.z !== undefined && !isFiniteNumber(ore.position.z))
      ) {
        return false;
      }
    }
    if (ore.orientation) {
      if (
        (ore.orientation.x !== undefined && !isFiniteNumber(ore.orientation.x)) ||
        (ore.orientation.y !== undefined && !isFiniteNumber(ore.orientation.y)) ||
        (ore.orientation.z !== undefined && !isFiniteNumber(ore.orientation.z)) ||
        (ore.orientation.w !== undefined && !isFiniteNumber(ore.orientation.w))
      ) {
        return false;
      }
    }
  }
  return true;
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function wrapAngleRad(angle: number): number {
  let a = (angle + Math.PI) % (2 * Math.PI);
  if (a < 0) a += 2 * Math.PI;
  return a - Math.PI;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerpAngle(a: number, b: number, t: number): number {
  return a + wrapAngleRad(b - a) * t;
}

function normalizeQuat(q: QuatTuple): QuatTuple {
  const len = Math.hypot(q.x, q.y, q.z, q.w);
  if (!Number.isFinite(len) || len < 1e-9) {
    return { x: 0, y: 0, z: 0, w: 1 };
  }
  return { x: q.x / len, y: q.y / len, z: q.z / len, w: q.w / len };
}

function slerpQuat(aRaw: QuatTuple, bRaw: QuatTuple, t: number): QuatTuple {
  const a = normalizeQuat(aRaw);
  let b = normalizeQuat(bRaw);
  let dot = a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w;
  if (dot < 0) {
    dot = -dot;
    b = { x: -b.x, y: -b.y, z: -b.z, w: -b.w };
  }
  if (dot > 0.9995) {
    return normalizeQuat({
      x: lerp(a.x, b.x, t),
      y: lerp(a.y, b.y, t),
      z: lerp(a.z, b.z, t),
      w: lerp(a.w, b.w, t),
    });
  }
  const theta0 = Math.acos(clamp(dot, -1, 1));
  const sinTheta0 = Math.sin(theta0);
  const theta = theta0 * t;
  const s0 = Math.sin(theta0 - theta) / sinTheta0;
  const s1 = Math.sin(theta) / sinTheta0;
  return normalizeQuat({
    x: s0 * a.x + s1 * b.x,
    y: s0 * a.y + s1 * b.y,
    z: s0 * a.z + s1 * b.z,
    w: s0 * a.w + s1 * b.w,
  });
}

function multiplyQuat(a: QuatTuple, b: QuatTuple): QuatTuple {
  return normalizeQuat({
    x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
    y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
    z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
    w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
  });
}

function quatFromAxisZ(angleRad: number): QuatTuple {
  const half = angleRad * 0.5;
  return { x: 0, y: 0, z: Math.sin(half), w: Math.cos(half) };
}

function isSlideJoint(name: string, spec?: RobotJointLayoutSpec): boolean {
  if (spec?.slideJoints?.includes(name)) return true;
  return name.startsWith('susp_') || name.includes('_slide');
}

/**
 * Cross-end `0.13.0` Robot Pose & Full Articulated Joint Synchronization Adapter.
 *
 * Bridges native `.NET 8` LAN-WS peers (running MuJoCo/Renode MCUs) and WebRTC peers
 * into normalized Z-up world poses + full named `Record<string, number>` joint maps
 * driven strictly by `robot.json` `syncJoints` ordering, with smooth interpolation
 * and velocity extrapolation clamped to `<= 150 ms`.
 */
export class RemoteRobotSyncAdapter {
  private readonly profiles = new Map<string, RobotJointLayoutSpec>();
  private readonly tracks = new Map<number, RobotTrackState>();
  private readonly lastWorldServerTimeUsBySource = new Map<string, number>();
  private readonly maxExtrapolationMs: number;
  private readonly staleThresholdMs: number;
  private readonly nowFn: () => number;
  private latestWorldMeta: WorldFrameMetaState | null = null;

  constructor(options: RemoteRobotSyncAdapterOptions = {}) {
    this.maxExtrapolationMs = clamp(
      options.maxExtrapolationMs ?? MAX_REMOTE_EXTRAPOLATION_MS,
      0,
      MAX_REMOTE_EXTRAPOLATION_MS
    );
    this.staleThresholdMs = Math.max(250, options.staleThresholdMs ?? DEFAULT_STALE_THRESHOLD_MS);
    this.nowFn = options.nowFn ?? (() => Date.now());

    for (const spec of Object.values(DEFAULT_ROBOT_JOINT_LAYOUTS)) {
      this.registerProfile(spec);
    }
  }

  registerProfile(spec: RobotJointLayoutSpec): void {
    this.profiles.set(spec.profileId, {
      profileId: spec.profileId,
      syncJoints: [...spec.syncJoints],
      ...(spec.foldFollower ? { foldFollower: { ...spec.foldFollower } } : {}),
      ...(spec.slideJoints ? { slideJoints: [...spec.slideJoints] } : {}),
    });
  }

  /**
   * Convenience registration directly from a `robot.json` manifest object.
   */
  registerManifest(manifest: {
    profileId: string;
    syncJoints: readonly string[];
    kinematics?: {
      fold?: {
        pitchJoint: string;
        followerJoint: string;
      };
    };
  }): void {
    this.registerProfile({
      profileId: manifest.profileId,
      syncJoints: manifest.syncJoints,
      ...(manifest.kinematics?.fold
        ? {
            foldFollower: {
              pitchJoint: manifest.kinematics.fold.pitchJoint,
              followerJoint: manifest.kinematics.fold.followerJoint,
              scale: -1,
            },
          }
        : {}),
    });
  }

  getProfileSpec(profileId: string): RobotJointLayoutSpec | undefined {
    return this.profiles.get(profileId);
  }

  getLatestWorldMeta(): WorldFrameMetaState | null {
    return this.latestWorldMeta
      ? {
          ...this.latestWorldMeta,
          ores: this.latestWorldMeta.ores.map((o) => ({
            ...o,
            position: o.position ? { ...o.position } : undefined,
            orientation: o.orientation ? { ...o.orientation } : undefined,
          })),
        }
      : null;
  }

  clear(): void {
    this.tracks.clear();
    this.lastWorldServerTimeUsBySource.clear();
    this.latestWorldMeta = null;
  }

  removeRobot(robotId: number): void {
    this.tracks.delete(robotId);
  }

  /**
   * Decodes a proto `ClientFrame.joints` / `JointFrame.angles` float array into
   * world sight yaw/pitch and a full named `Record<string, number>` joint map using
   * the profile's manifest `syncJoints` ordering (plus derived fold follower joints).
   */
  decodeJointArray(
    profileId: string,
    angles: readonly number[] | undefined,
    fallbackYawRad = 0,
    fallbackPitchRad = 0
  ): DecodedJointPayload {
    const safeFallbackYaw = isFiniteNumber(fallbackYawRad) ? fallbackYawRad : 0;
    const safeFallbackPitch = isFiniteNumber(fallbackPitchRad) ? fallbackPitchRad : 0;
    const joints: Record<string, number> = {};
    if (!angles || angles.length === 0 || angles.length > MAX_JOINT_ANGLES_PER_ROBOT) {
      return {
        profileId,
        gimbalWorldYawRad: safeFallbackYaw,
        gimbalPitchRad: safeFallbackPitch,
        joints,
      };
    }

    const spec = this.profiles.get(profileId);
    let gimbalWorldYawRad = safeFallbackYaw;
    let gimbalPitchRad = safeFallbackPitch;

    if (spec) {
      if (angles.length === spec.syncJoints.length + 2) {
        // Canonical SimMaster 0.13.0 layout: [worldSightYaw, worldSightPitch, ...syncJoints]
        if (Number.isFinite(angles[0])) gimbalWorldYawRad = angles[0];
        if (Number.isFinite(angles[1])) gimbalPitchRad = angles[1];
        for (let i = 0; i < spec.syncJoints.length; i++) {
          const val = angles[i + 2];
          if (Number.isFinite(val)) {
            joints[spec.syncJoints[i]] = val;
          }
        }
      } else if (angles.length === spec.syncJoints.length) {
        // Direct syncJoints-only layout fallback
        for (let i = 0; i < spec.syncJoints.length; i++) {
          const val = angles[i];
          if (Number.isFinite(val)) {
            joints[spec.syncJoints[i]] = val;
          }
        }
      } else if (angles.length >= 2) {
        if (Number.isFinite(angles[0])) gimbalWorldYawRad = angles[0];
        if (Number.isFinite(angles[1])) gimbalPitchRad = angles[1];
        const count = Math.min(spec.syncJoints.length, angles.length - 2);
        for (let i = 0; i < count; i++) {
          const val = angles[i + 2];
          if (Number.isFinite(val)) {
            joints[spec.syncJoints[i]] = val;
          }
        }
      }
      this.applyFoldFollower(spec, joints);
    } else if (angles.length >= 2) {
      if (Number.isFinite(angles[0])) gimbalWorldYawRad = angles[0];
      if (Number.isFinite(angles[1])) gimbalPitchRad = angles[1];
      for (let i = 2; i < angles.length; i++) {
        if (Number.isFinite(angles[i])) {
          joints[`joint_${i - 2}`] = angles[i];
        }
      }
    }

    return { profileId, gimbalWorldYawRad, gimbalPitchRad, joints };
  }

  /**
   * Encodes gimbal sight angles + named joints into the canonical SimMaster `0.13.0`
   * float array `[gimbalWorldYawRad, gimbalPitchRad, ...syncJoints]`.
   */
  encodeJointArray(
    profileId: string,
    gimbalWorldYawRad: number,
    gimbalPitchRad: number,
    joints: Readonly<Record<string, number>> = {}
  ): number[] {
    const spec = this.profiles.get(profileId);
    const yaw = Number.isFinite(gimbalWorldYawRad) ? gimbalWorldYawRad : 0;
    const pitch = Number.isFinite(gimbalPitchRad) ? gimbalPitchRad : 0;

    if (!spec) {
      const orderedKeys = Object.keys(joints).sort();
      return [yaw, pitch, ...orderedKeys.map((k) => (Number.isFinite(joints[k]) ? joints[k] : 0))];
    }

    const out: number[] = [yaw, pitch];
    for (const jointName of spec.syncJoints) {
      const val = joints[jointName];
      out.push(typeof val === 'number' && Number.isFinite(val) ? val : 0);
    }
    return out;
  }

  /**
   * Encodes local robot state into a wire-ready `0.13.0` `ClientFrameMsg`.
   */
  encodeLocalClientFrame(input: LocalRobotPoseInput): ClientFrameMsg {
    const packedRobot = encodePackedRobotPose({
      robotId: input.robotId,
      flags: input.flags ?? 0,
      position: input.position,
      orientation: input.orientation,
      linearVelocity: input.linearVelocity ?? { x: 0, y: 0, z: 0 },
      angularVelocityZ: input.angularVelocityZ ?? 0,
    });

    const includeJoints = input.includeJoints ?? true;
    const joints = includeJoints
      ? this.encodeJointArray(
          input.profileId,
          input.gimbalWorldYawRad ?? 0,
          input.gimbalPitchRad ?? 0,
          input.joints ?? {}
        )
      : undefined;

    return {
      clientTick: input.clientTick >>> 0,
      packedRobot,
      profileId: input.profileId,
      ...(joints ? { joints } : {}),
      ...(input.ores && input.ores.length > 0 ? { ores: input.ores } : {}),
    };
  }

  /**
   * Packs multiple robots into a canonical `0.13.0` `WorldFrameMsg`.
   */
  buildWorldFrame(input: BuildWorldFrameInput): WorldFrameMsg {
    const packedRobots = encodePackedRobotPoseList(
      input.robots.map((r) => ({
        robotId: r.robotId,
        flags: r.flags ?? 0,
        position: r.position,
        orientation: r.orientation,
        linearVelocity: r.linearVelocity ?? { x: 0, y: 0, z: 0 },
        angularVelocityZ: r.angularVelocityZ ?? 0,
      }))
    );

    const includeJoints = input.includeJoints ?? true;
    const joints: JointFrameMsg[] = includeJoints
      ? input.robots.map((r) => ({
          robotId: r.robotId,
          profileId: r.profileId,
          angles: this.encodeJointArray(
            r.profileId,
            r.gimbalWorldYawRad ?? 0,
            r.gimbalPitchRad ?? 0,
            r.joints ?? {}
          ),
        }))
      : [];

    return {
      serverTimeUs: input.serverTimeUs ?? Math.round(this.nowFn() * 1000),
      packedRobots,
      ...(joints.length > 0 ? { joints } : {}),
      ...(input.mapId !== undefined ? { mapId: input.mapId } : {}),
      ...(input.manualOverrideMask !== undefined
        ? { manualOverrideMask: input.manualOverrideMask }
        : {}),
      ...(input.baseOpenMask !== undefined ? { baseOpenMask: input.baseOpenMask } : {}),
      ...(input.ores && input.ores.length > 0 ? { ores: input.ores } : {}),
    };
  }

  /**
   * Builds a `WorldFrameMsg` directly from all currently tracked robots (used by acting hosts).
   */
  buildWorldFrameFromTracks(options: {
    mapId?: number;
    manualOverrideMask?: number;
    baseOpenMask?: number;
    includeJoints?: boolean;
    nowMs?: number;
  } = {}): WorldFrameMsg {
    const nowMs = options.nowMs ?? this.nowFn();
    const robots: WorldFrameRobotInput[] = [];
    for (const track of this.tracks.values()) {
      robots.push({
        robotId: track.robotId,
        profileId: track.profileId,
        flags: track.currPose.flags,
        position: track.currPose.position,
        orientation: track.currPose.orientation,
        linearVelocity: track.currPose.linearVelocity,
        angularVelocityZ: track.currPose.angularVelocityZ,
        gimbalWorldYawRad: track.currGimbalYawRad,
        gimbalPitchRad: track.currGimbalPitchRad,
        joints: track.currJoints,
      });
    }
    return this.buildWorldFrame({
      serverTimeUs: Math.round(nowMs * 1000),
      mapId: options.mapId ?? this.latestWorldMeta?.mapId,
      manualOverrideMask: options.manualOverrideMask ?? this.latestWorldMeta?.manualOverrideMask,
      baseOpenMask: options.baseOpenMask ?? this.latestWorldMeta?.baseOpenMask,
      ores: this.latestWorldMeta?.ores,
      robots,
      includeJoints: options.includeJoints ?? true,
    });
  }

  /**
   * Ingests a `WorldFrameMsg` with full adversarial validation (NaN/Infinity rejection,
   * oversized array bounds, and monotonic `serverTimeUs` out-of-order / duplicate rejection).
   */
  ingestWorldFrameChecked(
    world: WorldFrameMsg,
    localReceiveMs = this.nowFn(),
    source: RemoteSyncSource = 'webrtc',
    peerId?: string
  ): WorldFrameIngestResult {
    if (!world || typeof world !== 'object') {
      return { accepted: false, robots: [], reason: 'INVALID_WORLD_FRAME' };
    }
    if (!isFiniteNumber(localReceiveMs)) {
      return { accepted: false, robots: [], reason: 'INVALID_RECEIVE_TIME' };
    }
    if (
      world.serverTimeUs !== undefined &&
      (!isFiniteNumber(world.serverTimeUs) || world.serverTimeUs < 0)
    ) {
      return { accepted: false, robots: [], reason: 'INVALID_SERVER_TIME' };
    }
    if (world.packedRobots) {
      if (world.packedRobots.byteLength > MAX_ROBOTS_PER_WORLD_FRAME * PACKED_ROBOT_POSE_BYTES) {
        return { accepted: false, robots: [], reason: 'OVERSIZED_PACKED_ROBOTS' };
      }
      if (
        world.packedRobots.byteLength > 0 &&
        world.packedRobots.byteLength % PACKED_ROBOT_POSE_BYTES !== 0
      ) {
        return { accepted: false, robots: [], reason: 'MISALIGNED_PACKED_ROBOTS' };
      }
    }
    if (world.joints && world.joints.length > MAX_ROBOTS_PER_WORLD_FRAME) {
      return { accepted: false, robots: [], reason: 'OVERSIZED_JOINT_FRAMES' };
    }
    if (!areOresValid(world.ores)) {
      return { accepted: false, robots: [], reason: 'INVALID_ORES' };
    }

    const serverTimeUs = typeof world.serverTimeUs === 'number' ? world.serverTimeUs : 0;
    const sourceKey = `${source}:${peerId ?? ''}`;
    const prevServerTimeUs = this.lastWorldServerTimeUsBySource.get(sourceKey) ?? 0;
    if (serverTimeUs > 0 && prevServerTimeUs > 0 && serverTimeUs <= prevServerTimeUs) {
      return { accepted: false, robots: [], reason: 'STALE_OR_DUPLICATE_WORLD_FRAME' };
    }

    const jointByRobotId = new Map<number, JointFrameMsg>();
    const poisonedRobotIds = new Set<number>();
    if (world.joints) {
      for (const jf of world.joints) {
        if (!jf || typeof jf.robotId !== 'number' || !Number.isInteger(jf.robotId) || jf.robotId < 1 || jf.robotId > 255) {
          continue;
        }
        const status = validateJointAnglesArray(jf.angles);
        if (status === 'invalid') {
          poisonedRobotIds.add(jf.robotId);
          jointByRobotId.delete(jf.robotId);
          continue;
        }
        jointByRobotId.set(jf.robotId, jf);
      }
    }

    let decodedPoses: PackedRobotPose[];
    try {
      decodedPoses = decodePackedRobotPoseList(world.packedRobots, {
        maxPoses: MAX_ROBOTS_PER_WORLD_FRAME,
      });
    } catch {
      return { accepted: false, robots: [], reason: 'MALFORMED_PACKED_ROBOTS' };
    }

    const hasAnyInput = decodedPoses.length > 0 || (world.joints?.length ?? 0) > 0;
    const updatedIds = new Set<number>();

    for (const pose of decodedPoses) {
      if (pose.robotId < 1 || pose.robotId > 255) continue;
      if (poisonedRobotIds.has(pose.robotId)) continue;
      const jointFrame = jointByRobotId.get(pose.robotId);
      this.upsertTrack(pose, jointFrame, serverTimeUs, localReceiveMs, source, peerId);
      updatedIds.add(pose.robotId);
    }

    // Also update robots that received a standalone valid joint update without a pose slice
    for (const [robotId, jf] of jointByRobotId.entries()) {
      if (updatedIds.has(robotId) || poisonedRobotIds.has(robotId)) continue;
      const existing = this.tracks.get(robotId);
      if (existing && jf.angles && jf.angles.length > 0) {
        this.applyJointUpdate(existing, jf.profileId || existing.profileId, jf.angles, localReceiveMs);
        updatedIds.add(robotId);
      }
    }

    // If frame carried robot/joint entries but ALL were rejected as poisoned, reject frame cleanly
    if (hasAnyInput && updatedIds.size === 0 && poisonedRobotIds.size > 0) {
      return { accepted: false, robots: [], reason: 'ALL_ROBOT_JOINTS_POISONED' };
    }

    if (serverTimeUs > 0) {
      this.lastWorldServerTimeUsBySource.set(sourceKey, serverTimeUs);
    }
    this.latestWorldMeta = {
      serverTimeUs,
      mapId: world.mapId ?? 0,
      manualOverrideMask: world.manualOverrideMask ?? 0,
      baseOpenMask: world.baseOpenMask ?? 0,
      ores: world.ores ? world.ores.map((o) => ({ ...o })) : [],
      receivedAtMs: localReceiveMs,
      source,
    };

    const results: NormalizedRemoteRobotPose[] = [];
    for (const id of updatedIds) {
      const snap = this.getLatestRobotPose(id, localReceiveMs);
      if (snap) results.push(snap);
    }
    return { accepted: true, robots: results };
  }

  /**
   * Ingests a `WorldFrameMsg` from either a WebRTC acting host or a native desktop LAN-WS server.
   */
  ingestWorldFrame(
    world: WorldFrameMsg,
    localReceiveMs = this.nowFn(),
    source: RemoteSyncSource = 'webrtc',
    peerId?: string
  ): NormalizedRemoteRobotPose[] {
    return this.ingestWorldFrameChecked(world, localReceiveMs, source, peerId).robots;
  }

  /**
   * Ingests a single-robot `ClientFrameMsg` from either WebRTC or native desktop LAN-WS.
   * Rejects malformed poses, non-finite/oversized joint arrays, invalid ores, and
   * out-of-order / duplicate `clientTick` frames without polluting existing tracks.
   */
  ingestClientFrame(
    client: ClientFrameMsg,
    localReceiveMs = this.nowFn(),
    source: RemoteSyncSource = 'webrtc',
    peerId?: string
  ): NormalizedRemoteRobotPose | null {
    if (!client || typeof client !== 'object') return null;
    if (!isFiniteNumber(localReceiveMs)) return null;
    if (!client.packedRobot || client.packedRobot.byteLength !== PACKED_ROBOT_POSE_BYTES) {
      return null;
    }
    if (
      client.clientTick !== undefined &&
      (!Number.isSafeInteger(client.clientTick) || client.clientTick < 0)
    ) {
      return null;
    }
    const jointStatus = validateJointAnglesArray(client.joints);
    if (jointStatus === 'invalid') {
      return null;
    }
    if (!areOresValid(client.ores)) {
      return null;
    }

    let pose: PackedRobotPose;
    try {
      pose = decodePackedRobotPose(client.packedRobot, 0);
    } catch {
      return null;
    }
    if (pose.robotId < 1 || pose.robotId > 255) return null;

    const existing = this.tracks.get(pose.robotId);
    const sameStream =
      existing !== undefined &&
      existing.source === source &&
      (peerId === undefined || existing.peerId === undefined || existing.peerId === peerId);
    if (
      sameStream &&
      typeof client.clientTick === 'number' &&
      client.clientTick > 0 &&
      existing.lastClientTick > 0 &&
      client.clientTick <= existing.lastClientTick
    ) {
      return null;
    }

    const jointFrame: JointFrameMsg | undefined =
      jointStatus === 'valid' && client.joints
        ? {
            robotId: pose.robotId,
            profileId: client.profileId ?? '',
            angles: client.joints,
          }
        : undefined;

    this.upsertTrack(
      pose,
      jointFrame,
      Math.round(localReceiveMs * 1000),
      localReceiveMs,
      source,
      peerId,
      client
    );
    return this.getLatestRobotPose(pose.robotId, localReceiveMs);
  }

  /**
   * Returns the latest raw decoded robot pose (no interpolation lag).
   */
  getLatestRobotPose(robotId: number, nowMs = this.nowFn()): NormalizedRemoteRobotPose | null {
    const track = this.tracks.get(robotId);
    if (!track) return null;
    const ageMs = Math.max(0, nowMs - track.poseReceivedMs);
    return {
      robotId: track.robotId,
      profileId: track.profileId,
      flags: track.currPose.flags,
      position: { ...track.currPose.position },
      orientation: { ...track.currPose.orientation },
      linearVelocity: { ...track.currPose.linearVelocity },
      angularVelocity: { x: 0, y: 0, z: track.currPose.angularVelocityZ },
      angularVelocityZ: track.currPose.angularVelocityZ,
      gimbalWorldYawRad: track.currGimbalYawRad,
      gimbalPitchRad: track.currGimbalPitchRad,
      joints: { ...track.currJoints },
      receivedAtMs: track.poseReceivedMs,
      serverTimeUs: track.serverTimeUs,
      ageMs,
      extrapolationMs: 0,
      isStale: ageMs > this.staleThresholdMs,
      source: track.source,
      peerId: track.peerId,
    };
  }

  /**
   * Samples a smoothly interpolated & velocity-extrapolated robot pose at `nowMs`.
   * Velocity extrapolation is strictly clamped to `<= 150 ms` (`maxExtrapolationMs`).
   */
  sampleRobot(robotId: number, nowMs = this.nowFn()): NormalizedRemoteRobotPose | null {
    const track = this.tracks.get(robotId);
    if (!track) return null;

    const safeNowMs = isFiniteNumber(nowMs) ? nowMs : track.poseReceivedMs;
    const ageMs = Math.max(0, safeNowMs - track.poseReceivedMs);
    let basePos: Vec3Tuple;
    let baseRot: QuatTuple;
    let extrapolationMs = 0;

    if (track.hasPrevPose) {
      const dtMs = clamp(track.poseIntervalMs, MIN_POSE_INTERVAL_MS, MAX_POSE_INTERVAL_MS);
      const t = clamp(ageMs / dtMs, 0, 1);
      basePos = {
        x: lerp(track.prevPose.position.x, track.currPose.position.x, t),
        y: lerp(track.prevPose.position.y, track.currPose.position.y, t),
        z: lerp(track.prevPose.position.z, track.currPose.position.z, t),
      };
      baseRot = slerpQuat(track.prevPose.orientation, track.currPose.orientation, t);
      extrapolationMs = clamp(ageMs - dtMs, 0, this.maxExtrapolationMs);
    } else {
      basePos = { ...track.currPose.position };
      baseRot = { ...track.currPose.orientation };
      extrapolationMs = clamp(ageMs, 0, this.maxExtrapolationMs);
    }

    const extraSec = extrapolationMs / 1000;
    const position: Vec3Tuple = {
      x: basePos.x + track.currPose.linearVelocity.x * extraSec,
      y: basePos.y + track.currPose.linearVelocity.y * extraSec,
      z: basePos.z + track.currPose.linearVelocity.z * extraSec,
    };
    const orientation: QuatTuple =
      Math.abs(track.currPose.angularVelocityZ * extraSec) > 1e-6
        ? multiplyQuat(quatFromAxisZ(track.currPose.angularVelocityZ * extraSec), baseRot)
        : baseRot;

    // Smooth joint interpolation over joint update interval
    let gimbalWorldYawRad = track.currGimbalYawRad;
    let gimbalPitchRad = track.currGimbalPitchRad;
    const joints: Record<string, number> = {};
    const spec = this.profiles.get(track.profileId);

    if (track.hasPrevJoints) {
      const jAgeMs = Math.max(0, safeNowMs - track.jointReceivedMs);
      const jDtMs = clamp(track.jointIntervalMs, MIN_JOINT_INTERVAL_MS, MAX_JOINT_INTERVAL_MS);
      const jt = clamp(jAgeMs / jDtMs, 0, 1);
      gimbalWorldYawRad = lerpAngle(track.prevGimbalYawRad, track.currGimbalYawRad, jt);
      gimbalPitchRad = lerp(track.prevGimbalPitchRad, track.currGimbalPitchRad, jt);
      for (const [name, targetVal] of Object.entries(track.currJoints)) {
        const prevVal = track.prevJoints[name];
        if (typeof prevVal === 'number' && Number.isFinite(prevVal)) {
          joints[name] = isSlideJoint(name, spec)
            ? lerp(prevVal, targetVal, jt)
            : lerpAngle(prevVal, targetVal, jt);
        } else {
          joints[name] = targetVal;
        }
      }
      if (spec) {
        this.applyFoldFollower(spec, joints);
      }
    } else {
      Object.assign(joints, track.currJoints);
    }

    return {
      robotId: track.robotId,
      profileId: track.profileId,
      flags: track.currPose.flags,
      position,
      orientation,
      linearVelocity: { ...track.currPose.linearVelocity },
      angularVelocity: { x: 0, y: 0, z: track.currPose.angularVelocityZ },
      angularVelocityZ: track.currPose.angularVelocityZ,
      gimbalWorldYawRad,
      gimbalPitchRad,
      joints,
      receivedAtMs: track.poseReceivedMs,
      serverTimeUs: track.serverTimeUs,
      ageMs,
      extrapolationMs,
      isStale: ageMs > this.staleThresholdMs,
      source: track.source,
      peerId: track.peerId,
    };
  }

  sampleAllRobots(
    nowMs = this.nowFn(),
    excludeRobotId?: number
  ): NormalizedRemoteRobotPose[] {
    const out: NormalizedRemoteRobotPose[] = [];
    for (const robotId of this.tracks.keys()) {
      if (excludeRobotId !== undefined && robotId === excludeRobotId) continue;
      const sampled = this.sampleRobot(robotId, nowMs);
      if (sampled) out.push(sampled);
    }
    return out.sort((a, b) => a.robotId - b.robotId);
  }

  /**
   * Produces `RemoteRobotMotionTarget`-compatible objects for feeding directly into
   * `WebLocalSession.stepFrame({ remoteMotion })` / 3D render rigs.
   */
  toRemoteRobotMotionTargets(
    nowMs = this.nowFn(),
    excludeRobotId?: number
  ): NormalizedRobotMotionTarget[] {
    return this.sampleAllRobots(nowMs, excludeRobotId).map((r) => ({
      robotId: r.robotId,
      position: r.position,
      orientation: r.orientation,
      linearVelocity: r.linearVelocity,
      angularVelocity: r.angularVelocity,
      gimbalWorldYawRad: r.gimbalWorldYawRad,
      gimbalPitchRad: r.gimbalPitchRad,
      joints: r.joints,
    }));
  }

  /**
   * Exports all latest robot states for `AuthoritativeRoomCheckpoint` preservation across host migration.
   */
  exportSnapshotEntries(): RemoteRobotSyncSnapshotEntry[] {
    const out: RemoteRobotSyncSnapshotEntry[] = [];
    for (const track of this.tracks.values()) {
      out.push({
        robotId: track.robotId,
        profileId: track.profileId,
        position: { ...track.currPose.position },
        orientation: { ...track.currPose.orientation },
        linearVelocity: { ...track.currPose.linearVelocity },
        angularVelocityZ: track.currPose.angularVelocityZ,
        gimbalWorldYawRad: track.currGimbalYawRad,
        gimbalPitchRad: track.currGimbalPitchRad,
        joints: { ...track.currJoints },
      });
    }
    return out.sort((a, b) => a.robotId - b.robotId);
  }

  /**
   * Restores robot pose & joint tracks from an `AuthoritativeRoomCheckpoint` after host handover.
   */
  restoreSnapshotEntries(
    entries: readonly RemoteRobotSyncSnapshotEntry[],
    nowMs = this.nowFn(),
    source: RemoteSyncSource = 'webrtc'
  ): void {
    const safeNowMs = isFiniteNumber(nowMs) ? nowMs : Date.now();
    this.lastWorldServerTimeUsBySource.clear();
    const limit = Math.min(entries.length, MAX_ROBOTS_PER_WORLD_FRAME);
    for (let i = 0; i < limit; i++) {
      const entry = entries[i];
      if (
        !entry ||
        !Number.isInteger(entry.robotId) ||
        entry.robotId < 1 ||
        entry.robotId > 255 ||
        !isFiniteVec3(entry.position) ||
        !isFiniteQuat(entry.orientation) ||
        !isFiniteVec3(entry.linearVelocity) ||
        !isFiniteNumber(entry.angularVelocityZ) ||
        !isFiniteNumber(entry.gimbalWorldYawRad) ||
        !isFiniteNumber(entry.gimbalPitchRad)
      ) {
        continue;
      }
      const sanitizedJoints: Record<string, number> = {};
      if (entry.joints && typeof entry.joints === 'object') {
        let jCount = 0;
        for (const [k, v] of Object.entries(entry.joints)) {
          if (jCount >= MAX_JOINT_ANGLES_PER_ROBOT) break;
          if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
          if (isFiniteNumber(v)) {
            sanitizedJoints[k] = v;
            jCount++;
          }
        }
      }
      const pose: PackedRobotPose = {
        robotId: entry.robotId,
        flags: 0,
        position: { ...entry.position },
        orientation: normalizeQuat(entry.orientation),
        linearVelocity: { ...entry.linearVelocity },
        angularVelocityZ: entry.angularVelocityZ,
      };
      const existing = this.tracks.get(entry.robotId);
      const track: RobotTrackState = {
        robotId: entry.robotId,
        profileId: entry.profileId || 'wheel_leg',
        source,
        peerId: existing?.peerId,
        prevPose: pose,
        currPose: pose,
        hasPrevPose: false,
        poseReceivedMs: safeNowMs,
        poseIntervalMs: DEFAULT_POSE_INTERVAL_MS,
        serverTimeUs: Math.round(safeNowMs * 1000),
        lastClientTick: 0,
        prevGimbalYawRad: entry.gimbalWorldYawRad,
        currGimbalYawRad: entry.gimbalWorldYawRad,
        prevGimbalPitchRad: entry.gimbalPitchRad,
        currGimbalPitchRad: entry.gimbalPitchRad,
        prevJoints: { ...sanitizedJoints },
        currJoints: { ...sanitizedJoints },
        hasPrevJoints: false,
        jointReceivedMs: safeNowMs,
        jointIntervalMs: DEFAULT_JOINT_INTERVAL_MS,
      };
      const spec = this.profiles.get(track.profileId);
      if (spec) {
        this.applyFoldFollower(spec, track.currJoints);
      }
      this.tracks.set(entry.robotId, track);
    }
  }

  private upsertTrack(
    pose: PackedRobotPose,
    jointFrame: JointFrameMsg | undefined,
    serverTimeUs: number,
    localReceiveMs: number,
    source: RemoteSyncSource,
    peerId?: string,
    rawClientFrame?: ClientFrameMsg
  ): void {
    const existing = this.tracks.get(pose.robotId);
    const resolvedProfileId =
      (jointFrame?.profileId && jointFrame.profileId.length > 0
        ? jointFrame.profileId
        : rawClientFrame?.profileId && rawClientFrame.profileId.length > 0
          ? rawClientFrame.profileId
          : existing?.profileId) || 'wheel_leg';

    if (!existing) {
      const decodedJoints = this.decodeJointArray(resolvedProfileId, jointFrame?.angles);
      const track: RobotTrackState = {
        robotId: pose.robotId,
        profileId: resolvedProfileId,
        source,
        peerId,
        prevPose: pose,
        currPose: pose,
        hasPrevPose: false,
        poseReceivedMs: localReceiveMs,
        poseIntervalMs: DEFAULT_POSE_INTERVAL_MS,
        serverTimeUs,
        lastClientTick:
          typeof rawClientFrame?.clientTick === 'number' && rawClientFrame.clientTick > 0
            ? rawClientFrame.clientTick
            : 0,
        prevGimbalYawRad: decodedJoints.gimbalWorldYawRad,
        currGimbalYawRad: decodedJoints.gimbalWorldYawRad,
        prevGimbalPitchRad: decodedJoints.gimbalPitchRad,
        currGimbalPitchRad: decodedJoints.gimbalPitchRad,
        prevJoints: { ...decodedJoints.joints },
        currJoints: { ...decodedJoints.joints },
        hasPrevJoints: false,
        jointReceivedMs: localReceiveMs,
        jointIntervalMs: DEFAULT_JOINT_INTERVAL_MS,
        latestClientFrame: rawClientFrame,
      };
      this.tracks.set(pose.robotId, track);
      return;
    }

    const streamChanged =
      existing.source !== source ||
      (peerId !== undefined && existing.peerId !== undefined && existing.peerId !== peerId);
    const deltaMs = localReceiveMs - existing.poseReceivedMs;
    existing.prevPose = existing.currPose;
    existing.currPose = pose;
    existing.hasPrevPose = true;
    existing.poseIntervalMs =
      deltaMs > 1 ? clamp(deltaMs, MIN_POSE_INTERVAL_MS, MAX_POSE_INTERVAL_MS) : existing.poseIntervalMs;
    existing.poseReceivedMs = localReceiveMs;
    existing.serverTimeUs = serverTimeUs || existing.serverTimeUs;
    existing.source = source;
    if (peerId !== undefined) existing.peerId = peerId;
    if (rawClientFrame) {
      existing.latestClientFrame = rawClientFrame;
      if (typeof rawClientFrame.clientTick === 'number' && rawClientFrame.clientTick > 0) {
        existing.lastClientTick = rawClientFrame.clientTick;
      } else if (streamChanged) {
        existing.lastClientTick = 0;
      }
    } else if (streamChanged) {
      existing.lastClientTick = 0;
    }

    if (resolvedProfileId !== existing.profileId) {
      existing.profileId = resolvedProfileId;
      existing.prevJoints = {};
      existing.currJoints = {};
      existing.hasPrevJoints = false;
    }

    if (jointFrame?.angles && jointFrame.angles.length > 0) {
      this.applyJointUpdate(existing, resolvedProfileId, jointFrame.angles, localReceiveMs);
    }
  }

  private applyJointUpdate(
    track: RobotTrackState,
    profileId: string,
    angles: readonly number[],
    localReceiveMs: number
  ): void {
    const decoded = this.decodeJointArray(
      profileId,
      angles,
      track.currGimbalYawRad,
      track.currGimbalPitchRad
    );
    const hasExistingJoints = Object.keys(track.currJoints).length > 0;
    const jDeltaMs = localReceiveMs - track.jointReceivedMs;

    track.prevGimbalYawRad = hasExistingJoints ? track.currGimbalYawRad : decoded.gimbalWorldYawRad;
    track.currGimbalYawRad = decoded.gimbalWorldYawRad;
    track.prevGimbalPitchRad = hasExistingJoints ? track.currGimbalPitchRad : decoded.gimbalPitchRad;
    track.currGimbalPitchRad = decoded.gimbalPitchRad;
    track.prevJoints = hasExistingJoints ? { ...track.currJoints } : { ...decoded.joints };
    track.currJoints = { ...decoded.joints };
    track.hasPrevJoints = hasExistingJoints;
    if (hasExistingJoints && jDeltaMs > 1) {
      track.jointIntervalMs = clamp(jDeltaMs, MIN_JOINT_INTERVAL_MS, MAX_JOINT_INTERVAL_MS);
    }
    track.jointReceivedMs = localReceiveMs;
  }

  private applyFoldFollower(spec: RobotJointLayoutSpec, joints: Record<string, number>): void {
    if (!spec.foldFollower) return;
    const pitchVal = joints[spec.foldFollower.pitchJoint];
    if (typeof pitchVal === 'number' && Number.isFinite(pitchVal)) {
      joints[spec.foldFollower.followerJoint] = (spec.foldFollower.scale ?? -1) * pitchVal;
    }
  }
}

export {
  PACKED_ROBOT_POSE_BYTES,
  decodePackedRobotPose,
  decodePackedRobotPoseList,
  encodePackedRobotPose,
  encodePackedRobotPoseList,
};
