import { RobotManifestRegistry } from '@/sim/RobotManifestRegistry';
import { clamp } from '@/sim/math3d';
import type { RemoteMotionConstraint } from './sync/RemoteMotion';
import { captureRemoteTrack, restoreRemoteTrack } from './sync/RemotePoseHistory';
import {
  PACKED_ROBOT_POSE_BYTES,
  decodePackedRobotPose,
  decodePackedRobotPoseList,
  encodePackedRobotPose,
  encodePackedRobotPoseList,
  type ClientFrameMsg,
  type JointFrameMsg,
  type PackedRobotPose,
  type WorldFrameMsg,
} from './ProtoCodec';
import {
  DEFAULT_STALE_THRESHOLD_MS,
  MAX_JOINT_ANGLES_PER_ROBOT,
  MAX_JOINT_INTERVAL_MS,
  MAX_ORES_PER_WORLD_FRAME,
  MAX_POSE_INTERVAL_MS,
  MAX_REMOTE_EXTRAPOLATION_MS,
  MAX_ROBOTS_PER_WORLD_FRAME,
  MIN_JOINT_INTERVAL_MS,
  MIN_POSE_INTERVAL_MS,
  POSE_GAP_MS,
  areOresValid,
  createTrackState,
  decodeJointArrayWithSpec,
  encodeJointArrayWithSpec,
  formatTrackPose,
  isFiniteNum,
  layoutFromManifest,
  packLocalClientFrame,
  packWorldFrame,
  sampleTrackPose,
  validateJointAnglesArray,
  validateWorldFrameHeader,
  type BuildWorldFrameInput,
  type DecodedJointPayload,
  type LocalRobotPoseInput,
  type NormalizedRemoteRobotPose,
  type NormalizedRobotMotionTarget,
  type RemoteRobotSyncSnapshotEntry,
  type RemoteSyncSource,
  type RobotJointLayoutSpec,
  type RobotTrackState,
  type WorldFrameIngestResult,
  type WorldFrameMetaState,
  type WorldFrameRobotInput,
} from './remotePosePacking';

export {
  MAX_JOINT_ANGLES_PER_ROBOT,
  MAX_ORES_PER_WORLD_FRAME,
  MAX_REMOTE_EXTRAPOLATION_MS,
  MAX_ROBOTS_PER_WORLD_FRAME,
  PACKED_ROBOT_POSE_BYTES,
  decodePackedRobotPose,
  decodePackedRobotPoseList,
  encodePackedRobotPose,
  encodePackedRobotPoseList,
};
export type {
  BuildWorldFrameInput,
  DecodedJointPayload,
  LocalRobotPoseInput,
  NormalizedRemoteRobotPose,
  NormalizedRobotMotionTarget,
  RemoteRobotSyncSnapshotEntry,
  RemoteSyncSource,
  RobotJointLayoutSpec,
  WorldFrameIngestResult,
  WorldFrameMetaState,
  WorldFrameRobotInput,
};

export interface RemoteRobotSyncAdapterOptions {
  maxExtrapolationMs?: number;
  staleThresholdMs?: number;
  nowFn?: () => number;
  manifestRegistry?: Pick<RobotManifestRegistry, 'listProfileIds' | 'getSync'>;
}

/**
 * Cross-end `0.13.0` Robot Pose & Full Articulated Joint Synchronization Adapter.
 * Derives joint layouts dynamically from `RobotManifestRegistry` (zero hardcoded vehicle layouts)
 * and clamps velocity extrapolation strictly to `<= 150 ms`.
 */
export class RemoteRobotSyncAdapter {
  private readonly profiles = new Map<string, RobotJointLayoutSpec>();
  private readonly tracks = new Map<number, RobotTrackState>();
  private readonly lastWorldServerTimeUsBySource = new Map<string, number>();
  private readonly defaultProfileId: string;
  private readonly maxExtrapolationMs: number;
  private readonly staleThresholdMs: number;
  private readonly nowFn: () => number;
  private latestWorldMeta: WorldFrameMetaState | null = null;
  private constrainPrediction?: RemoteMotionConstraint;

  constructor(options: RemoteRobotSyncAdapterOptions = {}) {
    this.maxExtrapolationMs = clamp(options.maxExtrapolationMs ?? MAX_REMOTE_EXTRAPOLATION_MS, 0, MAX_REMOTE_EXTRAPOLATION_MS);
    this.staleThresholdMs = Math.max(250, options.staleThresholdMs ?? DEFAULT_STALE_THRESHOLD_MS);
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
      ...(spec.foldFollower ? { foldFollower: { ...spec.foldFollower } } : {}),
      ...(spec.slideJoints ? { slideJoints: [...spec.slideJoints] } : {}),
    });
  }

  registerManifest(manifest: {
    profileId: string;
    syncJoints: readonly string[];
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
    this.lastWorldServerTimeUsBySource.clear();
    this.latestWorldMeta = null;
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
   * with zero linear/angular velocity while preserving `lastClientTick` so stale out-of-order
   * pre-reset `ClientFrame` packets continue to be dropped.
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
    const zero = { x: 0, y: 0, z: 0 };
    const nextPacked: PackedRobotPose = {
      robotId,
      flags: existing.currPose.flags,
      position: { ...pose.position },
      orientation: { ...pose.orientation },
      linearVelocity: zero,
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
    if (pose.joints) {
      existing.prevJoints = { ...pose.joints };
      existing.currJoints = { ...pose.joints };
    }
    existing.jointReceivedMs = nowMs;
  }

  decodeJointArray(
    profileId: string,
    angles: readonly number[] | undefined,
    fallbackYawRad = 0,
    fallbackPitchRad = 0
  ): DecodedJointPayload {
    return decodeJointArrayWithSpec(profileId, this.profiles.get(profileId), angles, fallbackYawRad, fallbackPitchRad);
  }

  encodeJointArray(
    profileId: string,
    gimbalWorldYawRad: number,
    gimbalPitchRad: number,
    joints: Readonly<Record<string, number>> = {}
  ): number[] {
    return encodeJointArrayWithSpec(this.profiles.get(profileId), gimbalWorldYawRad, gimbalPitchRad, joints);
  }

  encodeLocalClientFrame(input: LocalRobotPoseInput): ClientFrameMsg {
    return packLocalClientFrame(input, (id, y, p, j) => this.encodeJointArray(id, y, p, j));
  }

  buildWorldFrame(input: BuildWorldFrameInput): WorldFrameMsg {
    return packWorldFrame(input, this.nowFn(), (id, y, p, j) => this.encodeJointArray(id, y, p, j));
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
      robots.push({
        ...track.currPose,
        profileId: track.profileId,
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

  ingestWorldFrameChecked(
    world: WorldFrameMsg,
    localReceiveMs = this.nowFn(),
    source: RemoteSyncSource = 'webrtc',
    peerId?: string
  ): WorldFrameIngestResult {
    const headerErr = validateWorldFrameHeader(world, localReceiveMs);
    if (headerErr) return { accepted: false, robots: [], reason: headerErr };

    const serverTimeUs = typeof world.serverTimeUs === 'number' ? world.serverTimeUs : 0;
    const sourceKey = `${source}:${peerId ?? ''}`;
    const prevServerTimeUs = this.lastWorldServerTimeUsBySource.get(sourceKey) ?? 0;
    if (serverTimeUs > 0 && prevServerTimeUs > 0 && serverTimeUs <= prevServerTimeUs) {
      return { accepted: false, robots: [], reason: 'STALE_OR_DUPLICATE_WORLD_FRAME' };
    }

    const jointByRobotId = new Map<number, JointFrameMsg>();
    const poisoned = new Set<number>();
    for (const jf of world.joints ?? []) {
      const rid = jf?.robotId;
      if (typeof rid !== 'number' || !Number.isInteger(rid) || rid < 1 || rid > 255) continue;
      if (validateJointAnglesArray(jf.angles) === 'invalid') {
        poisoned.add(rid);
        jointByRobotId.delete(rid);
      } else {
        jointByRobotId.set(rid, jf);
      }
    }

    let decodedPoses: PackedRobotPose[];
    try {
      decodedPoses = decodePackedRobotPoseList(world.packedRobots, { maxPoses: MAX_ROBOTS_PER_WORLD_FRAME });
    } catch {
      return { accepted: false, robots: [], reason: 'MALFORMED_PACKED_ROBOTS' };
    }

    const updatedIds = new Set<number>();
    for (const pose of decodedPoses) {
      if (pose.robotId < 1 || pose.robotId > 255 || poisoned.has(pose.robotId)) continue;
      this.upsertTrack(pose, jointByRobotId.get(pose.robotId), serverTimeUs, localReceiveMs, source, peerId);
      updatedIds.add(pose.robotId);
    }
    for (const [robotId, jf] of jointByRobotId.entries()) {
      if (updatedIds.has(robotId) || poisoned.has(robotId) || !jf.angles?.length) continue;
      const existing = this.tracks.get(robotId);
      if (existing) {
        const nextProfileId = jf.profileId || existing.profileId;
        if (nextProfileId !== existing.profileId) {
          existing.profileId = nextProfileId;
          existing.prevJoints = {};
          existing.currJoints = {};
          existing.hasPrevJoints = false;
        }
        this.applyJointUpdate(existing, nextProfileId, jf.angles, localReceiveMs);
        updatedIds.add(robotId);
      }
    }
    if ((decodedPoses.length > 0 || (world.joints?.length ?? 0) > 0) && updatedIds.size === 0 && poisoned.size > 0) {
      return { accepted: false, robots: [], reason: 'ALL_ROBOT_JOINTS_POISONED' };
    }

    if (serverTimeUs > 0) this.lastWorldServerTimeUsBySource.set(sourceKey, serverTimeUs);
    this.latestWorldMeta = {
      serverTimeUs,
      mapId: world.mapId ?? 0,
      manualOverrideMask: world.manualOverrideMask ?? 0,
      baseOpenMask: world.baseOpenMask ?? 0,
      ores: world.ores ? world.ores.map((o) => ({ ...o })) : [],
      receivedAtMs: localReceiveMs,
      source,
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
    source: RemoteSyncSource = 'webrtc',
    peerId?: string
  ): NormalizedRemoteRobotPose[] {
    return this.ingestWorldFrameChecked(world, localReceiveMs, source, peerId).robots;
  }

  ingestClientFrame(
    client: ClientFrameMsg,
    localReceiveMs = this.nowFn(),
    source: RemoteSyncSource = 'webrtc',
    peerId?: string
  ): NormalizedRemoteRobotPose | null {
    if (!client || typeof client !== 'object' || !isFiniteNum(localReceiveMs)) return null;
    if (!client.packedRobot || client.packedRobot.byteLength !== PACKED_ROBOT_POSE_BYTES) return null;
    if (client.clientTick !== undefined && (!Number.isSafeInteger(client.clientTick) || client.clientTick < 0)) return null;
    const jointStatus = validateJointAnglesArray(client.joints);
    if (jointStatus === 'invalid' || !areOresValid(client.ores)) return null;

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
    if (sameStream && typeof client.clientTick === 'number' && client.clientTick > 0 && existing.lastClientTick > 0 && client.clientTick <= existing.lastClientTick) {
      return null;
    }

    const jointFrame: JointFrameMsg | undefined =
      jointStatus === 'valid' && client.joints
        ? { robotId: pose.robotId, profileId: client.profileId ?? '', angles: client.joints }
        : undefined;
    this.upsertTrack(pose, jointFrame, Math.round(localReceiveMs * 1000), localReceiveMs, source, peerId, client);
    return this.getLatestRobotPose(pose.robotId, localReceiveMs);
  }

  getLatestRobotPose(robotId: number, nowMs = this.nowFn()): NormalizedRemoteRobotPose | null {
    const t = this.tracks.get(robotId);
    if (!t) return null;
    return formatTrackPose(
      t,
      { ...t.currPose.position },
      { ...t.currPose.orientation },
      t.currGimbalYawRad,
      t.currGimbalPitchRad,
      { ...t.currJoints },
      Math.max(0, nowMs - t.poseReceivedMs),
      0,
      this.staleThresholdMs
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

  exportSnapshotEntries(nowMs = this.nowFn()): RemoteRobotSyncSnapshotEntry[] {
    return Array.from(this.tracks.values(), (track) => captureRemoteTrack(track, nowMs))
      .sort((a, b) => a.robotId - b.robotId);
  }

  restoreSnapshotEntries(
    entries: readonly RemoteRobotSyncSnapshotEntry[],
    nowMs = this.nowFn(),
    source: RemoteSyncSource = 'webrtc',
    preserveLiveTracks = false,
    owners?: ReadonlyMap<number, string>,
  ): void {
    const safeNowMs = isFiniteNum(nowMs) ? nowMs : Date.now();
    if (!preserveLiveTracks) this.lastWorldServerTimeUsBySource.clear();
    const limit = Math.min(entries.length, MAX_ROBOTS_PER_WORLD_FRAME);
    for (let i = 0; i < limit; i++) {
      const existing = this.tracks.get(entries[i]?.robotId);
      if (preserveLiveTracks && existing && safeNowMs - existing.poseReceivedMs < this.staleThresholdMs) continue;
      const track = restoreRemoteTrack(entries[i], source, owners?.get(entries[i]?.robotId) ?? existing?.peerId, safeNowMs,
        this.defaultProfileId, (id) => this.profiles.get(id));
      if (track) this.tracks.set(track.robotId, track);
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
    const resolvedProfileId = jointFrame?.profileId || rawClientFrame?.profileId || existing?.profileId || this.defaultProfileId;

    const newPilot = rawClientFrame && existing?.peerId && peerId && existing.peerId !== peerId;
    if (!existing || newPilot || existing.profileId !== resolvedProfileId) {
      const decoded = this.decodeJointArray(resolvedProfileId, jointFrame?.angles);
      const tick = typeof rawClientFrame?.clientTick === 'number' && rawClientFrame.clientTick > 0 ? rawClientFrame.clientTick : 0;
      this.tracks.set(
        pose.robotId,
        createTrackState(pose, resolvedProfileId, source, peerId, serverTimeUs, localReceiveMs, tick, decoded.gimbalWorldYawRad, decoded.gimbalPitchRad, decoded.joints)
      );
      return;
    }

    const streamChanged = existing.source !== source || (peerId !== undefined && existing.peerId !== undefined && existing.peerId !== peerId);
    const deltaMs = localReceiveMs - existing.poseReceivedMs;
    // Start at the point already visible to the renderer, including bounded prediction
    // after a loss. Restarting from the previous packet would rewind a moving robot.
    const displayed = this.sampleRobot(pose.robotId, localReceiveMs)!;
    existing.prevPose = { ...existing.currPose, position: displayed.position, orientation: displayed.orientation };
    existing.currPose = pose;
    existing.hasPrevPose = true;
    if (deltaMs > 1) {
      if (deltaMs > POSE_GAP_MS) existing.recoveryUntilMs = localReceiveMs + clamp(deltaMs, 80, MAX_POSE_INTERVAL_MS);
      const remaining = (existing.recoveryUntilMs ?? 0) - localReceiveMs;
      existing.poseIntervalMs = clamp(Math.max(deltaMs, remaining), MIN_POSE_INTERVAL_MS, MAX_POSE_INTERVAL_MS);
    }
    existing.poseReceivedMs = localReceiveMs;
    existing.serverTimeUs = serverTimeUs || existing.serverTimeUs;
    existing.source = source;
    if (peerId !== undefined) existing.peerId = peerId;
    if (rawClientFrame) {
      if (typeof rawClientFrame.clientTick === 'number' && rawClientFrame.clientTick > 0) existing.lastClientTick = rawClientFrame.clientTick;
      else if (streamChanged) existing.lastClientTick = 0;
    } else if (streamChanged) {
      existing.lastClientTick = 0;
    }

    if (jointFrame?.angles?.length) this.applyJointUpdate(existing, resolvedProfileId, jointFrame.angles, localReceiveMs, displayed);
  }

  private applyJointUpdate(track: RobotTrackState, profileId: string, angles: readonly number[], localReceiveMs: number,
    displayed = this.sampleRobot(track.robotId, localReceiveMs)!): void {
    const decoded = this.decodeJointArray(profileId, angles, track.currGimbalYawRad, track.currGimbalPitchRad);
    const hasExisting = Object.keys(track.currJoints).length > 0;
    const jDeltaMs = localReceiveMs - track.jointReceivedMs;
    track.prevGimbalYawRad = hasExisting ? displayed.gimbalWorldYawRad : decoded.gimbalWorldYawRad;
    track.currGimbalYawRad = decoded.gimbalWorldYawRad;
    track.prevGimbalPitchRad = hasExisting ? displayed.gimbalPitchRad : decoded.gimbalPitchRad;
    track.currGimbalPitchRad = decoded.gimbalPitchRad;
    track.prevJoints = hasExisting ? displayed.joints : { ...decoded.joints };
    track.currJoints = { ...decoded.joints };
    track.hasPrevJoints = hasExisting;
    if (hasExisting && jDeltaMs > 1) track.jointIntervalMs = clamp(jDeltaMs, MIN_JOINT_INTERVAL_MS, MAX_JOINT_INTERVAL_MS);
    track.jointReceivedMs = localReceiveMs;
  }
}
