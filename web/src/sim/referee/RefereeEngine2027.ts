import type { ArenaId, MatchSnapshot, MatchStage, Vec3Tuple } from '@/contracts';
import type { ChassisPriority, RuneMotionState, WeaponPriority } from '../types';
import { clamp } from '../math3d';
import {
  getExperienceThreshold2027,
  getInfantryAttributes2027,
  HERO_42MM_RAW_DAMAGE,
  INFANTRY_17MM_RAW_DAMAGE,
  MatchWinReasonCode,
  RefereeTerritoryKind,
} from './RuleSet2027';
import {
  applyRobotAttributes,
  createRefereeRuntimeState,
  getLogisticsLambdaForTeam,
  isBaseInvulnerableState,
  isInfantryId,
  isOutpostRotationStoppedState,
  isPracticeStage,
  MATCH_STAGE,
  resetRoundRuntimeState,
  stopOutpostRotationState,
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
  createCombatCallbacks,
  issueRedCardState,
  issueYellowCardState,
  respawnOutsideMatchState,
  tryFireState,
} from './refereeCombatAndEconomy';
import {
  advanceHeatState,
  advancePeriodicGoldState,
  advanceRobotTimersState,
  awardDisadvantageCompensationState,
} from './refereeTimersAndHeat';
import {
  advanceRuneState,
  computeRuneRing,
  hitPowerRuneState,
  resetPracticeRuneState,
  selectPracticeRuneState,
  triggerPowerRuneState,
  updatePowerRuneHoldState,
  updateRuneOpportunitiesState,
} from './refereePowerRune';
import {
  buildMatchSnapshot,
  checkImmediateWinnerState,
  determineTimedWinnerState,
} from './refereeSnapshots';
import {
  advanceTerritoriesState,
  recordOutpostDestroyedState,
  splitAtFieldBoundary,
  updateFortressesState,
  updateHighGroundState,
} from './refereeTerritoriesAndFortress';
import {
  advanceFieldState,
  collectSentryAmmo,
  updateFieldState,
} from './refereeZonesAndRfid';

/**
 * 1:1 TypeScript implementation of the 2027 RoboMaster Official Referee State Machine.
 * Orchestrates match lifecycle & delegates domain rules to dedicated submodules:
 * - `refereeInternalTypes.ts`
 * - `refereeTerritoriesAndFortress.ts`
 * - `refereeZonesAndRfid.ts`
 * - `refereePowerRune.ts`
 * - `refereeCombatAndEconomy.ts`
 * - `refereeTimersAndHeat.ts`
 * - `refereeSnapshots.ts`
 */
export class RefereeEngine2027 {
  private readonly state: RefereeRuntimeState;

  constructor(arenaId: ArenaId, rng: () => number = Math.random) {
    this.state = createRefereeRuntimeState(arenaId, rng);
  }

  get onSupplyDelivered(): ((robotId: number, ammo: number, healHp: number) => void) | undefined {
    return this.state.onSupplyDelivered;
  }

  set onSupplyDelivered(
    handler: ((robotId: number, ammo: number, healHp: number) => void) | undefined,
  ) {
    this.state.onSupplyDelivered = handler;
  }

  get arenaId(): ArenaId {
    return this.state.rules.arenaId;
  }

  get currentStage(): MatchStage {
    return this.state.stage;
  }

  get openBaseBitmask(): number {
    return this.state.openBaseMask;
  }

  get isPractice(): boolean {
    return isPracticeStage(this.state);
  }

  getRuneMotion(): RuneMotionState {
    return { ...this.state.runeMotion };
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

  setRobotOnline(robotId: number, online: boolean): void {
    const robot = this.state.robots.get(robotId);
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
    this.state.lastCard.delete(robotId);
    this.state.crossings.delete(robotId);
    if (this.state.rules.arenaId === 'rmuc2027_7v7') {
      const callbacks = createCombatCallbacks(this.state);
      updateHighGroundState(this.state, callbacks);
      updateFortressesState(this.state, callbacks);
    }
  }

  setRobotChassisTelemetry(
    robotId: number,
    measuredPowerWatts: number,
    superCapEnergyRatio: number,
  ): void {
    const robot = this.state.robots.get(robotId);
    if (!robot) return;
    robot.measuredPowerWatts = Math.max(0, measuredPowerWatts);
    robot.superCapEnergyRatio = clamp(superCapEnergyRatio, 0, 1);
  }

  setBaseShield(team: 'red' | 'blue', enabled: boolean): void {
    this.state.baseShields[teamIndex(team)] = enabled;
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
    if (!robot || !isInfantryId(robotId) || !this.isPractice) return false;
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
    this.state.sequence++;
    return true;
  }

  skipToStage(target: MatchStage): void {
    if (this.state.rules.isFreeRoam) return;
    if (target === MATCH_STAGE.InProgress) {
      this.clearWarmupField();
      this.state.stage = MATCH_STAGE.InProgress;
      this.state.phaseRemaining = this.state.rules.matchSeconds;
      this.state.matchRemaining = this.state.rules.matchSeconds;
      updateRuneOpportunitiesState(this.state);
    } else if (target === MATCH_STAGE.Preparation) {
      this.state.stage = MATCH_STAGE.Preparation;
      this.state.phaseRemaining = this.state.rules.preparationSeconds;
    } else if (target === MATCH_STAGE.SelfCheck) {
      this.state.stage = MATCH_STAGE.SelfCheck;
      this.state.phaseRemaining = this.state.rules.selfCheckSeconds;
    } else if (target === MATCH_STAGE.Countdown5s) {
      this.state.stage = MATCH_STAGE.Countdown5s;
      this.state.phaseRemaining = this.state.rules.countdownSeconds;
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
      this.state.sequence++;
    }
  }

  resume(): void {
    if (this.state.stage === MATCH_STAGE.Paused) {
      this.state.stage = this.state.pausedFrom;
      this.state.sequence++;
    }
  }

  resetMatch(): void {
    this.state.stage = MATCH_STAGE.NotStarted;
    this.state.pausedFrom = MATCH_STAGE.InProgress;
    this.state.phaseRemaining = 0;
    resetRoundRuntimeState(this.state);
    this.state.resetSequence++;
    this.state.sequence++;
  }

  abortMatch(manualWinner?: 'red' | 'blue'): void {
    this.state.stage = MATCH_STAGE.Settlement;
    this.state.phaseRemaining = 0;
    this.state.aborted = !manualWinner;
    this.state.winner = manualWinner ?? null;
    this.state.winReason = manualWinner
      ? MatchWinReasonCode.ManualDecision
      : MatchWinReasonCode.Aborted;
    if (manualWinner === 'red') this.state.redScore++;
    else if (manualWinner === 'blue') this.state.blueScore++;
    this.state.sequence++;
  }

  applyChassisOverpower(robotId: number): boolean {
    return applyChassisOverpowerState(this.state, robotId);
  }

  issueYellowCard(robotId: number): boolean {
    return issueYellowCardState(this.state, robotId);
  }

  issueRedCard(robotId: number): boolean {
    return issueRedCardState(this.state, robotId);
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
    return tryFireState(this.state, robotId, muzzleSpeedMps, options);
  }

  applyRobotDamage(
    attackerId: number,
    victimId: number,
    rawDamage = INFANTRY_17MM_RAW_DAMAGE,
  ): number {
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
    options: {
      atSupplyOrBuffPoint?: boolean;
      remote?: boolean;
      isOutOfCombat?: boolean;
      amount?: number;
    } = {},
  ): boolean {
    return buyAmmoState(this.state, robotId, options);
  }

  buyRemoteHealth(robotId: number): RefereeActionResult {
    return buyRemoteHealthState(this.state, robotId);
  }

  beginRespawn(robotId: number): boolean {
    return beginRespawnState(this.state, robotId);
  }

  buyRespawn(robotId: number): RefereeActionResult {
    return buyRespawnState(this.state, robotId);
  }

  respawnOutsideMatch(robotId: number): boolean {
    return respawnOutsideMatchState(this.state, robotId);
  }

  addBuff(
    robotId: number,
    buff: Omit<RefereeBuffState, 'totalSeconds'> & { totalSeconds?: number },
  ): void {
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

  recordOutpostDestroyed(destroyedTeam: 'red' | 'blue'): void {
    recordOutpostDestroyedState(this.state, destroyedTeam, createCombatCallbacks(this.state));
  }

  advance(elapsedSeconds: number): void {
    if (
      elapsedSeconds <= 0 ||
      !Number.isFinite(elapsedSeconds) ||
      this.state.stage === MATCH_STAGE.Paused
    ) {
      return;
    }

    const callbacks = createCombatCallbacks(this.state);
    let remaining = elapsedSeconds;
    while (remaining > 1e-9) {
      const timed =
        !this.state.rules.isFreeRoam &&
        this.state.stage !== MATCH_STAGE.NotStarted &&
        this.state.stage !== MATCH_STAGE.Settlement;
      let step = this.state.stage === MATCH_STAGE.Settlement ? remaining : Math.min(remaining, 0.05);
      if (this.state.rules.arenaId === 'rmuc2027_7v7' && this.state.stage !== MATCH_STAGE.Settlement) {
        step = splitAtFieldBoundary(this.state, step);
      }
      if (timed) {
        step = Math.min(step, Math.max(0, this.state.phaseRemaining));
      }

      this.state.fieldClockSeconds += step;
      if (this.state.stage === MATCH_STAGE.InProgress && !this.state.rules.isFreeRoam) {
        this.advanceRunning(step);
      } else {
        if (this.isPractice) advanceFieldState(this.state, step);
        advanceRobotTimersState(this.state, step);
        if (this.isPractice) advanceTerritoriesState(this.state, step, callbacks);
        advanceHeatState(this.state, step);
      }
      advanceRuneState(this.state, step, callbacks);
      updateRuneOpportunitiesState(this.state);

      remaining -= step;
      if (!timed || this.state.stage === MATCH_STAGE.Settlement) continue;
      this.state.phaseRemaining = Math.max(0, this.state.phaseRemaining - step);
      if (this.state.phaseRemaining <= 1e-9) {
        this.advancePhase();
      }
    }
  }

  executeRefereeCommand(action: string, targetId?: number, value?: number): void {
    switch (action) {
      case 'start':
        this.startMatch();
        break;
      case 'self-check':
        this.skipToStage(MATCH_STAGE.SelfCheck);
        break;
      case 'countdown-5s':
        this.skipToStage(MATCH_STAGE.Countdown5s);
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
        const team = targetId === 2 ? this.state.blue : this.state.red;
        team.gold = Math.max(0, team.gold + (value ?? 200));
        this.state.sequence++;
        break;
      }
      case 'trigger-rune':
        if (targetId !== undefined) this.triggerPowerRune(targetId);
        break;
      case 'set-base-shield':
        this.setBaseShield(targetId === 2 ? 'blue' : 'red', (value ?? 1) > 0);
        this.state.sequence++;
        break;
      case 'destroy-outpost':
        this.recordOutpostDestroyed(targetId === 2 ? 'blue' : 'red');
        this.state.sequence++;
        break;
      case 'revive':
        if (targetId !== undefined) {
          const robot = this.state.robots.get(targetId);
          if (robot && !robot.ejected) {
            robot.hp = robot.maxHp;
            robot.respawnRemaining = 0;
            robot.respawnTotal = 0;
            robot.heat = 0;
            robot.heatLockActive = false;
            robot.weaknessRemaining = 0;
            this.state.sequence++;
          }
        }
        break;
      default:
        break;
    }
  }

  getSnapshot(): MatchSnapshot {
    return buildMatchSnapshot(this.state);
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

  getRobotInternal(robotId: number): Readonly<RobotInternalState> | undefined {
    return this.state.robots.get(robotId);
  }

  // --- Match Lifecycle Helpers ---

  private advanceRunning(step: number): void {
    const prevRemaining = this.state.matchRemaining;
    this.state.matchElapsed += step;
    this.state.matchRemaining = Math.max(0, this.state.matchRemaining - step);

    advancePeriodicGoldState(this.state, prevRemaining, this.state.matchRemaining);
    advanceFieldState(this.state, step);

    if (this.state.rules.arenaId === 'rmuc2027_7v7') {
      const r7 = this.state.robots.get(7);
      const b7 = this.state.robots.get(107);
      if (r7) collectSentryAmmo(this.state, r7);
      if (b7) collectSentryAmmo(this.state, b7);
    }

    advanceRobotTimersState(this.state, step);
    advanceTerritoriesState(this.state, step, createCombatCallbacks(this.state));
    advanceHeatState(this.state, step);
    awardDisadvantageCompensationState(this.state);

    if (this.state.rules.arenaId === 'rmuc2027_7v7' && this.state.matchElapsed >= 180 - 1e-8) {
      stopOutpostRotationState(this.state, 'red', 'blue');
    }

    if (checkImmediateWinnerState(this.state)) return;

    if (this.state.matchRemaining <= 1e-9) {
      this.state.stage = MATCH_STAGE.Settlement;
      this.state.phaseRemaining = 0;
      this.state.winner = determineTimedWinnerState(this.state);
      if (this.state.winner === 'red') this.state.redScore++;
      else if (this.state.winner === 'blue') this.state.blueScore++;
      this.state.sequence++;
    }
  }

  private advancePhase(): void {
    switch (this.state.stage) {
      case MATCH_STAGE.Preparation:
        this.state.stage = MATCH_STAGE.SelfCheck;
        this.state.phaseRemaining = this.state.rules.selfCheckSeconds;
        for (const r of this.state.robots.values()) {
          if (!r.ejected) {
            r.hp = r.maxHp;
            r.respawnRemaining = 0;
            r.respawnTotal = 0;
          }
        }
        break;
      case MATCH_STAGE.SelfCheck:
        this.state.stage = MATCH_STAGE.Countdown5s;
        this.state.phaseRemaining = this.state.rules.countdownSeconds;
        break;
      case MATCH_STAGE.Countdown5s:
        this.clearWarmupField();
        this.state.stage = MATCH_STAGE.InProgress;
        updateRuneOpportunitiesState(this.state);
        this.state.phaseRemaining = this.state.rules.matchSeconds;
        this.state.matchRemaining = this.state.rules.matchSeconds;
        break;
      case MATCH_STAGE.InProgress:
        this.state.stage = MATCH_STAGE.Settlement;
        this.state.phaseRemaining = 0;
        if (!this.state.winner) {
          this.state.winner = determineTimedWinnerState(this.state);
          if (this.state.winner === 'red') this.state.redScore++;
          else if (this.state.winner === 'blue') this.state.blueScore++;
        }
        break;
      default:
        this.state.phaseRemaining = 0;
        break;
    }
    this.state.sequence++;
  }

  private clearWarmupField(): void {
    const prev = Array.from(this.state.robots.values()).map((r) => ({
      id: r.id,
      profileId: r.profileId,
      isOnline: r.isOnline,
      participated: r.participated,
      ejected: r.ejected,
      chassisPriority: r.chassisPriority,
      weaponPriority: r.weaponPriority,
    }));
    resetRoundRuntimeState(this.state);
    for (const old of prev) {
      const r = this.state.robots.get(old.id);
      if (!r) continue;
      r.profileId = old.profileId;
      r.isOnline = old.isOnline;
      r.participated = old.participated;
      r.ejected = old.ejected;
      if (isInfantryId(r.id)) {
        r.chassisPriority = old.chassisPriority;
        r.weaponPriority = old.weaponPriority;
        applyRobotAttributes(
          r,
          getInfantryAttributes2027(
            this.state.rules.arenaId,
            r.level,
            old.chassisPriority,
            old.weaponPriority,
          ),
          false,
        );
      }
      r.hp = r.ejected ? 0 : r.maxHp;
    }
  }
}

export {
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
