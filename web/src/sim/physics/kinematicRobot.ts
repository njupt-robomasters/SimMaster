import type { ArenaId, LegStance, QuatTuple, Vec3Tuple } from '@/contracts';
import type { PhysicsRobotState, RobotManifest } from '../types';
import { clamp, DEG_TO_RAD, quatFromAxisAngle, vec3, wrapAngleRad } from '../math3d';
import { ChassisEnergy2027 } from '../referee/ChassisEnergy2027';
import { getDefaultSpawnPose, sampleArenaFloorZ, type RobotSpawnPose } from './kinematicArena';

export interface InternalRobotBody {
  robotId: number;
  team: 'red' | 'blue';
  manifest: RobotManifest;
  position: Vec3Tuple;
  yawRad: number;
  pitchRad: number;
  rollRad: number;
  orientation: QuatTuple;
  linearVelocity: Vec3Tuple;
  angularVelocity: Vec3Tuple;
  gimbalWorldYawRad: number;
  gimbalPitchRad: number;
  joints: Record<string, number>;
  wheelAngles: Record<string, number>;
  wheelOmega: number;
  isGrounded: boolean;
  coyoteTimer: number;
  jumpBufferTimer: number;
  prevJumpPressed: boolean;
  isFolded: boolean;
  wantFold: boolean;
  foldSmallYawRad: number;
  foldPitchRad: number;
  legHeightM: number;
  legStance: LegStance;
  energy: ChassisEnergy2027;
  chassisPowerLimitW: number;
  externalCutSeconds: number;
  drivePowered: boolean;
  gimbalPowered: boolean;
  collidable: boolean;
  collisionPushDampingActive: boolean;
}

export function hasFiveBarLegs(manifest: RobotManifest): boolean {
  return Boolean(
    manifest.transmissions &&
      Object.values(manifest.transmissions).some((t) => t.type === 'symmetric_five_bar'),
  );
}

function buildStandingJoints(manifest: RobotManifest): Record<string, number> {
  const joints: Record<string, number> = {};
  for (const j of manifest.syncJoints) {
    joints[j] = manifest.standingPose.jointAnglesRad?.[j] ?? 0;
  }
  if (manifest.kinematics.fold) {
    const f = manifest.kinematics.fold;
    joints[f.smallYawJoint] = f.yawStandingRad;
    joints[f.pitchJoint] = f.pitchStandingRad;
    joints[f.followerJoint] = -f.pitchStandingRad;
    joints[manifest.joints.gimbalPitch.joint] = -f.pitchStandingRad;
  }
  return joints;
}

export function createRobotBody(
  arenaId: ArenaId,
  robotId: number,
  manifest: RobotManifest,
  customSpawn: RobotSpawnPose | undefined,
  collidable: boolean,
): InternalRobotBody {
  const team: 'red' | 'blue' = robotId < 100 ? 'red' : 'blue';
  const spawn = customSpawn ?? getDefaultSpawnPose(arenaId, robotId);
  const floorZ = sampleArenaFloorZ(arenaId, spawn.position.x, spawn.position.y);
  const hasLegs = hasFiveBarLegs(manifest);
  const wheelR = manifest.standingPose.wheelRadiusM;
  const defaultLegHeight = hasLegs
    ? (manifest.kinematics.lowLengthM ?? Math.max(0.08, manifest.standingPose.baseHeightM - wheelR))
    : manifest.standingPose.baseHeightM;
  const restBaseHeight = hasLegs ? defaultLegHeight + wheelR : manifest.standingPose.baseHeightM;
  const minBaseZ = floorZ + restBaseHeight;
  const spawnZ =
    Number.isFinite(spawn.position.z) && spawn.position.z > 0
      ? Math.max(spawn.position.z, minBaseZ)
      : minBaseZ;
  const minPitch = (manifest.joints.gimbalPitch.minDeg ?? -30) * DEG_TO_RAD;
  const maxPitch = (manifest.joints.gimbalPitch.maxDeg ?? 30) * DEG_TO_RAD;
  const initGimbalWorldYaw =
    spawn.gimbalWorldYawRad !== undefined && Number.isFinite(spawn.gimbalWorldYawRad)
      ? spawn.gimbalWorldYawRad
      : spawn.yawRad;
  const initGimbalPitch =
    spawn.gimbalPitchRad !== undefined && Number.isFinite(spawn.gimbalPitchRad)
      ? clamp(spawn.gimbalPitchRad, minPitch, maxPitch)
      : 0;

  const initJoints = buildStandingJoints(manifest);
  const wheelAngles: Record<string, number> = {};
  for (const w of manifest.kinematics.wheelJoints) {
    wheelAngles[w] = 0;
  }

  const fold = manifest.kinematics.fold;
  const body: InternalRobotBody = {
    robotId,
    team,
    manifest,
    position: vec3(spawn.position.x, spawn.position.y, spawnZ),
    yawRad: spawn.yawRad,
    pitchRad: 0,
    rollRad: 0,
    orientation: quatFromAxisAngle(vec3(0, 0, 1), spawn.yawRad),
    linearVelocity: vec3(0, 0, 0),
    angularVelocity: vec3(0, 0, 0),
    gimbalWorldYawRad: initGimbalWorldYaw,
    gimbalPitchRad: initGimbalPitch,
    joints: initJoints,
    wheelAngles,
    wheelOmega: 0,
    isGrounded: spawnZ <= minBaseZ + 1e-6,
    coyoteTimer: 0,
    jumpBufferTimer: 0,
    prevJumpPressed: false,
    isFolded: false,
    wantFold: false,
    foldSmallYawRad: fold ? fold.yawStandingRad : 0,
    foldPitchRad: fold ? fold.pitchStandingRad : 0,
    legHeightM: defaultLegHeight,
    legStance: 'low',
    energy: new ChassisEnergy2027(),
    chassisPowerLimitW: manifest.directDrive.powerLimit?.maxPowerW ?? 80,
    externalCutSeconds: 0,
    drivePowered: true,
    gimbalPowered: true,
    collidable,
    collisionPushDampingActive: false,
  };

  updateGimbalJoints(body, 0, false);
  applySuspensionAndFoldJoints(body);
  return body;
}

export function replaceRobotManifest(body: InternalRobotBody, manifest: RobotManifest): void {
  body.manifest = manifest;
  body.joints = buildStandingJoints(manifest);
  const wheelAngles: Record<string, number> = {};
  for (const w of manifest.kinematics.wheelJoints) {
    wheelAngles[w] = 0;
  }
  body.wheelAngles = wheelAngles;
  body.wheelOmega = 0;
  body.isFolded = false;
  body.wantFold = false;
  const fold = manifest.kinematics.fold;
  body.foldSmallYawRad = fold ? fold.yawStandingRad : 0;
  body.foldPitchRad = fold ? fold.pitchStandingRad : 0;
  const hasLegs = hasFiveBarLegs(manifest);
  const wheelR = manifest.standingPose.wheelRadiusM;
  body.legHeightM = hasLegs
    ? (manifest.kinematics.lowLengthM ?? Math.max(0.08, manifest.standingPose.baseHeightM - wheelR))
    : manifest.standingPose.baseHeightM;
  body.legStance = 'low';
  applySuspensionAndFoldJoints(body);
}

export function resetChildJoints(b: InternalRobotBody): void {
  const standing = buildStandingJoints(b.manifest);
  for (const [k, v] of Object.entries(standing)) {
    b.joints[k] = v;
  }
  b.wheelOmega = 0;
  for (const w of b.manifest.kinematics.wheelJoints) {
    b.wheelAngles[w] = 0;
    b.joints[w] = 0;
  }
  b.wantFold = false;
  b.isFolded = false;
  const fold = b.manifest.kinematics.fold;
  if (fold) {
    b.foldSmallYawRad = fold.yawStandingRad;
    b.foldPitchRad = fold.pitchStandingRad;
  }
  const hasLegs = hasFiveBarLegs(b.manifest);
  b.legHeightM = hasLegs
    ? (b.manifest.kinematics.lowLengthM ?? 0.14)
    : b.manifest.standingPose.baseHeightM;
  applySuspensionAndFoldJoints(b);
}

export function toPublicState(b: InternalRobotBody): PhysicsRobotState {
  return {
    robotId: b.robotId,
    team: b.team,
    profileId: b.manifest.profileId,
    position: { ...b.position },
    orientation: { ...b.orientation },
    linearVelocity: { ...b.linearVelocity },
    angularVelocity: { ...b.angularVelocity },
    gimbalWorldYawRad: b.gimbalWorldYawRad,
    gimbalPitchRad: b.gimbalPitchRad,
    joints: { ...b.joints },
    isGrounded: b.isGrounded,
    isFolded: b.isFolded,
    legHeightM: b.legHeightM,
    chassisPowerWatts: b.energy.snapshot.powerW,
    superCapEnergyRatio: b.energy.snapshot.capacitorRatio,
    bufferEnergyJ: b.energy.snapshot.bufferJ,
    chassisCutSeconds: Math.max(b.externalCutSeconds, b.energy.snapshot.cutSeconds),
  };
}

export function updateGimbalJoints(b: InternalRobotBody, dt: number, wantFold: boolean): void {
  const relYaw = wrapAngleRad(b.gimbalWorldYawRad - b.yawRad);
  const fold = b.manifest.kinematics.fold;
  if (fold) {
    // Input-only updates already changed the aim target. Recomputing these
    // coupled joints here would overwrite collision-limited WASM angles in
    // the very next render/network frame, including a rejected unfold.
    if (dt <= 0) return;
    const moveTowardLocal = (val: number, target: number, rate: number) =>
      val + clamp(target - val, -rate * dt, rate * dt);
    if (wantFold) {
      b.foldSmallYawRad = moveTowardLocal(b.foldSmallYawRad, fold.yawSafeRad, fold.yawRateRadS);
      if (Math.abs(b.foldSmallYawRad - fold.yawSafeRad) < 0.005) {
        b.foldPitchRad = moveTowardLocal(b.foldPitchRad, fold.pitchFoldRad, fold.pitchRateRadS);
      }
    } else {
      b.foldPitchRad = moveTowardLocal(b.foldPitchRad, fold.pitchStandingRad, fold.pitchRateRadS);
      if (Math.abs(b.foldPitchRad - fold.pitchStandingRad) < 0.005) {
        b.foldSmallYawRad = moveTowardLocal(
          b.foldSmallYawRad,
          fold.yawStandingRad,
          fold.yawRateRadS,
        );
      }
    }
    b.isFolded =
      Math.abs(b.foldPitchRad - fold.pitchFoldRad) < 0.02 &&
      Math.abs(b.foldSmallYawRad - fold.yawSafeRad) < 0.02;

    b.joints[fold.smallYawJoint] = b.foldSmallYawRad;
    b.joints[fold.pitchJoint] = b.foldPitchRad;
    b.joints[fold.followerJoint] = -b.foldPitchRad;
    b.joints[b.manifest.joints.gimbalYaw.joint] = wrapAngleRad(
      relYaw + fold.yawStandingRad - b.foldSmallYawRad,
    );
    b.joints[b.manifest.joints.gimbalPitch.joint] = -b.gimbalPitchRad - b.foldPitchRad;
  } else {
    b.isFolded = false;
    b.joints[b.manifest.joints.gimbalYaw.joint] = relYaw;
    b.joints[b.manifest.joints.gimbalPitch.joint] = -b.gimbalPitchRad;
  }
}

/**
 * Computes 5-bar hip/knee joint deltas relative to `lowLengthM` (`WheelLeg.cs:376-380`),
 * ensuring `hip = 0, knee = 0` at default zero-angle standing pose (`0.14m` leg + `0.06m` wheel = `0.20m`)!
 */
export function applySuspensionAndFoldJoints(b: InternalRobotBody): void {
  const transmissions = b.manifest.transmissions;
  if (!transmissions) return;
  const thigh = b.manifest.kinematics.thighLengthM ?? 0.21;
  const calf = b.manifest.kinematics.calfLengthM ?? 0.248;
  const lowH = b.manifest.kinematics.lowLengthM ?? 0.14;
  const highH = b.manifest.kinematics.highLengthM ?? 0.33;

  const hipAngleFn = (d: number) =>
    Math.acos(clamp((thigh * thigh + d * d - calf * calf) / (2 * thigh * d), -1, 1));
  const kneeAngleFn = (d: number) =>
    Math.acos(clamp((thigh * thigh + calf * calf - d * d) / (2 * thigh * calf), -1, 1));

  const h = clamp(b.legHeightM, lowH, highH);
  const hip = hipAngleFn(h) - hipAngleFn(lowH);
  const knee = kneeAngleFn(h) - kneeAngleFn(lowH);

  for (const trans of Object.values(transmissions)) {
    if (trans.type !== 'symmetric_five_bar') continue;
    const [hipJoint, kneeJoint] = trans.joints;
    b.joints[hipJoint] = hip;
    b.joints[kneeJoint] = clamp(knee, -0.2, 1.2);
  }
}
