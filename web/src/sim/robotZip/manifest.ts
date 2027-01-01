import { readEcuManifest } from '../ecuManifest';
import type { RobotManifest } from '../types';
import {
  isFiniteNumber, isNonEmptyString, isSafeRelativePath, isVec3Array, parseJsonStrict,
  vec3LengthSq, type RobotZipValidationIssue,
} from './validation';

const PROFILE_ID_REGEX = /^[A-Za-z0-9_-]{1,64}$/;

export function readRobotManifest(
  bytes: Uint8Array,
  errors: RobotZipValidationIssue[],
): RobotManifest | null {
  const raw = parseJsonStrict(bytes, 'robot.json', errors);
  return raw && validateManifestSchema(raw, errors) ? raw : null;
}

function validateManifestSchema(
  raw: Record<string, unknown>,
  errors: RobotZipValidationIssue[],
): raw is Record<string, unknown> & RobotManifest {
  const stage = 'robot.json';
  const req = (cond: boolean, msg: string) => {
    if (!cond) errors.push({ stage, severity: 'error', message: msg });
  };

  req(raw.schemaVersion === 4, 'expected schemaVersion 4');
  req(raw.coordinateConvention === 'mujoco_z_up', 'expected coordinateConvention mujoco_z_up');
  req(
    isNonEmptyString(raw.profileId) && PROFILE_ID_REGEX.test(raw.profileId),
    'invalid profileId (must match ^[A-Za-z0-9_-]{1,64}$)',
  );
  req(isNonEmptyString(raw.displayNameKey), 'missing displayNameKey');
  req(isNonEmptyString(raw.visualPath) && isSafeRelativePath(raw.visualPath), 'invalid visualPath');
  req(isNonEmptyString(raw.materialsPath) && isSafeRelativePath(raw.materialsPath), 'invalid materialsPath');
  req(isNonEmptyString(raw.physicsPath) && isSafeRelativePath(raw.physicsPath), 'invalid physicsPath');

  const syncJoints = raw.syncJoints;
  req(
    Array.isArray(syncJoints) &&
      syncJoints.length > 0 &&
      syncJoints.length <= 64 &&
      syncJoints.every((x) => isNonEmptyString(x)) &&
      new Set(syncJoints).size === syncJoints.length,
    'syncJoints must contain 1..64 unique non-empty names',
  );

  const standing = raw.standingPose as Record<string, unknown> | undefined;
  req(
    Boolean(
      standing &&
        typeof standing === 'object' &&
        isFiniteNumber(standing.baseHeightM, 0) &&
        isFiniteNumber(standing.wheelRadiusM, 1e-6) &&
        isFiniteNumber(standing.collisionRadiusM, 1e-6) &&
        isFiniteNumber(standing.collisionHeightM, 1e-6) &&
        isFiniteNumber(standing.bodyHeightM, 1e-6),
    ),
    'invalid standingPose dimensions',
  );

  const joints = raw.joints as Record<string, Record<string, unknown>> | undefined;
  const gYaw = joints?.gimbalYaw;
  const gPitch = joints?.gimbalPitch;
  req(
    Boolean(gYaw && isNonEmptyString(gYaw.joint) && isNonEmptyString(gYaw.link)),
    'missing joints.gimbalYaw',
  );
  req(
    Boolean(
      gPitch &&
        isNonEmptyString(gPitch.joint) &&
        isNonEmptyString(gPitch.link) &&
        isFiniteNumber(gPitch.minDeg, -180, 180) &&
        isFiniteNumber(gPitch.maxDeg, gPitch.minDeg, 180),
    ),
    'invalid joints.gimbalPitch',
  );

  const directDrive = raw.directDrive as Record<string, unknown> | undefined;
  req(
    Boolean(
      directDrive &&
        isFiniteNumber(directDrive.maxSpeedMps, 1e-6) &&
        isFiniteNumber(directDrive.accelMps2, 1e-6) &&
        isFiniteNumber(directDrive.stopDecelMps2, 1e-6) &&
        isFiniteNumber(directDrive.spinTopAccelRadS2, 1e-6) &&
        isFiniteNumber(directDrive.jumpVelocityMps, 0),
    ),
    'invalid directDrive limits',
  );

  const kin = raw.kinematics as Record<string, unknown> | undefined;
  req(
    Boolean(
      kin &&
        Array.isArray(kin.wheelJoints) &&
        kin.wheelJoints.length >= 2 &&
        typeof kin.canStrafe === 'boolean' &&
        typeof kin.canJump === 'boolean',
    ),
    'invalid kinematics definition',
  );

  const mounts = raw.mounts as Record<string, unknown> | undefined;
  const armor = mounts?.armor;
  if (!Array.isArray(armor) || armor.length === 0) {
    req(false, 'missing mounts.armor');
  } else {
    armor.forEach((a, index) => {
      const item = a as Record<string, unknown>;
      req(
        item.id === index &&
          item.parentLink === 'base_link' &&
          isVec3Array(item.localPosMj) &&
          isVec3Array(item.outwardNormalMj) &&
          vec3LengthSq(item.outwardNormalMj) > 1e-8,
        `mounts.armor[${index}] requires consecutive id on base_link with non-zero outwardNormalMj`,
      );
    });
  }

  const muzzle = mounts?.muzzle as Record<string, unknown> | undefined;
  const muzzlePose = muzzle?.localPose as Record<string, unknown> | undefined;
  req(
    Boolean(
      muzzle &&
        isNonEmptyString(muzzle.mountLink) &&
        muzzlePose &&
        isVec3Array(muzzlePose.xyz) &&
        vec3LengthSq(muzzlePose.xyz) > 1e-8,
    ),
    'mounts.muzzle requires mountLink and non-zero localPose.xyz',
  );

  const fpv = mounts?.fpv as Record<string, unknown> | undefined;
  req(
    Boolean(
      fpv &&
        isNonEmptyString(fpv.mountLink) &&
        isFiniteNumber(fpv.fovDeg, 1, 179) &&
        fpv.localPose &&
        isVec3Array((fpv.localPose as Record<string, unknown>).xyz),
    ),
    'invalid mounts.fpv',
  );

  if (gPitch && muzzle && fpv) {
    req(
      muzzle.mountLink === gPitch.link && fpv.mountLink === gPitch.link,
      'muzzle and fpv must mount to gimbalPitch.link',
    );
  }

  const tpv = mounts?.tpv as Record<string, unknown> | undefined;
  req(
    Boolean(
      tpv &&
        isNonEmptyString(tpv.mountLink) &&
        isFiniteNumber(tpv.distanceM, 1e-6) &&
        isFiniteNumber(tpv.fovDeg, 1, 179),
    ),
    'invalid mounts.tpv',
  );

  return errors.length === 0;
}

export function readRobotEcu(
  files: ReadonlyMap<string, Uint8Array>,
  bodies: ReadonlySet<string>,
  errors: RobotZipValidationIssue[],
  warnings: RobotZipValidationIssue[],
) {
  const ecuBytes = files.get('ecu.json');
  const ecuJson = ecuBytes ? parseJsonStrict(ecuBytes, 'ecu.json', errors) ?? undefined : undefined;
  if (ecuJson) {
    if (ecuJson.schemaVersion !== 2) {
      errors.push({ stage: 'ecu.json', severity: 'error', message: 'Expected ecu.json schemaVersion 2.' });
    }
    const boards = ecuJson.boards;
    if (!Array.isArray(boards) || boards.length === 0 || boards.length > 32) {
      errors.push({ stage: 'ecu.json', severity: 'error', message: 'ecu.json requires 1..32 boards.' });
    } else {
      const seenIds = new Set<string>();
      for (const b of boards) {
        const board = b as Record<string, unknown>;
        const id = board.boardId;
        const mountLink = board.mountLink;
        const fw = board.firmwarePath;
        if (!isNonEmptyString(id) || !PROFILE_ID_REGEX.test(id) || seenIds.has(id.toLowerCase())) {
          errors.push({ stage: 'ecu.json', severity: 'error', message: `Invalid or duplicate boardId '${String(id)}'.` });
        } else {
          seenIds.add(id.toLowerCase());
        }
        if (!isNonEmptyString(mountLink) || !bodies.has(mountLink)) {
          errors.push({
            stage: 'ecu.json',
            severity: 'error',
            message: `Invalid mountLink '${String(mountLink)}' in ecu.json.`,
          });
        }
        if (!isNonEmptyString(fw) || !isSafeRelativePath(fw)) {
          errors.push({
            stage: 'ecu.json',
            severity: 'error',
            message: `Invalid firmwarePath '${String(fw)}' in ecu.json.`,
          });
        } else if (!files.has(fw)) {
          warnings.push({
            stage: 'ecu.json',
            severity: 'warning',
            message: `Referenced firmware file '${fw}' not bundled inside zip.`,
          });
        }
      }
    }
  }
  try {
    return { ecuJson, ecuMetadata: readEcuManifest(ecuJson) };
  } catch (error) {
    errors.push({ stage: 'ecu.json', severity: 'error', message: (error as Error).message });
    return null;
  }
}
