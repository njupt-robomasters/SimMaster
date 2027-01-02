import type { MainModule, MjData, MjModel } from 'mujoco-js';
import type { ArenaId } from '@/contracts';
import { DEFAULT_ROBOT_PARAMETERS, type RobotManifest } from '../types';
import { clamp } from '../math3d';
import { needsLowProfileTunnel, type ArenaPlayableBounds } from '../referee/RuleSet2027';
import type { ChassisEnergy2027, PowerControlPolicy } from '../referee/ChassisEnergy2027';
import {
  DEFAULT_WHEEL_FRICTION,
  MJ_OBJ_TENDON,
  type ContactGuardState,
  type DirectControllerState,
  type RobotModelBindings,
  type WorkerStepRequest,
} from './mujocoWorkerTypes';
import { finiteOr } from './mujocoDriveMath';
import { followYawKinematic } from './mujocoAimController';
import { configureGuardedJointContacts, projectGuardedJoints } from './mujocoFoldGuard';
import {
  deepFreeze,
  type ChassisDriveApiCommand,
  type ControllerChassisPose,
  type ControllerCreateContext,
  type ControllerMetaPatch,
  type ControllerResetApi,
  type ControllerStepApi,
  type ControllerStepInput,
  type ControllerStepState,
  type DirectControllerRuntime,
} from './controllerRuntime';

export interface DirectControllerContext {
  mj: MainModule;
  model: MjModel;
  data: MjData;
  projectionData: MjData;
  manifest: RobotManifest;
  arenaId: ArenaId;
  playableBounds: ArenaPlayableBounds;
  bindings: RobotModelBindings;
  guard: ContactGuardState;
  state: DirectControllerState;
  energy: ChassisEnergy2027;
  runtime: DirectControllerRuntime;
}

const EMPTY_ACTIONS: Readonly<Record<string, boolean>> = Object.freeze({});
const EMPTY_TRIGGERS: readonly string[] = Object.freeze([]);
const MAX_JUMP_IMPULSE_MPS = 8.0;

/**
 * Builds the pure-data creation context handed to a robot's `local/controller.js` `create(ctx)`.
 * Exposes ONLY generic, configuration-agnostic MuJoCo registration hooks — zero WASM handles.
 */
export function buildControllerCreateContext(
  mj: MainModule,
  model: MjModel,
  manifest: RobotManifest,
  bindings: RobotModelBindings,
): ControllerCreateContext {
  const frozenManifest = deepFreeze(structuredClone(manifest));
  const jointNames = Object.freeze(Array.from(bindings.jointByName.keys()));

  return Object.freeze({
    manifest: frozenManifest,
    totalMassKg: bindings.totalMassKg,
    yawInertiaKgM2: bindings.yawInertiaKgM2,
    wheelCount: bindings.wheels.length,
    hasRollerContacts: bindings.hasRollerContacts,
    jointNames,

    registerGuardedJoints(names: readonly string[]): void {
      if (!Array.isArray(names) || names.length === 0) return;
      const dofs: number[] = [];
      for (const name of names) {
        if (typeof name !== 'string') continue;
        const m = bindings.jointByName.get(name);
        if (m && m.dofAdr >= 0) dofs.push(m.dofAdr);
      }
      if (dofs.length === 0) return;
      const affected = configureGuardedJointContacts(model, dofs);
      for (const bodyId of affected) bindings.guardedMovingBodies.add(bodyId);
    },

    publishJoint(jointName: string): void {
      if (typeof jointName !== 'string') return;
      const mapping = bindings.jointByName.get(jointName);
      if (!mapping) return;
      if (
        bindings.jointMappings.some((m) => m.name === jointName) ||
        bindings.extraPublishedJoints.some((m) => m.name === jointName)
      ) {
        return;
      }
      bindings.extraPublishedJoints.push(mapping);
    },

    disableTendon(tendonName: string): void {
      if (typeof tendonName !== 'string' || !tendonName) return;
      const tendonId = mj.mj_name2id(model, MJ_OBJ_TENDON, tendonName);
      if (tendonId >= 0) {
        if (model.tendon_stiffness) model.tendon_stiffness[tendonId] = 0;
        if (model.tendon_damping) model.tendon_damping[tendonId] = 0;
      }
    },

    configureBaseHousingContact(opts: {
      condim?: number;
      minSolref?: number;
      minRollingFriction?: number;
    }): void {
      if (!opts || typeof opts !== 'object' || bindings.baseBodyId < 0) return;
      const condim = typeof opts.condim === 'number' && Number.isInteger(opts.condim)
        ? clamp(opts.condim, 1, 6)
        : undefined;
      const minSolref = typeof opts.minSolref === 'number' && Number.isFinite(opts.minSolref) && opts.minSolref > 0
        ? clamp(opts.minSolref, 0.001, 0.1)
        : undefined;
      const minRolling = typeof opts.minRollingFriction === 'number' && Number.isFinite(opts.minRollingFriction) && opts.minRollingFriction >= 0
        ? clamp(opts.minRollingFriction, 0, 1.0)
        : undefined;
      for (let g = 0; g < model.ngeom; g++) {
        if (model.geom_bodyid[g] !== bindings.baseBodyId) continue;
        model.geom_priority[g] = Math.max(1, model.geom_priority[g]);
        if (condim !== undefined) model.geom_condim[g] = condim;
        if (minSolref !== undefined && model.geom_solref[2 * g] > 0) {
          model.geom_solref[2 * g] = Math.max(minSolref, model.geom_solref[2 * g]);
        }
        if (minRolling !== undefined) {
          model.geom_friction[3 * g + 2] = Math.max(minRolling, model.geom_friction[3 * g + 2]);
        }
      }
    },
  });
}

function applyMetaPatch(state: DirectControllerState, patch: ControllerMetaPatch): void {
  if (!patch || typeof patch !== 'object') return;
  if (typeof patch.isFolded === 'boolean') state.isFolded = patch.isFolded;
  if (typeof patch.unfoldBlocked === 'boolean') state.unfoldBlocked = patch.unfoldBlocked;
  if (typeof patch.foldActive === 'boolean') state.foldActive = patch.foldActive;
  if (typeof patch.legHeightM === 'number' && Number.isFinite(patch.legHeightM)) {
    state.legHeightM = clamp(patch.legHeightM, 0, 2.0);
  }
  if (typeof patch.jumpBuffered === 'boolean') state.jumpBuffered = patch.jumpBuffered;
}

export function buildControllerResetApi(ctx: DirectControllerContext): ControllerResetApi {
  const { data, bindings, state } = ctx;
  return {
    setJointQpos(jointName: string, value: number): void {
      if (!Number.isFinite(value)) return;
      const m = bindings.jointByName.get(jointName);
      if (m && m.qposAdr >= 0) data.qpos[m.qposAdr] = value;
    },
    setJointQvel(jointName: string, value: number): void {
      if (!Number.isFinite(value)) return;
      const m = bindings.jointByName.get(jointName);
      if (m && m.dofAdr >= 0) data.qvel[m.dofAdr] = value;
    },
    setCtrl(jointName: string, value: number): void {
      if (!Number.isFinite(value)) return;
      const m = bindings.jointByName.get(jointName);
      if (m && m.actuatorId >= 0) data.ctrl[m.actuatorId] = value;
    },
    setMeta(patch: ControllerMetaPatch): void {
      applyMetaPatch(state, patch);
    },
  };
}

function readChassisPose(data: MjData, bindings: RobotModelBindings): ControllerChassisPose {
  const { qpos, qvel } = data;
  const qOff = bindings.rootQposAdr;
  const dOff = bindings.rootDofAdr;
  const baseZ = bindings.baseBodyId >= 0 ? 3 * bindings.baseBodyId + 2 : 2;
  return {
    qw: finiteOr(qpos[qOff + 3], 1),
    qx: finiteOr(qpos[qOff + 4], 0),
    qy: finiteOr(qpos[qOff + 5], 0),
    qz: finiteOr(qpos[qOff + 6], 0),
    vx: finiteOr(qvel[dOff + 0], 0),
    vy: finiteOr(qvel[dOff + 1], 0),
    vz: finiteOr(qvel[dOff + 2], 0),
    wxB: finiteOr(qvel[dOff + 3], 0),
    wyB: finiteOr(qvel[dOff + 4], 0),
    wzB: finiteOr(qvel[dOff + 5], 0),
    baseComZ: finiteOr(data.xipos?.[baseZ], 0),
    subtreeComZ: finiteOr(data.subtree_com?.[baseZ], 0),
  };
}

/**
 * Configuration-agnostic direct-control host step:
 * Enforces unbypassable referee `ChassisEnergy2027` limits, delegates per-robot driving/articulation
 * logic to the sandboxed `controller.js` (`DirectControllerRuntime`), and exposes only safe
 * controlled primitives (`setCtrl`, `applyChassisDrive`, `followYawKinematic`, `projectGuardedJoints`,
 * `applyJumpImpulse`).
 */
export function applyDirectController(
  ctx: DirectControllerContext,
  dt: number,
  req: WorkerStepRequest,
  isFirstSubstep: boolean,
): void {
  if (!Number.isFinite(dt) || dt <= 0) return;
  const { manifest, arenaId, bindings, guard, state, data, energy, runtime } = ctx;
  energy.setRobotDead(req.refereeDead === true);

  const cfg = manifest.directDrive;
  const manifestPower = cfg.powerLimit;
  const powerLimitW = clamp(
    finiteOr(req.powerLimitW, finiteOr(manifestPower?.maxPowerW, 80)),
    1,
    65535,
  );
  const powerLimitEnabled = req.powerLimitEnabled ?? manifestPower?.enabled ?? false;
  const superCapEnabled = req.superCapEnabled ?? true;
  const powerTripEnabled = req.powerTripEnabled ?? false;
  const drivePowered = (req.drivePowered ?? true) && !req.driveCutActive;
  const policy: PowerControlPolicy = {
    enabled: powerLimitEnabled,
    drivePowered,
    superCapEnabled,
    tripEnabled: powerTripEnabled,
    maxPowerW: powerLimitW,
  };

  const rawAccelScale = finiteOr(manifestPower?.maxAccelScale, 1.0);
  const rawSpeedScale = finiteOr(manifestPower?.maxSpeedScale, 1.0);
  const effectiveAccelScale = powerLimitEnabled
    ? clamp(rawAccelScale, 0.1, 1.0)
    : clamp(rawAccelScale, 0.1, 2.0);
  const effectiveSpeedScale = powerLimitEnabled
    ? clamp(rawSpeedScale, 0.1, 1.0)
    : clamp(rawSpeedScale, 0.1, 2.0);

  const driveActive = drivePowered && finiteOr(energy.snapshot.cutSeconds, 0) <= 0;
  if (guard.jumpLockoutTimer > 0) {
    guard.jumpLockoutTimer = Math.max(0, guard.jumpLockoutTimer - dt);
  }

  let cachedQpos = data.qpos;
  let cachedQvel = data.qvel;
  let cachedCtrl = data.ctrl;
  const refreshViews = () => {
    cachedQpos = data.qpos;
    cachedQvel = data.qvel;
    cachedCtrl = data.ctrl;
  };
  const qOff = bindings.rootQposAdr;
  const dOff = bindings.rootDofAdr;
  const baseZ = bindings.baseBodyId >= 0 ? 3 * bindings.baseBodyId + 2 : 2;
  const posX = finiteOr(cachedQpos[qOff + 0], 0);
  const posY = finiteOr(cachedQpos[qOff + 1], 0);
  const posZ = finiteOr(cachedQpos[qOff + 2], 0);
  const initPose: ControllerChassisPose = {
    qw: finiteOr(cachedQpos[qOff + 3], 1),
    qx: finiteOr(cachedQpos[qOff + 4], 0),
    qy: finiteOr(cachedQpos[qOff + 5], 0),
    qz: finiteOr(cachedQpos[qOff + 6], 0),
    vx: finiteOr(cachedQvel[dOff + 0], 0),
    vy: finiteOr(cachedQvel[dOff + 1], 0),
    vz: finiteOr(cachedQvel[dOff + 2], 0),
    wxB: finiteOr(cachedQvel[dOff + 3], 0),
    wyB: finiteOr(cachedQvel[dOff + 4], 0),
    wzB: finiteOr(cachedQvel[dOff + 5], 0),
    baseComZ: finiteOr(data.xipos?.[baseZ], 0),
    subtreeComZ: finiteOr(data.subtree_com?.[baseZ], 0),
  };
  const inLowProfileTunnel = needsLowProfileTunnel(arenaId, posX, posY, posZ);

  const stepState: ControllerStepState = {
    dt,
    simTimeSec: finiteOr(data.time, 0),
    isFirstSubstep,
    isGrounded: guard.isGrounded,
    supportLoadN: guard.supportLoadN,
    wheelLoadN: guard.wheelLoadN,
    traction: guard.traction,
    wallGraceSeconds: guard.wallGraceSeconds,
    driveActive,
    inLowProfileTunnel,
    posX,
    posY,
    posZ,
    ...initPose,
    totalMassKg: bindings.totalMassKg,
    yawInertiaKgM2: bindings.yawInertiaKgM2,
    powerLimitEnabled,
    effectiveAccelScale,
    effectiveSpeedScale,
  };

  const clampedWheelFriction = clamp(finiteOr(req.wheelFriction, DEFAULT_WHEEL_FRICTION), 0.01, 3.0);
  if (Math.abs(clampedWheelFriction - guard.lastAppliedWheelFriction) > 1e-6) {
    guard.lastAppliedWheelFriction = clampedWheelFriction;
    const geomFriction = ctx.model.geom_friction;
    if (geomFriction && bindings.wheelContactGeomBaseFriction.length > 0) {
      const frictionScale = clampedWheelFriction / DEFAULT_WHEEL_FRICTION;
      for (const entry of bindings.wheelContactGeomBaseFriction) {
        geomFriction[3 * entry.geomId] = clamp(entry.baseFriction * frictionScale, 0.01, 3.0);
      }
    }
  }

  const stepInput: ControllerStepInput = {
    moveForward: finiteOr(req.moveForward, 0),
    moveRight: finiteOr(req.moveRight, 0),
    spinTop: Boolean(req.spinTop),
    spinDirection: req.spinDirection ?? (req.spinTop ? 1 : 0),
    gimbalWorldYawRad: finiteOr(req.gimbalWorldYawRad, 0),
    gimbalPitchRad: finiteOr(req.gimbalPitchRad, 0),
    jumpHeightM: finiteOr(req.jumpHeightM, DEFAULT_ROBOT_PARAMETERS.jumpHeightM),
    wheelFriction: clampedWheelFriction,
    maxSpeedMps: finiteOr(req.maxSpeedMps, finiteOr(cfg.maxSpeedMps, DEFAULT_ROBOT_PARAMETERS.directControlMoveSpeedMps)),
    spinRateRadS: finiteOr(req.spinRateRadS, finiteOr(cfg.spinTopRateRadS, DEFAULT_ROBOT_PARAMETERS.directControlSpinRateRadS)),
    moveAccelMps2: finiteOr(req.moveAccelMps2, finiteOr(cfg.accelMps2, DEFAULT_ROBOT_PARAMETERS.directControlMoveAccelMps2)),
    spinAccelRadS2: finiteOr(req.spinAccelRadS2, finiteOr(cfg.spinTopAccelRadS2, DEFAULT_ROBOT_PARAMETERS.directControlSpinAccelRadS2)),
    drivePowered,
    gimbalPowered: req.gimbalPowered ?? true,
    actions: req.robotActions ?? EMPTY_ACTIONS,
    triggers: isFirstSubstep && req.robotActionTriggers ? req.robotActionTriggers : EMPTY_TRIGGERS,
  };

  let chassisDriveApplied = false;

  const stepApi: ControllerStepApi = {
    getJointQpos(jointName: string): number {
      const m = bindings.jointByName.get(jointName);
      return m && m.qposAdr >= 0 ? finiteOr(cachedQpos[m.qposAdr], 0) : 0;
    },

    getJointQvel(jointName: string): number {
      const m = bindings.jointByName.get(jointName);
      return m && m.dofAdr >= 0 ? finiteOr(cachedQvel[m.dofAdr], 0) : 0;
    },

    setJointQpos(jointName: string, value: number): void {
      if (!Number.isFinite(value)) return;
      const m = bindings.jointByName.get(jointName);
      if (m && m.qposAdr >= 0) cachedQpos[m.qposAdr] = value;
    },

    setJointQvel(jointName: string, value: number): void {
      if (!Number.isFinite(value)) return;
      const m = bindings.jointByName.get(jointName);
      if (m && m.dofAdr >= 0) cachedQvel[m.dofAdr] = value;
    },

    setCtrl(jointName: string, value: number): void {
      if (!Number.isFinite(value)) return;
      const m = bindings.jointByName.get(jointName);
      if (m && m.actuatorId >= 0) cachedCtrl[m.actuatorId] = value;
    },

    zeroAllActuators(): void {
      for (const actId of bindings.allRobotActIds) cachedCtrl[actId] = 0;
    },

    applyJumpImpulse(jumpSpeedMps: number): boolean {
      if (!driveActive || !Number.isFinite(jumpSpeedMps) || jumpSpeedMps <= 0) return false;
      if (guard.jumpLockoutTimer > 0 || guard.timeSinceGrounded > 0.12) return false;
      const speed = clamp(jumpSpeedMps, 0, MAX_JUMP_IMPULSE_MPS);
      const vz = bindings.rootDofAdr + 2;
      cachedQvel[vz] = Math.max(finiteOr(cachedQvel[vz], 0), speed);
      guard.isGrounded = false;
      guard.timeSinceGrounded = 1;
      guard.supportLoadN = 0;
      guard.wheelLoadN = 0;
      guard.traction = 0;
      guard.jumpLockoutTimer = 0.08;
      return true;
    },

    followYawKinematic(
      targetYaw,
      redirect,
      mu,
      stepDt,
      spinAccelRadS2,
      maxFollowRateRadS,
      prevFollowYawRateRadS,
    ) {
      if (!driveActive) return { appliedDelta: 0, nextFollowYawRateRadS: 0 };
      const res = followYawKinematic(
        ctx,
        targetYaw,
        redirect,
        mu,
        stepDt,
        spinAccelRadS2,
        maxFollowRateRadS,
        prevFollowYawRateRadS,
      );
      if (Math.abs(res.appliedDelta) >= 0.002) refreshViews();
      return res;
    },

    readChassisKinematics(): ControllerChassisPose {
      return readChassisPose(data, bindings);
    },

    applyChassisDrive(cmd: ChassisDriveApiCommand): void {
      chassisDriveApplied = true;
      const qvel = cachedQvel;
      const ctrl = cachedCtrl;
      const xfrc = data.xfrc_applied;
      const dOff = bindings.rootDofAdr;
      const { traction } = guard;
      const mu = clamp(finiteOr(cmd.mu, DEFAULT_WHEEL_FRICTION), 0.01, 3.0);

      // Passive lateral tire constraint / transverse slip brake
      if (cmd.lateralBrakeEnabled && guard.isGrounded && guard.wallGraceSeconds <= 0) {
        const axisX = finiteOr(cmd.lateralAxisX, 1);
        const axisY = finiteOr(cmd.lateralAxisY, 0);
        const vx = finiteOr(qvel[dOff + 0], 0);
        const vy = finiteOr(qvel[dOff + 1], 0);
        const brake = (vy * axisX - vx * axisY) * (1 - Math.exp((-mu * dt * traction) / 0.004));
        qvel[dOff + 0] = vx + brake * axisY;
        qvel[dOff + 1] = vy - brake * axisX;
      }

      const curVx = finiteOr(qvel[dOff + 0], 0);
      const curVy = finiteOr(qvel[dOff + 1], 0);
      const wzB = finiteOr(qvel[dOff + 5], 0);
      const mass = bindings.totalMassKg;
      const speed = Math.hypot(curVx, curVy);

      let fxW = driveActive ? finiteOr(cmd.fxW, 0) : 0;
      let fyW = driveActive ? finiteOr(cmd.fyW, 0) : 0;
      let tauZBody = driveActive ? finiteOr(cmd.tauZBody, 0) : 0;

      // Wall anti-clipping normal projection
      for (const n of guard.wallNormals) {
        const inward = Math.min(0, fxW * n.x + fyW * n.y);
        fxW -= inward * n.x;
        fyW -= inward * n.y;
      }

      const maxForce = Math.max(1e-6, finiteOr(cmd.maxForce, mass * cfg.accelMps2 * effectiveAccelScale));
      const maxYawTorque = Math.max(
        1e-6,
        finiteOr(cmd.maxYawTorque, bindings.yawInertiaKgM2 * cfg.spinTopAccelRadS2 * effectiveAccelScale),
      );
      const commandScale = Math.min(1, maxForce / Math.max(1e-6, Math.hypot(fxW, fyW)));
      fxW *= commandScale;
      fyW *= commandScale;
      tauZBody = clamp(tauZBody, -maxYawTorque, maxYawTorque);

      const radius = Math.max(0.05, manifest.standingPose.collisionRadiusM * 0.78);
      const normalLoad = mass * 9.81 * traction;
      const moveShare = (fxW * fxW + fyW * fyW) / (maxForce * maxForce);
      const spinShare = (tauZBody * tauZBody) / (maxYawTorque * maxYawTorque);
      const demand = Math.sqrt(Math.max(1e-6, moveShare + spinShare));
      const grip = traction * Math.min(1, mu / DEFAULT_WHEEL_FRICTION / demand);
      fxW *= grip;
      fyW *= grip;
      tauZBody *= grip;

      const hasMove = Boolean(cmd.hasMove) && driveActive;
      const maxSpeed = Math.max(0, finiteOr(cmd.maxSpeed, cfg.maxSpeedMps * effectiveSpeedScale));
      const slip = hasMove
        ? ((1 - grip) * Math.max(0, maxSpeed - speed) * 0.15) / (mu + 0.15)
        : 0;

      // Unbypassable 2027 referee ChassisEnergy2027 power / buffer / supercap enforcement
      const forceSquared = fxW * fxW + fyW * fyW;
      const tractiveW = Math.max(0, fxW * curVx + fyW * curVy) + Math.max(0, tauZBody * wzB);
      const rampW =
        0.5 * dt * (forceSquared / mass + (tauZBody * tauZBody) / bindings.yawInertiaKgM2);
      const wheelCount = Math.max(1, bindings.wheels.length);
      const copperW = (0.001 * forceSquared + 0.03 * tauZBody * tauZBody) / wheelCount;
      const scrubTorque = normalLoad * radius * (0.012 + 0.012 * mu);
      const rawScalePower = energy.stepDirect(
        finiteOr(tractiveW, 0),
        policy,
        dt,
        finiteOr(rampW + copperW + Math.sqrt(Math.max(0, forceSquared)) * slip, 0),
        5,
      );
      const scalePower = clamp(finiteOr(rawScalePower, 0), 0, 1);

      const rollingCoeff = (bindings.hasRollerContacts ? 0 : 0.018) + 0.016 * mu;
      const rolling = (normalLoad * rollingCoeff) / Math.max(0.12, speed) + 2.15 * traction;
      const scrub = scrubTorque / Math.max(0.4, Math.abs(wzB)) + 0.19 * traction;

      fxW = finiteOr(fxW * scalePower - rolling * curVx, 0);
      fyW = finiteOr(fyW * scalePower - rolling * curVy, 0);
      tauZBody = finiteOr(tauZBody * scalePower - scrub * wzB, 0);

      const rm = cmd.rm;
      const driveArm = clamp(finiteOr(cmd.driveArm, 0.085), -0.5, 0.5);
      let tauXBody = finiteOr(cmd.tauXBody, 0);
      let tauYBody = finiteOr(cmd.tauYBody, 0);
      tauYBody = finiteOr(tauYBody - clamp((rm[0] * fxW + rm[3] * fyW) * driveArm, -55.0, 55.0), 0);
      tauXBody = finiteOr(tauXBody + clamp((rm[1] * fxW + rm[4] * fyW) * driveArm, -55.0, 55.0), 0);

      const tauXW = finiteOr(rm[0] * tauXBody + rm[1] * tauYBody + rm[2] * tauZBody, 0);
      const tauYW = finiteOr(rm[3] * tauXBody + rm[4] * tauYBody + rm[5] * tauZBody, 0);
      const tauZW = finiteOr(rm[6] * tauXBody + rm[7] * tauYBody + rm[8] * tauZBody, 0);

      const pitchUp = finiteOr(cmd.pitchUp, 0);
      const rollRight = finiteOr(cmd.rollRight, 0);
      if (guard.isGrounded && !hasMove && speed < 0.08 && Math.abs(pitchUp) < 0.12 && Math.abs(rollRight) < 0.12) {
        qvel[dOff + 0] *= 1 - 0.35 * traction;
        qvel[dOff + 1] *= 1 - 0.35 * traction;
      }

      // Kinematic wheel velocity sync
      const wishX = finiteOr(cmd.wishX, 0);
      const wishY = finiteOr(cmd.wishY, 0);
      const treadX = curVx + wishX * slip * scalePower;
      const treadY = curVy + wishY * slip * scalePower;
      const bodyFwdVel = treadX * rm[0] + treadY * rm[3];
      const lateral = -treadX * rm[3] + treadY * rm[0];
      const wheelR = Math.max(0.03, manifest.standingPose.wheelRadiusM);
      for (const wheel of bindings.wheels) {
        const wheelOmega = (bodyFwdVel * wheel.x + lateral * wheel.y + wzB * wheel.rotation) / wheelR;
        if (traction > 0) qvel[wheel.dofAdr] += (finiteOr(wheelOmega, 0) - qvel[wheel.dofAdr]) * traction;
        if (wheel.actId >= 0) ctrl[wheel.actId] = 0;
      }

      if (bindings.baseBodyId >= 0) {
        const off = bindings.baseBodyId * 6;
        const liftN = finiteOr(cmd.liftN, 0);
        xfrc[off + 0] = fxW;
        xfrc[off + 1] = fyW;
        xfrc[off + 2] = traction * liftN;
        xfrc[off + 3] = tauXW;
        xfrc[off + 4] = tauYW;
        xfrc[off + 5] = tauZW;
      }
    },

    projectGuardedJoints(targets, options): boolean {
      const accepted = projectGuardedJoints(ctx, targets, options);
      refreshViews();
      return accepted;
    },

    setMeta(patch: ControllerMetaPatch): void {
      applyMetaPatch(state, patch);
    },
  };

  runtime.step(stepState, stepInput, stepApi);

  // Guarantee referee buffer regeneration / overpower timers advance even if a custom script skips applyChassisDrive.
  if (!chassisDriveApplied) {
    energy.stepDirect(0, policy, dt, 0, 5);
  }
}
