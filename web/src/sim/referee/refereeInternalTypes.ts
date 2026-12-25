import type { ArenaId, MatchStage, SightGraphicPrimitive } from '@/contracts';
import type { ChassisPriority, RuneMotionState, WeaponPriority } from '../types';
import { clamp } from '../math3d';
import {
  getLogisticsLambda2027,
  getRobotBaseAttributes2027,
  getRosterForArena,
  getRuleSet2027,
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
  timestampMs: number;
  code: string;
  message: string;
  severity: 'info' | 'success' | 'warn' | 'error';
  targetTeam: 0 | 1 | 2;
}

export interface RuneSideState {
  stage: RuneStage;
  large: boolean;
  noTimeout: boolean;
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
  heat: number;
  heatLimit: number;
  coolingPerSecond: number;
  chassisPowerWatts: number;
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
  atSupply: boolean;
  canBuyHere: boolean;
  rfidMask: bigint;
  ejected: boolean;
  yellowCards: number;
  screenBlockSeconds: number;
  damageDealt: number;
  kills: number;
  isOnline: boolean;
  heatLockActive: boolean;
  matchLockActive: boolean;
  fireLockRemaining: number;
  fireLockTotal: number;
  heatAtLock: number;
  lastAcceptedShot: number;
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
  readonly customUiGraphics: SightGraphicPrimitive[];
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
  readonly runes: [RuneSideState, RuneSideState];
  runeMotion: RuneMotionState;
  runeGranted: number;
  runePracticeLarge: boolean;
  runeStopped: boolean;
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

export function isHeavyId(id: number): boolean {
  return id % 100 === 1;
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
  if (state.baseShields[teamIndex(team)]) return true;
  if (state.rules.arenaId === 'rmuc2027_7v7') {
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
  state.pendingEvents.push({
    timestampMs: Date.now(),
    code,
    message,
    severity,
    targetTeam,
  });
}

export function applyRobotAttributes(
  robot: RobotInternalState,
  attrs: InfantryAttributes,
  preserveHpRatio: boolean,
): void {
  const ratio = robot.maxHp <= 0 ? 1 : robot.hp / robot.maxHp;
  robot.maxHp = attrs.maxHp;
  robot.heatLimit = attrs.heatLimit;
  robot.coolingPerSecond = attrs.coolingPerSecond;
  robot.chassisPowerWatts = attrs.chassisPowerWatts;
  robot.hp = preserveHpRatio
    ? clamp(Math.round(robot.maxHp * ratio), 0, robot.maxHp)
    : Math.min(robot.hp, robot.maxHp);
}

export function createEmptyRuneSide(opportunities = 1): RuneSideState {
  return {
    stage: RuneStage.Idle,
    large: false,
    noTimeout: false,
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

export function createRobotInternal(
  id: number,
  team: 'red' | 'blue',
  attrs: InfantryAttributes,
  ammo: number,
): RobotInternalState {
  return {
    id,
    team,
    profileId: isSentryId(id) ? 'tunnel_sentry' : 'wheel_leg',
    hp: attrs.maxHp,
    maxHp: attrs.maxHp,
    heat: 0,
    heatLimit: attrs.heatLimit,
    coolingPerSecond: attrs.coolingPerSecond,
    chassisPowerWatts: attrs.chassisPowerWatts,
    measuredPowerWatts: 0,
    superCapEnergyRatio: 1,
    chassisCutSeconds: 0,
    overpowerRemainingSeconds: 0,
    ammoRemaining: ammo,
    ammoReserve: 0,
    sentryMinutesCollected: 0,
    captureSeconds: 0,
    captureHoldSeconds: 0,
    level: 1,
    experience: 0,
    participated: true,
    atSupply: false,
    canBuyHere: false,
    rfidMask: 0n,
    ejected: false,
    yellowCards: 0,
    screenBlockSeconds: 0,
    damageDealt: 0,
    kills: 0,
    isOnline: true,
    heatLockActive: false,
    matchLockActive: false,
    fireLockRemaining: 0,
    fireLockTotal: 0,
    heatAtLock: 0,
    lastAcceptedShot: 0,
    respawnRemaining: 0,
    respawnTotal: 0,
    invulnerableRemaining: 0,
    invulnerableTotal: 0,
    invulnerableElapsed: 0,
    invulnerableFromReadBarRespawn: false,
    weaknessRemaining: 0,
    weaknessTotal: 0,
    respawnPowerBoostRemaining: 0,
    lastCombatActionTime: null,
    offlineDamageAccumulator: 0,
    healingAccumulator: 0,
    pendingAmmoDelay: 0,
    pendingAmmo: 0,
    pendingHealDelay: 0,
    pendingHealCost: 0,
    pendingHealAmount: 0,
    respawnCount: 0,
    chassisPriority: 'health',
    weaponPriority: 'cooling',
    runeHoldSeconds: 0,
    buffs: [],
  };
}

export function createInitialTeamState(
  team: 'red' | 'blue',
  rules: RuleSetConfig,
): TeamInternalState {
  return {
    team,
    gold: rules.initialGold,
    control: rules.initialControl,
    baseHp: rules.baseHp,
    minimumBaseHp: rules.baseHp,
    outpostHp: rules.outpostHp,
    damageDealt: 0,
    compensationSteps: 0,
    ammoPurchased: 0,
    dartWindowSeconds: null,
    ammoFired: 0,
    firstDamageTime: null,
    firstShotTime: null,
  };
}

export function createRefereeRuntimeState(
  arenaId: ArenaId,
  rng: () => number,
): RefereeRuntimeState {
  const rules = getRuleSet2027(arenaId);
  const state: RefereeRuntimeState = {
    rules,
    rng,
    robots: new Map<number, RobotInternalState>(),
    red: createInitialTeamState('red', rules),
    blue: createInitialTeamState('blue', rules),
    controlZones: [],
    territories: [],
    pendingEvents: [],
    customUiGraphics: [],
    baseShields: [false, false],
    rebuildCounts: [0, 0],
    fortressOwner: [null, null],
    fortressSpent: [0, 0],
    enemyVisit: [0, 0],
    fortressQueue: [],
    crossings: new Map(),
    lastCard: new Map(),
    roadCooldown: new Map(),
    terrainAwards: new Set(),
    stage: MATCH_STAGE.NotStarted,
    pausedFrom: MATCH_STAGE.InProgress,
    phaseRemaining: 0,
    matchElapsed: 0,
    matchRemaining: rules.matchSeconds,
    fieldClockSeconds: 0,
    heatAccumulator: 0,
    winner: null,
    winReason: MatchWinReasonCode.None,
    aborted: false,
    outpostSpinStoppedMask: 0,
    openBaseMask: 0,
    redScore: 0,
    blueScore: 0,
    currentRound: 1,
    totalRounds: 3,
    sequence: 0,
    resetSequence: 0,
    lastMuzzleSpeedMps: 24.0,
    runes: [createEmptyRuneSide(1), createEmptyRuneSide(1)],
    runeMotion: { angle: 0, direction: 1, time: 0, amplitude: 0, frequency: 0 },
    runeGranted: 0,
    runePracticeLarge: false,
    runeStopped: false,
  };
  resetRoundRuntimeState(state);
  return state;
}

export function resetRoundRuntimeState(state: RefereeRuntimeState): void {
  state.runeMotion = {
    angle: 0,
    direction: state.rng() < 0.5 ? -1 : 1,
    time: 0,
    amplitude: 0,
    frequency: 0,
  };
  state.runeGranted = 0;
  state.runePracticeLarge = false;
  state.runeStopped = false;
  state.runes[0] = createEmptyRuneSide(1);
  state.runes[1] = createEmptyRuneSide(1);

  state.controlZones.length = 0;
  state.territories.length = 0;
  state.robots.clear();
  state.crossings.clear();
  state.lastCard.clear();
  state.roadCooldown.clear();
  state.terrainAwards.clear();
  state.fortressQueue.length = 0;
  state.fortressOwner[0] = state.fortressOwner[1] = null;
  state.fortressSpent[0] = state.fortressSpent[1] = 0;
  state.enemyVisit[0] = state.enemyVisit[1] = 0;
  state.baseShields[0] = state.baseShields[1] = false;
  state.rebuildCounts[0] = state.rebuildCounts[1] = 0;
  state.outpostSpinStoppedMask = 0;
  state.openBaseMask = 0;
  state.heatAccumulator = 0;
  state.fieldClockSeconds = 0;
  state.matchElapsed = 0;
  state.matchRemaining = state.rules.matchSeconds;
  state.winner = null;
  state.winReason = MatchWinReasonCode.None;
  state.aborted = false;

  state.red = createInitialTeamState('red', state.rules);
  state.blue = createInitialTeamState('blue', state.rules);

  for (let z = 0; z < state.rules.controlZoneCount; z++) {
    state.controlZones.push({
      id: z,
      owner: null,
      redProgress: 0,
      blueProgress: 0,
      redActive: false,
      blueActive: false,
    });
  }

  if (state.rules.arenaId === 'rmuc2027_7v7') {
    for (const kind of [RefereeTerritoryKind.Outpost, RefereeTerritoryKind.Base]) {
      for (const team of ['red', 'blue'] as const) {
        state.territories.push({
          team,
          kind,
          fullOwner: team,
          temporaryOwner: null,
          highGroundHolder: null,
          captureProgress: 0,
          fullControlProgress: 0,
          redActive: false,
          blueActive: false,
        });
      }
    }
  }

  for (const entry of getRosterForArena(state.rules.arenaId)) {
    const attrs = getRobotBaseAttributes2027(state.rules.arenaId, entry.robotId, 1);
    let ammo = state.rules.initialAmmo;
    if (isSentryId(entry.robotId)) {
      ammo =
        state.rules.arenaId === 'rmuc2027_7v7'
          ? 300
          : state.rules.arenaId === 'rmul2027_3v3'
            ? 750
            : 999;
    }
    state.robots.set(entry.robotId, createRobotInternal(entry.robotId, entry.team, attrs, ammo));
  }
}
