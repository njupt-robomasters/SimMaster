import type { MjData } from 'mujoco-js';
import type { Vec3Tuple } from '@/contracts';
import { clamp, DEG_TO_RAD, mujocoQuatToTuple, wrapAngleRad } from '../math3d';
import type { DirectControllerContext } from './mujocoDirectController';
import { MJ_OBJ_JOINT, type WorkerObstaclePush, type WorkerStateResponse } from './mujocoWorkerTypes';
import { packDynamicPropTransforms } from './mujocoArenaSnapshot';

export function applyPoseAndSeedJoints(
  ctx: DirectControllerContext,
  pos: Vec3Tuple,
  yawRad: number,
  pitchRad: number,
  gimbalWorldYawRad?: number,
): void {
  const { mj, model, data, manifest, bindings: b, guard, state } = ctx;
  const { qpos, qvel, ctrl, xfrc_applied: xfrc } = data;

  for (const idx of b.robotQposIndices) qpos[idx] = 0;
  for (const idx of b.robotDofIndices) qvel[idx] = 0;
  for (const actId of b.allRobotActIds) ctrl[actId] = 0;
  if (b.baseBodyId >= 0) {
    const off = b.baseBodyId * 6;
    for (let k = 0; k < 6; k++) xfrc[off + k] = 0;
  }

  const cleanYaw = wrapAngleRad(yawRad);
  const half = cleanYaw * 0.5;
  qpos[b.rootQposAdr + 0] = pos.x;
  qpos[b.rootQposAdr + 1] = pos.y;
  qpos[b.rootQposAdr + 2] = pos.z;
  qpos[b.rootQposAdr + 3] = Math.cos(half);
  qpos[b.rootQposAdr + 4] = 0;
  qpos[b.rootQposAdr + 5] = 0;
  qpos[b.rootQposAdr + 6] = Math.sin(half);

  for (const [jName, angle] of Object.entries(manifest.standingPose.jointAnglesRad ?? {})) {
    const jId = mj.mj_name2id(model, MJ_OBJ_JOINT, jName);
    if (jId >= 0 && Number.isFinite(angle)) {
      qpos[model.jnt_qposadr[jId]] = angle;
    }
  }

  state.legLength = manifest.kinematics.lowLengthM ?? 0.14;
  state.legDriveRateMps = 0;
  state.wantFold = false;
  state.unfoldBlocked = false;
  state.foldActive = false;
  state.isSpinning = false;
  state.spinDirection = 0;
  state.followYawRateRadS = 0;
  state.airborneSec = 0;
  state.spinBrakeSec = 0;
  state.coyoteTimer = 0;
  state.jumpBufferTimer = 0;
  state.prevJumpHeld = false;

  guard.isGrounded = false;
  guard.supportLoadN = 0;
  guard.wheelLoadN = 0;
  guard.traction = 0;
  guard.jumpLockoutTimer = 0;
  guard.wallGraceSeconds = 0;

  const minPitch = (manifest.joints.gimbalPitch.minDeg ?? -30) * DEG_TO_RAD;
  const maxPitch = (manifest.joints.gimbalPitch.maxDeg ?? 30) * DEG_TO_RAD;
  const clampedPitch = clamp(pitchRad, minPitch, maxPitch);

  if (b.foldBinding) {
    const g = b.foldBinding.geometry;
    state.foldState = {
      yawRad: g.yawStandingRad,
      pitchRad: g.pitchStandingRad,
      folded: false,
    };
    qpos[b.foldBinding.smallYawQpos] = g.yawStandingRad;
    qpos[b.foldBinding.foldPitchQpos] = g.pitchStandingRad;
    if (b.foldBinding.followerQpos >= 0) qpos[b.foldBinding.followerQpos] = -g.pitchStandingRad;
    if (b.gimbalPitchQposAdr >= 0) {
      qpos[b.gimbalPitchQposAdr] = -clampedPitch - g.pitchStandingRad;
    }
  } else {
    state.foldState = { yawRad: 0, pitchRad: 0, folded: false };
    if (b.gimbalPitchQposAdr >= 0) qpos[b.gimbalPitchQposAdr] = -clampedPitch;
  }

  if (b.gimbalYawQposAdr >= 0 && gimbalWorldYawRad !== undefined) {
    qpos[b.gimbalYawQposAdr] = wrapAngleRad(gimbalWorldYawRad - cleanYaw);
  }

  mj.mj_forward(model, data);
}

/** The outgoing transform buffer is transferable. Only the independent comparison copy survives a post. */
export class MujocoStatePublisher {
  private dynamicPropGeomIds: readonly number[] = [];
  private lastDynamicPropTransforms: Float32Array | null = null;

  initialize(data: MjData, geomIds: readonly number[]): void {
    this.dynamicPropGeomIds = geomIds;
    this.lastDynamicPropTransforms = geomIds.length ? packDynamicPropTransforms(data, geomIds) : null;
  }

  clear(): void {
    this.dynamicPropGeomIds = [];
    this.lastDynamicPropTransforms = null;
  }

  invalidateTransforms(): void {
    this.lastDynamicPropTransforms = null;
  }

  private changedPropTransforms(data: MjData): Float32Array | undefined {
    if (!this.dynamicPropGeomIds.length) return;
    const current = packDynamicPropTransforms(data, this.dynamicPropGeomIds);
    const previous = this.lastDynamicPropTransforms;
    if (previous && previous.length === current.length &&
        current.every((value, i) => Math.abs(value - previous[i]) <= 1e-5)) return;
    // The worker transfers the outgoing buffer and must keep an independent copy.
    this.lastDynamicPropTransforms = current.slice();
    return current;
  }

  buildStateResponse(
    ctx: DirectControllerContext,
    stepDurationMs: number,
    overpowerTripped = false,
    pushedObstacles?: WorkerObstaclePush[],
  ): WorkerStateResponse {
    const { data, bindings: b, energy, guard, state } = ctx;
    const { qpos, qvel } = data;
    energy.sanitize();
    const energySnap = energy.snapshot;

    const joints: Record<string, number> = {};
    for (const jm of b.jointMappings) {
      joints[jm.name] = qpos[jm.qposAdr] ?? 0;
    }
    if (b.foldBinding && b.foldBinding.followerQpos >= 0) {
      joints[b.foldBinding.geometry.followerJoint] = qpos[b.foldBinding.followerQpos] ?? 0;
    }

    let pitchPivotWorld: Vec3Tuple | undefined;
    if (b.pitchBodyId >= 0 && data.xpos) {
      const pOff = b.pitchBodyId * 3;
      pitchPivotWorld = {
        x: data.xpos[pOff + 0] ?? 0,
        y: data.xpos[pOff + 1] ?? 0,
        z: data.xpos[pOff + 2] ?? 0,
      };
    }

    return {
      type: 'state',
      position: {
        x: qpos[b.rootQposAdr + 0] ?? 0,
        y: qpos[b.rootQposAdr + 1] ?? 0,
        z: qpos[b.rootQposAdr + 2] ?? 0,
      },
      orientation: mujocoQuatToTuple(qpos, b.rootQposAdr + 3),
      linearVelocity: {
        x: qvel[b.rootDofAdr + 0] ?? 0,
        y: qvel[b.rootDofAdr + 1] ?? 0,
        z: qvel[b.rootDofAdr + 2] ?? 0,
      },
      angularVelocity: {
        x: qvel[b.rootDofAdr + 3] ?? 0,
        y: qvel[b.rootDofAdr + 4] ?? 0,
        z: qvel[b.rootDofAdr + 5] ?? 0,
      },
      joints,
      isGrounded: guard.isGrounded,
      isFolded: state.foldState.folded,
      unfoldBlocked: state.unfoldBlocked,
      legHeightM: state.legLength,
      pitchPivotWorld,
      dynamicPropTransforms: this.changedPropTransforms(data),
      ...(pushedObstacles && pushedObstacles.length > 0 ? { pushedObstacles } : {}),
      chassisPowerWatts: energySnap.powerW,
      bufferEnergyJ: energySnap.bufferJ,
      superCapEnergyJ: energySnap.capacitorJ,
      superCapCapacityJ: energySnap.capacityJ,
      superCapEnergyRatio: energySnap.capacitorRatio,
      chassisCutSeconds: energySnap.cutSeconds,
      superCapEnabled: energySnap.capacitorEnabled,
      powerLimitEnabled: energySnap.limitEnabled,
      powerLimitW: energySnap.limitW,
      overpowerTripped,
      stepDurationMs,
      simTimeSec: data.time,
      circuitBreakerTrips: guard.circuitBreakerTrips,
    };
  }
}
