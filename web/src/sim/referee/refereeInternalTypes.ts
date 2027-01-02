import type { MatchStage, SightGraphicPrimitive } from '@/contracts';
import type { TeamArmor } from './refereeAdaptiveArmor';
import type { AssemblyTask } from './refereeAssembly';
import type { ChassisPriority, RuneMotionState, WeaponPriority } from '../types';
import { clamp } from '../math3d';
export { isHeavyId } from '../launcherSettings';
import {
  getLogisticsLambda2027,
  MatchWinReasonCode,
  RefereeBuffKind,
  RefereeBuffSource,
  RefereeTerritoryKind,
  RuneStage,
  type ArenaZone2027,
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

export const CUSTOM_OVERRIDE_MAX_HP = 1 << 0;
export const CUSTOM_OVERRIDE_POWER_LIMIT = 1 << 1;
export const CUSTOM_OVERRIDE_HEAT_LIMIT = 1 << 2;
export const CUSTOM_OVERRIDE_COOLING_RATE = 1 << 3;
export const CUSTOM_OVERRIDE_ALL =
  CUSTOM_OVERRIDE_MAX_HP |
  CUSTOM_OVERRIDE_POWER_LIMIT |
  CUSTOM_OVERRIDE_HEAT_LIMIT |
  CUSTOM_OVERRIDE_COOLING_RATE;

export function getCustomOverrideMask(
  robot: Pick<
    RobotInternalState,
    'maxHpOverride' | 'powerLimitOverride' | 'heatLimitOverride' | 'coolingRateOverride'
  >,
): number {
  return (
    (robot.maxHpOverride !== null ? CUSTOM_OVERRIDE_MAX_HP : 0) |
    (robot.powerLimitOverride !== null ? CUSTOM_OVERRIDE_POWER_LIMIT : 0) |
    (robot.heatLimitOverride !== null ? CUSTOM_OVERRIDE_HEAT_LIMIT : 0) |
    (robot.coolingRateOverride !== null ? CUSTOM_OVERRIDE_COOLING_RATE : 0)
  );
}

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
  outpostStoppedAt: number | null;
  damageDealt: number;
  compensationSteps: number;
  ammoPurchased: number;
  ammo42Purchased: number;
  warning: { level: number; offendingRobotId: number; count: number } | null;
  dualYellowCards: number;
  armor: TeamArmor;
  assembly: AssemblyTask;
  assemblyLevel: number;
  assemblyIncome: number;
  assemblyClock: number;
  maxBaseDeficit: number;
  maxControlDeficit: number;
  dartWindowSeconds: number | null;
  ammoFired: number;
  firstDamageTime: number | null;
  firstShotTime: number | null;
}

export interface SentryState {
  semiAutomatic: boolean;
  posture: number;
  enhanced: boolean;
  used: number[];
  enhancedUsed: number[];
  switchCooldown: number;
  ammoPurchased: number;
  remoteAmmoOrders: number;
  remoteHealOrders: number;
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
  sentry?: SentryState;
  offlineModules: number;
  moduleTimer: number;
  shooterOffline: boolean;
  shooterLossRatio: number;
  heavyInstalled: boolean;
  heavyShotWindow: number;
  heavyInactiveSeconds: number;
  heavyShotsAfterDeath: number;
  heavyBlocked: boolean;
  pendingRedCard: boolean;
  activeZoneMask: number;
  zoneGrace: Map<number, number>;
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

export { isSentryId } from './RuleSet2027';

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

/** An official arena in InProgress (or Paused from InProgress). */
export function isInMatchStage(state: RefereeRuntimeState): boolean {
  if (state.rules.isFreeRoam) return false;
  const effective = state.stage === MATCH_STAGE.Paused ? state.pausedFrom : state.stage;
  return effective === MATCH_STAGE.InProgress;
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
    state[team].outpostStoppedAt ??= state.matchElapsed;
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

export interface FieldRewardCallbacks {
  addBuff: (
    robotId: number,
    buff: Omit<RefereeBuffState, 'totalSeconds'> & { totalSeconds?: number },
  ) => void;
  addExperience: (robot: RobotInternalState, amount: number) => number;
}

export {
  applyRobotAttributes,
  effectiveChassisPowerLimit,
  effectiveCoolingRate,
  getAttackMultiplier,
  getEffectiveBuffs,
} from './refereeRobotStats';
