import { isRobotBodyPath, isRobotProfileId } from '@/contracts/RobotAssetPaths';
import type { RobotLocalPoseJson, RobotManifest } from '../types';
import {
  isFiniteNumber, isNonEmptyString, isRecord, isVec3Array, parseJsonStrict, vec3LengthSq,
  type RobotZipValidationIssue,
} from './validation';

const LOCAL_FIELDS = [
  'ecu', 'local', 'firmware', 'firmwareControls', 'boards', 'canLinks', 'canMessages',
  'actuators', 'referee', 'superCap', 'motors', 'supercaps',
];
const SENSOR_FIELDS = new Set(['id', 'mountLink', 'localPose', 'fovDeg', 'nearPlaneM']);

export function readRobotManifest(bytes: Uint8Array, errors: RobotZipValidationIssue[]): RobotManifest | null {
  const raw = parseJsonStrict(bytes, 'robot.json', errors);
  return raw && validateManifestSchema(raw, errors) ? raw : null;
}

/** A fetched body has the same contract as a ZIP body and must belong to its directory. */
export function checkedManifest(raw: unknown, profileId: string): RobotManifest {
  const errors: RobotZipValidationIssue[] = [];
  if (!validateManifestSchema(raw, errors)) {
    throw new Error(`Invalid robot.json for '${profileId}'. ${errors.map(issue => issue.message).join(' ')}`);
  }
  if (raw.profileId !== profileId) throw new Error(`robot.json profileId does not match '${profileId}'.`);
  return raw;
}

function positive(value: unknown): boolean {
  return isFiniteNumber(value) && value > 0;
}

function uniqueNames(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every(isNonEmptyString) && new Set(value).size === value.length;
}

function validLocalPose(value: unknown): value is RobotLocalPoseJson {
  return isRecord(value) && Object.keys(value).every(key => key === 'xyz' || key === 'rpyDeg') &&
    isVec3Array(value.xyz) && (value.rpyDeg === undefined || isVec3Array(value.rpyDeg));
}

function validSensors(value: unknown, kind: 'industrialCameras' | 'lidars') {
  const maxFovDeg = kind === 'lidars' ? 360 : 179;
  if (value === undefined) return true;
  if (!Array.isArray(value)) return false;
  const ids = new Set<string>();
  for (const mount of value) {
    if (!isRecord(mount) || Object.keys(mount).some(key =>
        !SENSOR_FIELDS.has(key) && !(kind === 'lidars' && key === 'imuOffsetM' && isVec3Array(mount.imuOffsetM))) ||
        !isNonEmptyString(mount.id) || ids.has(mount.id) || !isNonEmptyString(mount.mountLink) ||
        !validLocalPose(mount.localPose) || (mount.fovDeg !== undefined && !isFiniteNumber(mount.fovDeg, 1, maxFovDeg)) ||
        (mount.nearPlaneM !== undefined && !positive(mount.nearPlaneM))) return false;
    ids.add(mount.id);
  }
  return true;
}

function validDirectDrive(drive: unknown) {
  if (!isRecord(drive)) return false;
  const limit = drive.powerLimit;
  return [drive.maxSpeedMps, drive.accelMps2, drive.reverseBrakeMps2, drive.stopDecelMps2,
    drive.spinTopAccelRadS2, drive.gravityMps2].every(positive) &&
    [drive.chassisFollowGain, drive.chassisFollowMaxRateRadS, drive.spinTopRateRadS,
      drive.jumpVelocityMps, drive.maxStepHeightM].every(x => isFiniteNumber(x, 0)) &&
    isFiniteNumber(drive.maxSlopeDeg, 0, 90) && (limit === undefined ||
      (isRecord(limit) && typeof limit.enabled === 'boolean' &&
        [limit.maxPowerW, limit.maxAccelScale, limit.maxSpeedScale].every(positive)));
}

function validJoint(joint: unknown, sync: Set<string>) {
  return isRecord(joint) && isNonEmptyString(joint.link) && isNonEmptyString(joint.joint) && sync.has(joint.joint) &&
    isVec3Array(joint.axisMj) && vec3LengthSq(joint.axisMj) > 0 &&
    (joint.offsetMj === undefined || isVec3Array(joint.offsetMj)) &&
    (joint.radiusM === undefined || positive(joint.radiusM));
}

function validKinematics(kin: unknown, sync: Set<string>) {
  if (!isRecord(kin) || !uniqueNames(kin.wheelJoints) || kin.wheelJoints.length < 2 ||
      !kin.wheelJoints.every(name => sync.has(name)) ||
      typeof kin.canStrafe !== 'boolean' || typeof kin.canJump !== 'boolean') return false;
  const fold = kin.fold;
  // The passive follower is an MJCF joint. Only the two driven axes need synchronization.
  return fold === undefined || (isRecord(fold) && isNonEmptyString(fold.followerJoint) &&
    [fold.smallYawJoint, fold.pitchJoint].every(name => isNonEmptyString(name) && sync.has(name)) &&
    [fold.foldedHeightM, fold.standingHeightM, fold.pitchRateRadS, fold.yawRateRadS].every(positive) &&
    [fold.yawSafeRad, fold.pitchFoldRad, fold.pitchStandingRad, fold.yawStandingRad].every(v => isFiniteNumber(v)));
}

function validTransmissions(value: unknown, sync: Set<string>) {
  return value === undefined || (isRecord(value) && Object.values(value).every(drive =>
    isRecord(drive) && isNonEmptyString(drive.type) && (drive.mirror === 1 || drive.mirror === -1) &&
    isNonEmptyString(drive.wheelJoint) && sync.has(drive.wheelJoint) &&
    uniqueNames(drive.joints) && drive.joints.length === 2 && drive.joints.every(name => sync.has(name))));
}

const WORLD_STABILIZED_FIELDS = new Set(['joint', 'parentJoint', 'sign']);

function validWorldStabilizedJoints(value: unknown, sync: Set<string>): boolean {
  if (value === undefined) return true;
  if (!Array.isArray(value)) return false;
  const parentOf = new Map<string, string | undefined>();
  for (const entry of value) {
    if (!isRecord(entry) || Object.keys(entry).some(key => !WORLD_STABILIZED_FIELDS.has(key)) ||
        !isNonEmptyString(entry.joint) || !sync.has(entry.joint) || parentOf.has(entry.joint) ||
        (entry.parentJoint !== undefined && (!isNonEmptyString(entry.parentJoint) || !sync.has(entry.parentJoint))) ||
        (entry.sign !== undefined && entry.sign !== 1 && entry.sign !== -1)) {
      return false;
    }
    parentOf.set(entry.joint, entry.parentJoint as string | undefined);
  }
  for (const joint of parentOf.keys()) {
    const visited = new Set([joint]);
    let cur = parentOf.get(joint);
    while (cur !== undefined) {
      if (visited.has(cur)) return false;
      visited.add(cur);
      cur = parentOf.get(cur);
    }
  }
  return true;
}

function validateManifestSchema(raw: unknown, errors: RobotZipValidationIssue[]): raw is RobotManifest {
  const req = (cond: boolean, message: string) => {
    if (!cond) errors.push({ stage: 'robot.json', severity: 'error', message });
  };
  if (!isRecord(raw)) {
    req(false, 'Expected a robot.json object.');
    return false;
  }
  req(raw.schemaVersion === 4, 'expected schemaVersion 4');
  req(raw.coordinateConvention === 'mujoco_z_up', 'expected coordinateConvention mujoco_z_up');
  req(isRobotProfileId(raw.profileId), 'invalid profileId (must match ^[A-Za-z0-9_-]{1,64}$)');
  req(isNonEmptyString(raw.displayNameKey), 'missing displayNameKey');
  req(uniqueNames(raw.roles) && uniqueNames(raw.capabilitySlots), 'invalid roles or capabilitySlots');
  req(raw.sortOrder === undefined || isFiniteNumber(raw.sortOrder), 'invalid sortOrder');
  req(isRobotBodyPath(raw.visualPath), 'invalid visualPath');
  req(isRobotBodyPath(raw.materialsPath), 'invalid materialsPath');
  req(isRobotBodyPath(raw.physicsPath), 'invalid physicsPath');
  for (const field of LOCAL_FIELDS) req(!(field in raw), `'${field}' belongs in local/ecu.json.`);
  const launcher = raw.launcher;
  req(launcher === undefined || (isRecord(launcher) && Object.keys(launcher).length === 2 &&
    positive(launcher.shotsPerRev) && positive(launcher.wheelRadiusM)), 'invalid launcher geometry');

  const sync = new Set(uniqueNames(raw.syncJoints) ? raw.syncJoints : []);
  req(sync.size > 0 && sync.size <= 64, 'syncJoints must contain 1..64 unique non-empty names');
  const standing = raw.standingPose;
  req(isRecord(standing) && isFiniteNumber(standing.baseHeightM, 0) &&
    [standing.wheelRadiusM, standing.collisionRadiusM, standing.collisionHeightM, standing.bodyHeightM].every(positive) &&
    (standing.jointAnglesRad === undefined || (isRecord(standing.jointAnglesRad) &&
      Object.values(standing.jointAnglesRad).every(x => isFiniteNumber(x)))), 'invalid standingPose dimensions');

  const joints = isRecord(raw.joints) ? raw.joints : {};
  const { gimbalYaw: yaw, gimbalPitch: pitch, ...otherJoints } = joints;
  req(validJoint(yaw, sync) && isRecord(yaw) && isVec3Array(yaw.offsetMj), 'invalid joints.gimbalYaw');
  req(validJoint(pitch, sync) && isRecord(pitch) && isVec3Array(pitch.offsetMj) && isFiniteNumber(pitch.minDeg, -180, 180) &&
    isFiniteNumber(pitch.maxDeg, pitch.minDeg, 180), 'invalid joints.gimbalPitch');
  req(Object.values(otherJoints).every(j => validJoint(j, sync)), 'invalid synchronized joint descriptor');
  req(validDirectDrive(raw.directDrive), 'invalid directDrive limits');
  req(validKinematics(raw.kinematics, sync), 'invalid kinematics definition');
  req(validTransmissions(raw.transmissions, sync), 'invalid transmissions definition');
  req(validWorldStabilizedJoints(raw.worldStabilizedJoints, sync), 'invalid worldStabilizedJoints definition');

  const mounts = isRecord(raw.mounts) ? raw.mounts : {};
  const { armor, muzzle, fpv, tpv, rearLed } = mounts;
  if (!Array.isArray(armor) || !armor.length) {
    req(false, 'missing mounts.armor');
  } else {
    armor.forEach((item, index) => {
      req(isRecord(item) && item.id === index && item.parentLink === 'base_link' &&
        isVec3Array(item.localPosMj) && isVec3Array(item.outwardNormalMj) && vec3LengthSq(item.outwardNormalMj) > 1e-8,
        `mounts.armor[${index}] requires consecutive id on base_link with non-zero outwardNormalMj`);
    });
  }

  const speedMonitor = mounts.speedMonitor;
  req(speedMonitor === undefined || (isRecord(speedMonitor) && isNonEmptyString(speedMonitor.mountLink) &&
    validLocalPose(speedMonitor.localPose) && (speedMonitor.widthM === undefined || positive(speedMonitor.widthM))),
    'invalid mounts.speedMonitor');
  req(isRecord(muzzle) && isNonEmptyString(muzzle.mountLink) && validLocalPose(muzzle.localPose) &&
    vec3LengthSq(muzzle.localPose.xyz) > 1e-8,
    'mounts.muzzle requires mountLink and non-zero localPose.xyz');
  req(isRecord(fpv) && isNonEmptyString(fpv.mountLink) && validLocalPose(fpv.localPose) &&
    isFiniteNumber(fpv.fovDeg, 1, 179) && (fpv.nearPlaneM === undefined || positive(fpv.nearPlaneM)), 'invalid mounts.fpv');
  if (isRecord(pitch) && isRecord(muzzle) && isRecord(fpv)) {
    req(muzzle.mountLink === pitch.link && fpv.mountLink === pitch.link,
      'muzzle and fpv must mount to gimbalPitch.link');
  }
  req(isRecord(tpv) && isNonEmptyString(tpv.mountLink) && positive(tpv.distanceM) &&
    isFiniteNumber(tpv.heightOffsetM) && isFiniteNumber(tpv.lookAheadHeightM) &&
    isFiniteNumber(tpv.fovDeg, 1, 179), 'invalid mounts.tpv');
  req(validSensors(mounts.industrialCameras, 'industrialCameras'), 'invalid mounts.industrialCameras');
  req(validSensors(mounts.lidars, 'lidars'), 'invalid mounts.lidars');
  req(rearLed === undefined || (isRecord(rearLed) && isNonEmptyString(rearLed.mountLink) &&
    (rearLed.localPose !== undefined ? validLocalPose(rearLed.localPose) :
      isVec3Array(rearLed.localPosMm) && (rearLed.tilt === undefined || isFiniteNumber(rearLed.tilt))) &&
    (rearLed.inverted === undefined || typeof rearLed.inverted === 'boolean') &&
    (rearLed.clearanceM === undefined || isFiniteNumber(rearLed.clearanceM, 0))), 'invalid mounts.rearLed');
  return errors.length === 0;
}
