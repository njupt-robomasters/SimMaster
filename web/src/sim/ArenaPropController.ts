/**
 * Authoritative 1:1 TypeScript port of native `backend/render/core/props.hpp`, `props.cpp`,
 * and `SimMaster.Shell/Simulation/ArenaProps.cs`.
 *
 * Drives all 5 RMUC 2027 7V7 interactive arena props:
 *  - Device 0 (`base`): HP, smooth (~2.0s) & immediate armor opening, bottom crown offset (mm)
 *  - Device 1 (`station`): Dart bay door smooth (~2.0s) & immediate opening (default 0% closed!)
 *  - Device 2 (`energy`): Standby dark when idle, Small constant (π/3 rad/s) vs Large sinusoidal,
 *                         manual Step (1/5..5/5 -> reset) & Auto Demo (resumable mid-way)
 *  - Device 3 (`outpost`): HP, team LED owner, immediate manual brake vs ~1.5s smooth programmatic brake
 *  - Device 4 (`core`): True random legal pose sampling (Lv.1-Lv.4), 6-DOF IK + OBB clearance,
 *                       Step / Auto Demo, and live mid-demo pose/joint overrides
 */

import type { ArenaId, CoreLightColors, MatchSnapshot, RenderPropState } from '@/contracts';
import {
  FieldDevice,
  FieldOperation,
  type PropPoseStateMsg,
} from '@/net/ProtoCodec';
import { clamp, TWO_PI } from './math3d';
import { RuneStage } from './referee/RuleSet2027';
import { MATCH_STAGE, type RefereeEngine2027 } from './referee/RefereeEngine2027';
import {
  areBothCoreArmsClear,
  CORE_LOCAL_X,
  CORE_LOCAL_Y,
  CORE_POSE_HOME,
  CORE_POSE_LOWER,
  CORE_POSE_UPPER,
  CORE_RADIANS,
  CORE_SOCKET_FACE,
  isSingleCoreArmClear,
  solveCoreIk,
  type CoreClearanceState,
  type CorePose6,
} from './coreIk';

export type ArenaPropDeviceId = 'base' | 'station' | 'energy' | 'outpost' | 'core';
export type ArenaPropTeamSide = 'red' | 'blue';
export type ArenaPropSpinDir = 'stop' | 'ccw' | 'cw';

export const DEFAULT_OUTPOST_ANGULAR_SPEED_RAD_S = 0.8 * Math.PI;
const OUTPOST_PROGRAMMATIC_BRAKE_SEC = 1.5;
const SLIDE_RATE_PER_SEC = 0.5; // 2.0s full travel for Base petals & Station doors

// The alignment scale is dark at rest, team-colored at the target and green once
// aligned. Other active stages use white, with the blink/flow pattern set by stage.
function coreLightColors(stage: number): CoreLightColors {
  const scale = stage === 0 ? 0 : stage === 6 ? 1 : stage === 7 ? 3 : 4;
  return [scale, 1, 1];
}

const DEVICE_BIT_INDEX: Readonly<Record<ArenaPropDeviceId, number>> = {
  base: 0,
  station: 1,
  energy: 2,
  outpost: 3,
  core: 4,
};

function teamIdx(team: ArenaPropTeamSide): 0 | 1 {
  return team === 'blue' ? 1 : 0;
}

function deviceMaskBit(team: ArenaPropTeamSide, device: ArenaPropDeviceId): number {
  return 1 << (teamIdx(team) * 5 + DEVICE_BIT_INDEX[device]);
}

function smoothCurve(t: number, begin: number, duration: number): number {
  const u = clamp((t - begin) / duration, 0, 1);
  return u * u * (3 - 2 * u);
}

function advanceSlide(value: number, direction: number, dt: number): { value: number; direction: number } {
  if (direction === 0) return { value, direction };
  let next = clamp(value + direction * dt * SLIDE_RATE_PER_SEC, 0, 1);
  let nextDir = direction;
  if (next < 1e-9 || next > 1 - 1e-9) {
    next = Math.round(next);
    nextDir = 0;
  }
  return { value: next, direction: nextDir };
}

interface BaseSideState {
  hp: number;
  hpPreview: number | null;
  hpPreviewRemainingSec: number;
  opening: number;
  direction: -1 | 0 | 1;
  offsetMm: number;
}

interface StationSideState {
  door: number;
  direction: -1 | 0 | 1;
}

interface OutpostSideState {
  hp: number;
  hpPreview: number | null;
  hpPreviewRemainingSec: number;
  owner: ArenaPropTeamSide;
  angleRad: number;
  normalizedSpeed: number; // -1..+1
  speedRadS: number; // magnitude (default 0.8 * PI)
  spinning: boolean;
  reverse: boolean;
  runTime: number;
}

interface EnergyLightsSideState {
  order: [number, number, number, number, number];
  custom: boolean;
  customLitMask: number;
  customLockedMask: number;
  waiting: boolean;
  awaitingResetStep: boolean;
  large: boolean;
  stage: number; // 0 = idle/dark, 1 = activating, 2 = completed
  mask: number; // currently lit target blades
  completed: number; // locked blades
  progress: number; // 0..5
  action: number; // 0 = none, 4 = small demo, 5 = large demo
  elapsed: number;
}

interface CoreSideState {
  team: 0 | 1;
  pose: CorePose6;
  goal: CorePose6;
  destination: CorePose6; // deg: [turn, shoulder, elbow, wrist, transfer(yaw), spin]
  turnDeg: number;
  shoulderDeg: number;
  elbowDeg: number;
  wristDeg: number;
  yawDeg: number; // transfer
  spinDeg: number;
  liftMm: number;
  pitchDeg: number;
  rollDeg: number;
  residualMm: number;
  manualTracksMask: number; // bit0=lift, bit1=pitch, bit2=roll
  manualPose: boolean;
  directJointsOverride: boolean;
  level: number; // 0 = idle, 1..4 = active demo difficulty
  stage: number;
  targetDeg: number;
  partner: boolean;
  pauseAt: number;
  elapsed: number;
}

export interface ArenaPropUiSnapshot {
  manualOverrideMask: number;
  energySpec: 0 | 1;
  energyRunning: boolean;
  energyReverse: boolean;
  energyAngleRad: number;
  energyTeam: 'none' | 'red' | 'blue';
  difficulty: 0 | 1 | 2 | 3;
  base: [
    { hp: number; opening: number; offsetMm: number; moving: boolean },
    { hp: number; opening: number; offsetMm: number; moving: boolean },
  ];
  station: [{ door: number; moving: boolean }, { door: number; moving: boolean }];
  outpost: [
    {
      hp: number;
      owner: ArenaPropTeamSide;
      spinDir: ArenaPropSpinDir;
      speedRadS: number;
      angleRad: number;
      angularSpeedRadS: number;
    },
    {
      hp: number;
      owner: ArenaPropTeamSide;
      spinDir: ArenaPropSpinDir;
      speedRadS: number;
      angleRad: number;
      angularSpeedRadS: number;
    },
  ];
  energy: [
    {
      stage: number;
      litMask: number;
      lockedMask: number;
      progress: number;
      inStepMode: boolean;
      canStep: boolean;
      awaitingResetStep: boolean;
      locked: boolean;
      stepCurrent: number;
      stepTotal: number;
    },
    {
      stage: number;
      litMask: number;
      lockedMask: number;
      progress: number;
      inStepMode: boolean;
      canStep: boolean;
      awaitingResetStep: boolean;
      locked: boolean;
      stepCurrent: number;
      stepTotal: number;
    },
  ];
  core: [
    {
      level: number;
      stage: number;
      targetDeg: number;
      residualMm: number;
      pose: CorePose6;
      turnDeg: number;
      shoulderDeg: number;
      elbowDeg: number;
      wristDeg: number;
      yawDeg: number;
      spinDeg: number;
      rollDeg: number;
      liftMm: number;
      pitchDeg: number;
      inStepMode: boolean;
      canStep: boolean;
      locked: boolean;
      stepCurrent: number;
      stepTotal: number;
    },
    {
      level: number;
      stage: number;
      targetDeg: number;
      residualMm: number;
      pose: CorePose6;
      turnDeg: number;
      shoulderDeg: number;
      elbowDeg: number;
      wristDeg: number;
      yawDeg: number;
      spinDeg: number;
      rollDeg: number;
      liftMm: number;
      pitchDeg: number;
      inStepMode: boolean;
      canStep: boolean;
      locked: boolean;
      stepCurrent: number;
      stepTotal: number;
    },
  ];
}

export type ArenaPropCommand =
  | { type: 'resetAll' }
  | { type: 'resetDevice'; device: ArenaPropDeviceId; team: ArenaPropTeamSide }
  | { type: 'setBaseHp'; team: ArenaPropTeamSide; hp: number; commit?: boolean }
  | { type: 'setBaseOpening'; team: ArenaPropTeamSide; opening: number }
  | { type: 'setBaseOpenSmooth'; team: ArenaPropTeamSide; open: boolean }
  | { type: 'setBaseCrownOffsetMm'; team: ArenaPropTeamSide; offsetMm: number }
  | { type: 'setStationDoor'; team: ArenaPropTeamSide; door: number }
  | { type: 'setStationDoorSmooth'; team: ArenaPropTeamSide; open: boolean }
  | { type: 'setOutpostHp'; team: ArenaPropTeamSide; hp: number; commit?: boolean }
  | { type: 'setOutpostSpin'; team: ArenaPropTeamSide; spinDir: ArenaPropSpinDir }
  | { type: 'setOutpostBrakeSmooth'; team: ArenaPropTeamSide }
  | { type: 'setOutpostSpeed'; team: ArenaPropTeamSide; speedRadS: number }
  | { type: 'setOutpostAngle'; team: ArenaPropTeamSide; angleRad: number }
  | { type: 'setOutpostOwner'; team: ArenaPropTeamSide; owner: ArenaPropTeamSide }
  | { type: 'setEnergySpec'; team: ArenaPropTeamSide; isLarge: boolean }
  | { type: 'setEnergyMotion'; team: ArenaPropTeamSide; spinDir: ArenaPropSpinDir }
  | { type: 'setEnergyTeam'; team: 'none' | ArenaPropTeamSide }
  | { type: 'setEnergyBlades'; team: ArenaPropTeamSide; litMask: number; lockedMask: number }
  | { type: 'energyStep'; team: ArenaPropTeamSide; isLarge?: boolean }
  | { type: 'energyAuto'; team: ArenaPropTeamSide; isLarge?: boolean }
  | { type: 'setCoreDifficulty'; difficulty: 0 | 1 | 2 | 3 }
  | { type: 'coreStep'; team: ArenaPropTeamSide; difficulty?: 0 | 1 | 2 | 3 }
  | { type: 'coreAuto'; team: ArenaPropTeamSide; difficulty?: 0 | 1 | 2 | 3 }
  | { type: 'setCoreTarget'; team: ArenaPropTeamSide; targetDeg: number }
  | { type: 'setCorePose'; team: ArenaPropTeamSide; index: 0 | 1 | 2 | 3 | 4 | 5; value: number }
  | {
      type: 'setCoreJoints';
      team: ArenaPropTeamSide;
      turnDeg?: number;
      joints?: Partial<
        Record<'shoulder' | 'elbow' | 'wrist' | 'yaw' | 'spin' | 'roll' | 'lift' | 'pitch', number>
      >;
    };

function createBaseSide(): BaseSideState {
  return { hp: 10000, hpPreview: null, hpPreviewRemainingSec: 0, opening: 0, direction: 0, offsetMm: 0 };
}

function createStationSide(): StationSideState {
  return { door: 0, direction: 0 };
}

function createOutpostSide(side: 0 | 1): OutpostSideState {
  return {
    hp: 1000,
    hpPreview: null,
    hpPreviewRemainingSec: 0,
    owner: side === 0 ? 'red' : 'blue',
    angleRad: 0,
    normalizedSpeed: 1,
    speedRadS: DEFAULT_OUTPOST_ANGULAR_SPEED_RAD_S,
    spinning: true,
    reverse: false,
    runTime: 5,
  };
}

function createEnergyLightsSide(): EnergyLightsSideState {
  return {
    order: [0, 1, 2, 3, 4],
    custom: false,
    customLitMask: 0,
    customLockedMask: 0,
    waiting: false,
    awaitingResetStep: false,
    large: false,
    stage: 0,
    mask: 0,
    completed: 0,
    progress: 0,
    action: 0,
    elapsed: 0,
  };
}

function createCoreSide(team: 0 | 1): CoreSideState {
  return {
    team,
    pose: [...CORE_POSE_HOME] as CorePose6,
    goal: [...CORE_POSE_HOME] as CorePose6,
    destination: [0, 0, 0, 0, 0, 0],
    turnDeg: 0,
    shoulderDeg: 0,
    elbowDeg: 0,
    wristDeg: 0,
    yawDeg: 0,
    spinDeg: 0,
    liftMm: 0,
    pitchDeg: 0,
    rollDeg: 0,
    residualMm: 0,
    manualTracksMask: 0,
    manualPose: false,
    directJointsOverride: false,
    level: 0,
    stage: 0,
    targetDeg: 45,
    partner: false,
    pauseAt: 0,
    elapsed: 0,
  };
}

function cloneCoreSide(c: CoreSideState): CoreSideState {
  return {
    ...c,
    pose: [...c.pose] as CorePose6,
    goal: [...c.goal] as CorePose6,
    destination: [...c.destination] as CorePose6,
  };
}

function toClearanceState(c: CoreSideState): CoreClearanceState {
  return {
    team: c.team,
    turn: c.turnDeg,
    shoulder: c.shoulderDeg,
    elbow: c.elbowDeg,
    wrist: c.wristDeg,
    transfer: c.yawDeg,
    spin: c.spinDeg,
    lift: c.liftMm,
    pitch: c.pitchDeg,
    roll: c.rollDeg,
  };
}

function solveCoreSideIk(c: CoreSideState): number {
  const rad: CorePose6 = [0, 0, 0, 0, 0, 0];
  c.residualMm = solveCoreIk(c.pose, rad, c.team);
  c.turnDeg = rad[0] / CORE_RADIANS;
  c.shoulderDeg = rad[1] / CORE_RADIANS;
  c.elbowDeg = rad[2] / CORE_RADIANS;
  c.wristDeg = rad[3] / CORE_RADIANS;
  c.yawDeg = rad[4] / CORE_RADIANS;
  c.spinDeg = rad[5] / CORE_RADIANS;
  return c.residualMm;
}

function advanceCoreSide(c: CoreSideState, dt: number): boolean {
  if (c.level === 0) return false;
  c.elapsed += dt;
  if (c.pauseAt > 0) c.elapsed = Math.min(c.elapsed, c.pauseAt);
  const t = c.elapsed + 1e-9;
  const confirm = c.level === 1 ? 4.0 : c.level === 2 ? 5.2 : 8.4;
  const retract = smoothCurve(t, confirm + 1.4, 1.8);
  const reach = smoothCurve(t, 0, 1.8) * (1 - retract);

  if (!c.directJointsOverride) {
    if (!c.manualPose) {
      for (let i = 0; i < 6; ++i) {
        c.pose[i] = CORE_POSE_HOME[i] + (c.goal[i] - CORE_POSE_HOME[i]) * reach;
      }
      c.turnDeg = c.destination[0] * reach;
      c.shoulderDeg = c.destination[1] * reach;
      c.elbowDeg = c.destination[2] * reach;
      c.wristDeg = c.destination[3] * reach;
      c.yawDeg = c.destination[4] * reach;
      c.spinDeg = c.destination[5] * reach;
    } else {
      solveCoreSideIk(c);
    }

    if ((c.manualTracksMask & 1) === 0) {
      c.liftMm =
        c.level >= 2
          ? 100 * smoothCurve(t, 3.6, 1.0) * (1 - smoothCurve(t, confirm + 2.6, 0.6))
          : 0;
    }
    if ((c.manualTracksMask & 2) === 0) {
      c.pitchDeg =
        c.level >= 3
          ? 90 * smoothCurve(t, 4.8, 1.15) * (1 - smoothCurve(t, confirm + 2.0, 0.6))
          : 0;
    }
    if ((c.manualTracksMask & 4) === 0) {
      c.rollDeg =
        c.level >= 3
          ? c.targetDeg * smoothCurve(t, 6.2, 1.1) * (1 - smoothCurve(t, confirm + 1.4, 0.6))
          : 0;
    }
  }

  if (t >= confirm + 3.2) {
    Object.assign(c, createCoreSide(c.team));
    return true;
  }
  if (t >= confirm) c.stage = 8;
  else if (t < 1.8) c.stage = 1;
  else if (t < 3.4) c.stage = 2;
  else if (c.level === 1 || c.liftMm < 99.999) c.stage = 3;
  else if (c.level === 2 || c.pitchDeg < 89.999) c.stage = 4;
  else if (t < 6.2) c.stage = 5;
  else c.stage = Math.abs(c.rollDeg - c.targetDeg) <= 0.5 ? 7 : 6;
  return false;
}

function advanceEnergyLights(e: EnergyLightsSideState, dt: number): void {
  if (!e.action || e.waiting) return;
  e.elapsed += dt;
  e.progress = Math.min(5, Math.floor((e.elapsed + 1e-9) / 0.8));
  e.completed = 0;
  for (let i = 0; i < e.progress; ++i) e.completed |= 1 << e.order[i];
  if (e.progress === 5) {
    e.stage = 2;
    e.action = 0;
    e.mask = 0;
    return;
  }
  e.mask = 1 << e.order[e.progress];
  if (e.action === 5) e.mask |= 1 << e.order[(e.progress + 2) % 5];
}

function isTrajectoryClearSingle(seedCore: CoreSideState): boolean {
  for (const time of [2.0, 5.99, 7.3]) {
    const probe = cloneCoreSide(seedCore);
    advanceCoreSide(probe, time);
    if (!isSingleCoreArmClear(toClearanceState(probe))) return false;
  }
  const sim = cloneCoreSide(seedCore);
  // 20 Hz trajectory verification (174 frames across 8.7s) catches all swept collisions in <2ms
  const stepDt = 1 / 20;
  for (let frame = 0; frame <= 232; ++frame) {
    if (!isSingleCoreArmClear(toClearanceState(sim))) return false;
    if (advanceCoreSide(sim, stepDt)) break;
  }
  return true;
}

function isTrajectoryClearPair(redSeed: CoreSideState, blueSeed: CoreSideState): boolean {
  for (const time of [2.0, 5.99, 7.3]) {
    const r = cloneCoreSide(redSeed);
    const b = cloneCoreSide(blueSeed);
    advanceCoreSide(r, time);
    advanceCoreSide(b, time);
    if (!areBothCoreArmsClear(toClearanceState(r), toClearanceState(b))) return false;
  }
  const r = cloneCoreSide(redSeed);
  const b = cloneCoreSide(blueSeed);
  const stepDt = 1 / 20;
  for (let frame = 0; frame <= 232; ++frame) {
    if (!areBothCoreArmsClear(toClearanceState(r), toClearanceState(b))) return false;
    const rDone = advanceCoreSide(r, stepDt);
    const bDone = advanceCoreSide(b, stepDt);
    if (rDone && bDone) break;
  }
  return true;
}

export class ArenaPropController {
  private readonly rng: () => number;
  private propRevision = 0;
  private manualOverrideMask = 0;
  private energySpec: 0 | 1 = 0;
  private energyRunning = true;
  private energyReverse = false;
  private energyAngleRad = 0;
  private energyTimeSec = 0;
  private energyActiveTeam: 'none' | ArenaPropTeamSide = 'none';
  private difficulty: 0 | 1 | 2 | 3 = 0;

  private base: [BaseSideState, BaseSideState] = [createBaseSide(), createBaseSide()];
  private station: [StationSideState, StationSideState] = [createStationSide(), createStationSide()];
  private outpost: [OutpostSideState, OutpostSideState] = [createOutpostSide(0), createOutpostSide(1)];
  private energy: [EnergyLightsSideState, EnergyLightsSideState] = [
    createEnergyLightsSide(),
    createEnergyLightsSide(),
  ];
  private core: [CoreSideState, CoreSideState] = [createCoreSide(0), createCoreSide(1)];

  private lastSyncedOutpostOwner: [ArenaPropTeamSide | null, ArenaPropTeamSide | null] = [null, null];
  private lastSyncedOutpostRebuilds: [number, number] = [0, 0];
  private lastSyncedOutpostHp: [number | null, number | null] = [null, null];

  constructor(rng: () => number = Math.random) {
    this.rng = rng;
  }

  getManualOverrideMask(): number {
    return this.manualOverrideMask;
  }

  hasManualOverride(team: ArenaPropTeamSide, device: ArenaPropDeviceId): boolean {
    return (this.manualOverrideMask & deviceMaskBit(team, device)) !== 0;
  }

  private hasAnyEnergyOverride(): boolean {
    return (
      (this.manualOverrideMask &
        (deviceMaskBit('red', 'energy') | deviceMaskBit('blue', 'energy'))) !==
      0
    );
  }

  private markManual(team: ArenaPropTeamSide, device: ArenaPropDeviceId): void {
    this.manualOverrideMask |= deviceMaskBit(team, device);
  }

  private clearManual(team: ArenaPropTeamSide, device: ArenaPropDeviceId): void {
    this.manualOverrideMask &= ~deviceMaskBit(team, device);
  }

  /** Public helper allowing referee commands (e.g. direct HP edit / destroy-outpost) to release manual prop lock. */
  clearManualOverride(team: ArenaPropTeamSide, device: ArenaPropDeviceId): void {
    this.clearManual(team, device);
  }

  /**
   * Releases any stale manual Energy Rune override / props-console demo lights when a live
   * gameplay Power Rune selection or activation is triggered so 3D blade lights & rotation angle
   * stay 1:1 synchronized with authoritative `RefereeEngine2027`.
   */
  clearEnergyOverrideForLiveRune(): void {
    this.clearManual('red', 'energy');
    this.clearManual('blue', 'energy');
    this.energyActiveTeam = 'none';
    this.energy[0] = createEnergyLightsSide();
    this.energy[1] = createEnergyLightsSide();
  }

  resetAll(): void {
    this.manualOverrideMask = 0;
    this.energySpec = 0;
    this.energyRunning = true;
    this.energyReverse = false;
    this.energyAngleRad = 0;
    this.energyTimeSec = 0;
    this.energyActiveTeam = 'none';
    this.difficulty = 0;
    this.base = [createBaseSide(), createBaseSide()];
    this.station = [createStationSide(), createStationSide()];
    this.outpost = [createOutpostSide(0), createOutpostSide(1)];
    this.energy = [createEnergyLightsSide(), createEnergyLightsSide()];
    this.core = [createCoreSide(0), createCoreSide(1)];
    this.lastSyncedOutpostOwner = [null, null];
    this.lastSyncedOutpostRebuilds = [0, 0];
    this.lastSyncedOutpostHp = [null, null];
  }

  /** Match start / reset: resets all props and strictly closes dart station hatches (`door = 0`). */
  matchReset(): void {
    this.resetAll();
    this.station[0].door = 0;
    this.station[0].direction = 0;
    this.station[1].door = 0;
    this.station[1].direction = 0;
  }

  resetDevice(device: ArenaPropDeviceId, team: ArenaPropTeamSide): void {
    const s = teamIdx(team);
    this.clearManual(team, device);
    switch (device) {
      case 'base':
        this.base[s] = createBaseSide();
        break;
      case 'station':
        this.station[s] = createStationSide();
        break;
      case 'energy':
        this.energy[s] = createEnergyLightsSide();
        if (!this.hasAnyEnergyOverride()) {
          this.energyRunning = true;
          this.energyReverse = false;
          this.energySpec = 0;
          this.energyAngleRad = 0;
          this.energyTimeSec = 0;
          this.energyActiveTeam = 'none';
        } else if (this.energyActiveTeam === team) {
          this.energyActiveTeam = 'none';
        }
        break;
      case 'outpost':
        this.outpost[s] = createOutpostSide(s);
        break;
      case 'core':
        if (this.core[s].level === 4) {
          this.core[1 - s] = createCoreSide((1 - s) as 0 | 1);
          this.clearManual(team === 'red' ? 'blue' : 'red', 'core');
        }
        this.core[s] = createCoreSide(s);
        break;
    }
  }

  isAnimating(): boolean {
    for (let s = 0; s < 2; ++s) {
      const c = this.core[s];
      if (c.level !== 0 && (c.pauseAt <= 0 || c.elapsed + 1e-4 < c.pauseAt)) return true;
      if (!this.outpost[s].spinning && Math.abs(this.outpost[s].normalizedSpeed) > 1e-6) return true;
      if (this.base[s].direction !== 0 || this.station[s].direction !== 0) return true;
      if (this.energy[s].action !== 0 && !this.energy[s].waiting) return true;
    }
    return false;
  }

  private setOutpostSpinManual(s: 0 | 1, spinDir: ArenaPropSpinDir): void {
    const o = this.outpost[s];
    const spinning = spinDir !== 'stop';
    const reverse = spinDir === 'ccw';
    o.runTime = 5;
    o.spinning = spinning;
    o.reverse = reverse;
    // Exact Native `Outpost::setSpin` (`props.hpp:35-44`): manual stop brakes IMMEDIATELY!
    o.normalizedSpeed = spinning ? (reverse ? -1 : 1) : 0;
  }

  private sampleInt(lo: number, hi: number): number {
    const span = hi - lo + 1;
    return lo + Math.min(span - 1, Math.floor(this.rng() * span));
  }

  private sampleCoreCone(
    yawLo: number,
    yawHi: number,
    pitchLo: number,
    pitchHi: number,
  ): [number, number, number] {
    for (let guard = 0; guard < 10000; ++guard) {
      const yaw = this.sampleInt(yawLo, yawHi);
      const pitch = this.sampleInt(pitchLo, pitchHi);
      const roll = this.sampleInt(-45, 45);
      if (Math.sin(pitch * CORE_RADIANS) * Math.cos(yaw * CORE_RADIANS) > 0.505) {
        return [yaw, pitch, roll];
      }
    }
    return [0, 75, 0];
  }

  private assembleCoreDemo(side: 0 | 1, level: number): boolean {
    const otherSide = (1 - side) as 0 | 1;
    if (this.core[side].level !== 0 || (level === 4 && this.core[otherSide].level !== 0)) {
      return false;
    }

    const plan = (c: CoreSideState): boolean => {
      const rad: CorePose6 = [0, 0, 0, 0, 0, 0];
      c.residualMm = solveCoreIk(c.goal, rad, c.team);
      for (let i = 0; i < 6; ++i) c.destination[i] = rad[i] / CORE_RADIANS;
      return c.residualMm < 0.1;
    };

    // The opposite socket is over a metre away. Alternate full-range samples
    // with elevated, separated targets so the partner can reach across the base.
    const maxAttempts = level === 4 ? 64 : 512;
    for (let attempt = 0; attempt < maxAttempts; ++attempt) {
      const cooperative = level === 4 && attempt % 4 !== 0;
      const reference = level === 4 && attempt === maxAttempts - 1;
      const own = createCoreSide(side);
      own.level = level;
      if (reference) {
        // A reachable pair for exhausted samplers. Both arms still pass the
        // same IK residual, single-arm and swept pair clearance checks below.
        own.goal = [-98, 132, 675, 52, 90, -42];
        own.targetDeg = -10;
      } else {
        own.goal = cooperative
          ? [this.sampleInt(-100, -80), this.sampleInt(100, 160), this.sampleInt(690, 700), 0, 90, 0]
          : [this.sampleInt(-100, 0), this.sampleInt(100, 300), this.sampleInt(500, 700), 0, 90, 0];
        if (level >= 2) {
          const orientation = cooperative
            ? this.sampleCoreCone(-55, 55, 80, 90)
            : this.sampleCoreCone(-90, 90, 0, 90);
          [own.goal[3], own.goal[4], own.goal[5]] = orientation;
        }
        if (level >= 3) own.targetDeg = this.sampleInt(-6, 18) * 5;
      }
      if (!plan(own)) continue;

      if (level < 4) {
        const redCand = side === 0 ? own : this.core[0];
        const blueCand = side === 1 ? own : this.core[1];
        if (!isTrajectoryClearPair(redCand, blueCand)) continue;
        this.core[side] = own;
        advanceCoreSide(this.core[side], 0);
        return true;
      }

      if (!isTrajectoryClearSingle(own)) continue;
      for (let sub = 0; sub < (reference ? 1 : 8); ++sub) {
        const other = cloneCoreSide(own);
        other.team = otherSide;
        other.partner = true;
        other.targetDeg = reference ? 0 : this.sampleInt(-6, 18) * 5;
        const gap = reference ? 397 : this.sampleInt(cooperative ? 355 : 250, 400);
        for (let i = 0; i < 2; ++i) {
          const axis = i ? CORE_LOCAL_Y[side] : CORE_LOCAL_X[side];
          let delta = 0;
          for (let j = 0; j < 3; ++j) {
            delta += 1000 * (CORE_SOCKET_FACE[side][j] - CORE_SOCKET_FACE[otherSide][j]) * axis[j];
          }
          other.goal[i] = (i ? 400 + gap : -400) - own.goal[i] - delta;
        }
        const [partnerYaw, partnerPitch, partnerRoll] = reference
          ? [58, 88, -8]
          : this.sampleCoreCone(cooperative ? 57 : 30, 59, cooperative ? 87 : 65, 90);
        other.goal[3] = -180 + partnerYaw;
        other.goal[4] = partnerPitch;
        other.goal[5] = partnerRoll;
        if (!plan(other)) continue;

        const otherPeak = cloneCoreSide(other);
        advanceCoreSide(otherPeak, 2.0);
        if (!isSingleCoreArmClear(toClearanceState(otherPeak))) continue;

        const redCand = side === 0 ? own : other;
        const blueCand = side === 1 ? own : other;
        if (!isTrajectoryClearPair(redCand, blueCand)) continue;

        this.core[side] = own;
        this.core[otherSide] = other;
        advanceCoreSide(this.core[0], 0);
        advanceCoreSide(this.core[1], 0);
        return true;
      }
    }
    return false;
  }

  private startEnergyDemo(team: ArenaPropTeamSide, automatic: boolean, isLarge?: boolean): void {
    const s = teamIdx(team);
    const e = this.energy[s];
    if (e.action !== 0) return;

    const large = isLarge ?? this.energySpec === 1;
    this.energySpec = large ? 1 : 0;
    this.energyRunning = true;
    this.energyActiveTeam = team;
    // Clear opposite side's active lights so only the selected team face lights up
    const opp = this.energy[1 - s];
    opp.custom = false;
    opp.action = 0;
    opp.waiting = false;
    opp.awaitingResetStep = false;
    opp.stage = 0;
    opp.mask = 0;
    opp.completed = 0;
    opp.progress = 0;

    // Fisher-Yates shuffle of [0..4] for fresh random blade order
    const order: [number, number, number, number, number] = [0, 1, 2, 3, 4];
    for (let i = 4; i > 0; --i) {
      const j = Math.min(i, Math.floor(this.rng() * (i + 1)));
      const tmp = order[i];
      order[i] = order[j];
      order[j] = tmp;
    }
    e.order = order;
    e.custom = false;
    e.large = large;
    e.elapsed = 0;
    e.progress = 0;
    e.completed = 0;
    e.stage = 1;
    e.action = large ? 5 : 4;
    e.mask = (1 << order[0]) | (large ? 1 << order[2] : 0);
    e.waiting = !automatic;
    e.awaitingResetStep = false;
    this.markManual(team, 'energy');
  }

  /**
   * Executes a single atomic Native-parity prop command.
   * Returns an optional referee HP commit action if the command should sync HP to `RefereeEngine2027`.
   */
  applyCommand(
    cmd: ArenaPropCommand,
  ): { refereeAction?: string; refereeValue?: number } {
    switch (cmd.type) {
      case 'resetAll':
        this.resetAll();
        return {};

      case 'resetDevice':
        this.resetDevice(cmd.device, cmd.team);
        if (cmd.device === 'base') {
          return {
            refereeAction: cmd.team === 'blue' ? 'set-blue-base-hp' : 'set-red-base-hp',
            refereeValue: 10000,
          };
        }
        if (cmd.device === 'outpost') {
          return {
            refereeAction: cmd.team === 'blue' ? 'set-blue-outpost-hp' : 'set-red-outpost-hp',
            refereeValue: 1000,
          };
        }
        return {};

      case 'setBaseHp': {
        const s = teamIdx(cmd.team);
        const hp = Math.round(clamp(cmd.hp, 0, 10000));
        if (cmd.commit === false) {
          // Native ArenaProps.cs:60-93 PREVIEW_HP: drag preview only — never locks manual override or mutates referee!
          this.base[s].hpPreview = hp;
          this.base[s].hpPreviewRemainingSec = 1.5;
          return {};
        }
        this.base[s].hpPreview = null;
        this.base[s].hpPreviewRemainingSec = 0;
        this.base[s].hp = hp;
        if (cmd.commit) {
          return {
            refereeAction: cmd.team === 'blue' ? 'set-blue-base-hp' : 'set-red-base-hp',
            refereeValue: hp,
          };
        }
        return {};
      }

      case 'setBaseOpening': {
        const s = teamIdx(cmd.team);
        this.base[s].opening = clamp(cmd.opening, 0, 1);
        this.base[s].direction = 0;
        this.markManual(cmd.team, 'base');
        return {};
      }

      case 'setBaseOpenSmooth': {
        const s = teamIdx(cmd.team);
        const target = cmd.open ? 1 : 0;
        this.base[s].direction =
          Math.abs(this.base[s].opening - target) < 1e-6 ? 0 : cmd.open ? 1 : -1;
        this.markManual(cmd.team, 'base');
        return {};
      }

      case 'setBaseCrownOffsetMm': {
        const s = teamIdx(cmd.team);
        this.base[s].offsetMm = clamp(cmd.offsetMm, -280, 280);
        this.markManual(cmd.team, 'base');
        return {};
      }

      case 'setStationDoor': {
        const s = teamIdx(cmd.team);
        this.station[s].door = clamp(cmd.door, 0, 1);
        this.station[s].direction = 0;
        this.markManual(cmd.team, 'station');
        return {};
      }

      case 'setStationDoorSmooth': {
        const s = teamIdx(cmd.team);
        const target = cmd.open ? 1 : 0;
        this.station[s].direction =
          Math.abs(this.station[s].door - target) < 1e-6 ? 0 : cmd.open ? 1 : -1;
        this.markManual(cmd.team, 'station');
        return {};
      }

      case 'setOutpostHp': {
        const s = teamIdx(cmd.team);
        const hp = Math.round(clamp(cmd.hp, 0, 1000));
        if (cmd.commit === false) {
          // Native ArenaProps.cs:60-93 PREVIEW_HP: drag preview only — never brakes outpost or locks manual override!
          this.outpost[s].hpPreview = hp;
          this.outpost[s].hpPreviewRemainingSec = 1.5;
          return {};
        }
        this.outpost[s].hpPreview = null;
        this.outpost[s].hpPreviewRemainingSec = 0;
        this.outpost[s].hp = hp;
        // Native props.cpp:122 + RoomCombat.cs:183: programmatic 0 HP smoothly brakes over 1.5s & releases manual lock
        if (hp <= 0) {
          this.outpost[s].spinning = false;
          this.clearManual(cmd.team, 'outpost');
        }
        if (cmd.commit) {
          return {
            refereeAction: cmd.team === 'blue' ? 'set-blue-outpost-hp' : 'set-red-outpost-hp',
            refereeValue: hp,
          };
        }
        return {};
      }

      case 'setOutpostSpin': {
        const s = teamIdx(cmd.team);
        this.setOutpostSpinManual(s, cmd.spinDir);
        this.markManual(cmd.team, 'outpost');
        return {};
      }

      case 'setOutpostBrakeSmooth': {
        const s = teamIdx(cmd.team);
        this.outpost[s].spinning = false;
        this.markManual(cmd.team, 'outpost');
        return {};
      }

      case 'setOutpostSpeed': {
        const s = teamIdx(cmd.team);
        this.outpost[s].speedRadS = clamp(cmd.speedRadS, 0, 5.0);
        this.markManual(cmd.team, 'outpost');
        return {};
      }

      case 'setOutpostAngle': {
        const s = teamIdx(cmd.team);
        this.outpost[s].angleRad = cmd.angleRad;
        // Manual angle drag MUST brake immediately (props.cpp:494)
        this.setOutpostSpinManual(s, 'stop');
        this.markManual(cmd.team, 'outpost');
        return {};
      }

      case 'setOutpostOwner': {
        const s = teamIdx(cmd.team);
        this.outpost[s].owner = cmd.owner;
        this.markManual(cmd.team, 'outpost');
        return {};
      }

      case 'setEnergySpec': {
        this.energySpec = cmd.isLarge ? 1 : 0;
        const s = teamIdx(cmd.team);
        this.energy[s].large = cmd.isLarge;
        this.markManual(cmd.team, 'energy');
        return {};
      }

      case 'setEnergyMotion': {
        const s = teamIdx(cmd.team);
        this.energyRunning = cmd.spinDir !== 'stop';
        if (cmd.spinDir !== 'stop') {
          this.energyReverse = (cmd.spinDir === 'ccw') !== (s === 1);
        }
        this.markManual(cmd.team, 'energy');
        return {};
      }

      case 'setEnergyTeam': {
        if (cmd.team === 'none') {
          this.energyActiveTeam = 'none';
          this.energy[0] = createEnergyLightsSide();
          this.energy[1] = createEnergyLightsSide();
          this.markManual('red', 'energy');
          this.markManual('blue', 'energy');
        } else {
          this.energyActiveTeam = cmd.team;
          this.markManual(cmd.team, 'energy');
        }
        return {};
      }

      case 'setEnergyBlades': {
        const s = teamIdx(cmd.team);
        const lit = cmd.litMask & 0x1f;
        const locked = cmd.lockedMask & 0x1f;
        const e = this.energy[s];
        e.action = 0;
        e.waiting = false;
        e.awaitingResetStep = false;
        e.custom = true;
        e.customLitMask = lit | locked;
        e.customLockedMask = locked;
        let lockedCount = 0;
        for (let i = 0; i < 5; ++i) {
          if ((locked & (1 << i)) !== 0) lockedCount += 1;
        }
        e.progress = lockedCount;
        e.stage = locked === 0x1f ? 2 : (lit | locked) !== 0 ? 1 : 0;
        this.energyActiveTeam = (lit | locked) !== 0 ? cmd.team : 'none';
        this.markManual(cmd.team, 'energy');
        return {};
      }

      case 'energyStep': {
        const s = teamIdx(cmd.team);
        const e = this.energy[s];
        if (e.awaitingResetStep) {
          // 5/5 completed -> click Reset -> back to standby dark!
          this.energy[s] = createEnergyLightsSide();
          this.energyActiveTeam = 'none';
          this.markManual(cmd.team, 'energy');
          return {};
        }
        if (e.action !== 0 && e.waiting) {
          // Next step in step mode (props.cpp:270-277)
          e.waiting = false;
          advanceEnergyLights(e, 0.8);
          if (e.stage === 2) {
            e.awaitingResetStep = true;
            e.waiting = false;
          } else {
            e.waiting = e.action !== 0;
          }
          return {};
        }
        if (e.action !== 0) return {}; // Auto demo already playing
        this.startEnergyDemo(cmd.team, false, cmd.isLarge);
        return {};
      }

      case 'energyAuto': {
        const s = teamIdx(cmd.team);
        const e = this.energy[s];
        if (e.awaitingResetStep) {
          // Already 5/5 complete -> reset and start fresh auto demo
          this.energy[s] = createEnergyLightsSide();
        }
        if (e.action !== 0 && e.waiting) {
          // Resume auto mid-way from step mode (props.cpp:290-294)
          e.waiting = false;
          return {};
        }
        if (e.action !== 0) return {};
        this.startEnergyDemo(cmd.team, true, cmd.isLarge);
        return {};
      }

      case 'setCoreDifficulty': {
        this.difficulty = clamp(Math.round(cmd.difficulty), 0, 3) as 0 | 1 | 2 | 3;
        return {};
      }

      case 'coreStep': {
        const s = teamIdx(cmd.team);
        if (cmd.difficulty !== undefined) {
          this.difficulty = clamp(Math.round(cmd.difficulty), 0, 3) as 0 | 1 | 2 | 3;
        }
        const c = this.core[s];
        if (c.level !== 0) {
          if (c.pauseAt > 0 && c.elapsed >= c.pauseAt - 1e-6) {
            for (const arm of this.core) {
              if (arm.team !== s && arm.level !== 4) continue;
              if (arm.stage === 2) arm.pauseAt = 3.4;
              else if (arm.stage === 3 && arm.level >= 2) arm.pauseAt = 4.6;
              else if (arm.stage === 4 && arm.level >= 3) arm.pauseAt = 5.95;
              else if (arm.stage === 5) arm.pauseAt = 7.3;
              else {
                arm.pauseAt = 0;
                arm.elapsed = arm.level === 1 ? 4.0 : arm.level === 2 ? 5.2 : 8.4;
              }
            }
          }
          return {};
        }
        const lvl = this.difficulty + 1;
        if (this.assembleCoreDemo(s, lvl)) {
          for (const arm of this.core) {
            if (arm.team === s || arm.level === 4) arm.pauseAt = 1.8;
          }
          this.markManual(cmd.team, 'core');
          if (lvl === 4) this.markManual(cmd.team === 'red' ? 'blue' : 'red', 'core');
        }
        return {};
      }

      case 'coreAuto': {
        const s = teamIdx(cmd.team);
        if (cmd.difficulty !== undefined) {
          this.difficulty = clamp(Math.round(cmd.difficulty), 0, 3) as 0 | 1 | 2 | 3;
        }
        const c = this.core[s];
        if (c.level !== 0) {
          if (c.pauseAt > 0) {
            for (const arm of this.core) {
              if (arm.team === s || arm.level === 4) arm.pauseAt = 0;
            }
          }
          return {};
        }
        const lvl = this.difficulty + 1;
        if (this.assembleCoreDemo(s, lvl)) {
          this.markManual(cmd.team, 'core');
          if (lvl === 4) this.markManual(cmd.team === 'red' ? 'blue' : 'red', 'core');
        }
        return {};
      }

      case 'setCoreTarget': {
        const s = teamIdx(cmd.team);
        const deg = Math.round(clamp(cmd.targetDeg, -90, 90) / 5) * 5;
        this.core[s].targetDeg = deg;
        if (this.core[s].level !== 0) advanceCoreSide(this.core[s], 0);
        this.markManual(cmd.team, 'core');
        return {};
      }

      case 'setCorePose': {
        const s = teamIdx(cmd.team);
        const c = this.core[s];
        const idx = cmd.index;
        const clamped = clamp(cmd.value, CORE_POSE_LOWER[idx], CORE_POSE_UPPER[idx]);
        c.pose[idx] = clamped;
        c.goal[idx] = clamped;
        c.manualPose = true;
        c.directJointsOverride = false;
        solveCoreSideIk(c);
        if (c.level !== 0) advanceCoreSide(c, 0);
        this.markManual(cmd.team, 'core');
        return {};
      }

      case 'setCoreJoints': {
        const s = teamIdx(cmd.team);
        const c = this.core[s];
        c.directJointsOverride = true;
        if (typeof cmd.turnDeg === 'number' && Number.isFinite(cmd.turnDeg)) {
          c.turnDeg = clamp(cmd.turnDeg, -180, 180);
        }
        if (cmd.joints) {
          if (typeof cmd.joints.shoulder === 'number') c.shoulderDeg = cmd.joints.shoulder;
          if (typeof cmd.joints.elbow === 'number') c.elbowDeg = cmd.joints.elbow;
          if (typeof cmd.joints.wrist === 'number') c.wristDeg = cmd.joints.wrist;
          if (typeof cmd.joints.yaw === 'number') c.yawDeg = cmd.joints.yaw;
          if (typeof cmd.joints.spin === 'number') c.spinDeg = cmd.joints.spin;
          if (typeof cmd.joints.roll === 'number') {
            c.rollDeg = cmd.joints.roll;
            c.manualTracksMask |= 4;
          }
          if (typeof cmd.joints.lift === 'number') {
            c.liftMm = cmd.joints.lift;
            c.manualTracksMask |= 1;
          }
          if (typeof cmd.joints.pitch === 'number') {
            c.pitchDeg = cmd.joints.pitch;
            c.manualTracksMask |= 2;
          }
        }
        if (c.level !== 0) advanceCoreSide(c, 0);
        this.markManual(cmd.team, 'core');
        return {};
      }
    }
  }

  /**
   * Translates a partial `RenderPropState` override (from `applyPropOverride` or scoreboard edit)
   * into per-device authoritative mutations without clobbering untouched devices!
   */
  applyRenderPropPatch(patch: Partial<RenderPropState>): Array<{ refereeAction: string; refereeValue: number }> {
    const refCommits: Array<{ refereeAction: string; refereeValue: number }> = [];
    const collect = (res: { refereeAction?: string; refereeValue?: number }) => {
      if (res.refereeAction !== undefined && res.refereeValue !== undefined) {
        refCommits.push({ refereeAction: res.refereeAction, refereeValue: res.refereeValue });
      }
    };

    if (typeof patch.redBaseHp === 'number') {
      collect(this.applyCommand({ type: 'setBaseHp', team: 'red', hp: patch.redBaseHp, commit: true }));
    }
    if (typeof patch.blueBaseHp === 'number') {
      collect(this.applyCommand({ type: 'setBaseHp', team: 'blue', hp: patch.blueBaseHp, commit: true }));
    }
    if (typeof patch.redBaseOpening === 'number') {
      this.applyCommand({ type: 'setBaseOpening', team: 'red', opening: patch.redBaseOpening });
    }
    if (typeof patch.blueBaseOpening === 'number') {
      this.applyCommand({ type: 'setBaseOpening', team: 'blue', opening: patch.blueBaseOpening });
    }
    if (typeof patch.redBaseCrownOffsetMm === 'number') {
      this.applyCommand({
        type: 'setBaseCrownOffsetMm',
        team: 'red',
        offsetMm: patch.redBaseCrownOffsetMm,
      });
    }
    if (typeof patch.blueBaseCrownOffsetMm === 'number') {
      this.applyCommand({
        type: 'setBaseCrownOffsetMm',
        team: 'blue',
        offsetMm: patch.blueBaseCrownOffsetMm,
      });
    }

    if (typeof patch.redOutpostHp === 'number') {
      collect(
        this.applyCommand({ type: 'setOutpostHp', team: 'red', hp: patch.redOutpostHp, commit: true }),
      );
    }
    if (typeof patch.blueOutpostHp === 'number') {
      collect(
        this.applyCommand({ type: 'setOutpostHp', team: 'blue', hp: patch.blueOutpostHp, commit: true }),
      );
    }
    if (patch.redOutpostOwner === 'red' || patch.redOutpostOwner === 'blue') {
      this.applyCommand({ type: 'setOutpostOwner', team: 'red', owner: patch.redOutpostOwner });
    }
    if (patch.blueOutpostOwner === 'red' || patch.blueOutpostOwner === 'blue') {
      this.applyCommand({ type: 'setOutpostOwner', team: 'blue', owner: patch.blueOutpostOwner });
    }
    if (typeof patch.redOutpostAngleRad === 'number') {
      this.applyCommand({ type: 'setOutpostAngle', team: 'red', angleRad: patch.redOutpostAngleRad });
    }
    if (typeof patch.blueOutpostAngleRad === 'number') {
      this.applyCommand({
        type: 'setOutpostAngle',
        team: 'blue',
        angleRad: patch.blueOutpostAngleRad,
      });
    }

    if (typeof patch.stationDoorOpenRed === 'number') {
      this.applyCommand({ type: 'setStationDoor', team: 'red', door: patch.stationDoorOpenRed });
    }
    if (typeof patch.stationDoorOpenBlue === 'number') {
      this.applyCommand({ type: 'setStationDoor', team: 'blue', door: patch.stationDoorOpenBlue });
    }

    if (typeof patch.powerRuneLargeMode === 'boolean') {
      const targetTeam = patch.powerRuneTeam === 'blue' ? 'blue' : 'red';
      this.applyCommand({ type: 'setEnergySpec', team: targetTeam, isLarge: patch.powerRuneLargeMode });
    }
    if (typeof patch.powerRuneAngleRad === 'number') {
      this.energyAngleRad = patch.powerRuneAngleRad;
      this.energyRunning = false;
      this.markManual(patch.powerRuneTeam === 'blue' ? 'blue' : 'red', 'energy');
    }
    if (
      patch.powerRuneTeam !== undefined ||
      typeof patch.powerRuneLitMask === 'number' ||
      typeof patch.powerRuneLockedMask === 'number'
    ) {
      if (patch.powerRuneTeam === 'none') {
        this.applyCommand({ type: 'setEnergyTeam', team: 'none' });
      } else {
        const team: ArenaPropTeamSide =
          patch.powerRuneTeam === 'blue' ||
          (patch.powerRuneTeam === undefined && this.energyActiveTeam === 'blue')
            ? 'blue'
            : 'red';
        const cur = this.energy[teamIdx(team)];
        const lit =
          typeof patch.powerRuneLitMask === 'number'
            ? patch.powerRuneLitMask
            : cur.custom
              ? cur.customLitMask
              : cur.mask | cur.completed;
        const locked =
          typeof patch.powerRuneLockedMask === 'number'
            ? patch.powerRuneLockedMask
            : cur.custom
              ? cur.customLockedMask
              : cur.stage === 2
                ? 0x1f
                : cur.completed;
        this.applyCommand({ type: 'setEnergyBlades', team, litMask: lit, lockedMask: locked });
      }
    }

    if (typeof patch.redCoreTargetDeg === 'number') {
      this.applyCommand({
        type: 'setCoreTarget',
        team: 'red',
        targetDeg: patch.redCoreTargetDeg,
      });
    }
    if (typeof patch.blueCoreTargetDeg === 'number') {
      this.applyCommand({
        type: 'setCoreTarget',
        team: 'blue',
        targetDeg: patch.blueCoreTargetDeg,
      });
    }
    if (typeof patch.redCoreTurnDeg === 'number' || patch.redCoreJoints !== undefined) {
      this.applyCommand({
        type: 'setCoreJoints',
        team: 'red',
        turnDeg: patch.redCoreTurnDeg,
        joints: patch.redCoreJoints,
      });
    }
    if (typeof patch.blueCoreTurnDeg === 'number' || patch.blueCoreJoints !== undefined) {
      this.applyCommand({
        type: 'setCoreJoints',
        team: 'blue',
        turnDeg: patch.blueCoreTurnDeg,
        joints: patch.blueCoreJoints,
      });
    }

    return refCommits;
  }

  /**
   * Synchronizes non-overridden devices with `RefereeEngine2027` and advances all prop physics/animations
   * at authoritative `1.0x worldDtSec` (exact 1:1 Native `PropState::advance` + `ArenaProps.cs`).
   */
  step(arenaId: ArenaId, worldDtSec: number, referee: RefereeEngine2027): void {
    if (arenaId !== 'rmuc2027_7v7' || worldDtSec <= 0 || !Number.isFinite(worldDtSec)) return;

    const snap = referee.getArenaPropState();
    const redOwner = referee.getOutpostOwner('red');
    const blueOwner = referee.getOutpostOwner('blue');

    // 1. Sync un-overridden Referee state before integrating dt
    for (let s = 0 as 0 | 1; s < 2; s = (s + 1) as 0 | 1) {
      const team: ArenaPropTeamSide = s === 0 ? 'red' : 'blue';
      const manualBase = this.hasManualOverride(team, 'base');
      const manualOutpost = this.hasManualOverride(team, 'outpost');

      // Expire temporary 1.5s drag HP previews (Native ArenaProps.cs:67-71)
      if (this.base[s].hpPreview !== null) {
        this.base[s].hpPreviewRemainingSec -= worldDtSec;
        if (this.base[s].hpPreviewRemainingSec <= 0) {
          this.base[s].hpPreview = null;
          this.base[s].hpPreviewRemainingSec = 0;
        }
      }
      if (this.outpost[s].hpPreview !== null) {
        this.outpost[s].hpPreviewRemainingSec -= worldDtSec;
        if (this.outpost[s].hpPreviewRemainingSec <= 0) {
          this.outpost[s].hpPreview = null;
          this.outpost[s].hpPreviewRemainingSec = 0;
        }
      }

      // Base HP always follows authoritative Referee HP (Native ArenaProps.cs:225); manualBase only locks petals/crown.
      const refBaseHp = s === 0 ? snap.redBaseHp : snap.blueBaseHp;
      this.base[s].hp = refBaseHp;
      if (!manualBase) {
        const refOpen = (referee.openBaseBitmask & (1 << s)) !== 0;
        if (refOpen && this.base[s].opening < 1) {
          this.base[s].direction = 1;
        } else if (!refOpen && this.base[s].opening > 0 && this.base[s].direction >= 0) {
          this.base[s].direction = -1;
        }
      }

      const refOutpostHp = s === 0 ? snap.redOutpostHp : snap.blueOutpostHp;
      const refOwner = s === 0 ? redOwner : blueOwner;
      const refRebuilds = s === 0 ? (snap.redOutpostRebuilds ?? 0) : (snap.blueOutpostRebuilds ?? 0);
      const prevOwner = this.lastSyncedOutpostOwner[s];
      const prevRebuilds = this.lastSyncedOutpostRebuilds[s];
      const prevHp = this.lastSyncedOutpostHp[s];

      const ownerFlipped =
        (prevOwner !== null && prevOwner !== refOwner) ||
        (prevOwner === null && refOwner !== team);
      const rebuildsChanged = refRebuilds !== prevRebuilds;
      const destroyedByReferee =
        refOutpostHp <= 0 && (prevHp !== null ? prevHp > 0 : this.outpost[s].hp > 0);

      // Exact Native ArenaProps.cs:195: rebuilt, stopped, or enemy-owned outposts stay stopped in ALL phases
      // (Practice NotStarted / Preparation / SelfCheck / Countdown AND Match InProgress)!
      const refStopped =
        refRebuilds > 0 ||
        referee.isOutpostRotationStopped(team) ||
        refOwner !== team;

      this.outpost[s].hp = refOutpostHp;
      if (ownerFlipped || rebuildsChanged || destroyedByReferee) {
        this.outpost[s].hpPreview = null;
        this.outpost[s].hpPreviewRemainingSec = 0;
      }

      if (!manualOutpost) {
        this.outpost[s].owner = refOwner;
        if (refStopped || refOutpostHp <= 0) {
          // Programmatic brake -> smoothly decelerates over 1.5s!
          this.outpost[s].spinning = false;
        } else {
          const inMatch = referee.currentStage === MATCH_STAGE.InProgress;
          this.outpost[s].spinning = inMatch || referee.currentStage === MATCH_STAGE.NotStarted;
          const runeDir = referee.getRuneMotion().direction;
          this.outpost[s].reverse = inMatch ? runeDir < 0 : false;
        }
      } else if (ownerFlipped || rebuildsChanged || destroyedByReferee) {
        // Native RoomCombat.cs:183,513 + ArenaProps.cs:156-157: destruction, owner flip, or rebuild clears manual lock
        // and syncs rebuilt enemy 500 HP + color + brake state in both Practice and Match modes.
        this.clearManual(team, 'outpost');
        this.outpost[s].owner = refOwner;
        if (refStopped || refOutpostHp <= 0) {
          this.outpost[s].spinning = false;
        }
      }

      this.lastSyncedOutpostOwner[s] = refOwner;
      this.lastSyncedOutpostRebuilds[s] = refRebuilds;
      this.lastSyncedOutpostHp[s] = refOutpostHp;
    }

    // 2. Energy Rune kinematics (Native `props.cpp:109-116` + `ArenaProps.cs:124-126`):
    // RMUC 2027 Power Rune spins continuously at pi/3 rad/s (10 RPM) during standby/match and
    // pauses during Paused/Settlement. Follow authoritative Referee angle & direction whenever
    // energy is not manually overridden so activation never snaps angle or reverses phase.
    if (!this.hasAnyEnergyOverride()) {
      const pausedOrFinished =
        referee.currentStage === MATCH_STAGE.Paused ||
        referee.currentStage === MATCH_STAGE.Settlement;
      this.energyAngleRad = snap.rune.angleRad;
      this.energyRunning = !pausedOrFinished && !snap.rune.isStopped;
      this.energyReverse = referee.getRuneMotion().direction < 0;
    } else if (this.energyRunning) {
      const large = this.energySpec === 1;
      const freq = large ? 1.942 : 0;
      const amp = 0.9;
      const delta =
        freq <= 0
          ? (worldDtSec * Math.PI) / 3.0
          : (2.09 - amp) * worldDtSec +
            (amp / freq) *
              (Math.cos(freq * this.energyTimeSec) -
                Math.cos(freq * (this.energyTimeSec + worldDtSec)));
      this.energyAngleRad = (this.energyAngleRad + (this.energyReverse ? -delta : delta)) % TWO_PI;
      this.energyTimeSec += worldDtSec;
    }

    // 3. Per-side prop integration
    for (let s = 0 as 0 | 1; s < 2; s = (s + 1) as 0 | 1) {
      advanceEnergyLights(this.energy[s], worldDtSec);

      const nextBase = advanceSlide(this.base[s].opening, this.base[s].direction, worldDtSec);
      this.base[s].opening = nextBase.value;
      this.base[s].direction = nextBase.direction as -1 | 0 | 1;

      const nextDoor = advanceSlide(this.station[s].door, this.station[s].direction, worldDtSec);
      this.station[s].door = nextDoor.value;
      this.station[s].direction = nextDoor.direction as -1 | 0 | 1;
      referee.setDartGate(s === 0 ? 'red' : 'blue', this.station[s].door >= 1 - 1e-6);

      const o = this.outpost[s];
      if (o.hp <= 0) o.spinning = false;
      if (o.spinning) {
        const dir = o.reverse ? -1 : 1;
        const ramp = Math.min(worldDtSec, Math.max(0, 5 - o.runTime));
        const dist = (ramp * (o.runTime + 0.5 * ramp)) / 5 + (worldDtSec - ramp);
        o.runTime = Math.min(5, o.runTime + worldDtSec);
        o.normalizedSpeed = (dir * o.runTime) / 5;
        o.angleRad = (o.angleRad + o.speedRadS * dir * dist) % TWO_PI;
      } else if (Math.abs(o.normalizedSpeed) > 1e-9) {
        // Exact constant deceleration to exact stopping instant over 1.5s (`props.cpp:131-137`)
        const before = o.normalizedSpeed;
        const remaining = Math.abs(before) * OUTPOST_PROGRAMMATIC_BRAKE_SEC;
        const dt = Math.min(worldDtSec, remaining);
        const nextMag = Math.max(0, (remaining - dt) / OUTPOST_PROGRAMMATIC_BRAKE_SEC);
        o.normalizedSpeed = nextMag <= 1e-9 ? 0 : Math.sign(before) * nextMag;
        o.angleRad = (o.angleRad + o.speedRadS * (before + o.normalizedSpeed) * 0.5 * dt) % TWO_PI;
      }

      advanceCoreSide(this.core[s], worldDtSec);
    }
  }

  getOutpostKinematicState(team: ArenaPropTeamSide): {
    angleRad: number;
    angularSpeedRadS: number;
    hp: number;
    owner: ArenaPropTeamSide;
  } {
    const o = this.outpost[teamIdx(team)];
    return {
      angleRad: o.angleRad,
      angularSpeedRadS: o.speedRadS * o.normalizedSpeed,
      hp: o.hp,
      owner: o.owner,
    };
  }

  getBaseKinematicState(team: ArenaPropTeamSide): { opening: number; hp: number; offsetMm: number } {
    const b = this.base[teamIdx(team)];
    return { opening: b.opening, hp: b.hp, offsetMm: b.offsetMm };
  }

  toRenderPropState(matchSnap: ReturnType<RefereeEngine2027['getArenaPropState']>, referee: RefereeEngine2027): RenderPropState {
    const [redRune, blueRune] = referee.getRuneSides();
    const refActiveTeam: 'none' | 'red' | 'blue' =
      redRune.stage !== RuneStage.Idle
        ? 'red'
        : blueRune.stage !== RuneStage.Idle
          ? 'blue'
          : 'none';

    const useManualEnergy = this.hasAnyEnergyOverride();
    let powerRuneTeam: 'none' | 'red' | 'blue' = 'none';
    let powerRuneLitMask = 0;
    let powerRuneLockedMask = 0;
    let powerRuneLargeMode = this.energySpec === 1;
    let powerRuneProgress = 0;
    const powerRuneAngleRad = useManualEnergy ? this.energyAngleRad : matchSnap.rune.angleRad;

    let redPowerRuneStage = 0;
    let redPowerRuneLitMask = 0;
    let redPowerRuneLockedMask = 0;
    let redPowerRuneLargeMode = redRune.large;
    let redPowerRuneProgress = 0;
    let bluePowerRuneStage = 0;
    let bluePowerRuneLitMask = 0;
    let bluePowerRuneLockedMask = 0;
    let bluePowerRuneLargeMode = blueRune.large;
    let bluePowerRuneProgress = 0;

    if (!useManualEnergy) {
      const redBlanking = redRune.blanking > 0;
      const blueBlanking = blueRune.blanking > 0;
      redPowerRuneStage = redBlanking ? 0 : redRune.stage;
      redPowerRuneLitMask = redBlanking ? 0 : redRune.lit;
      redPowerRuneLockedMask = redBlanking ? 0 : redRune.locked;
      redPowerRuneLargeMode = redRune.large;
      redPowerRuneProgress = redRune.groups;
      bluePowerRuneStage = blueBlanking ? 0 : blueRune.stage;
      bluePowerRuneLitMask = blueBlanking ? 0 : blueRune.lit;
      bluePowerRuneLockedMask = blueBlanking ? 0 : blueRune.locked;
      bluePowerRuneLargeMode = blueRune.large;
      bluePowerRuneProgress = blueRune.groups;

      if (refActiveTeam !== 'none') {
        const activeSide = refActiveTeam === 'blue' ? blueRune : redRune;
        const blanking = activeSide.blanking > 0;
        powerRuneTeam = refActiveTeam;
        powerRuneLitMask = blanking ? 0 : activeSide.lit;
        powerRuneLockedMask = blanking ? 0 : activeSide.locked;
        powerRuneLargeMode = activeSide.large;
        powerRuneProgress = activeSide.groups;
      }
    } else if (this.energyActiveTeam !== 'none') {
      const s = teamIdx(this.energyActiveTeam);
      const e = this.energy[s];
      if (e.custom) {
        powerRuneLitMask = e.customLitMask & 0x1f;
        powerRuneLockedMask = e.customLockedMask & 0x1f;
      } else if (e.stage === 2) {
        powerRuneLitMask = 0x1f;
        powerRuneLockedMask = 0x1f;
      } else if (e.stage === 1) {
        powerRuneLitMask = (e.mask | e.completed) & 0x1f;
        powerRuneLockedMask = e.completed & 0x1f;
      }
      powerRuneTeam =
        (powerRuneLitMask | powerRuneLockedMask) !== 0 ? this.energyActiveTeam : 'none';
      powerRuneLargeMode = this.energySpec === 1 || e.large;
      powerRuneProgress = e.progress;
      if (powerRuneTeam === 'red') {
        redPowerRuneStage = powerRuneLockedMask === 0x1f ? 2 : 1;
        redPowerRuneLitMask = powerRuneLitMask;
        redPowerRuneLockedMask = powerRuneLockedMask;
        redPowerRuneLargeMode = powerRuneLargeMode;
        redPowerRuneProgress = powerRuneProgress;
      } else if (powerRuneTeam === 'blue') {
        bluePowerRuneStage = powerRuneLockedMask === 0x1f ? 2 : 1;
        bluePowerRuneLitMask = powerRuneLitMask;
        bluePowerRuneLockedMask = powerRuneLockedMask;
        bluePowerRuneLargeMode = powerRuneLargeMode;
        bluePowerRuneProgress = powerRuneProgress;
      }
    }

    const redHpBase = this.base[0].hpPreview ?? matchSnap.redBaseHp;
    const blueHpBase = this.base[1].hpPreview ?? matchSnap.blueBaseHp;
    const redHpOutpost = this.outpost[0].hpPreview ?? matchSnap.redOutpostHp;
    const blueHpOutpost = this.outpost[1].hpPreview ?? matchSnap.blueOutpostHp;
    const refRedOwner = referee.getOutpostOwner('red');
    const refBlueOwner = referee.getOutpostOwner('blue');
    const redRebuiltSinceSync =
      (matchSnap.redOutpostRebuilds ?? 0) !== this.lastSyncedOutpostRebuilds[0] ||
      (this.lastSyncedOutpostOwner[0] !== null && this.lastSyncedOutpostOwner[0] !== refRedOwner);
    const blueRebuiltSinceSync =
      (matchSnap.blueOutpostRebuilds ?? 0) !== this.lastSyncedOutpostRebuilds[1] ||
      (this.lastSyncedOutpostOwner[1] !== null && this.lastSyncedOutpostOwner[1] !== refBlueOwner);
    const redOwner =
      this.hasManualOverride('red', 'outpost') && !redRebuiltSinceSync
        ? this.outpost[0].owner
        : refRedOwner;
    const blueOwner =
      this.hasManualOverride('blue', 'outpost') && !blueRebuiltSinceSync
        ? this.outpost[1].owner
        : refBlueOwner;

    return {
      redBaseOpening: this.base[0].opening,
      blueBaseOpening: this.base[1].opening,
      redBaseHp: redHpBase,
      blueBaseHp: blueHpBase,
      redBaseCrownOffsetMm: this.base[0].offsetMm,
      blueBaseCrownOffsetMm: this.base[1].offsetMm,
      redOutpostAngleRad: this.outpost[0].angleRad,
      blueOutpostAngleRad: this.outpost[1].angleRad,
      redOutpostAngularSpeedRadS: this.outpost[0].speedRadS * this.outpost[0].normalizedSpeed,
      blueOutpostAngularSpeedRadS: this.outpost[1].speedRadS * this.outpost[1].normalizedSpeed,
      redOutpostSpinning: this.outpost[0].spinning,
      blueOutpostSpinning: this.outpost[1].spinning,
      redOutpostHp: redHpOutpost,
      blueOutpostHp: blueHpOutpost,
      redOutpostOwner: redOwner,
      blueOutpostOwner: blueOwner,
      powerRuneAngleRad,
      powerRuneDirection: !this.energyRunning ? 0 : this.energyReverse ? -1 : 1,
      powerRuneLitMask,
      powerRuneLockedMask,
      powerRuneTeam,
      powerRuneLargeMode,
      powerRuneProgress,
      redPowerRuneStage,
      redPowerRuneLitMask,
      redPowerRuneLockedMask,
      redPowerRuneLargeMode,
      redPowerRuneProgress,
      bluePowerRuneStage,
      bluePowerRuneLitMask,
      bluePowerRuneLockedMask,
      bluePowerRuneLargeMode,
      bluePowerRuneProgress,
      stationDoorOpenRed: this.station[0].door,
      stationDoorOpenBlue: this.station[1].door,
      redCoreTurnDeg: this.core[0].turnDeg,
      blueCoreTurnDeg: this.core[1].turnDeg,
      redCoreJoints: {
        shoulder: this.core[0].shoulderDeg,
        elbow: this.core[0].elbowDeg,
        wrist: this.core[0].wristDeg,
        yaw: this.core[0].yawDeg,
        spin: this.core[0].spinDeg,
        roll: this.core[0].rollDeg,
        lift: this.core[0].liftMm,
        pitch: this.core[0].pitchDeg,
      },
      blueCoreJoints: {
        shoulder: this.core[1].shoulderDeg,
        elbow: this.core[1].elbowDeg,
        wrist: this.core[1].wristDeg,
        yaw: this.core[1].yawDeg,
        spin: this.core[1].spinDeg,
        roll: this.core[1].rollDeg,
        lift: this.core[1].liftMm,
        pitch: this.core[1].pitchDeg,
      },
      redCoreStage: this.core[0].stage,
      blueCoreStage: this.core[1].stage,
      redCoreLevel: this.core[0].level,
      blueCoreLevel: this.core[1].level,
      redCoreTargetDeg: this.core[0].targetDeg,
      blueCoreTargetDeg: this.core[1].targetDeg,
      redCorePose: [...this.core[0].pose],
      blueCorePose: [...this.core[1].pose],
      redCoreColor: coreLightColors(this.core[0].stage),
      blueCoreColor: coreLightColors(this.core[1].stage),
    };
  }

  getUiSnapshot(matchSnap: MatchSnapshot, referee: RefereeEngine2027): ArenaPropUiSnapshot {
    const render = this.toRenderPropState(matchSnap, referee);
    const buildEnergySide = (s: 0 | 1) => {
      const e = this.energy[s];
      const inStepMode = (e.action !== 0 && e.waiting) || e.awaitingResetStep;
      const canStep = inStepMode;
      const locked = e.action !== 0 || e.awaitingResetStep;
      const litMask = e.custom
        ? e.customLitMask & 0x1f
        : e.stage === 2
          ? 0x1f
          : e.stage === 1
            ? (e.mask | e.completed) & 0x1f
            : 0;
      const lockedMask = e.custom
        ? e.customLockedMask & 0x1f
        : e.stage === 2
          ? 0x1f
          : e.completed & 0x1f;
      return {
        stage: e.stage,
        litMask,
        lockedMask,
        progress: e.progress,
        inStepMode,
        canStep,
        awaitingResetStep: e.awaitingResetStep,
        locked,
        stepCurrent: Math.min(5, e.progress + (e.awaitingResetStep ? 0 : 1)),
        stepTotal: 5,
      };
    };

    const buildCoreSide = (s: 0 | 1) => {
      const c = this.core[s];
      const stepTotal = c.level === 1 ? 2 : c.level === 2 ? 3 : c.level >= 3 ? 5 : 0;
      let stepCurrent = stepTotal;
      if (c.pauseAt > 0) {
        if (c.pauseAt <= 1.85) stepCurrent = 1;
        else if (c.pauseAt <= 3.45) stepCurrent = 2;
        else if (c.pauseAt <= 4.65) stepCurrent = 3;
        else if (c.pauseAt <= 5.96) stepCurrent = 4;
        else stepCurrent = 5;
      }
      const inStepMode = c.level !== 0 && c.pauseAt > 0;
      const canStep = inStepMode && c.elapsed >= c.pauseAt - 1e-6;
      return {
        level: c.level,
        stage: c.stage,
        targetDeg: c.targetDeg,
        residualMm: c.residualMm,
        pose: [...c.pose] as CorePose6,
        turnDeg: c.turnDeg,
        shoulderDeg: c.shoulderDeg,
        elbowDeg: c.elbowDeg,
        wristDeg: c.wristDeg,
        yawDeg: c.yawDeg,
        spinDeg: c.spinDeg,
        rollDeg: c.rollDeg,
        liftMm: c.liftMm,
        pitchDeg: c.pitchDeg,
        inStepMode,
        canStep,
        locked: c.level !== 0,
        stepCurrent: Math.min(stepCurrent, stepTotal),
        stepTotal,
      };
    };

    const buildOutpostSide = (s: 0 | 1) => {
      const o = this.outpost[s];
      const spinDir: ArenaPropSpinDir = !o.spinning ? 'stop' : o.reverse ? 'ccw' : 'cw';
      return {
        hp: s === 0 ? render.redOutpostHp : render.blueOutpostHp,
        owner: s === 0 ? render.redOutpostOwner : render.blueOutpostOwner,
        spinDir,
        speedRadS: o.speedRadS,
        angleRad: o.angleRad,
        angularSpeedRadS: o.speedRadS * o.normalizedSpeed,
      };
    };

    return {
      manualOverrideMask: this.manualOverrideMask,
      energySpec: this.energySpec,
      energyRunning: this.energyRunning,
      energyReverse: this.energyReverse,
      energyAngleRad: render.powerRuneAngleRad,
      energyTeam: render.powerRuneTeam,
      difficulty: this.difficulty,
      base: [
        {
          hp: render.redBaseHp,
          opening: this.base[0].opening,
          offsetMm: this.base[0].offsetMm,
          moving: this.base[0].direction !== 0,
        },
        {
          hp: render.blueBaseHp,
          opening: this.base[1].opening,
          offsetMm: this.base[1].offsetMm,
          moving: this.base[1].direction !== 0,
        },
      ],
      station: [
        { door: this.station[0].door, moving: this.station[0].direction !== 0 },
        { door: this.station[1].door, moving: this.station[1].direction !== 0 },
      ],
      outpost: [buildOutpostSide(0), buildOutpostSide(1)],
      energy: [buildEnergySide(0), buildEnergySide(1)],
      core: [buildCoreSide(0), buildCoreSide(1)],
    };
  }

  /**
   * Exports all manually overridden prop states into Desktop `0.13.0`-compatible `PropPoseStateMsg[]`
   * for unified checkpoint & anti-entropy synchronization.
   */
  exportPropStates(): PropPoseStateMsg[] {
    const out: PropPoseStateMsg[] = [];
    const rev = Math.max(1, this.propRevision);
    for (let s = 0 as 0 | 1; s < 2; s = (s + 1) as 0 | 1) {
      const team: ArenaPropTeamSide = s === 0 ? 'red' : 'blue';
      if (this.hasManualOverride(team, 'base')) {
        out.push({
          team: s,
          device: FieldDevice.BASE,
          operation: FieldOperation.EDIT,
          revision: rev,
          baseHp: Math.round(this.base[s].hp),
          baseOpening: this.base[s].opening,
          baseOffsetMm: this.base[s].offsetMm,
        });
      }
      if (this.hasManualOverride(team, 'station')) {
        out.push({
          team: s,
          device: FieldDevice.STATION,
          operation: FieldOperation.EDIT,
          revision: rev,
          stationDoor: this.station[s].door,
        });
      }
      if (this.hasManualOverride(team, 'energy')) {
        const motion = !this.energyRunning
          ? 0
          : (this.energyReverse !== (s === 1))
            ? 2
            : 1;
        out.push({
          team: s,
          device: FieldDevice.ENERGY,
          operation: FieldOperation.EDIT,
          revision: rev,
          energySpec: this.energySpec,
          energyMotion: motion,
        });
      }
      if (this.hasManualOverride(team, 'outpost')) {
        const o = this.outpost[s];
        const spin = !o.spinning ? 0 : o.reverse ? 2 : 1;
        out.push({
          team: s,
          device: FieldDevice.OUTPOST,
          operation: FieldOperation.EDIT,
          revision: rev,
          outpostHp: Math.round(o.hp),
          outpostSpin: spin,
          outpostColor: o.owner === 'blue' ? 1 : 0,
        });
      }
      if (this.hasManualOverride(team, 'core')) {
        const c = this.core[s];
        out.push({
          team: s,
          device: FieldDevice.CORE,
          operation: FieldOperation.EDIT,
          revision: rev,
          difficulty: this.difficulty,
          coreTarget: c.targetDeg,
        });
        if (c.manualPose) {
          for (let idx = 0; idx < 6; idx++) {
            out.push({
              team: s,
              device: FieldDevice.CORE,
              operation: FieldOperation.EDIT,
              revision: rev,
              difficulty: this.difficulty,
              corePoseIndex: idx,
              corePoseValue: c.pose[idx],
            });
          }
        }
      }
    }
    return out;
  }

  /**
   * Applies a single authoritative `PropPoseStateMsg` onto this controller.
   * Returns any referee HP side-effect to apply on `RefereeEngine2027`.
   */
  applyPropPoseState(prop: PropPoseStateMsg): { refereeAction?: string; refereeValue?: number } {
    if (!prop || typeof prop !== 'object') return {};
    if (typeof prop.revision === 'number' && Number.isFinite(prop.revision)) {
      this.propRevision = Math.max(this.propRevision, Math.round(prop.revision));
    } else {
      this.propRevision += 1;
    }

    const op = prop.operation ?? FieldOperation.EDIT;
    if (op === FieldOperation.RESET_ALL) {
      return this.applyCommand({ type: 'resetAll' });
    }

    const team: ArenaPropTeamSide = prop.team === 1 ? 'blue' : 'red';
    const device = prop.device ?? FieldDevice.BASE;
    const deviceId: ArenaPropDeviceId =
      device === FieldDevice.STATION
        ? 'station'
        : device === FieldDevice.ENERGY
          ? 'energy'
          : device === FieldDevice.OUTPOST
            ? 'outpost'
            : device === FieldDevice.CORE
              ? 'core'
              : 'base';

    if (op === FieldOperation.RESET_DEVICE) {
      return this.applyCommand({ type: 'resetDevice', device: deviceId, team });
    }
    if (op === FieldOperation.INTERACT_STEP || op === FieldOperation.NEXT_STEP) {
      if (deviceId === 'energy') {
        return this.applyCommand({
          type: 'energyStep',
          team,
          ...(typeof prop.energySpec === 'number' ? { isLarge: prop.energySpec === 1 } : {}),
        });
      }
      if (deviceId === 'core') {
        return this.applyCommand({
          type: 'coreStep',
          team,
          ...(typeof prop.difficulty === 'number'
            ? { difficulty: clamp(Math.round(prop.difficulty), 0, 3) as 0 | 1 | 2 | 3 }
            : {}),
        });
      }
      return {};
    }
    if (op === FieldOperation.INTERACT_AUTO || op === FieldOperation.RESUME_AUTO) {
      if (deviceId === 'energy') {
        return this.applyCommand({
          type: 'energyAuto',
          team,
          ...(typeof prop.energySpec === 'number' ? { isLarge: prop.energySpec === 1 } : {}),
        });
      }
      if (deviceId === 'core') {
        return this.applyCommand({
          type: 'coreAuto',
          team,
          ...(typeof prop.difficulty === 'number'
            ? { difficulty: clamp(Math.round(prop.difficulty), 0, 3) as 0 | 1 | 2 | 3 }
            : {}),
        });
      }
      return {};
    }

    const isPreviewOnly = op === FieldOperation.PREVIEW_HP;
    let sideEffect: { refereeAction?: string; refereeValue?: number } = {};

    if (deviceId === 'base') {
      if (typeof prop.baseHp === 'number' && Number.isFinite(prop.baseHp)) {
        sideEffect = this.applyCommand({ type: 'setBaseHp', team, hp: prop.baseHp, commit: !isPreviewOnly });
      }
      if (typeof prop.baseOpening === 'number' && Number.isFinite(prop.baseOpening)) {
        this.applyCommand({ type: 'setBaseOpening', team, opening: prop.baseOpening });
      }
      if (typeof prop.baseOffsetMm === 'number' && Number.isFinite(prop.baseOffsetMm)) {
        this.applyCommand({ type: 'setBaseCrownOffsetMm', team, offsetMm: prop.baseOffsetMm });
      }
      return sideEffect;
    }

    if (deviceId === 'station') {
      if (typeof prop.stationDoor === 'number' && Number.isFinite(prop.stationDoor)) {
        this.applyCommand({ type: 'setStationDoor', team, door: prop.stationDoor });
      }
      return {};
    }

    if (deviceId === 'energy') {
      if (typeof prop.energySpec === 'number') {
        this.applyCommand({ type: 'setEnergySpec', team, isLarge: prop.energySpec === 1 });
      }
      if (typeof prop.energyMotion === 'number') {
        const spinDir: ArenaPropSpinDir =
          prop.energyMotion === 0 ? 'stop' : prop.energyMotion === 2 ? 'ccw' : 'cw';
        this.applyCommand({ type: 'setEnergyMotion', team, spinDir });
      }
      return {};
    }

    if (deviceId === 'outpost') {
      if (typeof prop.outpostHp === 'number' && Number.isFinite(prop.outpostHp)) {
        sideEffect = this.applyCommand({ type: 'setOutpostHp', team, hp: prop.outpostHp, commit: !isPreviewOnly });
      }
      if (typeof prop.outpostSpin === 'number') {
        const spinDir: ArenaPropSpinDir =
          prop.outpostSpin === 0 ? 'stop' : prop.outpostSpin === 2 ? 'ccw' : 'cw';
        this.applyCommand({ type: 'setOutpostSpin', team, spinDir });
      }
      if (typeof prop.outpostColor === 'number') {
        this.applyCommand({ type: 'setOutpostOwner', team, owner: prop.outpostColor === 1 ? 'blue' : 'red' });
      }
      return sideEffect;
    }

    if (deviceId === 'core') {
      if (typeof prop.difficulty === 'number') {
        this.applyCommand({
          type: 'setCoreDifficulty',
          difficulty: clamp(Math.round(prop.difficulty), 0, 3) as 0 | 1 | 2 | 3,
        });
      }
      if (typeof prop.coreTarget === 'number' && Number.isFinite(prop.coreTarget)) {
        this.applyCommand({ type: 'setCoreTarget', team, targetDeg: prop.coreTarget });
      }
      if (
        typeof prop.corePoseIndex === 'number' &&
        Number.isInteger(prop.corePoseIndex) &&
        prop.corePoseIndex >= 0 &&
        prop.corePoseIndex <= 5 &&
        typeof prop.corePoseValue === 'number' &&
        Number.isFinite(prop.corePoseValue)
      ) {
        this.applyCommand({
          type: 'setCorePose',
          team,
          index: prop.corePoseIndex as 0 | 1 | 2 | 3 | 4 | 5,
          value: prop.corePoseValue,
        });
      }
      return {};
    }

    return sideEffect;
  }

  /**
   * Hydrates prop controller state from an authoritative checkpoint `PropPoseStateMsg[]` list.
   */
  hydrateFromPropStates(
    states: readonly PropPoseStateMsg[],
  ): Array<{ refereeAction: string; refereeValue: number }> {
    const commits: Array<{ refereeAction: string; refereeValue: number }> = [];
    this.resetAll();
    for (const p of states) {
      const res = this.applyPropPoseState(p);
      if (res.refereeAction !== undefined && res.refereeValue !== undefined) {
        commits.push({ refereeAction: res.refereeAction, refereeValue: res.refereeValue });
      }
    }
    return commits;
  }
}

/**
 * Encodes an `ArenaPropCommand` into a wire-compatible Desktop `0.13.0` `PropPoseStateMsg`.
 */
export function arenaPropCommandToProto(
  cmd: ArenaPropCommand,
  revision = 1,
): PropPoseStateMsg | null {
  const teamNum = (t: ArenaPropTeamSide): 0 | 1 => (t === 'blue' ? 1 : 0);
  const devNum = (d: ArenaPropDeviceId): number =>
    d === 'base'
      ? FieldDevice.BASE
      : d === 'station'
        ? FieldDevice.STATION
        : d === 'energy'
          ? FieldDevice.ENERGY
          : d === 'outpost'
            ? FieldDevice.OUTPOST
            : FieldDevice.CORE;
  const spinNum = (dir: ArenaPropSpinDir): number =>
    dir === 'stop' ? 0 : dir === 'ccw' ? 2 : 1;

  switch (cmd.type) {
    case 'resetAll':
      return { team: 0, device: FieldDevice.BASE, operation: FieldOperation.RESET_ALL, revision };
    case 'resetDevice':
      return {
        team: teamNum(cmd.team),
        device: devNum(cmd.device),
        operation: FieldOperation.RESET_DEVICE,
        revision,
      };
    case 'setBaseHp':
      return {
        team: teamNum(cmd.team),
        device: FieldDevice.BASE,
        operation: cmd.commit === false ? FieldOperation.PREVIEW_HP : FieldOperation.EDIT,
        revision,
        baseHp: Math.round(cmd.hp),
      };
    case 'setBaseOpening':
      return {
        team: teamNum(cmd.team),
        device: FieldDevice.BASE,
        operation: FieldOperation.EDIT,
        revision,
        baseOpening: cmd.opening,
      };
    case 'setBaseOpenSmooth':
      return {
        team: teamNum(cmd.team),
        device: FieldDevice.BASE,
        operation: FieldOperation.EDIT,
        revision,
        baseOpening: cmd.open ? 1 : 0,
      };
    case 'setBaseCrownOffsetMm':
      return {
        team: teamNum(cmd.team),
        device: FieldDevice.BASE,
        operation: FieldOperation.EDIT,
        revision,
        baseOffsetMm: cmd.offsetMm,
      };
    case 'setStationDoor':
      return {
        team: teamNum(cmd.team),
        device: FieldDevice.STATION,
        operation: FieldOperation.EDIT,
        revision,
        stationDoor: cmd.door,
      };
    case 'setStationDoorSmooth':
      return {
        team: teamNum(cmd.team),
        device: FieldDevice.STATION,
        operation: FieldOperation.EDIT,
        revision,
        stationDoor: cmd.open ? 1 : 0,
      };
    case 'setOutpostHp':
      return {
        team: teamNum(cmd.team),
        device: FieldDevice.OUTPOST,
        operation: cmd.commit === false ? FieldOperation.PREVIEW_HP : FieldOperation.EDIT,
        revision,
        outpostHp: Math.round(cmd.hp),
      };
    case 'setOutpostSpin':
      return {
        team: teamNum(cmd.team),
        device: FieldDevice.OUTPOST,
        operation: FieldOperation.EDIT,
        revision,
        outpostSpin: spinNum(cmd.spinDir),
      };
    case 'setOutpostBrakeSmooth':
      return {
        team: teamNum(cmd.team),
        device: FieldDevice.OUTPOST,
        operation: FieldOperation.EDIT,
        revision,
        outpostSpin: 0,
      };
    case 'setOutpostOwner':
      return {
        team: teamNum(cmd.team),
        device: FieldDevice.OUTPOST,
        operation: FieldOperation.EDIT,
        revision,
        outpostColor: teamNum(cmd.owner),
      };
    case 'setEnergySpec':
      return {
        team: teamNum(cmd.team),
        device: FieldDevice.ENERGY,
        operation: FieldOperation.EDIT,
        revision,
        energySpec: cmd.isLarge ? 1 : 0,
      };
    case 'setEnergyMotion':
      return {
        team: teamNum(cmd.team),
        device: FieldDevice.ENERGY,
        operation: FieldOperation.EDIT,
        revision,
        energyMotion: spinNum(cmd.spinDir),
      };
    case 'energyStep':
      return {
        team: teamNum(cmd.team),
        device: FieldDevice.ENERGY,
        operation: FieldOperation.INTERACT_STEP,
        revision,
        ...(cmd.isLarge !== undefined ? { energySpec: cmd.isLarge ? 1 : 0 } : {}),
      };
    case 'energyAuto':
      return {
        team: teamNum(cmd.team),
        device: FieldDevice.ENERGY,
        operation: FieldOperation.INTERACT_AUTO,
        revision,
        ...(cmd.isLarge !== undefined ? { energySpec: cmd.isLarge ? 1 : 0 } : {}),
      };
    case 'setCoreDifficulty':
      return {
        team: 0,
        device: FieldDevice.CORE,
        operation: FieldOperation.EDIT,
        revision,
        difficulty: cmd.difficulty,
      };
    case 'coreStep':
      return {
        team: teamNum(cmd.team),
        device: FieldDevice.CORE,
        operation: FieldOperation.INTERACT_STEP,
        revision,
        ...(cmd.difficulty !== undefined ? { difficulty: cmd.difficulty } : {}),
      };
    case 'coreAuto':
      return {
        team: teamNum(cmd.team),
        device: FieldDevice.CORE,
        operation: FieldOperation.INTERACT_AUTO,
        revision,
        ...(cmd.difficulty !== undefined ? { difficulty: cmd.difficulty } : {}),
      };
    case 'setCoreTarget':
      return {
        team: teamNum(cmd.team),
        device: FieldDevice.CORE,
        operation: FieldOperation.EDIT,
        revision,
        coreTarget: cmd.targetDeg,
      };
    case 'setCorePose':
      return {
        team: teamNum(cmd.team),
        device: FieldDevice.CORE,
        operation: FieldOperation.EDIT,
        revision,
        corePoseIndex: cmd.index,
        corePoseValue: cmd.value,
      };
    default:
      return null;
  }
}
