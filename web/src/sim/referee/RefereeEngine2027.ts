import type { ArenaId, MatchSnapshot, MatchStage, SightGraphicPrimitive, Vec3Tuple } from '@/contracts';
import { sameSightGraphics } from '@/contracts';
import type { MatchTickMsg, TerrainSyncState } from '@/net/ProtoCodec';
import { buffSourceName, captureTerrain, hydrateTerrain } from './refereeTerrainSync';
import type { ChassisPriority, RuneMotionState, WeaponPriority } from '../types';
import { TWO_PI, clamp, wrapAngleRad } from '../math3d';
import {
  getExperienceThreshold2027,
  getInfantryAttributes2027,
  HERO_42MM_RAW_DAMAGE,
  INFANTRY_17MM_RAW_DAMAGE,
  MatchWinReasonCode,
  RefereeBuffKind,
  RefereeBuffSource,
  RefereeTerritoryKind,
  REMOTE_AMMO_AMOUNT,
  RuneStage,
} from './RuleSet2027';
import {
  applyRobotAttributes,
  emitRefereeEvent,
  getLogisticsLambdaForTeam,
  isBaseInvulnerableState,
  isInfantryId,
  isInMatchStage,
  isOutpostRotationStoppedState,
  isPracticeStage,
  isRobotAlive,
  MATCH_STAGE,
  OUT_OF_COMBAT_DELAY_SECONDS,
  teamIndex,
  type ControlZoneInternal,
  type RefereeActionResult,
  type RefereeBuffState,
  type RefereeEvent,
  type RefereeRuntimeState,
  type RobotInternalState,
  type RuneSideState,
  type ShotPermission,
} from './refereeInternalTypes';
import { createRefereeRuntimeState, resetRoundRuntimeState } from './refereeStateFactory';
import {
  addBuffState,
  applyBaseDamageState,
  applyChassisOverpowerState,
  applyOutpostDamageState,
  applyRobotDamageState,
  beginRespawnState,
  buyAmmoState,
  buyRemoteHealthState,
  buyRespawnState,
  computeRemoteHealing,
  createCombatCallbacks,
  issueRedCardState,
  issueYellowCardState,
  recordRobotDamageSource,
  respawnOutsideMatchState,
  tryFireState,
} from './refereeCombatAndEconomy';
import {
  advanceRuneDemoState,
  computeRuneRing,
  hitPowerRuneState,
  resetPracticeRuneState,
  selectPracticeRuneState,
  setRuneDeviceState,
  triggerPowerRuneState,
  updatePowerRuneHoldState,
  updateRuneOpportunitiesState,
} from './refereePowerRune';
import { buildMatchSnapshot, buildRobotSnapshot, emitMatchEndEvent } from './refereeSnapshots';
import {
  recordOutpostDestroyedState,
  repairOutpostState,
  updateFortressesState,
  updateHighGroundState,
} from './refereeTerritoriesAndFortress';
import { updateFieldState } from './refereeZonesAndRfid';
import { advanceRefereeState, clearWarmupFieldState } from './refereeLifecycle';
import {
  CUSTOM_COOLING_RATE_MAX,
  CUSTOM_COOLING_RATE_MIN,
  CUSTOM_HEAT_LIMIT_MAX,
  CUSTOM_HEAT_LIMIT_MIN,
  CUSTOM_MAX_HP_MAX,
  CUSTOM_MAX_HP_MIN,
  CUSTOM_POWER_LIMIT_MAX_W,
  CUSTOM_POWER_LIMIT_MIN_W,
  executeRefereeCommandState,
  resetRobotToRuleDefaultsState,
} from './refereeCommands';

// 260 ms of relay jitter at the large rune's peak 2.09 rad/s plus a 30 FPS frame fits this window.
const RUNE_PHASE_SNAP_RAD = 0.7;
const RUNE_DAMPING_SECONDS = 0.25;
const RUNE_RATE_ADJUSTMENT = 0.15;

export interface RefereeEngineOptions {
  /**
   * When true, all roster robots initialize offline (`isOnline = false`, `participated = false`)
   * until a real player logs in or Host/Admin force-activates them.
   * Defaults to `false` so standalone rule-math unit tests remain backward-compatible.
   */
  defaultRobotsOffline?: boolean;
  /** Optional initial monotonic resetSequence preserved across arena switches. */
  initialResetSequence?: number;
}

/**
 * 1:1 TypeScript implementation of the 2027 RoboMaster Official Referee State Machine.
 * Orchestrates match lifecycle, precision Host/Admin referee commands, and delegates
 * domain rules to dedicated submodules inside `sim/referee/`.
 */
export class RefereeEngine2027 {
  private readonly state: RefereeRuntimeState;
  private readonly defaultRobotsOffline: boolean;
  private runeCorrection: { angle: number; time: number } | null = null;

  constructor(
    arenaId: ArenaId,
    rng: () => number = Math.random,
    options?: RefereeEngineOptions,
  ) {
    this.defaultRobotsOffline = options?.defaultRobotsOffline ?? false;
    this.state = createRefereeRuntimeState(arenaId, rng, this.defaultRobotsOffline);
    if (
      typeof options?.initialResetSequence === 'number' &&
      Number.isSafeInteger(options.initialResetSequence) &&
      options.initialResetSequence > 0
    ) {
      this.state.resetSequence = options.initialResetSequence;
    }
  }

  get onSupplyDelivered(): ((robotId: number, ammo: number, healHp: number) => void) | undefined {
    return this.state.onSupplyDelivered;
  }
  set onSupplyDelivered(
    handler: ((robotId: number, ammo: number, healHp: number) => void) | undefined,
  ) {
    this.state.onSupplyDelivered = handler;
  }

  get arenaId(): ArenaId { return this.state.rules.arenaId; }
  get currentStage(): MatchStage { return this.state.stage; }
  get pausedFromStage(): MatchStage { return this.state.pausedFrom; }
  get eventSequence(): number { return this.state.eventSequence; }
  get heatAccumulator(): number { return this.state.heatAccumulator; }
  get openBaseBitmask(): number { return this.state.openBaseMask; }
  get outpostSpinStoppedMask(): number { return this.state.outpostSpinStoppedMask; }
  get isPractice(): boolean { return isPracticeStage(this.state); }
  get isInMatch(): boolean { return isInMatchStage(this.state); }
  clearRuneCorrection(): void { this.runeCorrection = null; }
  getRuneMotion(): RuneMotionState { return { ...this.state.runeMotion }; }
  getRuneMeta(): { granted: number; stopped: boolean; practiceLarge: boolean } {
    return {
      granted: this.state.runeGranted,
      stopped: this.state.runeStopped,
      practiceLarge: this.state.runePracticeLarge,
    };
  }
  getBaseShields(): [boolean, boolean] {
    return [this.state.baseShields[0], this.state.baseShields[1]];
  }
  getFortressSeconds(): [number, number] {
    return [this.state.enemyVisit[0], this.state.enemyVisit[1]];
  }
  getFortressSpent(): [number, number] {
    return [this.state.fortressSpent[0], this.state.fortressSpent[1]];
  }
  isFortressActive(robotId: number): boolean {
    const r = this.state.robots.get(robotId);
    if (!r) return false;
    return (
      this.state.fortressOwner[teamIndex(r.team)] === r.id &&
      isRobotAlive(r) &&
      r.weaknessRemaining <= 0
    );
  }
  getMatchTotalSeconds(): number {
    return this.state.rules.matchSeconds;
  }
  getTeamInternalStats(team: 'red' | 'blue'): {
    control: number;
    controlRemainder: number;
    compensationSteps: number;
    damageDealt: number;
    ammoFired: number;
    ammoPurchased: number;
    dartWindowSeconds: number | null;
    minimumBaseHp: number;
    firstDamageTime: number | null;
    firstShotTime: number | null;
    shield: boolean;
    logistics: number;
  } {
    const t = team === 'red' ? this.state.red : this.state.blue;
    const displayedControl =
      this.state.rules.arenaId === 'rmul2027_3v3'
        ? Math.max(0, Math.ceil(t.control - 1e-8)) || 0
        : Math.max(0, Math.floor(t.control + 1e-8)) || 0;
    const controlRemainder = t.control - displayedControl;
    return {
      control: displayedControl,
      compensationSteps: t.compensationSteps,
      controlRemainder: Math.abs(controlRemainder) > 1e-9 ? controlRemainder : 0,
      damageDealt: t.damageDealt,
      ammoFired: t.ammoFired,
      ammoPurchased: t.ammoPurchased,
      dartWindowSeconds: t.dartWindowSeconds,
      minimumBaseHp: t.minimumBaseHp,
      firstDamageTime: t.firstDamageTime,
      firstShotTime: t.firstShotTime,
      shield: this.state.baseShields[teamIndex(team)],
      logistics: getLogisticsLambdaForTeam(this.state, team),
    };
  }

  /** Monotonically raises `resetSequence` so arena switches never regress below previous rounds. */
  setResetSequence(seq: number): void {
    if (Number.isSafeInteger(seq) && seq > this.state.resetSequence) {
      this.state.resetSequence = seq;
    }
  }

  /**
   * Hydrates full internal referee state losslessly from an authoritative `MatchTickMsg`.
   * Ensures multiplayer Guests maintain exact live referee state AND Host Migration
   * continues an active match seamlessly with zero reset to `NotStarted / 0:00`.
   */
  hydrateFromMatchTick(
    tick: MatchTickMsg,
    options?: { preserveOnlineRobotId?: number; smoothRune?: boolean },
  ): void {
    if (!tick || typeof tick !== 'object') return;
    const s = this.state;

    if (typeof tick.sequence === 'number' && Number.isFinite(tick.sequence)) {
      s.sequence = Math.max(s.sequence, Math.round(tick.sequence));
    }
    if (typeof tick.resetSequence === 'number' && Number.isSafeInteger(tick.resetSequence) && tick.resetSequence >= 0) {
      s.resetSequence = Math.max(s.resetSequence, tick.resetSequence);
    }
    if (typeof tick.eventSequence === 'number' && Number.isFinite(tick.eventSequence)) {
      s.eventSequence = Math.max(s.eventSequence, Math.round(tick.eventSequence));
    }
    if (typeof tick.heatAccumulator === 'number' && Number.isFinite(tick.heatAccumulator)) {
      s.heatAccumulator = clamp(tick.heatAccumulator, 0, 0.1);
    }
    if (typeof tick.stage === 'number' && Number.isInteger(tick.stage)) {
      s.stage = tick.stage as MatchStage;
    }
    if (typeof tick.pausedFromPhase === 'number' && Number.isInteger(tick.pausedFromPhase)) {
      s.pausedFrom = tick.pausedFromPhase as MatchStage;
    }
    if (typeof tick.elapsed === 'number' && Number.isFinite(tick.elapsed)) {
      s.matchElapsed = Math.max(0, tick.elapsed);
      s.milestone3MinNotified = s.matchElapsed >= 180 - 1e-8;
      s.milestone4MinNotified = s.matchElapsed >= 240 - 1e-8;
    }
    if (typeof tick.phaseRemainingSeconds === 'number' && Number.isFinite(tick.phaseRemainingSeconds)) {
      const rem = Math.max(0, tick.phaseRemainingSeconds);
      s.phaseRemaining = rem;
      if (s.stage === MATCH_STAGE.InProgress || s.stage === MATCH_STAGE.Settlement) {
        s.matchRemaining = rem;
      } else if (s.stage === MATCH_STAGE.Paused && s.pausedFrom === MATCH_STAGE.InProgress) {
        s.matchRemaining = rem;
      }
    }

    if (typeof tick.redGold === 'number' && Number.isFinite(tick.redGold)) s.red.gold = Math.max(0, tick.redGold);
    if (typeof tick.blueGold === 'number' && Number.isFinite(tick.blueGold)) s.blue.gold = Math.max(0, tick.blueGold);
    if (typeof tick.redBaseHp === 'number' && Number.isFinite(tick.redBaseHp)) {
      s.red.baseHp = Math.max(0, tick.redBaseHp);
      if (s.rules.arenaId === 'rmuc2027_7v7' && s.red.baseHp < 4000) s.baseLowHpNotified[0] = true;
    }
    if (typeof tick.blueBaseHp === 'number' && Number.isFinite(tick.blueBaseHp)) {
      s.blue.baseHp = Math.max(0, tick.blueBaseHp);
      if (s.rules.arenaId === 'rmuc2027_7v7' && s.blue.baseHp < 4000) s.baseLowHpNotified[1] = true;
    }
    if (typeof tick.redOutpostHp === 'number' && Number.isFinite(tick.redOutpostHp)) s.red.outpostHp = Math.max(0, tick.redOutpostHp);
    if (typeof tick.blueOutpostHp === 'number' && Number.isFinite(tick.blueOutpostHp)) s.blue.outpostHp = Math.max(0, tick.blueOutpostHp);
    if (typeof tick.redScore === 'number' && Number.isFinite(tick.redScore)) s.redScore = Math.max(0, Math.round(tick.redScore));
    if (typeof tick.blueScore === 'number' && Number.isFinite(tick.blueScore)) s.blueScore = Math.max(0, Math.round(tick.blueScore));
    if (typeof tick.currentRound === 'number' && Number.isFinite(tick.currentRound)) s.currentRound = Math.max(1, Math.round(tick.currentRound));
    if (typeof tick.totalRounds === 'number' && Number.isFinite(tick.totalRounds)) s.totalRounds = Math.max(1, Math.round(tick.totalRounds));
    if (typeof tick.winnerTeam === 'number') {
      s.winner = tick.winnerTeam === 1 ? 'red' : tick.winnerTeam === 2 ? 'blue' : null;
    }
    if (typeof tick.winReasonCode === 'number') {
      s.winReason = tick.winReasonCode as MatchWinReasonCode;
      s.aborted = tick.winReasonCode === MatchWinReasonCode.Aborted;
    }
    if (typeof tick.openBaseMask === 'number' && Number.isFinite(tick.openBaseMask)) {
      s.openBaseMask = tick.openBaseMask & 0x03;
    }
    if (typeof tick.stoppedOutposts === 'number' && Number.isFinite(tick.stoppedOutposts)) {
      s.outpostSpinStoppedMask = tick.stoppedOutposts & 0x03;
    }
    if (typeof tick.redRebuilds === 'number' && Number.isFinite(tick.redRebuilds)) {
      s.rebuildCounts[0] = Math.max(0, Math.round(tick.redRebuilds));
    }
    if (typeof tick.blueRebuilds === 'number' && Number.isFinite(tick.blueRebuilds)) {
      s.rebuildCounts[1] = Math.max(0, Math.round(tick.blueRebuilds));
    }
    if (typeof tick.redFortressSeconds === 'number' && Number.isFinite(tick.redFortressSeconds)) {
      s.enemyVisit[0] = Math.max(0, tick.redFortressSeconds);
    }
    if (typeof tick.blueFortressSeconds === 'number' && Number.isFinite(tick.blueFortressSeconds)) {
      s.enemyVisit[1] = Math.max(0, tick.blueFortressSeconds);
    }
    if (typeof tick.redFortressSpent === 'number' && Number.isFinite(tick.redFortressSpent)) {
      s.fortressSpent[0] = Math.max(0, Math.round(tick.redFortressSpent));
    }
    if (typeof tick.blueFortressSpent === 'number' && Number.isFinite(tick.blueFortressSpent)) {
      s.fortressSpent[1] = Math.max(0, Math.round(tick.blueFortressSpent));
    }

    const hydrateTeam = (src: MatchTickMsg['red'], dst: typeof s.red, idx: 0 | 1) => {
      if (!src) return;
      if (typeof src.control === 'number' && Number.isFinite(src.control)) {
        const rem = typeof src.controlRemainder === 'number' && Number.isFinite(src.controlRemainder) ? src.controlRemainder : 0;
        dst.control = Math.max(0, src.control + rem);
      }
      if (typeof src.compensationSteps === 'number' && Number.isSafeInteger(src.compensationSteps)) {
        dst.compensationSteps = Math.max(0, src.compensationSteps);
      }
      if (typeof src.damage === 'number' && Number.isFinite(src.damage)) dst.damageDealt = Math.max(0, src.damage);
      if (typeof src.shots === 'number' && Number.isFinite(src.shots)) dst.ammoFired = Math.max(0, src.shots);
      if (typeof src.ammoPurchased === 'number' && Number.isFinite(src.ammoPurchased)) dst.ammoPurchased = Math.max(0, src.ammoPurchased);
      if (typeof src.shield === 'boolean') s.baseShields[idx] = src.shield;
      // TeamStats is a snapshot. An absent optional timestamp clears the previous round or partition.
      dst.dartWindowSeconds = Number.isFinite(src.dartWindowSeconds) ? src.dartWindowSeconds! : null;
      if (typeof src.minimumBaseHp === 'number' && Number.isFinite(src.minimumBaseHp)) {
        dst.minimumBaseHp = Math.max(0, src.minimumBaseHp);
        s.baseLowHpNotified[idx] = s.rules.arenaId === 'rmuc2027_7v7' && dst.minimumBaseHp < 4000;
      } else {
        dst.minimumBaseHp = Math.min(dst.minimumBaseHp, dst.baseHp);
      }
      dst.firstDamageTime = Number.isFinite(src.firstDamage) ? src.firstDamage! : null;
      dst.firstShotTime = Number.isFinite(src.firstShot) ? src.firstShot! : null;
    };
    hydrateTeam(tick.red, s.red, 0);
    hydrateTeam(tick.blue, s.blue, 1);

    if (Array.isArray(tick.zones) && tick.zones.length > 0) {
      for (const tz of tick.zones) {
        if (!tz || typeof tz.id !== 'number') continue;
        let zone = s.controlZones.find((z) => z.id === tz.id);
        if (!zone) {
          zone = { id: tz.id, owner: null, redProgress: 0, blueProgress: 0, redActive: false, blueActive: false };
          s.controlZones.push(zone);
        }
        zone.owner = tz.owner === 1 ? 'red' : tz.owner === 2 ? 'blue' : null;
        if (typeof tz.red === 'number' && Number.isFinite(tz.red)) zone.redProgress = tz.red;
        if (typeof tz.blue === 'number' && Number.isFinite(tz.blue)) zone.blueProgress = tz.blue;
        if (typeof tz.redActive === 'boolean') zone.redActive = tz.redActive;
        if (typeof tz.blueActive === 'boolean') zone.blueActive = tz.blueActive;
      }
    }

    if (Array.isArray(tick.territories) && tick.territories.length > 0) {
      for (const tt of tick.territories) {
        if (!tt) continue;
        const team: 'red' | 'blue' = tt.team === 1 ? 'blue' : 'red';
        const kind = (tt.territoryKind ?? 0) as RefereeTerritoryKind;
        let ter = s.territories.find((t) => t.team === team && t.kind === kind);
        if (!ter) {
          ter = {
            team,
            kind,
            fullOwner: team,
            temporaryOwner: null,
            highGroundHolder: null,
            captureProgress: 0,
            fullControlProgress: 0,
            redActive: false,
            blueActive: false,
          };
          s.territories.push(ter);
        }
        ter.fullOwner = tt.fullOwner === 1 ? 'blue' : 'red';
        ter.temporaryOwner = tt.temporaryOwner === 1 ? 'red' : tt.temporaryOwner === 2 ? 'blue' : null;
        ter.highGroundHolder = tt.highGroundHolder === 1 ? 'red' : tt.highGroundHolder === 2 ? 'blue' : null;
        if (typeof tt.captureProgressSeconds === 'number' && Number.isFinite(tt.captureProgressSeconds)) {
          ter.captureProgress = tt.captureProgressSeconds;
        }
        if (typeof tt.fullControlProgressSeconds === 'number' && Number.isFinite(tt.fullControlProgressSeconds)) {
          ter.fullControlProgress = tt.fullControlProgressSeconds;
        }
        if (typeof tt.redActive === 'boolean') ter.redActive = tt.redActive;
        if (typeof tt.blueActive === 'boolean') ter.blueActive = tt.blueActive;
      }
    } else {
      if (typeof tick.redOutpostOwner === 'number') {
        const t = s.territories.find((x) => x.team === 'red' && x.kind === RefereeTerritoryKind.Outpost);
        if (t) t.fullOwner = tick.redOutpostOwner === 1 ? 'blue' : 'red';
      }
      if (typeof tick.blueOutpostOwner === 'number') {
        const t = s.territories.find((x) => x.team === 'blue' && x.kind === RefereeTerritoryKind.Outpost);
        if (t) t.fullOwner = tick.blueOutpostOwner === 1 ? 'blue' : 'red';
      }
    }

    if (tick.rune) {
      const { angle, direction, time, stopped } = tick.rune;
      const motion = s.runeMotion;
      const phase = angle !== undefined && Number.isFinite(angle) ? wrapAngleRad(angle - motion.angle) : 0;
      const continuous = options?.smoothRune && !stopped && !s.runeStopped &&
        s.stage !== MATCH_STAGE.Paused && s.stage !== MATCH_STAGE.Settlement &&
        (direction === undefined || motion.direction === direction) && Math.abs(phase) < RUNE_PHASE_SNAP_RAD;
      // Keep the guest's phase continuous across packet arrivals, including the 2π seam.
      // A changed motion profile starts a new oscillator clock even if the arm angle is continuous.
      this.runeCorrection = continuous ? { angle: phase, time: 0 } : null;
      if (!continuous && angle !== undefined && Number.isFinite(angle)) motion.angle = angle;
      if (direction === -1 || direction === 1) motion.direction = direction;
      if (time !== undefined && Number.isFinite(time)) {
        if (this.runeCorrection && motion.frequency === tick.rune.frequency && Math.abs(time - motion.time) < 0.7) {
          this.runeCorrection.time = time - motion.time;
        } else {
          motion.time = time;
        }
      }
      if (typeof tick.rune.amplitude === 'number' && Number.isFinite(tick.rune.amplitude)) s.runeMotion.amplitude = tick.rune.amplitude;
      if (typeof tick.rune.frequency === 'number' && Number.isFinite(tick.rune.frequency)) s.runeMotion.frequency = tick.rune.frequency;
      if (typeof tick.rune.granted === 'number' && Number.isFinite(tick.rune.granted)) s.runeGranted = tick.rune.granted;
      if (typeof tick.rune.practiceLarge === 'boolean') s.runePracticeLarge = tick.rune.practiceLarge;
      if (typeof tick.rune.stopped === 'boolean') s.runeStopped = tick.rune.stopped;

      const hydrateRuneSide = (src: NonNullable<MatchTickMsg['rune']>['red'], dst: RuneSideState) => {
        if (!src) return;
        if (typeof src.stage === 'number') dst.stage = src.stage as RuneStage;
        if (typeof src.large === 'boolean') dst.large = src.large;
        if (typeof src.noTimeout === 'boolean') dst.noTimeout = src.noTimeout;
        if (typeof src.inStepMode === 'boolean') dst.inStepMode = src.inStepMode;
        if (typeof src.autoStepRemaining === 'number' && Number.isFinite(src.autoStepRemaining)) {
          dst.autoStepRemaining = Math.max(0, src.autoStepRemaining);
        }
        if (typeof src.opportunities === 'number') dst.opportunities = src.opportunities;
        if (typeof src.completedLarge === 'number') dst.completedLarge = src.completedLarge;
        if (typeof src.lit === 'number') dst.lit = src.lit;
        if (typeof src.locked === 'number') dst.locked = src.locked;
        if (typeof src.groups === 'number') dst.groups = src.groups;
        if (typeof src.remaining === 'number' && Number.isFinite(src.remaining)) dst.remaining = src.remaining;
        if (typeof src.armTime === 'number' && Number.isFinite(src.armTime)) dst.armTime = src.armTime;
        if (typeof src.blanking === 'number' && Number.isFinite(src.blanking)) dst.blanking = src.blanking;
        if (typeof src.bonusExperience === 'number' && Number.isFinite(src.bonusExperience)) dst.bonusExperience = src.bonusExperience;
        if (Array.isArray(src.rings) && src.rings.length > 0) {
          dst.rings = src.rings.slice(0, 10);
          while (dst.rings.length < 10) dst.rings.push(0);
        }
      };
      hydrateRuneSide(tick.rune.red, s.runes[0]);
      hydrateRuneSide(tick.rune.blue, s.runes[1]);
    }
    updateRuneOpportunitiesState(s);

    const buffsByRobot = new Map<number, RefereeBuffState[]>();
    if (Array.isArray(tick.robotBuffs)) {
      for (const b of tick.robotBuffs) {
        const rid = b?.robotId ?? 0;
        if (rid <= 0) continue;
        const list = buffsByRobot.get(rid) ?? [];
        list.push({
          kind: (b.buffKind ?? 0) as RefereeBuffKind,
          value: typeof b.value === 'number' && Number.isFinite(b.value) ? b.value : 0,
          remainingSeconds: typeof b.remainingSeconds === 'number' && Number.isFinite(b.remainingSeconds) ? b.remainingSeconds : 0,
          totalSeconds: typeof b.totalDurationSeconds === 'number' && Number.isFinite(b.totalDurationSeconds) ? b.totalDurationSeconds : 0,
          source: buffSourceName(b.sourceCode ?? 0, b.sourceId, b.customSource),
          sourceCode: (b.sourceCode ?? 0) as RefereeBuffSource,
          isSustainedActive: Boolean(b.sustainedActive),
          ...(b.outpostSide === 1 ? { outpostSide: 'red' as const } : b.outpostSide === 2 ? { outpostSide: 'blue' as const } : {}),
        });
        buffsByRobot.set(rid, list);
      }
    }

    if (Array.isArray(tick.robots)) {
      // A full roster replaces the previous round, including its first kill.
      if (tick.robots.length === s.robots.size) s.firstBloodClaimed = false;
      s.fortressQueue.length = 0;
      s.fortressOwner[0] = s.fortressOwner[1] = null;
      for (const tr of tick.robots) {
        const rid = tr?.robotId ?? 0;
        if (rid <= 0) continue;
        const r = s.robots.get(rid);
        if (!r) continue;
        hydrateTerrain(s, rid, tr.terrain);
        if (typeof tr.hp === 'number' && Number.isFinite(tr.hp)) r.hp = Math.max(0, Math.round(tr.hp));
        if (typeof tr.maxHp === 'number' && Number.isFinite(tr.maxHp) && tr.maxHp > 0) r.maxHp = Math.round(tr.maxHp);
        if (typeof tr.heatLimit === 'number' && Number.isFinite(tr.heatLimit)) r.heatLimit = Math.max(0, tr.heatLimit);
        if (typeof tr.ammoRemaining === 'number' && Number.isFinite(tr.ammoRemaining)) r.ammoRemaining = Math.round(tr.ammoRemaining);
        if (typeof tr.level === 'number' && Number.isFinite(tr.level) && tr.level >= 1) r.level = Math.round(tr.level);
        const mask1 = tr.rfidMask1 ?? tr.rfidMask_1;
        const mask2 = tr.rfidMask2 ?? tr.rfidMask_2;
        if (mask1 !== undefined || mask2 !== undefined) {
          r.rfidMask = (BigInt((mask2 ?? 0) >>> 0) << 32n) | BigInt((mask1 ?? 0) >>> 0);
        }
        if (typeof tr.currentHeat === 'number' && Number.isFinite(tr.currentHeat)) r.heat = Math.max(0, tr.currentHeat);
        const syncedCooling =
          typeof tr.customCoolingRate === 'number' && Number.isFinite(tr.customCoolingRate)
            ? Math.max(0, tr.customCoolingRate)
            : typeof tr.cooling === 'number' && Number.isFinite(tr.cooling)
              ? Math.max(0, tr.cooling)
              : undefined;
        if (syncedCooling !== undefined) r.coolingPerSecond = syncedCooling;
        // A buyback temporarily doubles the base limit, capped at 200 W. Never
        // use that boosted display value as the base when authority transfers.
        const basePower = (tr.respawnPowerBoost ?? 0) > 0
          ? tr.baseChassisPowerLimitWatts
          : tr.chassisPowerLimitWatts;
        if (typeof basePower === 'number' && Number.isFinite(basePower) && basePower > 0) {
          r.chassisPowerWatts = Math.round(basePower);
        }
        const isCustomOverride = Boolean(tr.customOverride);
        r.customPerformanceOverride = isCustomOverride;
        if (isCustomOverride) {
          r.maxHpOverride = r.maxHp;
          r.powerLimitOverride = r.chassisPowerWatts;
          r.heatLimitOverride = r.heatLimit;
          r.coolingRateOverride = r.coolingPerSecond;
        } else {
          r.maxHpOverride = null;
          r.powerLimitOverride = null;
          r.heatLimitOverride = null;
          r.coolingRateOverride = null;
        }
        if (typeof tr.reserve === 'number' && Number.isFinite(tr.reserve)) {
          r.ammoReserve = tr.isFortressActive === false ? 0 : Math.max(0, Math.round(tr.reserve));
        }
        if (tr.isFortressActive || (tr.isFortressActive === undefined && (tr.reserve ?? 0) > 0)) {
          s.fortressOwner[teamIndex(r.team)] = r.id;
          if (!s.fortressQueue.includes(r)) s.fortressQueue.push(r);
        }
        if (typeof tr.experience === 'number' && Number.isFinite(tr.experience)) {
          const tenths =
            typeof tr.experienceTenths === 'number' && Number.isFinite(tr.experienceTenths)
              ? Math.max(0, Math.min(9, Math.round(tr.experienceTenths))) / 10
              : 0;
          r.experience = Math.max(0, tr.experience + (Number.isInteger(tr.experience) ? tenths : 0));
        }
        if (typeof tr.online === 'boolean') {
          if (options?.preserveOnlineRobotId === rid) {
            r.isOnline = true;
            r.participated = true;
          } else {
            r.isOnline = tr.online && !tr.isLoggedOut;
            if (r.isOnline) r.participated = true;
          }
        } else if (tr.isLoggedOut === true && options?.preserveOnlineRobotId !== rid) {
          r.isOnline = false;
        }
        if (typeof tr.hasEverJoined === 'boolean') r.participated = tr.hasEverJoined || r.isOnline;
        if (typeof tr.combat === 'number' && Number.isFinite(tr.combat)) {
          r.lastCombatActionTime =
            s.stage === MATCH_STAGE.Settlement || tr.combat <= 0
              ? null
              : s.fieldClockSeconds +
                clamp(tr.combat, 0, OUT_OF_COMBAT_DELAY_SECONDS) -
                OUT_OF_COMBAT_DELAY_SECONDS;
        }
        if (typeof tr.respawn === 'number' && Number.isFinite(tr.respawn)) r.respawnRemaining = Math.max(0, tr.respawn);
        if (typeof tr.respawnTotal === 'number' && Number.isFinite(tr.respawnTotal)) r.respawnTotal = Math.max(0, tr.respawnTotal);
        if (typeof tr.invulnerable === 'number' && Number.isFinite(tr.invulnerable)) r.invulnerableRemaining = Math.max(0, tr.invulnerable);
        if (typeof tr.invulnerableTotal === 'number' && Number.isFinite(tr.invulnerableTotal)) r.invulnerableTotal = Math.max(0, tr.invulnerableTotal);
        if (typeof tr.invulnerableElapsed === 'number' && Number.isFinite(tr.invulnerableElapsed)) r.invulnerableElapsed = Math.max(0, tr.invulnerableElapsed);
        // Ch3 uses the compact checkpoint directly, without Ch1's protobuf default normalization.
        const { respawnCount = 0, respawnPowerBoost = 0, sentryMinutesCollected = 0 } = tr;
        if (Number.isSafeInteger(respawnCount)) r.respawnCount = Math.max(0, respawnCount);
        if (Number.isFinite(respawnPowerBoost)) r.respawnPowerBoostRemaining = Math.max(0, respawnPowerBoost);
        if (Number.isSafeInteger(sentryMinutesCollected)) r.sentryMinutesCollected = Math.max(0, sentryMinutesCollected);
        if (typeof tr.damage === 'number' && Number.isFinite(tr.damage)) r.damageDealt = Math.max(0, tr.damage);
        if (typeof tr.kills === 'number' && Number.isFinite(tr.kills)) {
          r.kills = Math.max(0, Math.round(tr.kills));
          if (r.kills > 0) s.firstBloodClaimed = true;
        }
        if (typeof tr.supply === 'boolean') {
          r.canBuyHere = tr.supply;
          r.atSupply = mask1 !== undefined || mask2 !== undefined ? (r.rfidMask & 1n) !== 0n : tr.supply;
        }
        if (typeof tr.chassisPowerWatts === 'number' && Number.isFinite(tr.chassisPowerWatts)) {
          r.measuredPowerWatts = Math.max(0, tr.chassisPowerWatts);
        }
        if (typeof tr.weaknessRemaining === 'number' && Number.isFinite(tr.weaknessRemaining)) {
          r.weaknessRemaining = Math.max(0, tr.weaknessRemaining);
        } else if (tr.isWeak) {
          r.weaknessRemaining = Math.max(0.1, r.invulnerableRemaining);
        }
        if (typeof tr.weaknessTotal === 'number' && Number.isFinite(tr.weaknessTotal)) r.weaknessTotal = Math.max(0, tr.weaknessTotal);
        if (typeof tr.readBarRespawn === 'boolean') r.invulnerableFromReadBarRespawn = tr.readBarRespawn;
        if (typeof tr.pendingAmmoDelay === 'number' && Number.isFinite(tr.pendingAmmoDelay)) r.pendingAmmoDelay = Math.max(0, tr.pendingAmmoDelay);
        if (typeof tr.pendingAmmo === 'number' && Number.isFinite(tr.pendingAmmo)) r.pendingAmmo = Math.max(0, Math.round(tr.pendingAmmo));
        if (r.pendingAmmoDelay > 0 && r.pendingAmmo === 0) r.pendingAmmo = REMOTE_AMMO_AMOUNT;
        if (typeof tr.pendingHealDelay === 'number' && Number.isFinite(tr.pendingHealDelay)) r.pendingHealDelay = Math.max(0, tr.pendingHealDelay);
        if (typeof tr.pendingHealAmount === 'number' && Number.isFinite(tr.pendingHealAmount)) r.pendingHealAmount = Math.max(0, Math.round(tr.pendingHealAmount));
        if (r.pendingHealDelay > 0 && r.pendingHealAmount === 0) r.pendingHealAmount = computeRemoteHealing(s, r);
        if (typeof tr.lastAcceptedShot === 'number' && Number.isFinite(tr.lastAcceptedShot)) {
          r.lastAcceptedShot = Math.max(0, Math.round(tr.lastAcceptedShot));
        }
        if (typeof tr.redCardEjected === 'boolean') r.ejected = tr.redCardEjected;
        if (typeof tr.yellowCards === 'number' && Number.isFinite(tr.yellowCards)) r.yellowCards = Math.max(0, Math.round(tr.yellowCards));
        if (typeof tr.yellowWindowSeconds === 'number' && Number.isFinite(tr.yellowWindowSeconds)) r.yellowWindowSeconds = Math.max(0, tr.yellowWindowSeconds);
        if (typeof tr.screenBlockSeconds === 'number' && Number.isFinite(tr.screenBlockSeconds)) {
          r.screenBlockSeconds = r.ejected ? 0 : Math.max(0, tr.screenBlockSeconds);
        } else if (r.ejected) {
          r.screenBlockSeconds = 0;
        }
        if (r.ejected || r.screenBlockSeconds <= 0) {
          r.penaltyPercent = 0;
          r.penaltyOffenderId = 0;
        } else {
          if (typeof tr.penaltyPercent === 'number' && Number.isFinite(tr.penaltyPercent)) {
            r.penaltyPercent = Math.max(0, Math.round(tr.penaltyPercent));
          }
          if (typeof tr.penaltyOffenderId === 'number' && Number.isFinite(tr.penaltyOffenderId)) {
            r.penaltyOffenderId = Math.max(0, Math.round(tr.penaltyOffenderId));
          } else if ((tr.penaltyPercent ?? 0) > 0) {
            // Proto3 omits default 0 (`0 = both teams` per proto/match.proto)
            r.penaltyOffenderId = 0;
          }
        }
        if (typeof tr.chassisCutSeconds === 'number' && Number.isFinite(tr.chassisCutSeconds)) r.chassisCutSeconds = Math.max(0, tr.chassisCutSeconds);
        if (typeof tr.fireLockRemainingSeconds === 'number' && Number.isFinite(tr.fireLockRemainingSeconds)) r.fireLockRemaining = Math.max(0, tr.fireLockRemainingSeconds);
        if (typeof tr.fireLockTotalSeconds === 'number' && Number.isFinite(tr.fireLockTotalSeconds)) r.fireLockTotal = Math.max(0, tr.fireLockTotalSeconds);
        if (typeof tr.isMatchFireLocked === 'boolean') r.matchLockActive = tr.isMatchFireLocked;
        if (typeof tr.isHeatLocked === 'boolean') r.heatLockActive = tr.isHeatLocked;
        if (typeof tr.heatAtLock === 'number' && Number.isFinite(tr.heatAtLock)) r.heatAtLock = Math.max(0, tr.heatAtLock);
        if (typeof tr.captureSeconds === 'number' && Number.isFinite(tr.captureSeconds)) r.captureSeconds = Math.max(0, tr.captureSeconds);
        if (typeof tr.captureHoldSeconds === 'number' && Number.isFinite(tr.captureHoldSeconds)) r.captureHoldSeconds = Math.max(0, tr.captureHoldSeconds);
        if (typeof tr.overpowerRemainingSeconds === 'number' && Number.isFinite(tr.overpowerRemainingSeconds)) r.overpowerRemainingSeconds = Math.max(0, tr.overpowerRemainingSeconds);
        if (typeof tr.chassis === 'number') r.chassisPriority = tr.chassis === 1 ? 'power' : 'health';
        if (typeof tr.weapon === 'number') r.weaponPriority = tr.weapon === 1 ? 'burst' : 'cooling';
        if (Array.isArray(tick.robotBuffs)) {
          r.buffs = buffsByRobot.get(rid) ?? [];
        }
      }
    }
  }

  getRuneSides(): [RuneSideState, RuneSideState] {
    return [
      { ...this.state.runes[0], rings: [...this.state.runes[0].rings] },
      { ...this.state.runes[1], rings: [...this.state.runes[1].rings] },
    ];
  }

  isOutpostRotationStopped(team: 'red' | 'blue'): boolean {
    return isOutpostRotationStoppedState(this.state, team);
  }
  isBaseInvulnerable(team: 'red' | 'blue'): boolean {
    return isBaseInvulnerableState(this.state, team);
  }
  getLogisticsLambda(team: 'red' | 'blue'): number {
    return getLogisticsLambdaForTeam(this.state, team);
  }

  drainEvents(): RefereeEvent[] {
    if (this.state.pendingEvents.length === 0) return [];
    const copy = this.state.pendingEvents.slice();
    this.state.pendingEvents.length = 0;
    return copy;
  }

  setRobotProfile(robotId: number, profileId: string): void {
    const robot = this.state.robots.get(robotId);
    if (robot) robot.profileId = profileId;
  }

  setRobotOnline(
    robotId: number,
    online: boolean,
    options?: { forceUnjoined?: boolean },
  ): void {
    const robot = this.state.robots.get(robotId);
    if (!robot) return;
    robot.isOnline = online;
    if (online) {
      robot.participated = true;
      robot.forcedLogin = false;
      this.state.sequence++;
      return;
    }
    robot.forcedLogin = false;
    robot.rfidMask = 0n;
    robot.atSupply = false;
    robot.canBuyHere = false;
    robot.captureSeconds = 0;
    robot.captureHoldSeconds = 0;
    this.state.lastCard.delete(robotId);
    this.state.crossings.delete(robotId);

    const isNonMatchStage = !this.isInMatch && this.state.stage !== MATCH_STAGE.Settlement;

    if (options?.forceUnjoined || isNonMatchStage) {
      // Non-match stages (NotStarted / Preparation / SelfCheck / Countdown5s) OR explicit orphan/ghost cleanup:
      // going offline reverts the seat cleanly to 未参战 (unjoined), clearing lingering death/respawn/heat/buffs.
      robot.participated = false;
      if (options?.forceUnjoined) {
        robot.ejected = false;
        robot.yellowCards = 0;
        robot.yellowWindowSeconds = 0;
        robot.matchLockActive = false;
      }
      robot.respawnRemaining = 0;
      robot.respawnTotal = 0;
      robot.invulnerableRemaining = 0;
      robot.invulnerableTotal = 0;
      robot.invulnerableElapsed = 0;
      robot.invulnerableFromReadBarRespawn = false;
      robot.weaknessRemaining = 0;
      robot.weaknessTotal = 0;
      robot.respawnPowerBoostRemaining = 0;
      robot.heat = 0;
      robot.heatAtLock = 0;
      robot.heatLockActive = false;
      robot.fireLockRemaining = 0;
      robot.fireLockTotal = 0;
      robot.pendingAmmo = 0;
      robot.pendingAmmoDelay = 0;
      robot.pendingHealAmount = 0;
      robot.pendingHealCost = 0;
      robot.pendingHealDelay = 0;
      robot.offlineDamageAccumulator = 0;
      robot.healingAccumulator = 0;
      robot.chassisCutSeconds = 0;
      robot.overpowerRemainingSeconds = 0;
      robot.screenBlockSeconds = 0;
      robot.penaltyPercent = 0;
      robot.penaltyOffenderId = 0;
      robot.measuredPowerWatts = 0;
      robot.damageDealt = 0;
      robot.kills = 0;
      robot.experience = 0;
      robot.respawnCount = 0;
      robot.buffs = [];
      if (!robot.ejected) {
        robot.hp = robot.maxHp;
      }
    } else {
      robot.buffs = robot.buffs.filter((b) => !b.isSustainedActive);
    }

    if (this.state.rules.arenaId === 'rmuc2027_7v7') {
      const callbacks = createCombatCallbacks(this.state);
      updateHighGroundState(this.state, callbacks);
      updateFortressesState(this.state, callbacks);
    }
    this.state.sequence++;
  }

  setRobotChassisTelemetry(
    robotId: number,
    measuredPowerWatts: number,
    superCapEnergyRatio: number,
  ): void {
    const robot = this.state.robots.get(robotId);
    if (!robot) return;
    if (Number.isFinite(measuredPowerWatts)) {
      robot.measuredPowerWatts = Math.max(robot.forcedLogin ? 5.0 : 0, Math.max(0, measuredPowerWatts));
    }
    if (Number.isFinite(superCapEnergyRatio)) {
      robot.superCapEnergyRatio = clamp(superCapEnergyRatio, 0, 1);
    }
  }

  setBaseShield(team: 'red' | 'blue', enabled: boolean): void {
    const idx = teamIndex(team);
    if (this.state.baseShields[idx] === enabled) return;
    this.state.baseShields[idx] = enabled;
    const teamZh = team === 'red' ? '红方' : '蓝方';
    emitRefereeEvent(
      this.state,
      'base_shield_changed',
      `${teamZh}基地无敌护盾已${enabled ? '开启' : '关闭'}`,
      enabled ? 'info' : 'warn',
      0,
    );
  }

  /** Native `RefereeRoom.SetDartGate` (RMUC §5.7.3): opening gate starts a single 30 s window; closing clears it. */
  setDartGate(team: 'red' | 'blue', fullyOpen: boolean): void {
    const side = team === 'red' ? this.state.red : this.state.blue;
    if (fullyOpen) {
      if (side.dartWindowSeconds === null) {
        side.dartWindowSeconds = 30;
        const teamZh = team === 'red' ? '红方' : '蓝方';
        emitRefereeEvent(
          this.state,
          'dart_gate_opened',
          `${teamZh}飞镖发射站闸门已开启`,
          'warn',
          0,
        );
        this.state.sequence++;
      }
    } else if (side.dartWindowSeconds !== null) {
      side.dartWindowSeconds = null;
      this.state.sequence++;
    }
  }

  setControlZoneOccupancy(zoneId: number, redActive: boolean, blueActive: boolean): void {
    const zone = this.state.controlZones.find((z) => z.id === zoneId);
    if (!zone) return;
    zone.redActive = redActive;
    zone.blueActive = blueActive;
  }

  setTerritoryPointOccupancy(team: 'red' | 'blue', kind: RefereeTerritoryKind, active: boolean): void {
    const territory = this.state.territories.find((t) => t.team === team && t.kind === kind);
    if (!territory) return;
    if (team === 'red') territory.redActive = active;
    else territory.blueActive = active;
  }

  setPerformance(
    robotId: number,
    chassisPriority: ChassisPriority,
    weaponPriority: WeaponPriority,
  ): boolean {
    const robot = this.state.robots.get(robotId);
    if (!robot || !isInfantryId(robotId) || !this.isPractice || robot.customPerformanceOverride) {
      return false;
    }
    const changed = robot.chassisPriority !== chassisPriority;
    robot.chassisPriority = chassisPriority;
    robot.weaponPriority = weaponPriority;
    applyRobotAttributes(
      robot,
      getInfantryAttributes2027(this.state.rules.arenaId, robot.level, chassisPriority, weaponPriority),
      false,
    );
    robot.heat = Math.min(robot.heat, robot.heatLimit);
    if (changed && !robot.ejected) robot.hp = robot.maxHp;
    this.state.sequence++;
    return true;
  }

  toggleChassisPriority(robotId: number): boolean {
    const robot = this.state.robots.get(robotId);
    if (!robot) return false;
    const next: ChassisPriority = robot.chassisPriority === 'health' ? 'power' : 'health';
    return this.setPerformance(robotId, next, robot.weaponPriority);
  }

  toggleWeaponPriority(robotId: number): boolean {
    const robot = this.state.robots.get(robotId);
    if (!robot) return false;
    const next: WeaponPriority = robot.weaponPriority === 'cooling' ? 'burst' : 'cooling';
    return this.setPerformance(robotId, robot.chassisPriority, next);
  }

  startMatch(): boolean {
    if (this.state.rules.isFreeRoam) return false;
    if (this.state.stage !== MATCH_STAGE.NotStarted) return false;
    this.state.stage = MATCH_STAGE.Preparation;
    resetPracticeRuneState(this.state);
    this.state.phaseRemaining = this.state.rules.preparationSeconds;
    emitRefereeEvent(this.state, 'match_prep', '进入准备阶段', 'info', 0);
    this.state.sequence++;
    return true;
  }

  private clearStaleFireLocks(): void {
    for (const robot of this.state.robots.values()) {
      if (robot.ejected) continue;
      robot.heatLockActive = false;
      robot.heatAtLock = 0;
      robot.fireLockRemaining = 0;
      robot.fireLockTotal = 0;
      robot.matchLockActive = false;
    }
  }

  skipToStage(target: MatchStage): void {
    if (this.state.rules.isFreeRoam) return;
    if (target === MATCH_STAGE.InProgress) {
      clearWarmupFieldState(this.state);
      this.state.stage = MATCH_STAGE.InProgress;
      this.state.phaseRemaining = this.state.rules.matchSeconds;
      this.state.matchRemaining = this.state.rules.matchSeconds;
      updateRuneOpportunitiesState(this.state);
      emitRefereeEvent(this.state, 'match_start', '比赛开始！', 'success', 0);
    } else if (target === MATCH_STAGE.Preparation) {
      this.state.stage = MATCH_STAGE.Preparation;
      this.clearStaleFireLocks();
      resetPracticeRuneState(this.state);
      this.state.phaseRemaining = this.state.rules.preparationSeconds;
      emitRefereeEvent(this.state, 'match_prep', '进入准备阶段', 'info', 0);
    } else if (target === MATCH_STAGE.SelfCheck) {
      this.state.stage = MATCH_STAGE.SelfCheck;
      this.clearStaleFireLocks();
      resetPracticeRuneState(this.state);
      this.state.phaseRemaining = this.state.rules.selfCheckSeconds;
      for (const r of this.state.robots.values()) {
        if (!r.ejected) {
          r.hp = r.maxHp;
          r.respawnRemaining = 0;
          r.respawnTotal = 0;
        }
      }
      emitRefereeEvent(this.state, 'match_self_check', '进入 15 秒裁判系统自检阶段', 'info', 0);
    } else if (target === MATCH_STAGE.Countdown5s) {
      this.state.stage = MATCH_STAGE.Countdown5s;
      this.clearStaleFireLocks();
      resetPracticeRuneState(this.state);
      this.state.phaseRemaining = this.state.rules.countdownSeconds;
      emitRefereeEvent(this.state, 'match_countdown', '比赛即将开始，进入 5 秒倒计时', 'info', 0);
    } else if (target === MATCH_STAGE.NotStarted) {
      this.resetMatch();
      return;
    }
    this.state.sequence++;
  }

  pause(): void {
    if (this.state.stage !== MATCH_STAGE.Paused && this.state.stage !== MATCH_STAGE.Settlement) {
      this.state.pausedFrom = this.state.stage;
      this.state.stage = MATCH_STAGE.Paused;
      emitRefereeEvent(this.state, 'match_paused', '官方暂停，比赛计时已冻结', 'info', 0);
      this.state.sequence++;
    }
  }

  resume(): void {
    if (this.state.stage === MATCH_STAGE.Paused) {
      this.state.stage = this.state.pausedFrom;
      emitRefereeEvent(this.state, 'match_resumed', '比赛已恢复', 'success', 0);
      this.state.sequence++;
    }
  }

  resetRobot(robotId: number, options?: { isPilotedPlayer?: boolean }): boolean {
    return resetRobotToRuleDefaultsState(this.state, robotId, options);
  }

  resetMatch(preservedOnlineRobotIds?: Iterable<number>): void {
    this.state.stage = MATCH_STAGE.NotStarted;
    this.state.pausedFrom = MATCH_STAGE.InProgress;
    this.state.phaseRemaining = 0;
    this.runeCorrection = null;
    resetRoundRuntimeState(this.state, this.defaultRobotsOffline || preservedOnlineRobotIds !== undefined);
    if (preservedOnlineRobotIds) {
      for (const id of preservedOnlineRobotIds) {
        const robot = this.state.robots.get(id);
        if (!robot) continue;
        robot.isOnline = true;
        robot.participated = true;
        robot.forcedLogin = false;
      }
    }
    this.state.resetSequence++;
    this.state.sequence++;
  }

  abortMatch(manualWinner?: 'red' | 'blue'): void {
    // Avoid double-scoring if overturning or repeating a verdict after Settlement
    if (this.state.stage === MATCH_STAGE.Settlement) {
      if (this.state.winner === 'red' && this.state.redScore > 0) this.state.redScore--;
      else if (this.state.winner === 'blue' && this.state.blueScore > 0) this.state.blueScore--;
    }
    this.state.stage = MATCH_STAGE.Settlement;
    this.state.phaseRemaining = 0;
    this.state.aborted = !manualWinner;
    this.state.winner = manualWinner ?? null;
    this.state.winReason = manualWinner
      ? MatchWinReasonCode.ManualDecision
      : MatchWinReasonCode.Aborted;
    if (manualWinner === 'red') this.state.redScore++;
    else if (manualWinner === 'blue') this.state.blueScore++;
    emitMatchEndEvent(this.state);
    this.state.sequence++;
  }

  applyChassisOverpower(robotId: number): boolean { return applyChassisOverpowerState(this.state, robotId); }
  issueYellowCard(robotId: number): boolean { return issueYellowCardState(this.state, robotId); }
  issueRedCard(robotId: number): boolean { return issueRedCardState(this.state, robotId); }

  tryFire(
    robotId: number,
    muzzleSpeedMps: number,
    options?: { heavy?: boolean; shotId?: number; protectHeat?: boolean; measuredDischarge?: boolean },
  ): ShotPermission {
    return tryFireState(this.state, robotId, muzzleSpeedMps, options);
  }

  applyRobotDamage(attackerId: number, victimId: number, rawDamage = INFANTRY_17MM_RAW_DAMAGE): number {
    return applyRobotDamageState(this.state, attackerId, victimId, rawDamage);
  }
  applyBaseDamage(defender: 'red' | 'blue', rawDamage: number, attackerId?: number): number {
    return applyBaseDamageState(this.state, defender, rawDamage, attackerId);
  }
  applyOutpostDamage(defender: 'red' | 'blue', rawDamage: number, attackerId?: number): number {
    return applyOutpostDamageState(this.state, defender, rawDamage, attackerId);
  }

  buyAmmo(
    robotId: number,
    options: { atSupplyOrBuffPoint?: boolean; remote?: boolean; isOutOfCombat?: boolean; amount?: number } = {},
  ): boolean {
    return buyAmmoState(this.state, robotId, options);
  }

  buyRemoteHealth(robotId: number): RefereeActionResult { return buyRemoteHealthState(this.state, robotId); }
  beginRespawn(robotId: number): boolean { return beginRespawnState(this.state, robotId); }
  buyRespawn(robotId: number): RefereeActionResult { return buyRespawnState(this.state, robotId); }
  respawnOutsideMatch(robotId: number): boolean { return respawnOutsideMatchState(this.state, robotId); }

  addBuff(robotId: number, buff: Omit<RefereeBuffState, 'totalSeconds'> & { totalSeconds?: number }): void {
    addBuffState(this.state, robotId, buff);
  }

  updatePowerRuneHold(robotId: number, holdingFKey: boolean, dt: number): boolean {
    return updatePowerRuneHoldState(this.state, robotId, holdingFKey, dt);
  }
  selectPracticeRune(robotId: number, large: boolean): boolean {
    return selectPracticeRuneState(this.state, robotId, large);
  }
  triggerPowerRune(robotId: number): boolean {
    return triggerPowerRuneState(this.state, robotId);
  }
  setRuneDevice(
    team: number,
    spec: number | null,
    motion: number | null,
    start: boolean,
    reset: boolean,
    step = false,
  ): void {
    setRuneDeviceState(this.state, team, spec, motion, start, reset, step);
  }
  advanceRuneDemo(team: number, automatic: boolean): boolean {
    return advanceRuneDemoState(this.state, team, automatic);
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
    return hitPowerRuneState(
      this.state,
      attackerId,
      victimId,
      blade,
      xMm,
      yMm,
      normalSpeedMps,
      is17Mm,
      createCombatCallbacks(this.state),
    );
  }

  updateField(positions: ReadonlyMap<number, Vec3Tuple>): void {
    updateFieldState(this.state, positions, createCombatCallbacks(this.state));
  }

  recordOutpostDestroyed(destroyedTeam: 'red' | 'blue', announce = true): void {
    recordOutpostDestroyedState(this.state, destroyedTeam, createCombatCallbacks(this.state), announce);
  }

  repairOutpost(side: 'red' | 'blue'): void {
    repairOutpostState(this.state, side, createCombatCallbacks(this.state));
  }

  advance(elapsedSeconds: number): void {
    const offlineBefore =
      this.state.stage === MATCH_STAGE.InProgress
        ? Array.from(this.state.robots.values())
            .filter((r) => r.participated && !r.isOnline && isRobotAlive(r))
            .map((r) => ({ robot: r, hp: r.hp }))
        : null;
    const before = this.state.runeMotion;
    advanceRefereeState(this.state, elapsedSeconds);
    const motion = this.state.runeMotion;
    if (this.runeCorrection && motion !== before && motion.time > before.time && motion.direction === before.direction) {
      // Exponential convergence in simulation time, limited to 15% of the actual step.
      // Even at the slowest point of a large rune this cannot reverse the arm.
      const dt = motion.time - before.time;
      const gain = 1 - Math.exp(-dt / RUNE_DAMPING_SECONDS);
      const limit = Math.abs(wrapAngleRad(motion.angle - before.angle)) * RUNE_RATE_ADJUSTMENT;
      const timeLimit = dt * RUNE_RATE_ADJUSTMENT;
      const angle = clamp(this.runeCorrection.angle * gain, -limit, limit);
      const time = clamp(this.runeCorrection.time * gain, -timeLimit, timeLimit);
      motion.angle = (motion.angle + angle + TWO_PI) % TWO_PI;
      motion.time += time;
      this.runeCorrection.angle -= angle;
      this.runeCorrection.time -= time;
    }
    if (offlineBefore && offlineBefore.length > 0) {
      for (const entry of offlineBefore) {
        const current = this.state.robots.get(entry.robot.id);
        if (current === entry.robot && !current.isOnline && current.hp < entry.hp) {
          recordRobotDamageSource(current, 'offline', entry.hp - current.hp);
        }
      }
    }
  }

  applyCommand(action: string, targetId?: number, value?: number): void {
    this.executeRefereeCommand(action, targetId, value);
  }

  executeRefereeCommand(action: string, targetId?: number, value?: number): void {
    executeRefereeCommandState(this.state, this, action, targetId, value);
  }

  getSnapshot(): MatchSnapshot {
    return buildMatchSnapshot(this.state);
  }

  /** Physics consumes a few fields before the authoritative step. Project the full HUD only at publication. */
  getRobotSnapshot(robotId: number) {
    const robot = this.state.robots.get(robotId);
    return robot && buildRobotSnapshot(this.state, robot);
  }

  getCollidableRobotIds(): Set<number> {
    const ids = new Set<number>();
    for (const robot of this.state.robots.values()) {
      if (robot.isOnline && isRobotAlive(robot) && !robot.ejected) ids.add(robot.id);
    }
    return ids;
  }

  getArenaPropState(): Pick<MatchSnapshot,
    'redBaseHp' | 'blueBaseHp' | 'redOutpostHp' | 'blueOutpostHp' | 'redOutpostRebuilds' | 'blueOutpostRebuilds'
  > & { rune: Pick<MatchSnapshot['rune'], 'angleRad' | 'isStopped'> } {
    const state = this.state;
    return {
      redBaseHp: state.red.baseHp, blueBaseHp: state.blue.baseHp,
      redOutpostHp: state.red.outpostHp, blueOutpostHp: state.blue.outpostHp,
      redOutpostRebuilds: state.rebuildCounts[0], blueOutpostRebuilds: state.rebuildCounts[1],
      rune: { angleRad: state.runeMotion.angle, isStopped: state.runeStopped },
    };
  }

  /** Replaces the active 0x0301 Custom UI graphics layer (sourced from MCU HIL RefereeLink.Graphics). */
  setCustomUiGraphics(graphics: readonly SightGraphicPrimitive[]): boolean {
    if (sameSightGraphics(this.state.customUiGraphics, graphics)) return false;
    this.state.customUiGraphics = Object.freeze(graphics.map((g) => Object.freeze({ ...g })));
    return true;
  }

  /** Clears all active 0x0301 Custom UI graphics. */
  clearCustomUiGraphics(): void {
    this.setCustomUiGraphics([]);
  }

  /** Clears recorded last-shot muzzle speed(s) back to unfired (0 -> '-' on HUD). */
  clearRecordedShotSpeeds(robotId?: number): void {
    if (typeof robotId === 'number') {
      const robot = this.state.robots.get(robotId);
      if (robot) robot.lastShotSpeedMps = 0;
      if (this.state.lastShooterRobotId === robotId) {
        this.state.lastMuzzleSpeedMps = 0;
        this.state.lastShooterRobotId = null;
      }
      return;
    }
    this.state.lastMuzzleSpeedMps = 0;
    this.state.lastShooterRobotId = null;
    for (const robot of this.state.robots.values()) {
      robot.lastShotSpeedMps = 0;
    }
  }

  getOutpostOwner(team: 'red' | 'blue'): 'red' | 'blue' {
    return (
      this.state.territories.find((t) => t.team === team && t.kind === RefereeTerritoryKind.Outpost)
        ?.fullOwner ?? team
    );
  }

  getControlZones(): ReadonlyArray<ControlZoneInternal> {
    return this.state.controlZones;
  }

  getTerrainState(robotId: number): TerrainSyncState | undefined {
    return captureTerrain(this.state, robotId);
  }

  getRobotInternal(robotId: number): Readonly<RobotInternalState> | undefined {
    return this.state.robots.get(robotId);
  }
}

export {
  CUSTOM_COOLING_RATE_MAX,
  CUSTOM_COOLING_RATE_MIN,
  CUSTOM_HEAT_LIMIT_MAX,
  CUSTOM_HEAT_LIMIT_MIN,
  CUSTOM_MAX_HP_MAX,
  CUSTOM_MAX_HP_MIN,
  CUSTOM_POWER_LIMIT_MAX_W,
  CUSTOM_POWER_LIMIT_MIN_W,
  MATCH_STAGE,
  computeRuneRing,
  HERO_42MM_RAW_DAMAGE,
  INFANTRY_17MM_RAW_DAMAGE,
  getExperienceThreshold2027,
  type RefereeActionResult,
  type RefereeBuffState,
  type RefereeEvent,
  type RuneSideState,
  type ShotPermission,
};
