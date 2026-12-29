import type { MatchStage, RobotPowerRails, SightGraphicPrimitive } from '@/contracts';
import type { ChassisPriority, RuneMotionState, WeaponPriority } from '../types';
import { clamp } from '../math3d';
import { isHeavyId } from '../launcherSettings';
export { isHeavyId } from '../launcherSettings';
import {
  getLogisticsLambda2027,
  MatchWinReasonCode,
  RefereeBuffKind,
  RefereeBuffSource,
  RefereeTerritoryKind,
  RuneStage,
  type ArenaZone2027,
  type InfantryAttributes,
  type RuleSetConfig,
} from './RuleSet2027';

/** Runtime-safe MatchStage mirror matching `@/contracts/ISimulationSession` */
export const MATCH_STAGE = {
  NotStarted: 0 as MatchStage,
  Preparation: 1 as MatchStage,
  SelfCheck: 2 as MatchStage,
  Countdown5s: 3 as MatchStage,
  InProgress: 4 as MatchStage,
  Settlement: 5 as MatchStage,
  Paused: 6 as MatchStage,
} as const;

export const OUT_OF_COMBAT_DELAY_SECONDS = 6.0;

export interface RefereeBuffState {
  kind: RefereeBuffKind;
  value: number;
  remainingSeconds: number;
  totalSeconds: number;
  source: string;
  sourceCode: RefereeBuffSource;
  isSustainedActive: boolean;
  outpostSide?: 'red' | 'blue';
}

export interface ShotPermission {
  allowed: boolean;
  reason: string;
  fpvDisabled: boolean;
  lockRemainingSeconds: number;
}

export interface RefereeActionResult {
  accepted: boolean;
  reason: string;
  amount: number;
  delaySeconds: number;
}

export interface RefereeEvent {
  seq: number;
  timestampMs: number;
  timestampSec: number;
  code: string;
  message: string;
  severity: 'info' | 'success' | 'warn' | 'error';
  targetTeam: 0 | 1 | 2;
}

export interface RuneSideState {
  stage: RuneStage;
  large: boolean;
  noTimeout: boolean;
  inStepMode: boolean;
  autoStepRemaining: number;
  opportunities: number;
  completedLarge: number;
  lit: number;
  locked: number;
  groups: number;
  remaining: number;
  armTime: number;
  blanking: number;
  bonusExperience: number;
  rings: number[];
}

export interface TeamInternalState {
  team: 'red' | 'blue';
  gold: number;
  control: number;
  baseHp: number;
  minimumBaseHp: number;
  outpostHp: number;
  damageDealt: number;
  compensationSteps: number;
  ammoPurchased: number;
  dartWindowSeconds: number | null;
  ammoFired: number;
  firstDamageTime: number | null;
  firstShotTime: number | null;
}

export interface RobotInternalState {
  id: number;
  team: 'red' | 'blue';
  profileId: string;
  hp: number;
  maxHp: number;
  maxHpOverride: number | null;
  heat: number;
  heatLimit: number;
  heatLimitOverride: number | null;
  coolingPerSecond: number;
  coolingRateOverride: number | null;
  chassisPowerWatts: number;
  powerLimitOverride: number | null;
  customPerformanceOverride: boolean;
  measuredPowerWatts: number;
  superCapEnergyRatio: number;
  chassisCutSeconds: number;
  overpowerRemainingSeconds: number;
  ammoRemaining: number; // signed: negative means debt deducted on next supply
  ammoReserve: number;
  sentryMinutesCollected: number;
  captureSeconds: number;
  captureHoldSeconds: number;
  level: number;
  experience: number;
  participated: boolean;
  forcedLogin: boolean;
  atSupply: boolean;
  canBuyHere: boolean;
  rfidMask: bigint;
  ejected: boolean;
  yellowCards: number;
  yellowWindowSeconds: number;
  screenBlockSeconds: number;
  penaltyPercent: number;
  penaltyOffenderId: number;
  damageDealt: number;
  kills: number;
  isOnline: boolean;
  heatLockActive: boolean;
  matchLockActive: boolean;
  fireLockRemaining: number;
  fireLockTotal: number;
  heatAtLock: number;
  lastAcceptedShot: number;
  lastShotSpeedMps: number;
  respawnRemaining: number;
  respawnTotal: number;
  invulnerableRemaining: number;
  invulnerableTotal: number;
  invulnerableElapsed: number;
  invulnerableFromReadBarRespawn: boolean;
  weaknessRemaining: number;
  weaknessTotal: number;
  respawnPowerBoostRemaining: number;
  lastCombatActionTime: number | null;
  offlineDamageAccumulator: number;
  healingAccumulator: number;
  pendingAmmoDelay: number;
  pendingAmmo: number;
  pendingHealDelay: number;
  pendingHealCost: number;
  pendingHealAmount: number;
  respawnCount: number;
  chassisPriority: ChassisPriority;
  weaponPriority: WeaponPriority;
  runeHoldSeconds: number;
  buffs: RefereeBuffState[];
}

export interface ControlZoneInternal {
  id: number;
  owner: 'red' | 'blue' | null;
  redProgress: number;
  blueProgress: number;
  redActive: boolean;
  blueActive: boolean;
}

export interface TerritoryInternal {
  team: 'red' | 'blue';
  kind: RefereeTerritoryKind;
  fullOwner: 'red' | 'blue';
  temporaryOwner: 'red' | 'blue' | null;
  highGroundHolder: 'red' | 'blue' | null;
  captureProgress: number;
  fullControlProgress: number;
  redActive: boolean;
  blueActive: boolean;
}

export interface CrossingRecord {
  side: number;
  route: number;
  first: number;
  time: number;
  middle: boolean;
}

/** Shared mutable runtime state container operated on by RefereeEngine2027 submodules. */
export interface RefereeRuntimeState {
  readonly rules: RuleSetConfig;
  readonly rng: () => number;
  readonly robots: Map<number, RobotInternalState>;
  red: TeamInternalState;
  blue: TeamInternalState;
  readonly controlZones: ControlZoneInternal[];
  readonly territories: TerritoryInternal[];
  readonly pendingEvents: RefereeEvent[];
  readonly recentEvents: RefereeEvent[];
  eventSequence: number;
  customUiGraphics: readonly SightGraphicPrimitive[];
  readonly baseShields: [boolean, boolean];
  readonly rebuildCounts: [number, number];
  readonly fortressOwner: [number | null, number | null];
  readonly fortressSpent: [number, number];
  readonly enemyVisit: [number, number];
  readonly fortressQueue: RobotInternalState[];
  readonly crossings: Map<number, CrossingRecord>;
  readonly lastCard: Map<number, { side: number; card: ArenaZone2027 | null }>;
  readonly roadCooldown: Map<number, number>;
  readonly terrainAwards: Set<string>;
  stage: MatchStage;
  pausedFrom: MatchStage;
  phaseRemaining: number;
  matchElapsed: number;
  matchRemaining: number;
  fieldClockSeconds: number;
  heatAccumulator: number;
  winner: 'red' | 'blue' | null;
  winReason: MatchWinReasonCode;
  aborted: boolean;
  outpostSpinStoppedMask: number;
  openBaseMask: number;
  redScore: number;
  blueScore: number;
  currentRound: number;
  totalRounds: number;
  sequence: number;
  resetSequence: number;
  lastMuzzleSpeedMps: number;
  lastShooterRobotId: number | null;
  readonly runes: [RuneSideState, RuneSideState];
  runeMotion: RuneMotionState;
  runeGranted: number;
  runePracticeLarge: boolean;
  runeStopped: boolean;
  firstBloodClaimed: boolean;
  readonly baseLowHpNotified: [boolean, boolean];
  milestone3MinNotified: boolean;
  milestone4MinNotified: boolean;
  onSupplyDelivered?: (robotId: number, ammo: number, healHp: number) => void;
}

export function oppositeTeam(team: 'red' | 'blue'): 'red' | 'blue' {
  return team === 'red' ? 'blue' : 'red';
}

export function teamIndex(team: 'red' | 'blue'): 0 | 1 {
  return team === 'red' ? 0 : 1;
}

export function isInfantryId(id: number): boolean {
  const num = id % 100;
  return num === 3 || num === 4;
}

export function isSentryId(id: number): boolean {
  return id % 100 === 7;
}

export function isRobotAlive(robot: RobotInternalState): boolean {
  return robot.hp > 0 && !robot.ejected;
}

export function isFireLocked(robot: RobotInternalState): boolean {
  return robot.matchLockActive || robot.heatLockActive || robot.fireLockRemaining > 0;
}

export function canActivateRobot(robot: RobotInternalState): boolean {
  return robot.isOnline && isRobotAlive(robot) && robot.weaknessRemaining <= 0;
}

export function getTeamState(state: RefereeRuntimeState, team: 'red' | 'blue'): TeamInternalState {
  return team === 'red' ? state.red : state.blue;
}

export function isPracticeStage(state: RefereeRuntimeState): boolean {
  if (state.rules.isFreeRoam) return true;
  const effective = state.stage === MATCH_STAGE.Paused ? state.pausedFrom : state.stage;
  return (
    effective === MATCH_STAGE.NotStarted ||
    effective === MATCH_STAGE.Preparation ||
    effective === MATCH_STAGE.SelfCheck ||
    effective === MATCH_STAGE.Countdown5s
  );
}

/** 1:1 legacy `.NET` `MatchStateSnapshot.InMatch`: official arena in InProgress (or Paused from InProgress). */
export function isInMatchStage(state: RefereeRuntimeState): boolean {
  if (state.rules.isFreeRoam) return false;
  const effective = state.stage === MATCH_STAGE.Paused ? state.pausedFrom : state.stage;
  return effective === MATCH_STAGE.InProgress;
}

/**
 * Computes exact real-time 2027 3-rail power output booleans (`chassis`, `gimbal`, `shooter`)
 * matching legacy `.NET` `RefereeState.From` + `RobotMatchUnitState.HasShooterPower` 1:1.
 */
export function computeRobotPowerRails(
  state: RefereeRuntimeState,
  robot: RobotInternalState,
  effectiveReserveAmmo?: number,
): RobotPowerRails {
  const alive = isRobotAlive(robot);
  const baseOn = state.stage !== MATCH_STAGE.Settlement && alive && robot.isOnline;
  const chassisPowerOn = baseOn && robot.chassisCutSeconds <= 0 && robot.overpowerRemainingSeconds <= 0;
  const gimbalPowerOn = baseOn;
  const shooterFireLocked = isFireLocked(robot) || robot.weaknessRemaining > 0;
  const reserve =
    effectiveReserveAmmo !== undefined
      ? effectiveReserveAmmo
      : state.stage !== MATCH_STAGE.Settlement &&
          state.fortressOwner[teamIndex(robot.team)] === robot.id &&
          alive &&
          robot.weaknessRemaining <= 0
        ? robot.ammoReserve
        : 0;
  const reserveShots = isHeavyId(robot.id) ? Math.floor(reserve / 10) : reserve;
  const availableAmmo = robot.ammoRemaining + reserveShots;
  const shooterPowerOn = baseOn && !shooterFireLocked && (!isInMatchStage(state) || availableAmmo > 0);
  return { chassisPowerOn, gimbalPowerOn, shooterPowerOn };
}

export function isOutpostRotationStoppedState(
  state: RefereeRuntimeState,
  team: 'red' | 'blue',
): boolean {
  return (state.outpostSpinStoppedMask & (team === 'red' ? 1 : 2)) !== 0;
}

export function stopOutpostRotationState(
  state: RefereeRuntimeState,
  ...teams: Array<'red' | 'blue'>
): void {
  for (const team of teams) {
    state.outpostSpinStoppedMask |= team === 'red' ? 1 : 2;
  }
}

export function isBaseInvulnerableState(
  state: RefereeRuntimeState,
  team: 'red' | 'blue',
): boolean {
  const teamState = getTeamState(state, team);
  // A destroyed base (0 HP) is never invulnerable, even when forced to 0 HP with outpost alive.
  if (teamState.baseHp <= 0) return false;
  if (state.baseShields[teamIndex(team)]) return true;
  if (state.rules.arenaId === 'rmuc2027_7v7') {
    if (teamState.outpostHp <= 0) return false;
    return state.territories.some(
      (t) =>
        t.kind === RefereeTerritoryKind.Outpost &&
        t.team === team &&
        t.temporaryOwner === null &&
        t.fullOwner === team,
    );
  }
  return false;
}

export function getLogisticsLambdaForTeam(
  state: RefereeRuntimeState,
  team: 'red' | 'blue',
): number {
  const t = getTeamState(state, team);
  return getLogisticsLambda2027(state.rules.baseHp - t.baseHp);
}

export function effectiveChassisPowerLimit(robot: RobotInternalState): number {
  if (robot.customPerformanceOverride) {
    return robot.chassisPowerWatts;
  }
  return robot.respawnPowerBoostRemaining > 0
    ? Math.min(200, robot.chassisPowerWatts * 2)
    : robot.chassisPowerWatts;
}

export function getEffectiveBuffs(robot: RobotInternalState): {
  defense: number;
  coolingMultiplier: number;
  coolingBonus: number;
  vulnerability: number;
} {
  let defense = 0;
  let coolingMultiplier = 1;
  let coolingBonus = 0;
  let vulnerability = 0;
  for (const b of robot.buffs) {
    if (b.kind === RefereeBuffKind.Defense && b.value > defense) defense = b.value;
    if (b.kind === RefereeBuffKind.CoolingMultiplier && b.value > coolingMultiplier) {
      coolingMultiplier = b.value;
    }
    if (b.kind === RefereeBuffKind.CoolingBonus && b.value > coolingBonus) {
      coolingBonus = b.value;
    }
    if (b.kind === RefereeBuffKind.Vulnerability && b.value > vulnerability) {
      vulnerability = b.value;
    }
  }
  return { defense, coolingMultiplier, coolingBonus, vulnerability };
}

export function effectiveCoolingRate(robot: RobotInternalState): number {
  if (robot.customPerformanceOverride) {
    return robot.coolingPerSecond;
  }
  const buffs = getEffectiveBuffs(robot);
  return Math.max(
    robot.coolingPerSecond * buffs.coolingMultiplier,
    robot.coolingPerSecond + buffs.coolingBonus,
  );
}

export function getAttackMultiplier(robot: RobotInternalState): number {
  let mult = 1.0;
  for (const b of robot.buffs) {
    if (b.kind === RefereeBuffKind.Attack && b.value > mult) mult = b.value;
  }
  return mult;
}

export function outOfCombatRemaining(
  state: RefereeRuntimeState,
  robot: RobotInternalState,
): number {
  if (state.stage === MATCH_STAGE.Settlement || robot.lastCombatActionTime === null) return 0;
  const elapsed = state.fieldClockSeconds - robot.lastCombatActionTime;
  if (elapsed < 0) return 0;
  return clamp(OUT_OF_COMBAT_DELAY_SECONDS - elapsed, 0, OUT_OF_COMBAT_DELAY_SECONDS);
}

export function isOutOfCombat(state: RefereeRuntimeState, robot: RobotInternalState): boolean {
  return outOfCombatRemaining(state, robot) <= 1e-8;
}

export function emitRefereeEvent(
  state: RefereeRuntimeState,
  code: string,
  message: string,
  severity: 'info' | 'success' | 'warn' | 'error' = 'info',
  targetTeam: 0 | 1 | 2 = 0,
): void {
  const evt: RefereeEvent = {
    seq: ++state.eventSequence,
    timestampMs: Date.now(),
    timestampSec: state.stage === MATCH_STAGE.InProgress ? state.matchRemaining : state.phaseRemaining,
    code,
    message,
    severity,
    targetTeam,
  };
  state.pendingEvents.push(evt);
  if (state.pendingEvents.length > 64) {
    state.pendingEvents.splice(0, state.pendingEvents.length - 64);
  }
  state.recentEvents.push(evt);
  if (state.recentEvents.length > 16) {
    state.recentEvents.splice(0, state.recentEvents.length - 16);
  }
}

export function applyRobotAttributes(
  robot: RobotInternalState,
  attrs: InfantryAttributes,
  preserveHpRatio: boolean,
): void {
  if (robot.customPerformanceOverride) {
    return;
  }
  const ratio = robot.maxHp <= 0 ? 1 : robot.hp / robot.maxHp;
  robot.maxHp = robot.maxHpOverride ?? attrs.maxHp;
  robot.heatLimit = robot.heatLimitOverride ?? attrs.heatLimit;
  robot.coolingPerSecond = robot.coolingRateOverride ?? attrs.coolingPerSecond;
  robot.chassisPowerWatts = robot.powerLimitOverride ?? attrs.chassisPowerWatts;
  robot.hp = preserveHpRatio
    ? clamp(Math.round(robot.maxHp * ratio), 0, robot.maxHp)
    : Math.min(robot.hp, robot.maxHp);
}

export function createEmptyRuneSide(opportunities = 1): RuneSideState {
  return {
    stage: RuneStage.Idle,
    large: false,
    noTimeout: false,
    inStepMode: false,
    autoStepRemaining: 0,
    opportunities,
    completedLarge: 0,
    lit: 0,
    locked: 0,
    groups: 0,
    remaining: 0,
    armTime: 0,
    blanking: 0,
    bonusExperience: 0,
    rings: new Array<number>(10).fill(0),
  };
}
