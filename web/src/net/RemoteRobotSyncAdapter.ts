import { RobotManifestRegistry } from '@/sim/RobotManifestRegistry';
import { clamp } from '@/sim/math3d';
import type { RemoteMotionConstraint } from './sync/RemoteMotion';
import { decodeClientPose, decodeWorldFrame } from './sync/poseFrameDecoder';
import {
  PACKED_ROBOT_POSE_BYTES, decodePackedRobotPose, decodePackedRobotPoseList,
  encodePackedRobotPose, encodePackedRobotPoseList,
  type ClientFrameMsg, type PackedRobotPose, type WorldFrameMsg,
} from './ProtoCodec';
import {
  DEFAULT_JOINT_INTERVAL_MS, DEFAULT_STALE_THRESHOLD_MS, MAX_JOINT_ANGLES_PER_ROBOT, MAX_JOINT_INTERVAL_MS,
  MAX_ORES_PER_WORLD_FRAME, MAX_REMOTE_EXTRAPOLATION_MS, MAX_ROBOTS_PER_WORLD_FRAME, MIN_JOINT_INTERVAL_MS,
  PACKED_JOINT_BYTES, POSE_GAP_MS, advanceTrackPose, applyWorldYawJoints, clearTrackJointVelocities,
  createTrackState, decodeJointArrayWithSpec, decodePackedJointAngles, decodePackedJointsWithSpec,
  encodeJointArrayWithSpec, encodePackedJointAngles, encodePackedJointsWithSpec, formatTrackPose,
  jointsToWorldYaws, layoutFromManifest, packLocalClientFrame, packWorldFrame, sampleTrackPose,
  topoSortWorldStabilizedJoints, updateTrackJointState,
  type BuildWorldFrameInput, type DecodedJointPayload, type LocalRobotPoseInput, type NormalizedRemoteRobotPose,
  type NormalizedRobotMotionTarget, type RobotJointLayoutSpec, type RobotTrackState, type WorldFrameIngestResult,
  type WorldFrameMetaState, type WorldFrameRobotInput, type WorldStabilizedJointSpec,
} from './remotePosePacking';

export {
  MAX_JOINT_ANGLES_PER_ROBOT, MAX_ORES_PER_WORLD_FRAME, MAX_REMOTE_EXTRAPOLATION_MS, MAX_ROBOTS_PER_WORLD_FRAME,
  PACKED_JOINT_BYTES, PACKED_ROBOT_POSE_BYTES, decodePackedJointAngles, decodePackedRobotPose,
  decodePackedRobotPoseList, encodePackedJointAngles, encodePackedRobotPose, encodePackedRobotPoseList,
};
export type {
  BuildWorldFrameInput, DecodedJointPayload, LocalRobotPoseInput, NormalizedRemoteRobotPose,
  NormalizedRobotMotionTarget, RobotJointLayoutSpec, WorldFrameIngestResult, WorldFrameMetaState,
  WorldFrameRobotInput, WorldStabilizedJointSpec,
};

const JOINT_INTERVAL_BOUNDS = {
  defaultMs: DEFAULT_JOINT_INTERVAL_MS,
  minMs: MIN_JOINT_INTERVAL_MS,
  maxMs: MAX_JOINT_INTERVAL_MS,
};

export interface RemoteRobotSyncAdapterOptions {
  maxExtrapolationMs?: number;
  staleThresholdMs?: number;
  nowFn?: () => number;
  resolveProfileId?: (robotId: number) => string | undefined;
  manifestRegistry?: Pick<RobotManifestRegistry, 'listProfileIds' | 'getSync'>;
}

/**
 * Cross-end Robot Pose & Full Articulated Joint Synchronization Adapter.
 * Derives joint layouts dynamically from `RobotManifestRegistry` (zero hardcoded vehicle layouts)
 * and clamps velocity extrapolation strictly to `<= 150 ms`.
 */
export class RemoteRobotSyncAdapter {
  private readonly profiles = new Map<string, RobotJointLayoutSpec>();
  private readonly tracks = new Map<number, RobotTrackState>();
  private readonly lastWorldServerTimeUsByPeer = new Map<string | undefined, number>();
  private readonly defaultProfileId: string;
  private readonly resolveProfileId?: RemoteRobotSyncAdapterOptions['resolveProfileId'];
  private readonly maxExtrapolationMs: number;
  private readonly staleThresholdMs: number;
  private readonly nowFn: () => number;
  private latestWorldMeta: WorldFrameMetaState | null = null;
  private constrainPrediction?: RemoteMotionConstraint;

  constructor(options: RemoteRobotSyncAdapterOptions = {}) {
    this.maxExtrapolationMs = clamp(options.maxExtrapolationMs ?? MAX_REMOTE_EXTRAPOLATION_MS, 0, MAX_REMOTE_EXTRAPOLATION_MS);
    this.staleThresholdMs = Math.max(DEFAULT_STALE_THRESHOLD_MS / 4, options.staleThresholdMs ?? DEFAULT_STALE_THRESHOLD_MS);
    this.resolveProfileId = options.resolveProfileId;
    this.nowFn = options.nowFn ?? (() => Date.now());

    const registry = options.manifestRegistry ?? new RobotManifestRegistry();
    const profileIds = registry.listProfileIds();
    this.defaultProfileId = profileIds[0] ?? '';
    for (const profileId of profileIds) this.registerManifest(registry.getSync(profileId));
  }

  registerProfile(spec: RobotJointLayoutSpec): void {
    this.profiles.set(spec.profileId, {
      profileId: spec.profileId,
      syncJoints: [...spec.syncJoints],
      worldStabilizedJoints: topoSortWorldStabilizedJoints(spec.worldStabilizedJoints),
      ...(spec.foldFollower ? { foldFollower: { ...spec.foldFollower } } : {}),
      ...(spec.slideJoints ? { slideJoints: [...spec.slideJoints] } : {}),
    });
  }

  registerManifest(manifest: {
    profileId: string;
    syncJoints: readonly string[];
    worldStabilizedJoints?: readonly { joint: string; parentJoint?: string; sign?: 1 | -1 }[];
    joints?: { gimbalYaw?: { joint?: string; axisMj?: readonly [number, number, number] } };
    kinematics?: { fold?: { pitchJoint: string; followerJoint: string } };
  }): void {
    this.registerProfile(layoutFromManifest(manifest));
  }

  getProfileSpec(profileId: string): RobotJointLayoutSpec | undefined {
    return this.profiles.get(profileId);
  }

  getLatestWorldMeta(): WorldFrameMetaState | null {
    if (!this.latestWorldMeta) return null;
    return {
      ...this.latestWorldMeta,
      ores: this.latestWorldMeta.ores.map((o) => ({
        ...o,
        position: o.position ? { ...o.position } : undefined,
        orientation: o.orientation ? { ...o.orientation } : undefined,
      })),
    };
  }

  setMotionConstraint(constrain?: RemoteMotionConstraint): void {
    this.constrainPrediction = constrain;
  }

  clear(): void {
    this.tracks.clear();
    this.resetWorldClock();
    this.latestWorldMeta = null;
  }

  /** Accept a fresh host clock without discarding the currently displayed poses. */
  resetWorldClock(): void {
    this.lastWorldServerTimeUsByPeer.clear();
  }

  removeRobot(robotId: number): void {
    this.tracks.delete(robotId);
  }

  /** Removes all tracked robots whose `robotId` is NOT in `allowedRobotIds`. Returns removed IDs. */
  pruneRobotsNotIn(allowedRobotIds: ReadonlySet<number>): number[] {
    const removed: number[] = [];
    for (const robotId of Array.from(this.tracks.keys())) {
      if (!allowedRobotIds.has(robotId)) {
        this.tracks.delete(robotId);
        removed.push(robotId);
      }
    }
    return removed;
  }

  /** Returns all robot IDs currently tracked by this adapter. */
  getTrackedRobotIds(): number[] {
    return Array.from(this.tracks.keys());
  }

  /**
   * Snaps an existing remote robot track directly to an authoritative spawn/reset pose
   * with zero linear/angular/joint velocity while preserving `lastClientTick` so stale
   * out-of-order pre-reset `ClientFrame` packets continue to be dropped.
   */
  resetTrackToPose(
    robotId: number,
    pose: {
      profileId?: string;
      position: { x: number; y: number; z: number };
      orientation: { x: number; y: number; z: number; w: number };
      gimbalWorldYawRad: number;
      gimbalPitchRad?: number;
      joints?: Readonly<Record<string, number>>;
    },
    nowMs = this.nowFn(),
  ): void {
    const existing = this.tracks.get(robotId);
    if (!existing) return;
    const nextPacked: PackedRobotPose = {
      robotId,
      flags: existing.currPose.flags,
      position: { ...pose.position },
      orientation: { ...pose.orientation },
      linearVelocity: { x: 0, y: 0, z: 0 },
      angularVelocityZ: 0,
    };
    existing.prevPose = nextPacked;
    existing.currPose = nextPacked;
    existing.hasPrevPose = false;
    existing.recoveryUntilMs = undefined;
    existing.lastBroadcastMs = undefined;
    existing.poseReceivedMs = nowMs;
    existing.serverTimeUs = Math.round(nowMs * 1000);
    existing.prevGimbalYawRad = pose.gimbalWorldYawRad;
    existing.currGimbalYawRad = pose.gimbalWorldYawRad;
    const pitch = pose.gimbalPitchRad ?? 0;
    existing.prevGimbalPitchRad = pitch;
    existing.currGimbalPitchRad = pitch;
    if (pose.profileId) existing.profileId = pose.profileId;
    existing.hasPrevJoints = false;
    clearTrackJointVelocities(existing);
    if (pose.joints) {
      existing.prevJoints = { ...pose.joints };
      existing.currJoints = { ...pose.joints };
      const worldYaws = jointsToWorldYaws(this.profiles.get(existing.profileId), pose.orientation, pose.joints);
      existing.prevWorldYaws = { ...worldYaws };
      existing.currWorldYaws = { ...worldYaws };
    } else {
      existing.prevWorldYaws = { ...existing.currWorldYaws };
    }
    existing.jointReceivedMs = nowMs;
    existing.jointIntervalMs = DEFAULT_JOINT_INTERVAL_MS;
  }

  decodeJointArray(
    profileId: string,
    angles: readonly number[] | undefined,
    fallbackYawRad = 0,
    fallbackPitchRad = 0,
  ): DecodedJointPayload {
    return decodeJointArrayWithSpec(profileId, this.profiles.get(profileId), angles, fallbackYawRad, fallbackPitchRad);
  }

  encodeJointArray(
    profileId: string,
    gimbalWorldYawRad: number,
    gimbalPitchRad: number,
    joints: Readonly<Record<string, number>> = {},
  ): number[] {
    return encodeJointArrayWithSpec(this.profiles.get(profileId), gimbalWorldYawRad, gimbalPitchRad, joints);
  }

  encodePackedJoints(
    profileId: string,
    gimbalWorldYawRad: number,
    gimbalPitchRad: number,
    joints: Readonly<Record<string, number>> = {},
  ): Uint8Array {
    return encodePackedJointsWithSpec(this.profiles.get(profileId), gimbalWorldYawRad, gimbalPitchRad, joints);
  }

  decodePackedJoints(
    profileId: string,
    packedBytes: Uint8Array | undefined,
    fallbackYawRad = 0,
    fallbackPitchRad = 0,
  ): DecodedJointPayload {
    return decodePackedJointsWithSpec(profileId, this.profiles.get(profileId), packedBytes, fallbackYawRad, fallbackPitchRad);
  }

  encodeLocalClientFrame(input: LocalRobotPoseInput): ClientFrameMsg {
    return packLocalClientFrame(input, (id, y, p, j) => this.encodePackedJoints(id, y, p, j));
  }

  buildWorldFrame(input: BuildWorldFrameInput): WorldFrameMsg {
    return packWorldFrame(input, this.nowFn(), (id, y, p, j) => this.encodePackedJoints(id, y, p, j));
  }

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
      // Don't re-stamp a silent pilot's old position as a fresh observation. Each
      // observer can coast for its own bounded interval and then hold still.
      if (track.lastBroadcastMs === track.poseReceivedMs && nowMs - track.poseReceivedMs > POSE_GAP_MS) continue;
      track.lastBroadcastMs = track.poseReceivedMs;
      const joints = { ...track.currJoints };
      applyWorldYawJoints(this.profiles.get(track.profileId), track.currPose.orientation, joints, track.currWorldYaws);
      robots.push({
        ...track.currPose,
        profileId: track.profileId,
        gimbalWorldYawRad: track.currGimbalYawRad,
        gimbalPitchRad: track.currGimbalPitchRad,
        joints,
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

  ingestWorldFrameChecked(
    world: WorldFrameMsg,
    localReceiveMs = this.nowFn(),
    peerId?: string,
  ): WorldFrameIngestResult {
    const frame = decodeWorldFrame(world, localReceiveMs, this.lastWorldServerTimeUsByPeer.get(peerId));
    if ('reason' in frame) return { accepted: false, robots: [], reason: frame.reason };
    const { serverTimeUs, jointByRobotId, poisoned, decodedPoses } = frame;

    const updatedIds = new Set<number>();
    for (const pose of decodedPoses) {
      if (pose.robotId < 1 || pose.robotId > 255 || poisoned.has(pose.robotId)) continue;
      this.upsertTrack(pose, jointByRobotId.get(pose.robotId)?.packedAngles, serverTimeUs, localReceiveMs, peerId);
      updatedIds.add(pose.robotId);
    }
    for (const [robotId, jf] of jointByRobotId.entries()) {
      if (updatedIds.has(robotId) || poisoned.has(robotId) || !jf.packedAngles?.byteLength) continue;
      const existing = this.tracks.get(robotId);
      if (existing) {
        const nextProfileId = this.resolveProfileId?.(robotId) || existing.profileId;
        if (nextProfileId !== existing.profileId) {
          existing.profileId = nextProfileId;
          existing.prevJoints = {};
          existing.currJoints = {};
          existing.prevWorldYaws = {};
          existing.currWorldYaws = {};
          clearTrackJointVelocities(existing);
          existing.hasPrevJoints = false;
        }
        this.applyJointUpdate(existing, nextProfileId, jf.packedAngles, localReceiveMs);
        updatedIds.add(robotId);
      }
    }
    if ((decodedPoses.length > 0 || (world.joints?.length ?? 0) > 0) && updatedIds.size === 0 && poisoned.size > 0) {
      return { accepted: false, robots: [], reason: 'ALL_ROBOT_JOINTS_POISONED' };
    }

    if (serverTimeUs > 0) this.lastWorldServerTimeUsByPeer.set(peerId, serverTimeUs);
    this.latestWorldMeta = {
      serverTimeUs,
      mapId: world.mapId ?? 0,
      manualOverrideMask: world.manualOverrideMask ?? 0,
      baseOpenMask: world.baseOpenMask ?? 0,
      ores: world.ores ? world.ores.map((o) => ({ ...o })) : [],
      receivedAtMs: localReceiveMs,
      peerId,
    };

    const robots: NormalizedRemoteRobotPose[] = [];
    for (const id of updatedIds) {
      const snap = this.getLatestRobotPose(id, localReceiveMs);
      if (snap) robots.push(snap);
    }
    return { accepted: true, robots };
  }

  ingestWorldFrame(
    world: WorldFrameMsg,
    localReceiveMs = this.nowFn(),
    peerId?: string,
  ): NormalizedRemoteRobotPose[] {
    return this.ingestWorldFrameChecked(world, localReceiveMs, peerId).robots;
  }

  ingestClientFrame(
    client: ClientFrameMsg,
    localReceiveMs = this.nowFn(),
    peerId?: string,
  ): NormalizedRemoteRobotPose | null {
    const pose = decodeClientPose(client, localReceiveMs);
    if (!pose) return null;

    const existing = this.tracks.get(pose.robotId);
    const sameStream =
      existing !== undefined &&
      (peerId === undefined || existing.peerId === undefined || existing.peerId === peerId);
    if (sameStream && typeof client.clientTick === 'number' && client.clientTick > 0 && existing.lastClientTick > 0 && client.clientTick <= existing.lastClientTick) {
      return null;
    }

    this.upsertTrack(pose, client.packedJoints, Math.round(localReceiveMs * 1000), localReceiveMs, peerId, client);
    return this.getLatestRobotPose(pose.robotId, localReceiveMs);
  }

  getLatestRobotPose(robotId: number, nowMs = this.nowFn()): NormalizedRemoteRobotPose | null {
    const t = this.tracks.get(robotId);
    if (!t) return null;
    const joints = { ...t.currJoints };
    applyWorldYawJoints(this.profiles.get(t.profileId), t.currPose.orientation, joints, t.currWorldYaws);
    return formatTrackPose(
      t,
      { ...t.currPose.position },
      { ...t.currPose.orientation },
      t.currGimbalYawRad,
      t.currGimbalPitchRad,
      joints,
      Math.max(0, nowMs - t.poseReceivedMs),
      0,
      this.staleThresholdMs,
    );
  }

  sampleRobot(robotId: number, nowMs = this.nowFn()): NormalizedRemoteRobotPose | null {
    const t = this.tracks.get(robotId);
    return t ? sampleTrackPose(t, this.profiles.get(t.profileId), nowMs, this.maxExtrapolationMs,
      this.staleThresholdMs, this.constrainPrediction) : null;
  }

  sampleAllRobots(nowMs = this.nowFn(), excludeRobotId?: number): NormalizedRemoteRobotPose[] {
    const out: NormalizedRemoteRobotPose[] = [];
    for (const robotId of this.tracks.keys()) {
      if (excludeRobotId !== undefined && robotId === excludeRobotId) continue;
      const sampled = this.sampleRobot(robotId, nowMs);
      if (sampled) out.push(sampled);
    }
    return out.sort((a, b) => a.robotId - b.robotId);
  }

  toRemoteRobotMotionTargets(nowMs = this.nowFn(), excludeRobotId?: number): NormalizedRobotMotionTarget[] {
    return this.sampleAllRobots(nowMs, excludeRobotId).map((r) => ({
      robotId: r.robotId,
      profileId: r.profileId,
      position: r.position,
      orientation: r.orientation,
      linearVelocity: r.linearVelocity,
      angularVelocity: r.angularVelocity,
      gimbalWorldYawRad: r.gimbalWorldYawRad,
      gimbalPitchRad: r.gimbalPitchRad,
      joints: r.joints,
    }));
  }

  /** A fresh session may own the same seat and start its Ch0 sequence at one again. */
  resetPilotClock(robotId: number): void {
    const track = this.tracks.get(robotId);
    if (track) track.lastClientTick = 0;
  }

  private upsertTrack(
    pose: PackedRobotPose,
    packedJoints: Uint8Array | undefined,
    serverTimeUs: number,
    localReceiveMs: number,
    peerId?: string,
    rawClientFrame?: ClientFrameMsg,
  ): void {
    const existing = this.tracks.get(pose.robotId);
    const resolvedProfileId = this.resolveProfileId?.(pose.robotId) || existing?.profileId || this.defaultProfileId;

    // A former observer starts receiving the same pilot directly after becoming host.
    const newPilot = rawClientFrame && existing?.lastClientTick && existing.peerId && peerId && existing.peerId !== peerId;
    if (!existing || newPilot || existing.profileId !== resolvedProfileId) {
      const decoded = this.decodePackedJoints(resolvedProfileId, packedJoints);
      const tick = typeof rawClientFrame?.clientTick === 'number' && rawClientFrame.clientTick > 0 ? rawClientFrame.clientTick : 0;
      const worldYaws = jointsToWorldYaws(this.profiles.get(resolvedProfileId), pose.orientation, decoded.joints);
      this.tracks.set(
        pose.robotId,
        createTrackState(pose, resolvedProfileId, peerId, serverTimeUs, localReceiveMs, tick,
          decoded.gimbalWorldYawRad, decoded.gimbalPitchRad, decoded.joints, worldYaws),
      );
      return;
    }

    const streamChanged = peerId !== undefined && existing.peerId !== undefined && existing.peerId !== peerId;
    // Start at the point already visible to the renderer, including bounded prediction
    // after a loss. Restarting from the previous packet would rewind a moving robot.
    const displayed = this.sampleRobot(pose.robotId, localReceiveMs)!;
    advanceTrackPose(existing, pose, displayed, localReceiveMs);
    existing.serverTimeUs = serverTimeUs || existing.serverTimeUs;
    if (peerId !== undefined) existing.peerId = peerId;
    if (rawClientFrame) {
      if (typeof rawClientFrame.clientTick === 'number' && rawClientFrame.clientTick > 0) existing.lastClientTick = rawClientFrame.clientTick;
      else if (streamChanged) existing.lastClientTick = 0;
    } else if (streamChanged) {
      existing.lastClientTick = 0;
    }

    const teleported = !existing.hasPrevPose;
    if (packedJoints?.byteLength) {
      this.applyJointUpdate(existing, resolvedProfileId, packedJoints, localReceiveMs, displayed, teleported);
    } else if (teleported) {
      existing.hasPrevJoints = false;
      clearTrackJointVelocities(existing);
    }
  }

  private applyJointUpdate(
    track: RobotTrackState,
    profileId: string,
    packedJoints: Uint8Array,
    localReceiveMs: number,
    displayed = this.sampleRobot(track.robotId, localReceiveMs)!,
    teleported = false,
  ): void {
    const spec = this.profiles.get(profileId);
    const decoded = this.decodePackedJoints(profileId, packedJoints, track.currGimbalYawRad, track.currGimbalPitchRad);
    updateTrackJointState(track, spec, decoded, displayed, localReceiveMs, teleported, {
      ...JOINT_INTERVAL_BOUNDS,
      maxExtrapMs: this.maxExtrapolationMs,
    });
  }
}
