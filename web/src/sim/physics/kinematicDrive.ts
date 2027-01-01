import type { ArenaId, DirectControlInput, ExtendedDirectControlInput, SpinDirection } from '@/contracts';
import { DEFAULT_ROBOT_PARAMETERS, type RobotParameters } from '../types';
import { clamp, DEG_TO_RAD, quatFromAxisAngle, vec3, wrapAngleRad } from '../math3d';
import { needsLowProfileTunnel } from '../referee/RuleSet2027';
import type { PowerControlPolicy } from '../referee/ChassisEnergy2027';
import { consumeBufferedJump } from './jumpControl';
import { sampleArenaFloorZ } from './kinematicArena';
import { clampToArenaBounds } from './kinematicCollisions';
import {
  applySuspensionAndFoldJoints,
  hasFiveBarLegs,
  updateGimbalJoints,
  type InternalRobotBody,
} from './kinematicRobot';

export function stepLocalRobot(
  arenaId: ArenaId,
  parameters: RobotParameters,
  b: InternalRobotBody,
  dt: number,
  input: DirectControlInput,
  powerLimitEnabled: boolean,
  tripEnabled: boolean,
): boolean {
  const ext = input as ExtendedDirectControlInput;
  const cfg = b.manifest.directDrive;
  const kin = b.manifest.kinematics;
  const isDrivingMode = input.cameraMode === 1 || input.cameraMode === 2;

  // 1. Update gimbal world yaw & pitch ONLY in driving camera modes (1=FPV, 2=TPV) when gimbal rail is powered
  if (isDrivingMode && b.gimbalPowered) {
    b.gimbalWorldYawRad = wrapAngleRad(b.gimbalWorldYawRad - input.gimbalYawDeltaRad);
    const minPitch = (b.manifest.joints.gimbalPitch.minDeg ?? -30) * DEG_TO_RAD;
    const maxPitch = (b.manifest.joints.gimbalPitch.maxDeg ?? 30) * DEG_TO_RAD;
    b.gimbalPitchRad = clamp(b.gimbalPitchRad + input.gimbalPitchDeltaRad, minPitch, maxPitch);
  }

  // 2. Check tunnel low-profile clearance & crouch/fold intent
  const inTunnel = needsLowProfileTunnel(arenaId, b.position.x, b.position.y, b.position.z);
  if (inTunnel && b.gimbalPowered) b.gimbalPitchRad = 0;

  if (isDrivingMode && b.gimbalPowered) {
    if (ext.wantFold !== undefined) b.wantFold = ext.wantFold;
    else if (kin.fold) b.wantFold = input.crouchOrFold;
  }

  // 3. Wheel-leg adjustable height (Z/X/C latched stance, or crouch fallback)
  const hasLegs = hasFiveBarLegs(b.manifest);
  const wheelR = b.manifest.standingPose.wheelRadiusM;
  const previousFootZ = b.position.z - (hasLegs ? b.legHeightM + wheelR : b.manifest.standingPose.baseHeightM);
  if (hasLegs) {
    const lowH = kin.lowLengthM ?? 0.14;
    const midH = kin.middleLengthM ?? 0.22;
    const highH = kin.highLengthM ?? 0.33;
    if (isDrivingMode && ext.legStance) {
      b.legStance = ext.legStance;
    }
    const targetLegH = inTunnel
      ? lowH
      : b.legStance === 'high'
        ? highH
        : b.legStance === 'low'
          ? lowH
          : midH;
    const rate = 1.18;
    b.legHeightM = clamp(
      b.legHeightM + clamp(targetLegH - b.legHeightM, -rate * dt, rate * dt),
      lowH,
      highH,
    );
  }

  // 4. Chassis drive & signed spin-top kinematics
  const driveCutActive = !b.drivePowered || b.externalCutSeconds > 0 || b.energy.snapshot.cutSeconds > 0;
  // Jump (coyote + input buffer, exact sqrt(2 * 9.81 * jumpHeightM) impulse)
  const jumpPressed = isDrivingMode && input.jump;
  const jumpJustPressed = (ext.jumpJustPressed ?? false) || (jumpPressed && !b.prevJumpPressed);
  b.prevJumpPressed = jumpPressed;
  const jumpSpeed = consumeBufferedJump(
    b, dt, b.isGrounded, jumpJustPressed, kin.canJump && !driveCutActive, parameters.jumpHeightM,
  );
  if (jumpSpeed > 0) {
    b.linearVelocity.z = Math.max(b.linearVelocity.z, jumpSpeed);
    b.isGrounded = false;
  }

  const boostMult = isDrivingMode && input.boostCap && parameters.superCapEnabled ? 1.32 : 1.0;
  const maxSpeed = Math.max(0.5, (parameters.directControlMoveSpeedMps || cfg.maxSpeedMps) * boostMult);
  const inFwd = !isDrivingMode || driveCutActive ? 0 : clamp(input.moveForward, -1, 1);
  const inRight = !isDrivingMode || driveCutActive ? 0 : clamp(input.moveRight, -1, 1);

  const spinDir: SpinDirection =
    !isDrivingMode || driveCutActive
      ? 0
      : ext.spinDirection !== undefined
        ? ext.spinDirection
        : input.spinTop
          ? 1
          : 0;
  const spinning = spinDir !== 0;

  const effectiveSpinRate = parameters.directControlSpinRateRadS || cfg.spinTopRateRadS;
  const spinAccel = Math.max(
    5,
    parameters.directControlSpinAccelRadS2 ||
      cfg.spinTopAccelRadS2 ||
      DEFAULT_ROBOT_PARAMETERS.directControlSpinAccelRadS2,
  );
  const maxFollowRate = Math.max(cfg.chassisFollowMaxRateRadS ?? 14, effectiveSpinRate, 12);
  const dvYaw = spinAccel * dt;

  let followTargetYaw = b.gimbalWorldYawRad;
  let yawStep = 0;
  if (!b.isGrounded) {
    yawStep = b.angularVelocity.z * dt;
  } else if (spinning) {
    const targetWz = spinDir * effectiveSpinRate;
    b.angularVelocity.z += clamp(targetWz - b.angularVelocity.z, -dvYaw, dvYaw);
    yawStep = b.angularVelocity.z * dt;
  } else if (!driveCutActive && isDrivingMode) {
    if (!kin.canStrafe && Math.abs(inRight) > 0.01) {
      followTargetYaw = wrapAngleRad(b.gimbalWorldYawRad - Math.sign(inRight) * (Math.PI * 0.5));
    }
    const delta = wrapAngleRad(followTargetYaw - b.yawRad);
    const prevRate = b.angularVelocity.z;
    if (Math.abs(delta) < 1e-9) {
      b.angularVelocity.z = prevRate + clamp(-prevRate, -dvYaw, dvYaw);
      yawStep = 0;
    } else if (Math.abs(delta) < 0.035 && Math.abs(prevRate) <= 0.05) {
      yawStep = delta;
      b.angularVelocity.z = prevRate + clamp(-prevRate, -dvYaw, dvYaw);
    } else {
      const brakeRate =
        Math.sqrt(2 * spinAccel * Math.abs(delta) + (dvYaw * dvYaw) / 4) - dvYaw / 2;
      const desiredRate = Math.sign(delta) * Math.min(maxFollowRate, Math.max(0, brakeRate));
      const rate = clamp(desiredRate, prevRate - dvYaw, prevRate + dvYaw);
      const rawStep = rate * dt;
      if (Math.sign(rate) === Math.sign(delta) && Math.abs(rawStep) >= Math.abs(delta)) {
        yawStep = delta;
        b.angularVelocity.z = 0;
      } else if (Math.abs(delta) < 0.002 && Math.abs(rate) <= dvYaw * 1.5) {
        yawStep = delta;
        b.angularVelocity.z = 0;
      } else {
        yawStep = clamp(rawStep, -Math.abs(delta), Math.abs(delta));
        b.angularVelocity.z = rate;
      }
    }
  } else {
    b.angularVelocity.z += clamp(-b.angularVelocity.z, -dvYaw, dvYaw);
    yawStep = b.angularVelocity.z * dt;
  }

  const nextYaw = wrapAngleRad(b.yawRad + yawStep);
  const yawAlignRem = Math.abs(wrapAngleRad(followTargetYaw - nextYaw));
  const alignDriveScale =
    !kin.canStrafe && !spinning && yawAlignRem > 0.05
      ? clamp(Math.cos(yawAlignRem), 0, 1)
      : 1;

  let wishVx = 0;
  let wishVy = 0;
  const wishMag = Math.hypot(inFwd, inRight);
  if (wishMag > 0.01) {
    const refYaw = !kin.canStrafe && !spinning ? nextYaw : b.gimbalWorldYawRad;
    const cosY = Math.cos(refYaw);
    const sinY = Math.sin(refYaw);
    const normFwd = inFwd / Math.max(1, wishMag);
    const normRight = kin.canStrafe || spinning ? inRight / Math.max(1, wishMag) : 0;
    const moveFwd =
      !kin.canStrafe && !spinning
        ? Math.sign(inFwd || Math.abs(inRight)) * Math.min(1, wishMag)
        : normFwd;
    wishVx = (cosY * moveFwd + sinY * normRight) * maxSpeed * alignDriveScale;
    wishVy = (sinY * moveFwd - cosY * normRight) * maxSpeed * alignDriveScale;
  }

  // Power model via ChassisEnergy2027
  const speedNorm = Math.hypot(b.linearVelocity.x, b.linearVelocity.y);
  const reqDriveW =
    Math.hypot(wishVx, wishVy) * 18.0 +
    Math.abs(b.angularVelocity.z) * 4.5 +
    (isDrivingMode && input.boostCap ? 45.0 : 0);
  const quadW = speedNorm * speedNorm * 2.4;
  const policy: PowerControlPolicy = {
    enabled: powerLimitEnabled && !parameters.chassisUnlimitedPower,
    drivePowered: !driveCutActive,
    superCapEnabled: parameters.superCapEnabled,
    tripEnabled,
    maxPowerW: b.chassisPowerLimitW,
  };
  const thrustScale = b.energy.stepDirect(b.isGrounded ? reqDriveW : 0, policy, dt, b.isGrounded ? quadW : 0, 8.0);
  const effectiveWishVx = wishVx * thrustScale;
  const effectiveWishVy = wishVy * thrustScale;

  const moveAccel = Math.max(1, parameters.directControlMoveAccelMps2 || cfg.accelMps2);
  const accel = wishMag > 0.01 ? moveAccel : cfg.stopDecelMps2;
  const dvx = effectiveWishVx - b.linearVelocity.x;
  const dvy = effectiveWishVy - b.linearVelocity.y;
  const dvLen = Math.hypot(dvx, dvy);
  if (b.isGrounded) {
    const scale = Math.min(1, (accel * dt) / Math.max(1e-9, dvLen));
    b.linearVelocity.x += dvx * scale;
    b.linearVelocity.y += dvy * scale;
  }

  // 5. Integrate position, yaw & vertical gravity
  b.position.x += b.linearVelocity.x * dt;
  b.position.y += b.linearVelocity.y * dt;
  b.yawRad = nextYaw;

  const floorZ = sampleArenaFloorZ(arenaId, b.position.x, b.position.y);
  // Wheel-leg rest height = legHeightM + wheelRadiusM (0.14 + 0.06 = 0.20m at Low stance!)
  const targetBaseZ =
    floorZ + (hasLegs ? b.legHeightM + wheelR : b.manifest.standingPose.baseHeightM);

  // A step down beyond the suspension's travel in this tick is a ledge.
  // Use the previous foot height so retracting the legs on a slope cannot mimic a drop.
  const suspensionTravel = 2.5 * dt;
  if (previousFootZ - floorZ > suspensionTravel || b.linearVelocity.z > 0) b.isGrounded = false;
  if (!b.isGrounded) {
    b.linearVelocity.z -= 9.81 * dt;
    b.position.z += b.linearVelocity.z * dt;
    if (b.position.z <= targetBaseZ) {
      b.position.z = targetBaseZ;
      b.linearVelocity.z = 0;
      b.isGrounded = true;
    }
  } else {
    const dz = targetBaseZ - b.position.z;
    b.position.z += clamp(dz, -suspensionTravel, suspensionTravel);
    b.linearVelocity.z = 0;
  }

  clampToArenaBounds(arenaId, b);
  b.orientation = quatFromAxisAngle(vec3(0, 0, 1), b.yawRad);

  // 6. Update wheel rolling joints
  const safeWheelR = Math.max(0.02, wheelR);
  const fwdSpeed =
    b.linearVelocity.x * Math.cos(b.yawRad) + b.linearVelocity.y * Math.sin(b.yawRad);
  if (b.isGrounded) b.wheelOmega = fwdSpeed / safeWheelR;
  const wheelDelta = b.wheelOmega * dt;
  for (const wJoint of kin.wheelJoints) {
    b.wheelAngles[wJoint] = wrapAngleRad((b.wheelAngles[wJoint] ?? 0) + wheelDelta);
    b.joints[wJoint] = b.wheelAngles[wJoint];
  }

  // 7. Update fold linkage / wheel-leg five-bar joints & gimbal joints
  if (b.gimbalPowered) {
    updateGimbalJoints(b, dt, b.wantFold || inTunnel);
  }
  applySuspensionAndFoldJoints(b);

  return b.energy.snapshot.trippedNow;
}
