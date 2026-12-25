import type {
  ArenaId,
  MatchRobotSnapshot,
  MatchRuneSnapshot,
  MatchSnapshot,
  MatchStage,
  MatchTerritorySnapshot,
  SightGraphicPrimitive,
  Vec3Tuple,
} from '@/contracts';
import type { ChassisPriority, RuneMotionState, WeaponPriority } from '../types';
import { runeMotionAngleAt } from '../types';
import { clamp, TWO_PI } from '../math3d';
import {
  applyBuffDamage2027,
  getExperienceThreshold2027,
  getImmediateRespawnCost2027,
  getInfantryAttributes2027,
  getLevelForExperience2027,
  getLogisticsLambda2027,
  getRemoteHealthCost2027,
  getRobotBaseAttributes2027,
  getRosterForArena,
  getRuleSet2027,
  getSpeedPenalty2027,
  getZonesForArena,
  hasZoneKind,
  HERO_42MM_RAW_DAMAGE,
  INFANTRY_17MM_RAW_DAMAGE,
  MatchWinReasonCode,
  POWER_RUNE_HOLD_TRIGGER_SECONDS,
  readRfidCards2027,
  RefereeBuffKind,
  RefereeBuffSource,
  RefereeTerritoryKind,
  REMOTE_AMMO_AMOUNT,
  REMOTE_AMMO_COST,
  RuneStage,
  splitRfidMask,
  SUPPLY_AMMO_STEP,
  ZoneKind,
  zoneContainsPoint,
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

interface TeamInternalState {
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

interface RobotInternalState {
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

interface ControlZoneInternal {
  id: number;
  owner: 'red' | 'blue' | null;
  redProgress: number;
  blueProgress: number;
  redActive: boolean;
  blueActive: boolean;
}

interface TerritoryInternal {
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

interface CrossingRecord {
  side: number;
  route: number;
  first: ZoneKind;
  time: number;
  middle: boolean;
}

const OUT_OF_COMBAT_DELAY_SECONDS = 6.0;

function oppositeTeam(team: 'red' | 'blue'): 'red' | 'blue' {
  return team === 'red' ? 'blue' : 'red';
}

function teamIndex(team: 'red' | 'blue'): 0 | 1 {
  return team === 'red' ? 0 : 1;
}

function isInfantryId(id: number): boolean {
  const num = id % 100;
  return num === 3 || num === 4;
}

function isHeavyId(id: number): boolean {
  return id % 100 === 1;
}

function isSentryId(id: number): boolean {
  return id % 100 === 7;
}

function createEmptyRuneSide(opportunities = 1): RuneSideState {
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

function runeMinimumRing(side: RuneSideState): number {
  return side.large ? 1 + 3 * Math.min(2, side.completedLarge) : 1;
}

function runeHits(side: RuneSideState): number {
  let count = 0;
  for (const r of side.rings) if (r > 0) count++;
  return count;
}

function runeAverage(side: RuneSideState): number {
  let sum = 0;
  let count = 0;
  for (const r of side.rings) {
    if (r > 0) {
      sum += r;
      count++;
    }
  }
  return count > 0 ? sum / count : 0;
}

function runeSecondWindow(side: RuneSideState): boolean {
  return side.large && side.groups < 5 && (side.rings[side.groups * 2] ?? 0) > 0;
}

function runeDefense(side: RuneSideState): number {
  if (side.stage !== RuneStage.Active || side.noTimeout) return 0;
  return side.large && runeAverage(side) > 9 ? 0.5 : 0.25;
}

export function computeRuneRing(xMm: number, yMm: number): number {
  const radius = Math.sqrt(xMm * xMm + yMm * yMm);
  return radius > 155 ? 0 : Math.max(1, 10 - Math.floor((radius * 10) / 155));
}

/**
 * 1:1 TypeScript implementation of the 2027 RoboMaster Official Referee State Machine.
 */
export class RefereeEngine2027 {
  private readonly rules: RuleSetConfig;
  private readonly robots = new Map<number, RobotInternalState>();
  private red!: TeamInternalState;
  private blue!: TeamInternalState;
  private readonly controlZones: ControlZoneInternal[] = [];
  private readonly territories: TerritoryInternal[] = [];
  private readonly pendingEvents: RefereeEvent[] = [];
  private readonly customUiGraphics: SightGraphicPrimitive[] = [];
  private readonly baseShields: [boolean, boolean] = [false, false];
  private readonly rebuildCounts: [number, number] = [0, 0];
  private readonly fortressOwner: [number | null, number | null] = [null, null];
  private readonly fortressSpent: [number, number] = [0, 0];
  private readonly enemyVisit: [number, number] = [0, 0];
  private readonly fortressQueue: RobotInternalState[] = [];
  private readonly crossings = new Map<number, CrossingRecord>();
  private readonly lastCard = new Map<number, { side: number; card: ArenaZone2027 | null }>();
  private readonly roadCooldown = new Map<number, number>();
  private readonly terrainAwards = new Set<string>();

  private stage: MatchStage = MATCH_STAGE.NotStarted;
  private pausedFrom: MatchStage = MATCH_STAGE.InProgress;
  private phaseRemaining = 0;
  private matchElapsed = 0;
  private matchRemaining = 0;
  private fieldClockSeconds = 0;
  private heatAccumulator = 0;
  private winner: 'red' | 'blue' | null = null;
  private winReason: MatchWinReasonCode = MatchWinReasonCode.None;
  private aborted = false;
  private outpostSpinStoppedMask = 0;
  private openBaseMask = 0;
  private redScore = 0;
  private blueScore = 0;
  private currentRound = 1;
  private totalRounds = 3;
  private sequence = 0;
  private resetSequence = 0;
  private lastMuzzleSpeedMps = 24.0;

  private readonly runes: [RuneSideState, RuneSideState] = [
    createEmptyRuneSide(1),
    createEmptyRuneSide(1),
  ];
  private runeMotion: RuneMotionState = { angle: 0, direction: 1, time: 0, amplitude: 0, frequency: 0 };
  private runeGranted = 0;
  private runePracticeLarge = false;
  private runeStopped = false;
  private readonly rng: () => number;

  public onSupplyDelivered?: (robotId: number, ammo: number, healHp: number) => void;

  constructor(arenaId: ArenaId, rng: () => number = Math.random) {
    this.rules = getRuleSet2027(arenaId);
    this.rng = rng;
    this.initializeRound();
  }

  get arenaId(): ArenaId {
    return this.rules.arenaId;
  }

  get currentStage(): MatchStage {
    return this.stage;
  }

  get openBaseBitmask(): number {
    return this.openBaseMask;
  }

  get isPractice(): boolean {
    if (this.rules.isFreeRoam) return true;
    const effective = this.stage === MATCH_STAGE.Paused ? this.pausedFrom : this.stage;
    return (
      effective === MATCH_STAGE.NotStarted ||
      effective === MATCH_STAGE.Preparation ||
      effective === MATCH_STAGE.SelfCheck ||
      effective === MATCH_STAGE.Countdown5s
    );
  }

  getRuneMotion(): RuneMotionState {
    return { ...this.runeMotion };
  }

  getRuneSides(): [RuneSideState, RuneSideState] {
    return [
      { ...this.runes[0], rings: [...this.runes[0].rings] },
      { ...this.runes[1], rings: [...this.runes[1].rings] },
    ];
  }

  isOutpostRotationStopped(team: 'red' | 'blue'): boolean {
    return (this.outpostSpinStoppedMask & (team === 'red' ? 1 : 2)) !== 0;
  }

  isBaseInvulnerable(team: 'red' | 'blue'): boolean {
    if (this.baseShields[teamIndex(team)]) return true;
    if (this.rules.arenaId === 'rmuc2027_7v7') {
      return this.territories.some(
        (t) =>
          t.kind === RefereeTerritoryKind.Outpost &&
          t.team === team &&
          t.temporaryOwner === null &&
          t.fullOwner === team,
      );
    }
    return false;
  }

  getLogisticsLambda(team: 'red' | 'blue'): number {
    const t = this.getTeam(team);
    return getLogisticsLambda2027(this.rules.baseHp - t.baseHp);
  }

  drainEvents(): RefereeEvent[] {
    if (this.pendingEvents.length === 0) return [];
    const copy = this.pendingEvents.slice();
    this.pendingEvents.length = 0;
    return copy;
  }

  private emitEvent(
    code: string,
    message: string,
    severity: 'info' | 'success' | 'warn' | 'error' = 'info',
    targetTeam: 0 | 1 | 2 = 0,
  ): void {
    this.pendingEvents.push({
      timestampMs: Date.now(),
      code,
      message,
      severity,
      targetTeam,
    });
  }

  private initializeRound(): void {
    this.initializeRune(1);
    this.controlZones.length = 0;
    this.territories.length = 0;
    this.robots.clear();
    this.crossings.clear();
    this.lastCard.clear();
    this.roadCooldown.clear();
    this.terrainAwards.clear();
    this.fortressQueue.length = 0;
    this.fortressOwner[0] = this.fortressOwner[1] = null;
    this.fortressSpent[0] = this.fortressSpent[1] = 0;
    this.enemyVisit[0] = this.enemyVisit[1] = 0;
    this.baseShields[0] = this.baseShields[1] = false;
    this.rebuildCounts[0] = this.rebuildCounts[1] = 0;
    this.outpostSpinStoppedMask = 0;
    this.openBaseMask = 0;
    this.heatAccumulator = 0;
    this.fieldClockSeconds = 0;
    this.matchElapsed = 0;
    this.matchRemaining = this.rules.matchSeconds;
    this.winner = null;
    this.winReason = MatchWinReasonCode.None;
    this.aborted = false;

    this.red = {
      team: 'red',
      gold: this.rules.initialGold,
      control: this.rules.initialControl,
      baseHp: this.rules.baseHp,
      minimumBaseHp: this.rules.baseHp,
      outpostHp: this.rules.outpostHp,
      damageDealt: 0,
      compensationSteps: 0,
      ammoPurchased: 0,
      dartWindowSeconds: null,
      ammoFired: 0,
      firstDamageTime: null,
      firstShotTime: null,
    };
    this.blue = {
      team: 'blue',
      gold: this.rules.initialGold,
      control: this.rules.initialControl,
      baseHp: this.rules.baseHp,
      minimumBaseHp: this.rules.baseHp,
      outpostHp: this.rules.outpostHp,
      damageDealt: 0,
      compensationSteps: 0,
      ammoPurchased: 0,
      dartWindowSeconds: null,
      ammoFired: 0,
      firstDamageTime: null,
      firstShotTime: null,
    };

    for (let z = 0; z < this.rules.controlZoneCount; z++) {
      this.controlZones.push({
        id: z,
        owner: null,
        redProgress: 0,
        blueProgress: 0,
        redActive: false,
        blueActive: false,
      });
    }

    if (this.rules.arenaId === 'rmuc2027_7v7') {
      this.territories.push(
        {
          team: 'red',
          kind: RefereeTerritoryKind.Outpost,
          fullOwner: 'red',
          temporaryOwner: null,
          highGroundHolder: null,
          captureProgress: 0,
          fullControlProgress: 0,
          redActive: false,
          blueActive: false,
        },
        {
          team: 'blue',
          kind: RefereeTerritoryKind.Outpost,
          fullOwner: 'blue',
          temporaryOwner: null,
          highGroundHolder: null,
          captureProgress: 0,
          fullControlProgress: 0,
          redActive: false,
          blueActive: false,
        },
        {
          team: 'red',
          kind: RefereeTerritoryKind.Base,
          fullOwner: 'red',
          temporaryOwner: null,
          highGroundHolder: null,
          captureProgress: 0,
          fullControlProgress: 0,
          redActive: false,
          blueActive: false,
        },
        {
          team: 'blue',
          kind: RefereeTerritoryKind.Base,
          fullOwner: 'blue',
          temporaryOwner: null,
          highGroundHolder: null,
          captureProgress: 0,
          fullControlProgress: 0,
          redActive: false,
          blueActive: false,
        },
      );
    }

    for (const entry of getRosterForArena(this.rules.arenaId)) {
      const attrs = getRobotBaseAttributes2027(this.rules.arenaId, entry.robotId, 1);
      let ammo = this.rules.initialAmmo;
      if (isSentryId(entry.robotId)) {
        ammo =
          this.rules.arenaId === 'rmuc2027_7v7'
            ? 300
            : this.rules.arenaId === 'rmul2027_3v3'
              ? 750
              : 999;
      }
      this.robots.set(entry.robotId, this.createRobotInternal(entry.robotId, entry.team, attrs, ammo));
    }
  }

  private createRobotInternal(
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

  setRobotProfile(robotId: number, profileId: string): void {
    const robot = this.robots.get(robotId);
    if (robot) robot.profileId = profileId;
  }

  setRobotOnline(robotId: number, online: boolean): void {
    const robot = this.robots.get(robotId);
    if (!robot) return;
    robot.isOnline = online;
    if (online) {
      robot.participated = true;
      return;
    }
    robot.rfidMask = 0n;
    robot.atSupply = false;
    robot.canBuyHere = false;
    robot.buffs = robot.buffs.filter((b) => !b.isSustainedActive);
    this.lastCard.delete(robotId);
    this.crossings.delete(robotId);
    if (this.rules.arenaId === 'rmuc2027_7v7') {
      this.updateHighGround();
      this.updateFortresses();
    }
  }

  setRobotChassisTelemetry(
    robotId: number,
    measuredPowerWatts: number,
    superCapEnergyRatio: number,
  ): void {
    const robot = this.robots.get(robotId);
    if (!robot) return;
    robot.measuredPowerWatts = Math.max(0, measuredPowerWatts);
    robot.superCapEnergyRatio = clamp(superCapEnergyRatio, 0, 1);
  }

  setBaseShield(team: 'red' | 'blue', enabled: boolean): void {
    this.baseShields[teamIndex(team)] = enabled;
  }

  setControlZoneOccupancy(zoneId: number, redActive: boolean, blueActive: boolean): void {
    const zone = this.controlZones.find((z) => z.id === zoneId);
    if (!zone) return;
    zone.redActive = redActive;
    zone.blueActive = blueActive;
  }

  setTerritoryPointOccupancy(team: 'red' | 'blue', kind: RefereeTerritoryKind, active: boolean): void {
    const territory = this.territories.find((t) => t.team === team && t.kind === kind);
    if (!territory) return;
    if (team === 'red') territory.redActive = active;
    else territory.blueActive = active;
  }

  setPerformance(
    robotId: number,
    chassisPriority: ChassisPriority,
    weaponPriority: WeaponPriority,
  ): boolean {
    const robot = this.robots.get(robotId);
    if (!robot || !isInfantryId(robotId) || !this.isPractice) return false;
    const changed = robot.chassisPriority !== chassisPriority;
    robot.chassisPriority = chassisPriority;
    robot.weaponPriority = weaponPriority;
    this.applyAttributes(
      robot,
      getInfantryAttributes2027(this.rules.arenaId, robot.level, chassisPriority, weaponPriority),
      false,
    );
    robot.heat = Math.min(robot.heat, robot.heatLimit);
    if (changed && !robot.ejected) robot.hp = robot.maxHp;
    return true;
  }

  toggleChassisPriority(robotId: number): boolean {
    const robot = this.robots.get(robotId);
    if (!robot) return false;
    const next: ChassisPriority = robot.chassisPriority === 'health' ? 'power' : 'health';
    return this.setPerformance(robotId, next, robot.weaponPriority);
  }

  toggleWeaponPriority(robotId: number): boolean {
    const robot = this.robots.get(robotId);
    if (!robot) return false;
    const next: WeaponPriority = robot.weaponPriority === 'cooling' ? 'burst' : 'cooling';
    return this.setPerformance(robotId, robot.chassisPriority, next);
  }

  startMatch(): boolean {
    if (this.rules.isFreeRoam) return false;
    if (this.stage !== MATCH_STAGE.NotStarted) return false;
    this.stage = MATCH_STAGE.Preparation;
    this.resetPracticeRune();
    this.phaseRemaining = this.rules.preparationSeconds;
    this.sequence++;
    return true;
  }

  skipToStage(target: MatchStage): void {
    if (this.rules.isFreeRoam) return;
    if (target === MATCH_STAGE.InProgress) {
      this.clearWarmupField();
      this.stage = MATCH_STAGE.InProgress;
      this.phaseRemaining = this.rules.matchSeconds;
      this.matchRemaining = this.rules.matchSeconds;
      this.updateRuneOpportunities();
    } else if (target === MATCH_STAGE.Preparation) {
      this.stage = MATCH_STAGE.Preparation;
      this.phaseRemaining = this.rules.preparationSeconds;
    } else if (target === MATCH_STAGE.SelfCheck) {
      this.stage = MATCH_STAGE.SelfCheck;
      this.phaseRemaining = this.rules.selfCheckSeconds;
    } else if (target === MATCH_STAGE.Countdown5s) {
      this.stage = MATCH_STAGE.Countdown5s;
      this.phaseRemaining = this.rules.countdownSeconds;
    } else if (target === MATCH_STAGE.NotStarted) {
      this.resetMatch();
      return;
    }
    this.sequence++;
  }

  pause(): void {
    if (this.stage !== MATCH_STAGE.Paused && this.stage !== MATCH_STAGE.Settlement) {
      this.pausedFrom = this.stage;
      this.stage = MATCH_STAGE.Paused;
      this.sequence++;
    }
  }

  resume(): void {
    if (this.stage === MATCH_STAGE.Paused) {
      this.stage = this.pausedFrom;
      this.sequence++;
    }
  }

  resetMatch(): void {
    this.stage = MATCH_STAGE.NotStarted;
    this.pausedFrom = MATCH_STAGE.InProgress;
    this.phaseRemaining = 0;
    this.initializeRound();
    this.resetSequence++;
    this.sequence++;
  }

  abortMatch(manualWinner?: 'red' | 'blue'): void {
    this.stage = MATCH_STAGE.Settlement;
    this.phaseRemaining = 0;
    this.aborted = !manualWinner;
    this.winner = manualWinner ?? null;
    this.winReason = manualWinner ? MatchWinReasonCode.ManualDecision : MatchWinReasonCode.Aborted;
    if (manualWinner === 'red') this.redScore++;
    else if (manualWinner === 'blue') this.blueScore++;
    this.sequence++;
  }

  /**
   * 2027 UC §5.1.4 / UL §3.3.1.4:
   * 5-second chassis power cut in BOTH Preparation and InProgress.
   * Non-lethal 1 HP penalty applied ONLY in InProgress.
   */
  applyChassisOverpower(robotId: number): boolean {
    if (
      this.stage !== MATCH_STAGE.Preparation &&
      this.stage !== MATCH_STAGE.InProgress
    ) {
      return false;
    }
    const robot = this.robots.get(robotId);
    if (!robot || !this.isRobotAlive(robot) || !robot.isOnline || robot.chassisCutSeconds > 0) {
      return false;
    }
    if (this.stage === MATCH_STAGE.InProgress && robot.hp > 1) {
      robot.hp--;
      this.enterCombat(robot);
    }
    robot.chassisCutSeconds = 5.0;
    robot.overpowerRemainingSeconds = 5.0;
    this.emitEvent('chassis_overpower', `Robot ${robotId} chassis overpower: 5s power cut.`, 'warn');
    this.sequence++;
    return true;
  }

  issueYellowCard(robotId: number): boolean {
    const robot = this.robots.get(robotId);
    if (!robot || robot.ejected) return false;
    robot.yellowCards++;
    robot.screenBlockSeconds = 2.0;
    this.enterCombat(robot);
    if (robot.yellowCards >= 2) {
      return this.issueRedCard(robotId);
    }
    if (this.stage === MATCH_STAGE.InProgress && robot.hp > 1) {
      const deduct = Math.round(robot.maxHp * 0.15);
      robot.hp = Math.max(1, robot.hp - deduct);
    }
    this.emitEvent('yellow_card', `Yellow card issued to robot ${robotId}.`, 'warn');
    this.sequence++;
    return true;
  }

  issueRedCard(robotId: number): boolean {
    const robot = this.robots.get(robotId);
    if (!robot || robot.ejected) return false;
    robot.ejected = true;
    robot.hp = 0;
    robot.respawnRemaining = 0;
    robot.respawnTotal = 0;
    robot.heat = 0;
    robot.heatLockActive = false;
    robot.matchLockActive = true;
    robot.buffs = [];
    this.emitEvent('red_card', `Red card ejection for robot ${robotId}.`, 'error');
    if (this.rules.arenaId === 'rmuc2027_7v7') {
      this.updateHighGround();
      this.updateFortresses();
    }
    this.checkImmediateWinner();
    this.sequence++;
    return true;
  }

  tryFire(
    robotId: number,
    muzzleSpeedMps: number,
    options?: {
      heavy?: boolean;
      shotId?: number;
      protectHeat?: boolean;
      measuredDischarge?: boolean;
    },
  ): ShotPermission {
    const heavy = options?.heavy ?? isHeavyId(robotId);
    const shotId = options?.shotId ?? 0;
    const protectHeat = options?.protectHeat ?? false;
    const measuredDischarge = options?.measuredDischarge ?? false;

    const robot = this.robots.get(robotId);
    if (!robot || !this.isRobotAlive(robot) || this.stage === MATCH_STAGE.Settlement) {
      return {
        allowed: false,
        reason: 'Robot unavailable or match settled.',
        fpvDisabled: false,
        lockRemainingSeconds: 0,
      };
    }
    if (this.isFireLocked(robot) || !robot.isOnline || robot.weaknessRemaining > 0) {
      return {
        allowed: false,
        reason: 'Launcher is locked.',
        fpvDisabled: robot.heatLockActive,
        lockRemainingSeconds: robot.matchLockActive ? this.matchRemaining : robot.fireLockRemaining,
      };
    }

    const reserveCost = heavy ? 10 : 1;
    const addedHeat = heavy ? this.rules.heatPer42MmShot : this.rules.heatPer17MmShot;
    const nextHeat = robot.heat + addedHeat;
    if (!this.isPractice && protectHeat && nextHeat > robot.heatLimit) {
      return {
        allowed: false,
        reason: 'Heat protection.',
        fpvDisabled: false,
        lockRemainingSeconds: 0,
      };
    }

    // Signed ammoRemaining can be negative (debt). Fortress reserve offsets allowed ammo;
    // measured discharge in running match allows debt accumulation without touching reserve.
    const empty = !this.isPractice && !heavy && robot.ammoRemaining + robot.ammoReserve <= 0;
    if (!empty && robot.ammoReserve >= reserveCost) {
      robot.ammoReserve -= reserveCost;
      const ti = teamIndex(robot.team);
      if (this.fortressOwner[ti] === robot.id) {
        this.fortressSpent[ti] += reserveCost;
      }
    } else if (
      this.isPractice ||
      robot.ammoRemaining > 0 ||
      (measuredDischarge && !heavy && this.stage === MATCH_STAGE.InProgress)
    ) {
      robot.ammoRemaining--;
    } else {
      return {
        allowed: false,
        reason: 'No permitted ammunition remains.',
        fpvDisabled: false,
        lockRemainingSeconds: 0,
      };
    }

    robot.lastAcceptedShot = shotId;
    robot.heat = this.isPractice ? Math.min(robot.heatLimit, nextHeat) : nextHeat;
    this.lastMuzzleSpeedMps = muzzleSpeedMps;

    const team = this.getTeam(robot.team);
    team.ammoFired++;
    if (team.firstShotTime === null) team.firstShotTime = this.matchElapsed;
    this.enterCombat(robot);

    if (this.rules.arenaId === 'rmuc2027_7v7') {
      this.addExperience(robot, 1);
    }

    if (this.isPractice) {
      this.sequence++;
      return { allowed: true, reason: '', fpvDisabled: false, lockRemainingSeconds: 0 };
    }

    const penalty = getSpeedPenalty2027(this.rules.arenaId, muzzleSpeedMps, heavy);
    if (penalty.permanent || penalty.seconds > 0) {
      this.emitEvent('launcher_overspeed', `Robot ${robotId} overspeed penalty.`, 'warn');
      robot.matchLockActive = robot.matchLockActive || penalty.permanent;
      robot.fireLockTotal = robot.fireLockRemaining = penalty.seconds;
    }

    if (robot.heat > robot.heatLimit) {
      this.emitEvent('launcher_overheat', `Robot ${robotId} overheated.`, 'warn');
      if (robot.heat >= robot.heatLimit + (heavy ? 200 : 100)) {
        robot.matchLockActive = true;
      }
      robot.heatLockActive = true;
      robot.heatAtLock = robot.heat;
    }

    this.sequence++;
    return {
      allowed: true,
      reason: this.isFireLocked(robot) ? 'Launcher penalty applied.' : '',
      fpvDisabled: robot.heatLockActive,
      lockRemainingSeconds: robot.matchLockActive ? this.matchRemaining : robot.fireLockRemaining,
    };
  }

  applyRobotDamage(
    attackerId: number,
    victimId: number,
    rawDamage = INFANTRY_17MM_RAW_DAMAGE,
  ): number {
    if (rawDamage <= 0 || attackerId === victimId) return 0;
    const attacker = this.robots.get(attackerId);
    const victim = this.robots.get(victimId);
    if (!attacker || !victim || !this.isRobotAlive(victim) || victim.invulnerableRemaining > 0) {
      return 0;
    }

    const buffs = this.getEffectiveBuffs(victim);
    let damage = applyBuffDamage2027(
      rawDamage,
      this.getAttackMultiplier(attacker),
      buffs.defense,
      buffs.vulnerability,
    );
    if (damage > 0) this.enterCombat(victim);
    this.enterCombat(attacker);
    damage = Math.min(damage, victim.hp);
    victim.hp -= damage;

    if (this.stage === MATCH_STAGE.InProgress) {
      const victimTeam = this.getTeam(victim.team);
      if (victimTeam.firstDamageTime === null) victimTeam.firstDamageTime = this.matchElapsed;
    }

    this.creditDamage(attacker, victim.team, damage, damage * 4);
    if (
      attacker.team !== victim.team &&
      this.isRobotAlive(attacker) &&
      this.rules.allowsHealingVampire
    ) {
      attacker.hp = Math.min(attacker.maxHp, attacker.hp + Math.round(damage * 0.5));
    }

    if (!this.isRobotAlive(victim)) {
      this.onRobotDeath(victim, attacker);
    }
    this.sequence++;
    return damage;
  }

  applyBaseDamage(defender: 'red' | 'blue', rawDamage: number, attackerId?: number): number {
    if (this.rules.arenaId !== 'rmuc2027_7v7' || rawDamage <= 0 || this.isBaseInvulnerable(defender)) {
      return 0;
    }
    const baseOwner = this.getTeam(defender);
    const damage = Math.min(
      baseOwner.baseHp,
      this.computeBuildingDamage(defender, rawDamage, attackerId),
    );
    baseOwner.baseHp -= damage;
    baseOwner.minimumBaseHp = Math.min(baseOwner.minimumBaseHp, baseOwner.baseHp);
    for (const robot of this.robots.values()) {
      if (robot.team === defender) this.updateHealingRate(robot);
    }
    this.updateFortresses();
    if (damage > 0 && baseOwner.baseHp === 0) {
      this.emitEvent('base_destroyed', `${defender.toUpperCase()} base destroyed!`, 'error');
    }
    const attacker = attackerId !== undefined ? this.robots.get(attackerId) ?? null : null;
    this.creditDamage(attacker, defender, damage, Math.floor((damage + 1) / 2));
    this.checkImmediateWinner();
    this.sequence++;
    return damage;
  }

  applyOutpostDamage(defender: 'red' | 'blue', rawDamage: number, attackerId?: number): number {
    if (this.rules.arenaId !== 'rmuc2027_7v7' || rawDamage <= 0) return 0;
    const outpostTeam = this.getTeam(defender);
    const territory = this.territories.find(
      (t) => t.team === defender && t.kind === RefereeTerritoryKind.Outpost,
    );
    const owner = territory?.fullOwner ?? defender;
    const damage = Math.min(
      outpostTeam.outpostHp,
      this.computeBuildingDamage(owner, rawDamage, attackerId),
    );
    outpostTeam.outpostHp -= damage;
    const attacker = attackerId !== undefined ? this.robots.get(attackerId) ?? null : null;
    this.creditDamage(attacker, owner, damage, damage * 2);
    if (damage > 0 && outpostTeam.outpostHp === 0) {
      this.recordOutpostDestroyed(defender);
    }
    this.sequence++;
    return damage;
  }

  buyAmmo(
    robotId: number,
    options: {
      atSupplyOrBuffPoint?: boolean;
      remote?: boolean;
      isOutOfCombat?: boolean;
      amount?: number;
    } = {},
  ): boolean {
    const robot = this.robots.get(robotId);
    if (
      !robot ||
      !this.rules.allowsRespawn ||
      !this.isRobotAlive(robot) ||
      !robot.isOnline ||
      !isInfantryId(robotId) ||
      this.stage === MATCH_STAGE.Paused ||
      this.stage === MATCH_STAGE.Settlement
    ) {
      return false;
    }

    const remote = options.remote ?? false;
    const amount = options.amount && options.amount !== 0
      ? options.amount
      : remote
        ? REMOTE_AMMO_AMOUNT
        : SUPPLY_AMMO_STEP;

    if (remote && amount !== REMOTE_AMMO_AMOUNT) return false;
    if (amount <= 0 || amount % SUPPLY_AMMO_STEP !== 0) return false;

    const cost = remote ? REMOTE_AMMO_COST : amount;
    if (remote) {
      const oocAllowed = options.isOutOfCombat ?? true;
      if (
        this.rules.arenaId !== 'rmuc2027_7v7' ||
        !oocAllowed ||
        !this.isOutOfCombat(robot) ||
        robot.pendingAmmoDelay > 0
      ) {
        return false;
      }
    } else {
      const atPoint = options.atSupplyOrBuffPoint ?? robot.canBuyHere;
      if (!atPoint || !robot.canBuyHere || !this.canActivate(robot)) {
        return false;
      }
    }

    const team = this.getTeam(robot.team);
    if ((!this.isPractice && team.gold < cost) || team.ammoPurchased + amount > this.rules.teamAmmoQuota) {
      return false;
    }

    if (!this.isPractice) team.gold -= cost;
    team.ammoPurchased += amount;
    if (remote) {
      robot.pendingAmmo += amount;
      robot.pendingAmmoDelay = 6.0;
    } else {
      // Signed ammoRemaining automatically settles any negative debt first.
      robot.ammoRemaining += amount;
      this.onSupplyDelivered?.(robot.id, amount, 0);
    }
    this.sequence++;
    return true;
  }

  buyRemoteHealth(robotId: number): RefereeActionResult {
    const robot = this.robots.get(robotId);
    if (
      this.rules.arenaId !== 'rmuc2027_7v7' ||
      !robot ||
      !this.isRobotAlive(robot) ||
      !isInfantryId(robotId) ||
      !robot.isOnline ||
      this.stage === MATCH_STAGE.Paused ||
      this.stage === MATCH_STAGE.Settlement ||
      robot.pendingHealDelay > 0 ||
      !this.isOutOfCombat(robot)
    ) {
      return { accepted: false, reason: 'Remote health purchase unavailable.', amount: 0, delaySeconds: 0 };
    }
    const cost = getRemoteHealthCost2027(this.matchElapsed);
    const team = this.getTeam(robot.team);
    if (!this.isPractice && team.gold < cost) {
      return { accepted: false, reason: 'Insufficient gold.', amount: 0, delaySeconds: 0 };
    }
    if (!this.isPractice) team.gold -= cost;
    robot.pendingHealCost = this.isPractice ? 0 : cost;
    robot.pendingHealAmount = this.computeRemoteHealing(robot);
    robot.pendingHealDelay = 6.0;
    this.sequence++;
    return {
      accepted: true,
      reason: '',
      amount: robot.pendingHealAmount,
      delaySeconds: 6.0,
    };
  }

  beginRespawn(robotId: number): boolean {
    const robot = this.robots.get(robotId);
    if (
      !robot ||
      this.isRobotAlive(robot) ||
      robot.ejected ||
      !robot.isOnline ||
      !this.rules.allowsRespawn ||
      robot.respawnRemaining > 0
    ) {
      return false;
    }
    const revivedFraction = this.rules.arenaId === 'rmul2027_3v3' ? 0.2 : 0.1;
    robot.hp = Math.max(1, Math.round(robot.maxHp * revivedFraction));
    robot.respawnTotal = 0;
    robot.invulnerableRemaining = 30.0;
    robot.invulnerableTotal = 30.0;
    robot.invulnerableElapsed = 0;
    robot.invulnerableFromReadBarRespawn = true;
    robot.weaknessRemaining = 30.0;
    robot.weaknessTotal = 30.0;
    robot.respawnPowerBoostRemaining = 0;
    if (this.rules.arenaId === 'rmul2027_3v3') robot.respawnCount++;
    this.emitEvent('respawned', `Robot ${robotId} respawned.`, 'success');
    this.sequence++;
    return true;
  }

  buyRespawn(robotId: number): RefereeActionResult {
    const robot = this.robots.get(robotId);
    if (
      this.stage === MATCH_STAGE.Settlement ||
      this.stage === MATCH_STAGE.Paused ||
      this.rules.arenaId !== 'rmuc2027_7v7' ||
      !robot ||
      this.isRobotAlive(robot) ||
      robot.ejected ||
      !robot.isOnline
    ) {
      return { accepted: false, reason: 'Immediate respawn is unavailable.', amount: 0, delaySeconds: 0 };
    }
    const cost = getImmediateRespawnCost2027(this.matchElapsed, robot.level);
    const team = this.getTeam(robot.team);
    if (!this.isPractice && team.gold < cost) {
      return { accepted: false, reason: 'Insufficient gold.', amount: 0, delaySeconds: 0 };
    }
    if (!this.isPractice) team.gold -= cost;
    robot.respawnRemaining = 0;
    robot.respawnTotal = 0;
    robot.hp = robot.maxHp;
    robot.invulnerableRemaining = 3.0;
    robot.invulnerableTotal = 3.0;
    robot.invulnerableElapsed = 0;
    robot.invulnerableFromReadBarRespawn = false;
    robot.weaknessRemaining = 3.0;
    robot.weaknessTotal = 3.0;
    robot.respawnPowerBoostRemaining = 4.0;
    robot.respawnCount++;
    this.emitEvent('buy_respawn', `Robot ${robotId} paid ${cost} gold for instant respawn.`, 'success');
    this.sequence++;
    return { accepted: true, reason: '', amount: cost, delaySeconds: 0 };
  }

  respawnOutsideMatch(robotId: number): boolean {
    const robot = this.robots.get(robotId);
    if (!this.isPractice || !robot || this.isRobotAlive(robot) || !robot.isOnline || robot.ejected) {
      return false;
    }
    robot.hp = robot.maxHp;
    robot.respawnRemaining = 0;
    robot.respawnTotal = 0;
    robot.invulnerableRemaining = 0;
    robot.invulnerableTotal = 0;
    robot.invulnerableElapsed = 0;
    robot.invulnerableFromReadBarRespawn = false;
    robot.weaknessRemaining = 0;
    robot.weaknessTotal = 0;
    robot.respawnPowerBoostRemaining = 0;
    this.sequence++;
    return true;
  }

  addBuff(robotId: number, buff: Omit<RefereeBuffState, 'totalSeconds'> & { totalSeconds?: number }): void {
    const robot = this.robots.get(robotId);
    if (!robot || buff.remainingSeconds <= 0) return;
    if (robot.weaknessRemaining > 0 && buff.sourceCode !== RefereeBuffSource.PowerRune) return;
    const normalized: RefereeBuffState = {
      ...buff,
      totalSeconds: buff.totalSeconds && buff.totalSeconds > 0 ? buff.totalSeconds : buff.remainingSeconds,
    };
    robot.buffs = robot.buffs.filter(
      (existing) =>
        !(
          existing.kind === normalized.kind &&
          existing.source === normalized.source &&
          existing.outpostSide === normalized.outpostSide
        ),
    );
    robot.buffs.push(normalized);
  }

  /**
   * 2027 Power Rune F-key 1-second continuous hold trigger.
   * Returns true on the step when the hold reaches 1.0s and triggers the rune.
   */
  updatePowerRuneHold(robotId: number, holdingFKey: boolean, dt: number): boolean {
    const robot = this.robots.get(robotId);
    if (!robot) return false;
    if (!holdingFKey || dt <= 0) {
      robot.runeHoldSeconds = 0;
      return false;
    }
    robot.runeHoldSeconds += dt;
    if (robot.runeHoldSeconds >= POWER_RUNE_HOLD_TRIGGER_SECONDS - 1e-8) {
      robot.runeHoldSeconds = 0;
      return this.triggerPowerRune(robotId);
    }
    return false;
  }

  selectPracticeRune(robotId: number, large: boolean): boolean {
    if (this.rules.arenaId !== 'rmuc2027_7v7' || this.stage !== MATCH_STAGE.NotStarted) return false;
    const robot = this.robots.get(robotId);
    if (!robot || !isInfantryId(robotId) || !robot.isOnline || robot.ejected) return false;
    const ti = teamIndex(robot.team);
    if (this.runes[ti].large === large) return true;
    this.clearRune(ti);
    this.runes[ti].large = large;
    return true;
  }

  triggerPowerRune(robotId: number): boolean {
    if (
      this.rules.arenaId !== 'rmuc2027_7v7' ||
      (this.stage !== MATCH_STAGE.NotStarted && this.stage !== MATCH_STAGE.InProgress)
    ) {
      return false;
    }
    const robot = this.robots.get(robotId);
    if (!robot || !isInfantryId(robotId) || !robot.isOnline || !this.isRobotAlive(robot)) {
      return false;
    }
    const ti = teamIndex(robot.team);
    const side = this.runes[ti];
    if (side.stage !== RuneStage.Idle || side.opportunities <= 0) return false;
    this.startRune(ti, side.large, false);
    this.sequence++;
    return true;
  }

  hitPowerRune(
    attackerId: number,
    victimId: number,
    blade: number,
    xMm: number,
    yMm: number,
    normalSpeedMps: number,
    is17Mm = true,
  ): boolean {
    if (
      (victimId !== 12 && victimId !== 112) ||
      blade < 0 ||
      blade >= 5 ||
      !is17Mm ||
      !Number.isFinite(normalSpeedMps) ||
      normalSpeedMps <= 12 ||
      this.stage === MATCH_STAGE.Paused ||
      this.stage === MATCH_STAGE.Settlement
    ) {
      return false;
    }
    const robot = this.robots.get(attackerId);
    if (!robot) return false;
    const ti = teamIndex(robot.team);
    const side = this.runes[ti];
    const ring = computeRuneRing(xMm, yMm);
    if (
      victimId !== 12 + ti * 100 ||
      side.stage !== RuneStage.Activating ||
      side.blanking > 0 ||
      ring === 0
    ) {
      return false;
    }

    const bit = 1 << blade;
    if ((side.lit & bit) === 0) {
      this.runes[ti] = this.restartRuneSequence(side);
      this.sequence++;
      return true;
    }

    const second = runeSecondWindow(side);
    const scores = side.rings.slice();
    const minRing = runeMinimumRing(side);
    scores[side.groups * 2 + (second ? 1 : 0)] = ring >= minRing ? ring : -1;
    let updated: RuneSideState = { ...side, rings: scores };

    if (ring >= minRing) {
      updated = { ...updated, lit: updated.lit & ~bit, locked: updated.locked | bit };
      if (!updated.large) {
        updated = this.finishRuneGroup(ti, updated);
      } else if (!second) {
        updated = { ...updated, armTime: 1.0 };
      } else {
        updated = this.finishRuneGroup(ti, updated);
      }
    } else if (second) {
      updated = { ...updated, lit: 0 };
    }

    this.runes[ti] = updated;
    this.sequence++;
    return true;
  }

  updateField(positions: ReadonlyMap<number, Vec3Tuple>): void {
    if (this.stage === MATCH_STAGE.Paused) return;
    for (const zone of this.controlZones) {
      zone.redActive = false;
      zone.blueActive = false;
    }
    const zones = getZonesForArena(this.rules.arenaId);
    const seven = this.rules.arenaId === 'rmuc2027_7v7';

    for (const r of this.robots.values()) {
      for (const buff of r.buffs) {
        if (buff.isSustainedActive) buff.isSustainedActive = false;
      }
      r.atSupply = false;
      r.canBuyHere = false;
      r.rfidMask = 0n;

      const pos = positions.get(r.id);
      if (!r.isOnline || !pos) {
        this.crossings.delete(r.id);
        this.lastCard.delete(r.id);
        continue;
      }

      const isRed = r.team === 'red';
      const localX = isRed ? pos.x : -pos.x;
      const localY = isRed ? pos.y : -pos.y;
      r.rfidMask = readRfidCards2027(this.rules.arenaId, localX, localY, isRed, pos.z);
      r.atSupply = (r.rfidMask & 1n) !== 0n;

      if (!this.isRobotAlive(r)) continue;
      this.updateSupply(r);
      if (r.weaknessRemaining > 0) continue;

      this.collectSentryAmmo(r);
      if (seven && (r.rfidMask & (1n << 10n)) !== 0n) {
        this.addBuff(r.id, {
          kind: RefereeBuffKind.Defense,
          value: 0.5,
          remainingSeconds: 2.0,
          source: 'terrain.SniperPoint',
          sourceCode: RefereeBuffSource.Highland,
          isSustainedActive: true,
        });
        const key = `${r.id}:terrain.SniperPoint`;
        if (!this.terrainAwards.has(key)) {
          this.terrainAwards.add(key);
          this.addExperience(r, 300);
        }
      }

      if (this.rules.arenaId !== 'rmul2027_1v1' && this.rules.arenaId !== 'lab_flat') {
        this.updateTerrain(r, zones, pos, seven);
      }

      for (const z of this.controlZones) {
        const sign = 1 - z.id * 2;
        const inZone =
          z.id === 2
            ? Math.abs(pos.x) <= 1.5 && Math.abs(pos.y) <= 1.5
            : hasZoneKind(zones, ZoneKind.Control, pos.x * sign, pos.y * sign, pos.z);
        if (!inZone) continue;
        if (isRed) z.redActive = true;
        else z.blueActive = true;
        if (z.id !== 2) {
          this.addBuff(r.id, {
            kind: RefereeBuffKind.Defense,
            value: 0.25,
            remainingSeconds: 2.0,
            source: 'refereeModels.HighGround',
            sourceCode: RefereeBuffSource.Highland,
            isSustainedActive: true,
          });
        }
      }
    }

    if (seven) {
      this.updateHighGround();
      this.updateFortresses();
    }
  }

  recordOutpostDestroyed(destroyedTeam: 'red' | 'blue'): void {
    if (this.rules.arenaId !== 'rmuc2027_7v7') return;
    const post = this.territories.find(
      (t) => t.team === destroyedTeam && t.kind === RefereeTerritoryKind.Outpost,
    );
    if (!post) return;
    this.stopOutpostRotation(destroyedTeam);
    if (post.temporaryOwner !== null && post.temporaryOwner !== post.fullOwner) {
      this.setFullControl(post, post.temporaryOwner);
      return;
    }
    this.getTeam(destroyedTeam).outpostHp = 0;
    if (post.temporaryOwner !== null) return;
    post.temporaryOwner = post.fullOwner;
    post.captureProgress = 0;
    post.fullControlProgress = 0;
    this.onOutpostChanged(post, false);
  }

  advance(elapsedSeconds: number): void {
    if (elapsedSeconds <= 0 || !Number.isFinite(elapsedSeconds) || this.stage === MATCH_STAGE.Paused) {
      return;
    }

    let remaining = elapsedSeconds;
    while (remaining > 1e-9) {
      const timed =
        !this.rules.isFreeRoam &&
        this.stage !== MATCH_STAGE.NotStarted &&
        this.stage !== MATCH_STAGE.Settlement;
      let step = this.stage === MATCH_STAGE.Settlement ? remaining : Math.min(remaining, 0.05);
      if (this.rules.arenaId === 'rmuc2027_7v7' && this.stage !== MATCH_STAGE.Settlement) {
        step = this.splitAtFieldBoundary(step);
      }
      if (timed) {
        step = Math.min(step, Math.max(0, this.phaseRemaining));
      }

      this.fieldClockSeconds += step;
      if (this.stage === MATCH_STAGE.InProgress && !this.rules.isFreeRoam) {
        this.advanceRunning(step);
      } else {
        if (this.isPractice) this.advanceField(step);
        this.advanceRobotTimers(step);
        if (this.isPractice) this.advanceTerritories(step);
        this.advanceHeat(step);
      }
      this.advanceRune(step);
      this.updateRuneOpportunities();

      remaining -= step;
      if (!timed || this.stage === MATCH_STAGE.Settlement) continue;
      this.phaseRemaining = Math.max(0, this.phaseRemaining - step);
      if (this.phaseRemaining <= 1e-9) {
        this.advancePhase();
      }
    }
  }

  executeRefereeCommand(action: string, targetId?: number, value?: number): void {
    switch (action) {
      case 'start':
        this.startMatch();
        break;
      case 'start-running':
      case 'skip-to-match':
        this.skipToStage(MATCH_STAGE.InProgress);
        break;
      case 'pause':
        this.pause();
        break;
      case 'resume':
        this.resume();
        break;
      case 'reset':
        this.resetMatch();
        break;
      case 'abort':
        this.abortMatch(value === 1 ? 'red' : value === 2 ? 'blue' : undefined);
        break;
      case 'yellow-card':
        if (targetId !== undefined) this.issueYellowCard(targetId);
        break;
      case 'red-card':
        if (targetId !== undefined) this.issueRedCard(targetId);
        break;
      case 'overpower':
        if (targetId !== undefined) this.applyChassisOverpower(targetId);
        break;
      case 'damage':
        if (targetId !== undefined) {
          const dmg = value ?? INFANTRY_17MM_RAW_DAMAGE;
          const attacker = targetId < 100 ? 103 : 3;
          this.applyRobotDamage(attacker, targetId, dmg);
        }
        break;
      case 'add-gold': {
        const team = targetId === 2 ? this.blue : this.red;
        team.gold = Math.max(0, team.gold + (value ?? 200));
        this.sequence++;
        break;
      }
      case 'trigger-rune':
        if (targetId !== undefined) this.triggerPowerRune(targetId);
        break;
      case 'set-base-shield':
        this.setBaseShield(targetId === 2 ? 'blue' : 'red', (value ?? 1) > 0);
        this.sequence++;
        break;
      case 'destroy-outpost':
        this.recordOutpostDestroyed(targetId === 2 ? 'blue' : 'red');
        this.sequence++;
        break;
      case 'revive':
        if (targetId !== undefined) {
          const robot = this.robots.get(targetId);
          if (robot && !robot.ejected) {
            robot.hp = robot.maxHp;
            robot.respawnRemaining = 0;
            robot.respawnTotal = 0;
            robot.heat = 0;
            robot.heatLockActive = false;
            robot.weaknessRemaining = 0;
            this.sequence++;
          }
        }
        break;
      default:
        break;
    }
  }

  getSnapshot(): MatchSnapshot {
    const phaseTime =
      this.stage === MATCH_STAGE.InProgress || this.stage === MATCH_STAGE.Settlement
        ? this.matchRemaining
        : this.phaseRemaining;

    const robots: MatchRobotSnapshot[] = Array.from(this.robots.values())
      .sort((a, b) => a.id - b.id)
      .map((r) => {
        const { rfidMask1, rfidMask2 } = splitRfidMask(r.rfidMask);
        const alive = this.isRobotAlive(r);
        const fireLocked =
          this.isFireLocked(r) || r.weaknessRemaining > 0 || (r.participated && !r.isOnline);
        const reserve =
          this.stage !== MATCH_STAGE.Settlement &&
          this.fortressOwner[teamIndex(r.team)] === r.id &&
          alive &&
          r.weaknessRemaining <= 0
            ? r.ammoReserve
            : 0;
        return {
          robotId: r.id,
          team: r.team,
          profileId: r.profileId,
          hp: r.hp,
          maxHp: r.maxHp,
          level: r.level,
          experience: r.experience,
          ammoRemaining: this.stage === MATCH_STAGE.Settlement ? 0 : r.ammoRemaining,
          ammoReserve: reserve,
          currentHeat: r.heat,
          heatLimit: r.heatLimit,
          coolingRate: this.effectiveCoolingRate(r),
          chassisPowerWatts: r.measuredPowerWatts,
          chassisPowerLimitWatts: this.effectiveChassisPowerLimit(r),
          superCapEnergyRatio: r.superCapEnergyRatio,
          chassisCutSeconds: r.chassisCutSeconds,
          overpowerRemainingSeconds: r.overpowerRemainingSeconds,
          respawnRemainingSeconds: r.respawnRemaining,
          respawnTotalSeconds: r.respawnTotal,
          invulnerableSeconds: r.invulnerableRemaining,
          weaknessRemainingSeconds: r.weaknessRemaining,
          fireLockRemainingSeconds: r.matchLockActive ? this.matchRemaining : r.fireLockRemaining,
          isAlive: alive,
          isOnline: r.isOnline,
          isDisabled: !alive || !r.isOnline || r.ejected || fireLocked || r.chassisCutSeconds > 0,
          isHeatLocked: r.heatLockActive,
          isRedCardEjected: r.ejected,
          yellowCards: r.yellowCards,
          inSupplyZone: r.atSupply,
          damageDealt: r.damageDealt,
          kills: r.kills,
          rfidMask1,
          rfidMask2,
          buffs: r.buffs.map((b) => ({
            kind: b.kind,
            value: b.value,
            remainingSeconds: b.remainingSeconds,
            totalSeconds: b.totalSeconds,
          })),
        };
      });

    const territories: MatchTerritorySnapshot[] = this.territories.map((t) => ({
      team: t.team,
      kind: t.kind,
      fullOwner: t.fullOwner,
      temporaryOwner: t.temporaryOwner ?? 'none',
      captureProgressSeconds: t.captureProgress,
      fullControlProgressSeconds: t.fullControlProgress,
      highGroundHolder: t.highGroundHolder ?? 'none',
    }));

    const rune: MatchRuneSnapshot = {
      angleRad: this.runeMotion.angle,
      direction: this.runeMotion.direction,
      redStage: this.runes[0].stage,
      blueStage: this.runes[1].stage,
      redLitMask: this.runes[0].lit,
      blueLitMask: this.runes[1].lit,
      redRemainingSec: this.runes[0].remaining,
      blueRemainingSec: this.runes[1].remaining,
      isLarge: this.runes[0].large || this.runes[1].large || this.runePracticeLarge,
      isStopped: this.runeStopped,
    };

    const redControl =
      this.rules.arenaId === 'rmul2027_3v3'
        ? Math.ceil(this.red.control - 1e-8)
        : Math.floor(this.red.control + 1e-8);
    const blueControl =
      this.rules.arenaId === 'rmul2027_3v3'
        ? Math.ceil(this.blue.control - 1e-8)
        : Math.floor(this.blue.control + 1e-8);

    return {
      sequence: this.sequence,
      resetSequence: this.resetSequence,
      arenaId: this.rules.arenaId,
      stage: this.stage,
      phaseRemainingSeconds: phaseTime,
      elapsedSeconds: this.matchElapsed,
      redGold: this.red.gold,
      blueGold: this.blue.gold,
      redBaseHp: this.red.baseHp,
      blueBaseHp: this.blue.baseHp,
      redOutpostHp: this.red.outpostHp,
      blueOutpostHp: this.blue.outpostHp,
      redScore: this.redScore,
      blueScore: this.blueScore,
      redControl,
      blueControl,
      winnerTeam: this.winner === 'red' ? 1 : this.winner === 'blue' ? 2 : 0,
      winReasonCode: this.winReason,
      currentRound: this.currentRound,
      totalRounds: this.totalRounds,
      robots,
      territories,
      rune,
      customUiGraphics: this.customUiGraphics.slice(),
      muzzleSpeedMps: this.lastMuzzleSpeedMps,
    };
  }

  getOutpostOwner(team: 'red' | 'blue'): 'red' | 'blue' {
    return (
      this.territories.find((t) => t.team === team && t.kind === RefereeTerritoryKind.Outpost)
        ?.fullOwner ?? team
    );
  }

  getControlZones(): ReadonlyArray<ControlZoneInternal> {
    return this.controlZones;
  }

  getRobotInternal(robotId: number): Readonly<RobotInternalState> | undefined {
    return this.robots.get(robotId);
  }

  // --- Internal Helpers ---

  private getTeam(team: 'red' | 'blue'): TeamInternalState {
    return team === 'red' ? this.red : this.blue;
  }

  private isRobotAlive(robot: RobotInternalState): boolean {
    return robot.hp > 0 && !robot.ejected;
  }

  private isFireLocked(robot: RobotInternalState): boolean {
    return robot.matchLockActive || robot.heatLockActive || robot.fireLockRemaining > 0;
  }

  private canActivate(robot: RobotInternalState): boolean {
    return robot.isOnline && this.isRobotAlive(robot) && robot.weaknessRemaining <= 0;
  }

  private effectiveChassisPowerLimit(robot: RobotInternalState): number {
    return robot.respawnPowerBoostRemaining > 0
      ? Math.min(200, robot.chassisPowerWatts * 2)
      : robot.chassisPowerWatts;
  }

  private effectiveCoolingRate(robot: RobotInternalState): number {
    const buffs = this.getEffectiveBuffs(robot);
    return Math.max(
      robot.coolingPerSecond * buffs.coolingMultiplier,
      robot.coolingPerSecond + buffs.coolingBonus,
    );
  }

  private getEffectiveBuffs(robot: RobotInternalState): {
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

  private getAttackMultiplier(robot: RobotInternalState): number {
    let mult = 1.0;
    for (const b of robot.buffs) {
      if (b.kind === RefereeBuffKind.Attack && b.value > mult) mult = b.value;
    }
    return mult;
  }

  private outOfCombatRemaining(robot: RobotInternalState): number {
    if (this.stage === MATCH_STAGE.Settlement || robot.lastCombatActionTime === null) return 0;
    const elapsed = this.fieldClockSeconds - robot.lastCombatActionTime;
    if (elapsed < 0) return 0;
    return clamp(OUT_OF_COMBAT_DELAY_SECONDS - elapsed, 0, OUT_OF_COMBAT_DELAY_SECONDS);
  }

  private isOutOfCombat(robot: RobotInternalState): boolean {
    return this.outOfCombatRemaining(robot) <= 1e-8;
  }

  private enterCombat(robot: RobotInternalState): void {
    robot.lastCombatActionTime = this.fieldClockSeconds;
    this.updateHealingRate(robot);
  }

  private computeRemoteHealing(robot: RobotInternalState): number {
    return Math.round(robot.maxHp * 0.6 * this.getLogisticsLambda(robot.team));
  }

  private computeBuildingDamage(
    owner: 'red' | 'blue',
    rawDamage: number,
    attackerId?: number,
  ): number {
    const attacker = attackerId !== undefined ? this.robots.get(attackerId) : undefined;
    const mult = attacker && attacker.team !== owner ? this.getAttackMultiplier(attacker) : 1.0;
    return applyBuffDamage2027(rawDamage, mult, runeDefense(this.runes[teamIndex(owner)]), 0);
  }

  private stopOutpostRotation(...teams: Array<'red' | 'blue'>): void {
    for (const team of teams) {
      this.outpostSpinStoppedMask |= team === 'red' ? 1 : 2;
    }
  }

  private advanceRunning(step: number): void {
    const prevRemaining = this.matchRemaining;
    this.matchElapsed += step;
    this.matchRemaining = Math.max(0, this.matchRemaining - step);

    this.advancePeriodicGold(prevRemaining, this.matchRemaining);
    this.advanceField(step);

    if (this.rules.arenaId === 'rmuc2027_7v7') {
      const r7 = this.robots.get(7);
      const b7 = this.robots.get(107);
      if (r7) this.collectSentryAmmo(r7);
      if (b7) this.collectSentryAmmo(b7);
    }

    this.advanceRobotTimers(step);
    this.advanceTerritories(step);
    this.advanceHeat(step);
    this.awardDisadvantageCompensation();

    if (this.rules.arenaId === 'rmuc2027_7v7' && this.matchElapsed >= 180 - 1e-8) {
      this.stopOutpostRotation('red', 'blue');
    }

    if (this.checkImmediateWinner()) return;

    if (this.matchRemaining <= 1e-9) {
      this.stage = MATCH_STAGE.Settlement;
      this.phaseRemaining = 0;
      this.winner = this.determineTimedWinner();
      if (this.winner === 'red') this.redScore++;
      else if (this.winner === 'blue') this.blueScore++;
      this.sequence++;
    }
  }

  private advancePhase(): void {
    switch (this.stage) {
      case MATCH_STAGE.Preparation:
        this.stage = MATCH_STAGE.SelfCheck;
        this.phaseRemaining = this.rules.selfCheckSeconds;
        for (const r of this.robots.values()) {
          if (!r.ejected) {
            r.hp = r.maxHp;
            r.respawnRemaining = 0;
            r.respawnTotal = 0;
          }
        }
        break;
      case MATCH_STAGE.SelfCheck:
        this.stage = MATCH_STAGE.Countdown5s;
        this.phaseRemaining = this.rules.countdownSeconds;
        break;
      case MATCH_STAGE.Countdown5s:
        this.clearWarmupField();
        this.stage = MATCH_STAGE.InProgress;
        this.updateRuneOpportunities();
        this.phaseRemaining = this.rules.matchSeconds;
        this.matchRemaining = this.rules.matchSeconds;
        break;
      case MATCH_STAGE.InProgress:
        this.stage = MATCH_STAGE.Settlement;
        this.phaseRemaining = 0;
        if (!this.winner) {
          this.winner = this.determineTimedWinner();
          if (this.winner === 'red') this.redScore++;
          else if (this.winner === 'blue') this.blueScore++;
        }
        break;
      default:
        this.phaseRemaining = 0;
        break;
    }
    this.sequence++;
  }

  private clearWarmupField(): void {
    const prev = Array.from(this.robots.values()).map((r) => ({
      id: r.id,
      profileId: r.profileId,
      isOnline: r.isOnline,
      participated: r.participated,
      ejected: r.ejected,
      chassisPriority: r.chassisPriority,
      weaponPriority: r.weaponPriority,
    }));
    this.initializeRound();
    for (const old of prev) {
      const r = this.robots.get(old.id);
      if (!r) continue;
      r.profileId = old.profileId;
      r.isOnline = old.isOnline;
      r.participated = old.participated;
      r.ejected = old.ejected;
      if (isInfantryId(r.id)) {
        r.chassisPriority = old.chassisPriority;
        r.weaponPriority = old.weaponPriority;
        this.applyAttributes(
          r,
          getInfantryAttributes2027(this.rules.arenaId, r.level, old.chassisPriority, old.weaponPriority),
          false,
        );
      }
      r.hp = r.ejected ? 0 : r.maxHp;
    }
  }

  private advancePeriodicGold(prevRemaining: number, remaining: number): void {
    if (this.rules.arenaId === 'rmul2027_3v3') {
      this.awardAtRemaining(prevRemaining, remaining, 239, 200);
      this.awardAtRemaining(prevRemaining, remaining, 179, 200);
      this.awardAtRemaining(prevRemaining, remaining, 119, 300);
      this.awardAtRemaining(prevRemaining, remaining, 59, 300);
    } else if (this.rules.arenaId === 'rmuc2027_7v7') {
      for (const threshold of [359, 299, 239, 179, 119]) {
        this.awardAtRemaining(prevRemaining, remaining, threshold, 100);
      }
      this.awardAtRemaining(prevRemaining, remaining, 59, 300);
    }
  }

  private awardAtRemaining(prev: number, rem: number, threshold: number, amount: number): void {
    if (prev > threshold + 1e-8 && rem <= threshold + 1e-8) {
      this.red.gold += amount;
      this.blue.gold += amount;
      this.emitEvent('periodic_gold', `Periodic income: +${amount} gold.`, 'success', 0);
    }
  }

  private advanceControlZones(dt: number): void {
    for (const z of this.controlZones) {
      if (z.owner !== null) {
        const opp = this.getTeam(oppositeTeam(z.owner));
        opp.control = Math.max(0, opp.control - dt);
        if (opp.control < 1e-8) opp.control = 0;
      }
      const red = z.redActive;
      const blue = z.blueActive;
      if (red && blue) continue;
      if (red && z.blueProgress === 0) z.redProgress = Math.min(5, z.redProgress + dt);
      else if (red && z.blueProgress > 0) z.blueProgress = Math.max(0, z.blueProgress - dt);
      else if (blue && z.redProgress === 0) z.blueProgress = Math.min(5, z.blueProgress + dt);
      else if (blue && z.redProgress > 0) z.redProgress = Math.max(0, z.redProgress - dt);
      else if (z.redProgress > 0 || z.blueProgress > 0) {
        z.redProgress = Math.max(0, z.redProgress - dt);
        z.blueProgress = Math.max(0, z.blueProgress - dt);
      }
      if (z.redProgress < 1e-6) z.redProgress = 0;
      if (z.blueProgress < 1e-6) z.blueProgress = 0;
      if (z.redProgress >= 5 - 1e-8) z.owner = 'red';
      else if (z.blueProgress >= 5 - 1e-8) z.owner = 'blue';
      else if (z.redProgress === 0 && z.blueProgress === 0) z.owner = null;
    }
  }

  private advanceField(dt: number): void {
    this.advanceControlZones(dt);
    if (this.rules.arenaId !== 'rmuc2027_7v7') return;
    if (this.red.dartWindowSeconds !== null) {
      this.red.dartWindowSeconds = Math.max(0, this.red.dartWindowSeconds - dt);
    }
    if (this.blue.dartWindowSeconds !== null) {
      this.blue.dartWindowSeconds = Math.max(0, this.blue.dartWindowSeconds - dt);
    }

    for (let i = 0; i < 2; i++) {
      if ((this.openBaseMask & (1 << i)) !== 0) continue;
      this.enemyVisit[i] = 0;
      for (const robot of this.robots.values()) {
        if (teamIndex(robot.team) === i) continue;
        const holdingEnemyFortress =
          this.isRobotAlive(robot) &&
          robot.buffs.some((b) => this.isEnemyFortressBuff(b) && b.isSustainedActive);
        if (holdingEnemyFortress) {
          robot.captureSeconds += dt;
          robot.captureHoldSeconds = 3.0;
        } else if (robot.captureSeconds > 0) {
          robot.captureHoldSeconds -= dt;
          if (robot.captureHoldSeconds <= 1e-8) {
            robot.captureSeconds = 0;
            robot.captureHoldSeconds = 0;
          }
        }
        this.enemyVisit[i] = Math.max(this.enemyVisit[i], robot.captureSeconds);
      }

      if (this.enemyVisit[i] >= 10 - 1e-8) {
        this.enemyVisit[i] = 10;
        this.openBaseMask |= 1 << i;
        this.stopOutpostRotation(i === 0 ? 'blue' : 'red');
        this.emitEvent('fortress_captured', `Enemy fortress captured; base shield opened.`, 'warn');
        for (const robot of this.robots.values()) {
          if (teamIndex(robot.team) === i) continue;
          robot.buffs = robot.buffs.filter((b) => !this.isEnemyFortressBuff(b));
          robot.captureSeconds = 0;
          robot.captureHoldSeconds = 0;
        }
      }
    }
  }

  private advanceRobotTimers(dt: number): void {
    for (const robot of this.robots.values()) {
      if (robot.chassisCutSeconds > 0) {
        robot.chassisCutSeconds = Math.max(0, robot.chassisCutSeconds - dt);
        if (robot.chassisCutSeconds < 1e-8) robot.chassisCutSeconds = 0;
      }
      if (robot.overpowerRemainingSeconds > 0) {
        robot.overpowerRemainingSeconds = Math.max(0, robot.overpowerRemainingSeconds - dt);
        if (robot.overpowerRemainingSeconds < 1e-8) robot.overpowerRemainingSeconds = 0;
      }
      if (robot.screenBlockSeconds > 0) {
        robot.screenBlockSeconds = Math.max(0, robot.screenBlockSeconds - dt);
      }
      if (robot.fireLockRemaining > 0) {
        robot.fireLockRemaining -= dt;
        if (robot.fireLockRemaining < 1e-8) {
          robot.fireLockRemaining = 0;
          robot.fireLockTotal = 0;
        }
      }
      if (robot.invulnerableRemaining > 0) {
        robot.invulnerableElapsed += dt;
        robot.invulnerableRemaining = Math.max(0, robot.invulnerableRemaining - dt);
        if (robot.invulnerableRemaining <= 1e-8) {
          robot.invulnerableRemaining = 0;
          robot.invulnerableTotal = 0;
          if (robot.weaknessRemaining <= 0) robot.invulnerableFromReadBarRespawn = false;
        }
      }
      if (robot.weaknessRemaining > 0 && !robot.invulnerableFromReadBarRespawn) {
        robot.weaknessRemaining = Math.max(0, robot.weaknessRemaining - dt);
        if (robot.weaknessRemaining <= 1e-8) {
          robot.weaknessRemaining = 0;
          robot.weaknessTotal = 0;
        }
      }
      robot.respawnPowerBoostRemaining = Math.max(0, robot.respawnPowerBoostRemaining - dt);

      if (
        this.stage === MATCH_STAGE.InProgress &&
        robot.participated &&
        !robot.isOnline &&
        this.isRobotAlive(robot)
      ) {
        robot.offlineDamageAccumulator += dt * robot.maxHp * 0.05;
        const offlineDmg = Math.floor(robot.offlineDamageAccumulator + 1e-8);
        if (offlineDmg > 0) {
          robot.offlineDamageAccumulator -= offlineDmg;
          robot.hp = Math.max(0, robot.hp - offlineDmg);
          if (!this.isRobotAlive(robot)) this.onRobotDeath(robot, null);
        }
      }

      let healing = 0;
      for (let i = robot.buffs.length - 1; i >= 0; i--) {
        const buff = robot.buffs[i];
        if (buff.kind === RefereeBuffKind.Healing) {
          const interval = buff.isSustainedActive ? dt : Math.min(dt, buff.remainingSeconds);
          healing = Math.max(healing, buff.value * interval);
        }
        if (buff.isSustainedActive) continue;
        buff.remainingSeconds -= dt;
        if (buff.remainingSeconds <= 1e-8) {
          robot.buffs.splice(i, 1);
        }
      }

      if (
        this.fortressOwner[teamIndex(robot.team)] === robot.id &&
        !robot.buffs.some((b) => this.isFortressShieldBuff(b))
      ) {
        this.releaseFortress(robot);
      }

      this.updateHealingRate(robot);
      if (this.canActivate(robot) && healing > 0 && robot.hp < robot.maxHp) {
        robot.healingAccumulator += healing;
        const rounding = this.rules.arenaId === 'rmuc2027_7v7' ? 0.5 : 0;
        const amount = Math.floor(robot.healingAccumulator + rounding + 1e-8);
        robot.healingAccumulator -= amount;
        robot.hp = Math.min(robot.maxHp, robot.hp + amount);
      } else {
        robot.healingAccumulator = 0;
      }

      if (robot.pendingAmmoDelay > 0) {
        robot.pendingAmmoDelay = Math.max(0, robot.pendingAmmoDelay - dt);
        if (robot.pendingAmmoDelay <= 1e-9) {
          const ammo = robot.pendingAmmo;
          robot.ammoRemaining += ammo;
          robot.pendingAmmo = 0;
          robot.pendingAmmoDelay = 0;
          this.onSupplyDelivered?.(robot.id, ammo, 0);
        }
      }

      if (robot.pendingHealDelay > 0) {
        robot.pendingHealDelay = Math.max(0, robot.pendingHealDelay - dt);
        if (robot.pendingHealDelay <= 1e-9) {
          const before = robot.hp;
          if (robot.isOnline && this.isRobotAlive(robot)) {
            robot.hp = Math.min(robot.maxHp, robot.hp + this.computeRemoteHealing(robot));
          }
          robot.pendingHealDelay = 0;
          robot.pendingHealAmount = 0;
          robot.pendingHealCost = 0;
          if (robot.isOnline && this.isRobotAlive(robot)) {
            this.onSupplyDelivered?.(robot.id, 0, robot.hp - before);
          }
        }
      }

      if (robot.isOnline && !robot.ejected && !this.isRobotAlive(robot) && robot.respawnRemaining > 0) {
        const accel =
          this.rules.arenaId === 'rmuc2027_7v7' &&
          (robot.atSupply || this.getTeam(robot.team).baseHp < 4000)
            ? 4
            : 1;
        robot.respawnRemaining = Math.max(0, robot.respawnRemaining - dt * accel);
        if (robot.respawnRemaining < 1e-8) robot.respawnRemaining = 0;
      }
    }
  }

  private advanceHeat(dt: number): void {
    this.heatAccumulator += dt;
    const ticks = Math.floor((this.heatAccumulator + 1e-9) * 10);
    if (ticks < 1) return;
    this.heatAccumulator -= ticks / 10;
    for (const robot of this.robots.values()) {
      if (robot.heat <= 0 && !robot.heatLockActive) continue;
      const cooling = this.effectiveCoolingRate(robot);
      robot.heat = Math.max(0, robot.heat - (ticks * cooling) / 10);
      if (!robot.heatLockActive || robot.heat > 1e-9) continue;
      robot.heat = 0;
      robot.heatLockActive = false;
      robot.heatAtLock = 0;
    }
  }

  private awardDisadvantageCompensation(): void {
    if (this.rules.arenaId !== 'rmul2027_3v3') return;
    const diff = Math.abs(this.red.control - this.blue.control);
    const thresholds = diff >= 400 ? 2 : diff >= 200 ? 1 : 0;
    const trailing = this.red.control < this.blue.control ? this.red : this.blue;
    while (trailing.compensationSteps < thresholds) {
      trailing.gold += 200;
      trailing.compensationSteps++;
      this.emitEvent(
        'comeback_bonus',
        `${trailing.team.toUpperCase()} received +200 comeback bonus gold.`,
        'success',
        trailing.team === 'red' ? 1 : 2,
      );
    }
  }

  private calculateRespawnSeconds(robot: RobotInternalState): number {
    if (this.rules.arenaId === 'rmul2027_3v3') {
      const diff = this.getTeam(oppositeTeam(robot.team)).control - this.getTeam(robot.team).control;
      const factor = diff >= 400 ? 0.5 : diff >= 200 ? 0.67 : 1.0;
      return (5.0 + robot.respawnCount * 5.0) * factor;
    }
    const baseSeconds = 10.0 + Math.round(this.matchElapsed / 10.0) + robot.respawnCount * 20.0;
    const lambda = this.getLogisticsLambda(robot.team);
    return baseSeconds / Math.max(0.5, lambda);
  }

  private onRobotDeath(victim: RobotInternalState, attacker: RobotInternalState | null): void {
    victim.hp = 0;
    victim.heat = 0;
    victim.heatAtLock = 0;
    victim.heatLockActive = false;
    victim.pendingAmmo = 0;
    victim.pendingHealAmount = 0;
    victim.pendingHealCost = 0;
    victim.pendingAmmoDelay = 0;
    victim.pendingHealDelay = 0;
    victim.weaknessRemaining = 0;
    victim.weaknessTotal = 0;
    victim.invulnerableRemaining = 0;
    victim.invulnerableTotal = 0;
    victim.invulnerableElapsed = 0;
    victim.invulnerableFromReadBarRespawn = false;
    victim.respawnPowerBoostRemaining = 0;
    victim.canBuyHere = false;
    victim.healingAccumulator = 0;
    victim.buffs = victim.buffs.filter((b) => b.sourceCode === RefereeBuffSource.PowerRune);

    if (this.rules.arenaId === 'rmuc2027_7v7') {
      this.updateHighGround();
      this.updateFortresses();
    }
    if (attacker && attacker.team !== victim.team) attacker.kills++;
    this.emitEvent('robot_destroyed', `Robot ${victim.id} destroyed.`, 'warn');
    this.crossings.delete(victim.id);
    this.lastCard.delete(victim.id);

    if (this.rules.arenaId === 'rmul2027_3v3') {
      const team = this.getTeam(victim.team);
      team.control = Math.max(0, team.control - 10);
    }

    if (this.rules.arenaId === 'rmuc2027_7v7') {
      const recipients = this.experienceRecipients(attacker, victim.team);
      if (recipients.length > 0) {
        const avgExp = recipients.reduce((acc, r) => acc + r.experience, 0) / recipients.length;
        const avgLevel = getLevelForExperience2027(this.rules.arenaId, Math.floor(avgExp));
        const xp = 10 * victim.level * (5 + Math.max(0, victim.level - avgLevel));
        for (const r of recipients) this.addExperience(r, xp / recipients.length);
      }
    }

    victim.respawnRemaining = this.rules.allowsRespawn ? this.calculateRespawnSeconds(victim) : 0;
    victim.respawnTotal = victim.respawnRemaining;
    this.checkImmediateWinner();
  }

  private checkImmediateWinner(): boolean {
    if (this.stage !== MATCH_STAGE.InProgress || this.rules.isFreeRoam) return false;
    let w: 'red' | 'blue' | null = null;
    let reason = MatchWinReasonCode.None;

    if (this.rules.arenaId === 'rmul2027_1v1') {
      const red = this.robots.get(3);
      const blue = this.robots.get(103);
      if (red && blue && this.isRobotAlive(red) !== this.isRobotAlive(blue)) {
        w = this.isRobotAlive(red) ? 'red' : 'blue';
        reason = MatchWinReasonCode.AllAnnihilated;
      }
    } else if (this.rules.arenaId === 'rmul2027_3v3') {
      if ((this.red.control <= 0) !== (this.blue.control <= 0)) {
        w = this.red.control > 0 ? 'red' : 'blue';
        reason = MatchWinReasonCode.VpZero;
      }
    } else if (this.rules.arenaId === 'rmuc2027_7v7') {
      if ((this.red.baseHp <= 0) !== (this.blue.baseHp <= 0)) {
        w = this.red.baseHp > 0 ? 'red' : 'blue';
        reason = MatchWinReasonCode.BaseDestroyed;
      }
    }

    if (w !== null) {
      this.winner = w;
      this.winReason = reason;
      this.stage = MATCH_STAGE.Settlement;
      this.phaseRemaining = 0;
      if (w === 'red') this.redScore++;
      else this.blueScore++;
      this.sequence++;
      return true;
    }
    return false;
  }

  private determineTimedWinner(): 'red' | 'blue' | null {
    const decide = (redVal: number, blueVal: number, reason: MatchWinReasonCode) => {
      this.winReason = reason;
      return redVal === blueVal ? null : redVal > blueVal ? 'red' : 'blue';
    };

    if (this.rules.arenaId === 'rmul2027_1v1') {
      const red = this.robots.get(3)!;
      const blue = this.robots.get(103)!;
      if (red.hp !== blue.hp) return decide(red.hp, blue.hp, MatchWinReasonCode.HigherLivingHp);
      if (this.red.firstDamageTime !== this.blue.firstDamageTime) {
        this.winReason = MatchWinReasonCode.EarlierFirstDamage;
        return this.laterTimeWinner(this.red.firstDamageTime, this.blue.firstDamageTime);
      }
      if (red.hp === red.maxHp && blue.hp === blue.maxHp) {
        if (this.red.ammoFired !== this.blue.ammoFired) {
          return decide(this.red.ammoFired, this.blue.ammoFired, MatchWinReasonCode.HigherAmmoFired);
        }
        if (this.red.firstShotTime !== this.blue.firstShotTime) {
          this.winReason = MatchWinReasonCode.EarlierFirstShot;
          return this.earlierTimeWinner(this.red.firstShotTime, this.blue.firstShotTime);
        }
      }
      this.winReason = MatchWinReasonCode.Draw;
      return null;
    }

    const redControl =
      this.rules.arenaId === 'rmul2027_3v3'
        ? Math.ceil(this.red.control - 1e-8)
        : Math.floor(this.red.control + 1e-8);
    const blueControl =
      this.rules.arenaId === 'rmul2027_3v3'
        ? Math.ceil(this.blue.control - 1e-8)
        : Math.floor(this.blue.control + 1e-8);

    if (redControl !== blueControl) {
      return decide(
        redControl,
        blueControl,
        this.rules.arenaId === 'rmul2027_3v3'
          ? MatchWinReasonCode.HigherVp
          : MatchWinReasonCode.HigherControl,
      );
    }

    if (this.rules.arenaId === 'rmuc2027_7v7') {
      if (this.red.baseHp !== this.blue.baseHp) {
        return decide(this.red.baseHp, this.blue.baseHp, MatchWinReasonCode.HigherBaseHp);
      }
      if (this.red.outpostHp !== this.blue.outpostHp) {
        return decide(this.red.outpostHp, this.blue.outpostHp, MatchWinReasonCode.HigherOutpostHp);
      }
    }

    if (this.red.damageDealt !== this.blue.damageDealt) {
      return decide(this.red.damageDealt, this.blue.damageDealt, MatchWinReasonCode.HigherDamage);
    }

    const redLivingHp = this.sumLivingHp('red');
    const blueLivingHp = this.sumLivingHp('blue');
    if (redLivingHp !== blueLivingHp) {
      return decide(redLivingHp, blueLivingHp, MatchWinReasonCode.HigherLivingHp);
    }

    this.winReason = MatchWinReasonCode.Draw;
    return null;
  }

  private sumLivingHp(team: 'red' | 'blue'): number {
    let sum = 0;
    for (const r of this.robots.values()) {
      if (r.team === team && this.isRobotAlive(r)) sum += r.hp;
    }
    return sum;
  }

  private laterTimeWinner(red: number | null, blue: number | null): 'red' | 'blue' | null {
    if (red === null) return blue === null ? null : 'red';
    if (blue === null) return 'blue';
    return red === blue ? null : red > blue ? 'red' : 'blue';
  }

  private earlierTimeWinner(red: number | null, blue: number | null): 'red' | 'blue' | null {
    if (red === null) return blue === null ? null : 'blue';
    if (blue === null) return 'red';
    return red === blue ? null : red < blue ? 'red' : 'blue';
  }

  private experienceRecipients(
    attacker: RobotInternalState | null,
    defenderTeam: 'red' | 'blue',
  ): RobotInternalState[] {
    if (attacker && isInfantryId(attacker.id) && attacker.team !== defenderTeam) {
      return [attacker];
    }
    return Array.from(this.robots.values()).filter(
      (r) => r.team !== defenderTeam && this.isRobotAlive(r) && r.isOnline && isInfantryId(r.id),
    );
  }

  private creditDamage(
    attacker: RobotInternalState | null,
    defenderTeam: 'red' | 'blue',
    damage: number,
    experience: number,
  ): void {
    if (damage <= 0) return;
    this.getTeam(oppositeTeam(defenderTeam)).damageDealt += damage;
    if (attacker && attacker.team !== defenderTeam) attacker.damageDealt += damage;
    if (this.rules.arenaId !== 'rmuc2027_7v7') return;
    const recipients = this.experienceRecipients(attacker, defenderTeam);
    for (const r of recipients) this.addExperience(r, experience / recipients.length);
  }

  private addExperience(robot: RobotInternalState, amount: number): void {
    if (
      this.stage === MATCH_STAGE.Settlement ||
      this.rules.arenaId !== 'rmuc2027_7v7' ||
      !isInfantryId(robot.id) ||
      amount <= 0
    ) {
      return;
    }
    const ti = teamIndex(robot.team);
    const side = this.runes[ti];
    let totalAmount = amount;
    if (side.stage === RuneStage.Active && !side.large && !side.noTimeout) {
      const bonus = Math.min(amount, 1200 - side.bonusExperience);
      totalAmount += bonus;
      side.bonusExperience += bonus;
    }
    robot.experience = Math.round((robot.experience + totalAmount) * 10) / 10;
    const level = getLevelForExperience2027(this.rules.arenaId, Math.floor(robot.experience));
    if (level <= robot.level) return;
    const prevMax = robot.maxHp;
    robot.level = level;
    const attrs = getInfantryAttributes2027(
      this.rules.arenaId,
      robot.level,
      robot.chassisPriority,
      robot.weaponPriority,
    );
    this.applyAttributes(robot, attrs, false);
    if (this.isRobotAlive(robot)) robot.hp += Math.max(0, robot.maxHp - prevMax);
    this.updateHealingRate(robot);
  }

  private applyAttributes(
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

  // --- Territory & Supply & Fortress Logic ---

  private friendlyOutpost(robot: RobotInternalState): 'red' | 'blue' | null {
    for (const t of this.territories) {
      if (
        t.kind === RefereeTerritoryKind.Outpost &&
        t.temporaryOwner === null &&
        t.fullOwner === robot.team &&
        (robot.rfidMask & (1n << BigInt(8 + teamIndex(t.team)))) !== 0n
      ) {
        return t.team;
      }
    }
    return null;
  }

  private updateSupply(robot: RobotInternalState): void {
    const seven = this.rules.arenaId === 'rmuc2027_7v7';
    const atBase = seven && (robot.rfidMask & (1n << BigInt(2 + teamIndex(robot.team)))) !== 0n;
    const post = this.friendlyOutpost(robot);

    if (robot.weaknessRemaining > 0) {
      if (!robot.atSupply && !atBase && post === null) return;
      robot.weaknessRemaining = 0;
      robot.weaknessTotal = 0;
      if (!seven || robot.invulnerableFromReadBarRespawn) {
        const minimum = seven ? 10 : 0;
        robot.invulnerableRemaining = Math.min(
          robot.invulnerableRemaining,
          Math.max(0, minimum - robot.invulnerableElapsed),
        );
        if (robot.invulnerableRemaining <= 1e-8) {
          robot.invulnerableRemaining = 0;
          robot.invulnerableTotal = 0;
          robot.invulnerableFromReadBarRespawn = false;
        } else {
          robot.invulnerableTotal = minimum;
        }
      }
    }

    robot.canBuyHere =
      robot.atSupply ||
      atBase ||
      post !== null ||
      (seven && (robot.rfidMask & (1n << 10n)) !== 0n);

    if (atBase) {
      this.addBuff(robot.id, {
        kind: RefereeBuffKind.Defense,
        value: 0.5,
        remainingSeconds: 2.0,
        source: 'renderOptionsSchema.Base',
        sourceCode: RefereeBuffSource.BaseTerritory,
        isSustainedActive: true,
      });
    }
    if (robot.atSupply) {
      this.addBuff(robot.id, {
        kind: RefereeBuffKind.Healing,
        value: this.computeHealingRate(robot),
        remainingSeconds: 2.0,
        source: 'refereeModels.SupplyZone',
        sourceCode: RefereeBuffSource.Supply,
        isSustainedActive: true,
      });
    }
    if (post !== null) {
      this.addBuff(robot.id, {
        kind: RefereeBuffKind.Healing,
        value: this.computeHealingRate(robot) / 2,
        remainingSeconds: 2.0,
        source: 'terrain.OutpostPoint',
        sourceCode: RefereeBuffSource.OutpostTerritory,
        isSustainedActive: true,
        outpostSide: post,
      });
    }
  }

  private computeHealingRate(robot: RobotInternalState): number {
    if (this.rules.arenaId === 'rmuc2027_7v7') {
      const rate = this.matchElapsed >= 240 - 1e-8 && this.isOutOfCombat(robot) ? 0.25 : 0.1;
      return robot.maxHp * rate * this.getLogisticsLambda(robot.team);
    }
    const deficit = this.getTeam(oppositeTeam(robot.team)).control - this.getTeam(robot.team).control;
    return robot.maxHp * (deficit >= 400 ? 0.5 : deficit >= 200 ? 0.33 : 0.25);
  }

  private updateHealingRate(robot: RobotInternalState): void {
    for (const buff of robot.buffs) {
      if (
        buff.kind !== RefereeBuffKind.Healing ||
        (buff.sourceCode !== RefereeBuffSource.Supply &&
          buff.sourceCode !== RefereeBuffSource.OutpostTerritory)
      ) {
        continue;
      }
      buff.value =
        this.computeHealingRate(robot) *
        (buff.sourceCode === RefereeBuffSource.OutpostTerritory ? 0.5 : 1);
    }
  }

  private collectSentryAmmo(robot: RobotInternalState): void {
    if (
      this.stage !== MATCH_STAGE.InProgress ||
      this.rules.arenaId !== 'rmuc2027_7v7' ||
      !isSentryId(robot.id) ||
      !robot.atSupply ||
      !robot.isOnline ||
      !this.isRobotAlive(robot)
    ) {
      return;
    }
    const minutes = Math.floor((this.matchElapsed + 1e-8) / 60);
    const amount = (minutes - robot.sentryMinutesCollected) * 100;
    if (amount <= 0) return;
    robot.sentryMinutesCollected = minutes;
    robot.ammoRemaining += amount;
    this.onSupplyDelivered?.(robot.id, amount, 0);
  }

  private updateTerrain(
    r: RobotInternalState,
    zones: readonly ArenaZone2027[],
    pos: Vec3Tuple,
    seven: boolean,
  ): void {
    const localX = r.team === 'red' ? pos.x : -pos.x;
    const localY = r.team === 'red' ? pos.y : -pos.y;
    let card: ArenaZone2027 | null = null;
    let side = 1;
    const signs = seven ? [1, -1] : [1];
    for (const sign of signs) {
      const found = zones.find(
        (z) => z.route !== 0 && zoneContainsPoint(z, localX * sign, localY * sign, pos.z),
      );
      if (found) {
        card = found;
        side = sign;
        break;
      }
    }
    if (card === null && r.rfidMask !== 0n) this.crossings.delete(r.id);
    const prev = this.lastCard.get(r.id);
    if (prev && prev.side === side && prev.card === card) return;
    this.lastCard.set(r.id, { side, card });
    if (!card) return;

    const existing = this.crossings.get(r.id);
    if (
      existing &&
      existing.route === card.route &&
      existing.side === side &&
      this.fieldClockSeconds - existing.time <= (existing.first === ZoneKind.HighlandLow ? 5 : 3)
    ) {
      if (card.kind === ZoneKind.TunnelMiddle) {
        existing.middle = true;
        return;
      }
      let source: string | null = null;
      if (
        existing.first === ZoneKind.RoadLow &&
        card.kind === ZoneKind.RoadHigh &&
        (this.roadCooldown.get(r.id) ?? 0) <= this.fieldClockSeconds
      ) {
        source = 'terrain.RoadCrossing';
      } else if (existing.first === ZoneKind.HighlandLow && card.kind === ZoneKind.HighGround) {
        source = 'terrain.HighGroundCrossing';
      } else if (
        (existing.first === ZoneKind.TunnelA && card.kind === ZoneKind.TunnelB) ||
        (existing.first === ZoneKind.TunnelB && card.kind === ZoneKind.TunnelA)
      ) {
        source = existing.middle || !seven ? 'terrain.TunnelPassage' : 'terrain.TunnelCrossing';
      }

      if (source !== null) {
        const duration =
          source === 'terrain.RoadCrossing'
            ? 5
            : source === 'terrain.TunnelPassage'
              ? seven
                ? 120
                : 60
              : 30;
        let otherMax = 0;
        for (const b of r.buffs) {
          if (
            b.source !== source &&
            (b.source === 'terrain.RoadCrossing' ||
              b.source === 'terrain.HighGroundCrossing' ||
              b.source === 'terrain.TunnelPassage' ||
              b.source === 'terrain.TunnelCrossing')
          ) {
            otherMax = Math.max(otherMax, b.remainingSeconds);
          }
        }
        if (source === 'terrain.RoadCrossing') {
          this.roadCooldown.set(r.id, this.fieldClockSeconds + 15);
        }
        if (source === 'terrain.TunnelPassage') {
          this.addBuff(r.id, {
            kind: RefereeBuffKind.CoolingMultiplier,
            value: 1.5,
            remainingSeconds: duration,
            source,
            sourceCode: RefereeBuffSource.TerrainLeap,
            isSustainedActive: false,
          });
        } else {
          this.addBuff(r.id, {
            kind: RefereeBuffKind.Defense,
            value: 0.25,
            remainingSeconds: duration,
            source,
            sourceCode: RefereeBuffSource.TerrainLeap,
            isSustainedActive: false,
          });
        }
        if (seven && otherMax > 0) {
          this.addBuff(r.id, {
            kind: RefereeBuffKind.Defense,
            value: 0.5,
            remainingSeconds: Math.max(duration, otherMax),
            source: 'terrain.DoubleCrossing',
            sourceCode: RefereeBuffSource.TerrainLeap,
            isSustainedActive: false,
          });
        }
        const category =
          source === 'terrain.TunnelPassage' || source === 'terrain.TunnelCrossing'
            ? 'terrain.Tunnel'
            : source;
        const awardKey = `${r.id}:${category}`;
        if (seven && !this.terrainAwards.has(awardKey)) {
          this.terrainAwards.add(awardKey);
          this.addExperience(r, 300);
        }
      }
    }

    if (
      card.kind === ZoneKind.RoadLow ||
      card.kind === ZoneKind.HighlandLow ||
      card.kind === ZoneKind.TunnelA ||
      card.kind === ZoneKind.TunnelB
    ) {
      this.crossings.set(r.id, {
        side,
        route: card.route,
        first: card.kind,
        time: this.fieldClockSeconds,
        middle: false,
      });
    } else {
      this.crossings.delete(r.id);
    }
  }

  private updateHighGround(): void {
    for (const r of this.robots.values()) {
      r.buffs = r.buffs.filter((b) => b.source !== 'terrain.CentralHighGround');
    }
    for (const t of this.territories) {
      if (t.kind !== RefereeTerritoryKind.Outpost) continue;
      const hillBit = 1n << BigInt(6 + teamIndex(t.team));
      const towerBit = 1n << BigInt(8 + teamIndex(t.team));
      const onHill = (r: RobotInternalState) => this.canActivate(r) && (r.rfidMask & hillBit) !== 0n;

      let holderStillOn = false;
      for (const r of this.robots.values()) {
        if (r.team === t.highGroundHolder && onHill(r)) {
          holderStillOn = true;
          break;
        }
      }
      if (!holderStillOn) {
        let nextHolder: 'red' | 'blue' | null = null;
        for (const r of this.robots.values()) {
          if (onHill(r)) {
            nextHolder = r.team;
            break;
          }
        }
        t.highGroundHolder = nextHolder;
      }

      t.redActive = false;
      t.blueActive = false;
      for (const r of this.robots.values()) {
        if (!this.canActivate(r)) continue;
        if (r.team === t.highGroundHolder && (r.rfidMask & hillBit) !== 0n) {
          this.addBuff(r.id, {
            kind: RefereeBuffKind.Defense,
            value: 0.25,
            remainingSeconds: 2.0,
            source: 'terrain.CentralHighGround',
            sourceCode: RefereeBuffSource.Highland,
            isSustainedActive: true,
          });
        } else if ((r.rfidMask & towerBit) === 0n) {
          continue;
        }
        if (r.team === 'red') t.redActive = true;
        else t.blueActive = true;
      }
    }
  }

  private onFortress(robot: RobotInternalState, half: 'red' | 'blue'): boolean {
    return this.canActivate(robot) && (robot.rfidMask & (1n << BigInt(4 + teamIndex(half)))) !== 0n;
  }

  private isFortressShieldBuff(b: RefereeBuffState): boolean {
    return b.sourceCode === RefereeBuffSource.Fortress && b.kind === RefereeBuffKind.Defense;
  }

  private isEnemyFortressBuff(b: RefereeBuffState): boolean {
    return b.sourceCode === RefereeBuffSource.Fortress && b.kind === RefereeBuffKind.Vulnerability;
  }

  private releaseFortress(owner: RobotInternalState): void {
    owner.ammoReserve = 0;
    owner.buffs = owner.buffs.filter(
      (b) => !(b.sourceCode === RefereeBuffSource.Fortress && !this.isEnemyFortressBuff(b)),
    );
    this.fortressOwner[teamIndex(owner.team)] = null;
  }

  private refreshReserveAmmo(owner: RobotInternalState): void {
    const i = teamIndex(owner.team);
    const t = this.getTeam(owner.team);
    const damage = this.rules.baseHp - t.minimumBaseHp;
    owner.ammoReserve = Math.max(
      0,
      Math.min(500, 100 + Math.floor(damage / 15)) - this.fortressSpent[i],
    );
  }

  private updateFortresses(): void {
    for (let idx = this.fortressQueue.length - 1; idx >= 0; idx--) {
      const r = this.fortressQueue[idx];
      if (!this.onFortress(r, r.team)) this.fortressQueue.splice(idx, 1);
    }
    for (const r of this.robots.values()) {
      if (this.onFortress(r, r.team) && !this.fortressQueue.includes(r)) {
        this.fortressQueue.push(r);
      }
    }

    for (const post of this.territories) {
      if (post.kind !== RefereeTerritoryKind.Outpost) continue;
      const side = post.team;
      const i = teamIndex(side);
      const controller = post.temporaryOwner ?? post.fullOwner;
      const active = controller !== side;
      const enemyAllowed =
        controller !== side && (this.isPractice || this.matchElapsed >= 180 - 1e-8);

      const sector = this.territories.find(
        (t) => t.team === side && t.kind === RefereeTerritoryKind.Base,
      );
      if (sector) {
        sector.redActive = false;
        sector.blueActive = false;
        for (const r of this.robots.values()) {
          if (!this.canActivate(r)) continue;
          const onBase = (r.rfidMask & (1n << BigInt(2 + i))) !== 0n;
          const onF = (r.team === side ? active : enemyAllowed) && this.onFortress(r, side);
          if (!onBase && !onF) continue;
          if (r.team === 'red') sector.redActive = true;
          else sector.blueActive = true;
        }
      }

      const owner = active ? this.fortressQueue.find((r) => r.team === side) ?? null : null;
      const prevOwnerId = this.fortressOwner[i];
      if (prevOwnerId !== null && prevOwnerId !== owner?.id) {
        const previous = this.robots.get(prevOwnerId);
        if (previous && (!active || owner !== null || !this.canActivate(previous))) {
          this.releaseFortress(previous);
        }
      }

      if (owner) {
        this.fortressOwner[i] = owner.id;
        const delta = this.rules.baseHp - this.getTeam(side).minimumBaseHp;
        this.addBuff(owner.id, {
          kind: RefereeBuffKind.Defense,
          value: 0.5,
          remainingSeconds: 2.0,
          source: 'refereeModels.Fortress',
          sourceCode: RefereeBuffSource.Fortress,
          isSustainedActive: true,
        });
        if (delta >= 80) {
          this.addBuff(owner.id, {
            kind: RefereeBuffKind.CoolingBonus,
            value: Math.min(75, Math.floor(delta / 80)),
            remainingSeconds: 2.0,
            source: 'refereeModels.Fortress',
            sourceCode: RefereeBuffSource.Fortress,
            isSustainedActive: true,
          });
        } else {
          owner.buffs = owner.buffs.filter(
            (b) =>
              !(
                b.sourceCode === RefereeBuffSource.Fortress &&
                b.kind === RefereeBuffKind.CoolingBonus
              ),
          );
        }
        this.refreshReserveAmmo(owner);
      }

      if (!enemyAllowed) {
        for (const enemy of this.robots.values()) {
          if (enemy.team !== side) {
            enemy.buffs = enemy.buffs.filter((b) => !this.isEnemyFortressBuff(b));
          }
        }
        continue;
      }

      if ((this.openBaseMask & (1 << i)) !== 0) continue;
      for (const r of this.robots.values()) {
        if (r.team !== side && this.onFortress(r, side)) {
          this.addBuff(r.id, {
            kind: RefereeBuffKind.Vulnerability,
            value: 1.0,
            remainingSeconds: 2.0,
            source: 'terrain.EnemyFortress',
            sourceCode: RefereeBuffSource.Fortress,
            isSustainedActive: true,
          });
        }
      }
    }
  }

  private splitAtFieldBoundary(step: number): number {
    let s = step;
    if (this.stage === MATCH_STAGE.InProgress && this.matchElapsed < 180 - 1e-8) {
      s = Math.min(s, 180 - this.matchElapsed);
    }
    if (this.stage === MATCH_STAGE.InProgress && this.matchElapsed < 240 - 1e-8) {
      s = Math.min(s, 240 - this.matchElapsed);
    }
    for (const t of this.territories) {
      const progress = t.temporaryOwner !== null ? t.fullControlProgress : t.captureProgress;
      if (progress <= 0 || progress >= 5 - 1e-8) continue;
      const activeFor = (side: 'red' | 'blue') => (side === 'red' ? t.redActive : t.blueActive);
      const progressing =
        t.temporaryOwner !== null
          ? !activeFor(t.temporaryOwner)
          : !activeFor(t.fullOwner) && activeFor(oppositeTeam(t.fullOwner));
      if (progressing) s = Math.min(s, 5 - progress);
    }
    return s;
  }

  private advanceTerritories(dt: number): void {
    if (this.rules.arenaId !== 'rmuc2027_7v7') return;
    for (const t of this.territories) {
      if (t.team !== 'red') continue;
      const other = this.territories.find((x) => x.kind === t.kind && x.team === 'blue');
      if (!other) continue;
      const c1 = t.temporaryOwner ?? t.fullOwner;
      const c2 = other.temporaryOwner ?? other.fullOwner;
      if (c1 === c2) {
        this.getTeam(c1).control += dt * (t.kind === RefereeTerritoryKind.Outpost ? 1 : 3);
      }
    }

    for (let idx = this.territories.length - 1; idx >= 0; idx--) {
      const t = this.territories[idx];
      const activeFor = (side: 'red' | 'blue') => (side === 'red' ? t.redActive : t.blueActive);
      if (t.temporaryOwner !== null) {
        t.fullControlProgress = activeFor(t.temporaryOwner) ? 0 : t.fullControlProgress + dt;
        if (t.fullControlProgress >= 5 - 1e-8) {
          this.setFullControl(t, oppositeTeam(t.temporaryOwner));
        }
        continue;
      }
      if (t.redActive && t.blueActive) continue;
      const attacker = oppositeTeam(t.fullOwner);
      if (!activeFor(attacker)) {
        t.captureProgress = Math.max(0, t.captureProgress - dt);
        continue;
      }
      t.captureProgress += dt;
      if (t.captureProgress < 5 - 1e-8) continue;
      t.temporaryOwner = attacker;
      t.captureProgress = 0;
      if (t.kind === RefereeTerritoryKind.Outpost) {
        this.onOutpostChanged(t, false);
      }
    }

    if (
      this.stage === MATCH_STAGE.InProgress &&
      this.matchElapsed >= 180 - 1e-8 &&
      this.matchElapsed - dt < 180 - 1e-8
    ) {
      this.updateFortresses();
    }
  }

  private setFullControl(territory: TerritoryInternal, owner: 'red' | 'blue'): void {
    territory.temporaryOwner = null;
    territory.captureProgress = 0;
    territory.fullControlProgress = 0;
    if (territory.kind !== RefereeTerritoryKind.Outpost) return;
    const rebuild = owner !== territory.fullOwner;
    if (rebuild) {
      territory.fullOwner = owner;
      this.getTeam(territory.team).outpostHp = 500;
      this.rebuildCounts[teamIndex(territory.team)]++;
    }
    this.onOutpostChanged(territory, rebuild);
  }

  private onOutpostChanged(post: TerritoryInternal, rebuilt: boolean): void {
    for (const r of this.robots.values()) {
      const fullyControlled = post.temporaryOwner === null && post.fullOwner === r.team;
      if (!fullyControlled) {
        r.buffs = r.buffs.filter(
          (b) =>
            !(
              b.sourceCode === RefereeBuffSource.OutpostTerritory &&
              (b.outpostSide === post.team || b.outpostSide === undefined)
            ),
        );
      }
      if (r.isOnline && this.isRobotAlive(r)) this.updateSupply(r);
    }
    this.updateHighGround();
    this.updateFortresses();
    if (rebuilt) {
      this.emitEvent('outpost_rebuilt', `Outpost rebuilt at 500 HP.`, 'info');
    }
  }

  // --- Power Rune Logic ---

  private initializeRune(opportunities = 1): void {
    this.runeMotion = {
      angle: 0,
      direction: this.rng() < 0.5 ? -1 : 1,
      time: 0,
      amplitude: 0,
      frequency: 0,
    };
    this.runeGranted = 0;
    this.runePracticeLarge = false;
    this.runeStopped = false;
    this.runes[0] = createEmptyRuneSide(opportunities);
    this.runes[1] = createEmptyRuneSide(opportunities);
  }

  private resetPracticeRune(): void {
    if (this.rules.arenaId !== 'rmuc2027_7v7') return;
    this.initializeRune(0);
    for (const r of this.robots.values()) {
      r.buffs = r.buffs.filter((b) => b.sourceCode !== RefereeBuffSource.PowerRune);
    }
  }

  private updateRuneOpportunities(): void {
    if (this.rules.arenaId !== 'rmuc2027_7v7' || this.stage !== MATCH_STAGE.InProgress) return;
    const t = this.matchElapsed + 1e-8;
    const due = t >= 330 ? 5 : t >= 255 ? 4 : t >= 180 ? 3 : t >= 90 ? 2 : 1;
    if (due <= this.runeGranted) return;
    for (let i = 0; i < 2; i++) {
      const side = this.runes[i];
      const count =
        due >= 3 && this.runeGranted < 3
          ? due - 2
          : this.runeGranted === 0
            ? due
            : side.opportunities + due - this.runeGranted;
      side.opportunities = count;
      if (side.stage === RuneStage.Idle) side.large = due >= 3;
    }
    this.runeGranted = due;
  }

  private clearRune(teamIdx: number): void {
    for (const r of this.robots.values()) {
      if (teamIndex(r.team) === teamIdx) {
        r.buffs = r.buffs.filter((b) => b.sourceCode !== RefereeBuffSource.PowerRune);
      }
    }
    const prev = this.runes[teamIdx];
    const cleared = createEmptyRuneSide(prev.opportunities);
    cleared.large = this.isPractice ? prev.large : this.runeGranted >= 3;
    cleared.completedLarge = prev.completedLarge;
    this.runes[teamIdx] = cleared;
    this.stopVariableMotionIfIdle();
  }

  private stopVariableMotionIfIdle(): void {
    if (
      this.runeMotion.frequency > 0 &&
      !this.runes.some((s) => s.large && s.stage === RuneStage.Activating)
    ) {
      this.runeMotion = {
        angle: this.runeMotion.angle,
        direction: this.runeMotion.direction,
        time: 0,
        amplitude: 0,
        frequency: 0,
      };
    }
  }

  private startRune(teamIdx: number, large: boolean, manual: boolean): void {
    this.clearRune(teamIdx);
    this.runeStopped = false;
    if (large) {
      this.runeMotion = {
        angle: this.runeMotion.angle,
        direction: this.runeMotion.direction,
        time: 0,
        amplitude: 0.78 + this.rng() * 0.265,
        frequency: 1.884 + this.rng() * 0.116,
      };
    }
    const side = this.runes[teamIdx];
    const next: RuneSideState = {
      ...side,
      stage: RuneStage.Activating,
      large,
      noTimeout: manual,
      remaining: manual ? 0 : 20,
      opportunities: side.opportunities - (manual || this.isPractice ? 0 : 1),
    };
    this.runes[teamIdx] = this.lightNextRune(next);
  }

  private lightNextRune(side: RuneSideState): RuneSideState {
    let mask = 0;
    const completed = side.large ? 0 : side.locked;
    const count = side.large ? 2 : 1;
    for (let i = 0; i < count; i++) {
      let bit = 1;
      let attempts = 0;
      do {
        bit = 1 << Math.floor(this.rng() * 5);
        attempts++;
      } while (((mask | completed) & bit) !== 0 && attempts < 32);
      mask |= bit;
    }
    return { ...side, lit: mask, locked: completed, armTime: 2.5, blanking: 0 };
  }

  private restartRuneSequence(side: RuneSideState): RuneSideState {
    return {
      ...side,
      groups: 0,
      locked: 0,
      lit: 0,
      blanking: 0.15,
      rings: new Array<number>(10).fill(0),
      armTime: 0,
    };
  }

  private finishRuneGroup(teamIdx: number, side: RuneSideState): RuneSideState {
    const updated: RuneSideState = { ...side, groups: side.groups + 1, lit: 0, armTime: 0 };
    if (updated.groups < 5) {
      return { ...updated, blanking: 0.15 };
    }
    for (let g = 0; g < 5; g++) {
      if ((updated.rings[g * 2] ?? 0) <= 0) {
        return { ...updated, stage: RuneStage.Active, locked: 31 };
      }
    }
    const hits = runeHits(updated);
    const duration = !updated.large ? 45 : hits === 10 ? 60 : 30 + 5 * (hits - 5);
    const active: RuneSideState = {
      ...updated,
      stage: RuneStage.Active,
      remaining: duration,
      noTimeout: false,
      locked: 31,
      completedLarge: updated.completedLarge + (updated.large ? 1 : 0),
    };

    const avg = runeAverage(active);
    const members = Array.from(this.robots.values()).filter((r) => teamIndex(r.team) === teamIdx);
    const livingInfantry = members.filter(
      (r) => isInfantryId(r.id) && r.participated && this.isRobotAlive(r),
    );
    if (active.large && livingInfantry.length > 0) {
      for (const r of livingInfantry) this.addExperience(r, 750 / livingInfantry.length);
    }

    const defVal = runeDefense(active);
    for (const r of members) {
      this.addBuff(r.id, {
        kind: RefereeBuffKind.Defense,
        value: defVal,
        remainingSeconds: duration,
        source: 'PowerRune',
        sourceCode: RefereeBuffSource.PowerRune,
        isSustainedActive: false,
      });
      if (!active.large) continue;
      this.addBuff(r.id, {
        kind: RefereeBuffKind.Attack,
        value: avg > 9 ? 3 : avg > 7 ? 2 : 1.5,
        remainingSeconds: duration,
        source: 'PowerRune',
        sourceCode: RefereeBuffSource.PowerRune,
        isSustainedActive: false,
      });
      if (avg > 3) {
        this.addBuff(r.id, {
          kind: RefereeBuffKind.CoolingMultiplier,
          value: avg > 9 ? 5 : avg > 8 ? 3 : 2,
          remainingSeconds: duration,
          source: 'PowerRune',
          sourceCode: RefereeBuffSource.PowerRune,
          isSustainedActive: false,
        });
      }
    }
    this.emitEvent('power_rune_active', `Power Rune activated (${duration}s).`, 'success');
    return active;
  }

  private advanceRune(dt: number): void {
    if (this.rules.arenaId !== 'rmuc2027_7v7' || this.stage === MATCH_STAGE.Settlement) return;
    if (!this.runeStopped) {
      this.runeMotion = {
        ...this.runeMotion,
        angle: ((runeMotionAngleAt(this.runeMotion, dt) % TWO_PI) + TWO_PI) % TWO_PI,
        time: this.runeMotion.time + dt,
      };
    }

    for (let ti = 0; ti < 2; ti++) {
      let side = this.runes[ti];
      if (side.stage === RuneStage.Idle) continue;
      if (!side.noTimeout) {
        side = { ...side, remaining: side.remaining - dt };
        if (side.remaining <= 1e-8) {
          this.clearRune(ti);
          continue;
        }
      }
      if (side.blanking > 0) {
        side = { ...side, blanking: side.blanking - dt };
        if (side.blanking <= 1e-8) side = this.lightNextRune(side);
      } else if (side.stage === RuneStage.Activating && (!side.noTimeout || runeSecondWindow(side))) {
        side = { ...side, armTime: side.armTime - dt };
        if (side.armTime <= 1e-8) {
          side = runeSecondWindow(side)
            ? this.finishRuneGroup(ti, side)
            : this.restartRuneSequence(side);
        }
      }
      this.runes[ti] = side;
    }
    this.stopVariableMotionIfIdle();
  }
}

export { HERO_42MM_RAW_DAMAGE, INFANTRY_17MM_RAW_DAMAGE, getExperienceThreshold2027 };
