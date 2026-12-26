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
  getLogisticsLambdaForTeam,
  isBaseInvulnerableState,
  isInfantryId,
  isOutpostRotationStoppedState,
  isPracticeStage,
  isRobotAlive,
  MATCH_STAGE,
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
  createCombatCallbacks,
  issueRedCardState,
  issueYellowCardState,
  recordRobotDamageSource,
  respawnOutsideMatchState,
  tryFireState,
} from './refereeCombatAndEconomy';
import {
  computeRuneRing,
  hitPowerRuneState,
  resetPracticeRuneState,
  selectPracticeRuneState,
  triggerPowerRuneState,
  updatePowerRuneHoldState,
  updateRuneOpportunitiesState,
} from './refereePowerRune';
import { buildMatchSnapshot } from './refereeSnapshots';
import {
  recordOutpostDestroyedState,
  updateFortressesState,
  updateHighGroundState,
} from './refereeTerritoriesAndFortress';
import { updateFieldState } from './refereeZonesAndRfid';
import { advanceRefereeState, clearWarmupFieldState } from './refereeLifecycle';
import {
  CUSTOM_MAX_HP_MAX,
  CUSTOM_MAX_HP_MIN,
  CUSTOM_POWER_LIMIT_MAX_W,
  CUSTOM_POWER_LIMIT_MIN_W,
  executeRefereeCommandState,
  resetRobotToRuleDefaultsState,
} from './refereeCommands';

export interface RefereeEngineOptions {
  /**
   * When true, all roster robots initialize offline (`isOnline = false`, `participated = false`)
   * until a real player logs in or Host/Admin force-activates them.
   * Defaults to `false` so standalone rule-math unit tests remain backward-compatible.
   */
  defaultRobotsOffline?: boolean;
}

/**
 * 1:1 TypeScript implementation of the 2027 RoboMaster Official Referee State Machine.
 * Orchestrates match lifecycle, precision Host/Admin referee commands, and delegates
 * domain rules to dedicated submodules inside `sim/referee/`.
 */
export class RefereeEngine2027 {
  private readonly state: RefereeRuntimeState;
  private readonly defaultRobotsOffline: boolean;

  constructor(
    arenaId: ArenaId,
    rng: () => number = Math.random,
    options?: RefereeEngineOptions,
  ) {
    this.defaultRobotsOffline = options?.defaultRobotsOffline ?? false;
    this.state = createRefereeRuntimeState(arenaId, rng, this.defaultRobotsOffline);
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
  get openBaseBitmask(): number { return this.state.openBaseMask; }
  get isPractice(): boolean { return isPracticeStage(this.state); }
  getRuneMotion(): RuneMotionState { return { ...this.state.runeMotion }; }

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
    robot.buffs = robot.buffs.filter((b) => !b.isSustainedActive);
    this.state.lastCard.delete(robotId);
    this.state.crossings.delete(robotId);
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
    robot.measuredPowerWatts = Math.max(robot.forcedLogin ? 5.0 : 0, Math.max(0, measuredPowerWatts));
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

  private clearStaleFireLocks(): void {
    for (const robot of this.state.robots.values()) {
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
    } else if (target === MATCH_STAGE.Preparation) {
      this.state.stage = MATCH_STAGE.Preparation;
      this.clearStaleFireLocks();
      resetPracticeRuneState(this.state);
      this.state.phaseRemaining = this.state.rules.preparationSeconds;
    } else if (target === MATCH_STAGE.SelfCheck) {
      this.state.stage = MATCH_STAGE.SelfCheck;
      this.clearStaleFireLocks();
      resetPracticeRuneState(this.state);
      this.state.phaseRemaining = this.state.rules.selfCheckSeconds;
    } else if (target === MATCH_STAGE.Countdown5s) {
      this.state.stage = MATCH_STAGE.Countdown5s;
      this.clearStaleFireLocks();
      resetPracticeRuneState(this.state);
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

  resetRobot(robotId: number, options?: { isPilotedPlayer?: boolean }): boolean {
    return resetRobotToRuleDefaultsState(this.state, robotId, options);
  }

  resetMatch(preservedOnlineRobotIds?: Iterable<number>): void {
    this.state.stage = MATCH_STAGE.NotStarted;
    this.state.pausedFrom = MATCH_STAGE.InProgress;
    this.state.phaseRemaining = 0;
    resetRoundRuntimeState(this.state, this.defaultRobotsOffline);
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
    const offlineBefore =
      this.state.stage === MATCH_STAGE.InProgress
        ? Array.from(this.state.robots.values())
            .filter((r) => r.participated && !r.isOnline && isRobotAlive(r))
            .map((r) => ({ robot: r, hp: r.hp }))
        : null;
    advanceRefereeState(this.state, elapsedSeconds);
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
}

export {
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
