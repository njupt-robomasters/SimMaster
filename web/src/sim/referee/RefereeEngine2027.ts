import type { ArenaId, MatchSnapshot, MatchStage, SightGraphicPrimitive, Vec3Tuple } from '@/contracts';
import { sameSightGraphics } from '@/contracts';
import type { MatchTickMsg, TerrainSyncState } from '@/net/ProtoCodec';
import type { ChassisPriority, RuneMotionState, WeaponPriority } from '../types';
import { changeArmorArea } from './refereeAdaptiveArmor';
import { captureTerrain } from './refereeTerrainSync';
import { setShooterTelemetryState } from './refereeHeavyLauncher';
import { executeSentryCommandState } from './refereeSentry';
import { RefereeTerritoryKind } from './RuleSet2027';
import {
  getLogisticsLambdaForTeam,
  isBaseInvulnerableState,
  isInMatchStage,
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
import { createRefereeRuntimeState } from './refereeStateFactory';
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
  advanceRuneDemoState,
  hitPowerRuneState,
  selectPracticeRuneState,
  setRuneDeviceState,
  triggerPowerRuneState,
  updatePowerRuneHoldState,
  updateRuneOpportunitiesState,
} from './refereePowerRune';
import {
  buildArenaPropState, buildMatchSnapshot, buildRobotSnapshot, buildTeamStats,
  collectCollidableRobotIds, copyRuneSides,
} from './refereeSnapshots';
import {
  recordOutpostDestroyedState,
  repairOutpostState,
  resetOutpostState,
} from './refereeTerritoriesAndFortress';
import { updateFieldState } from './refereeZonesAndRfid';
import {
  abortMatchState,
  advanceRefereeState,
  pauseMatchState,
  resetMatchState,
  resumeMatchState,
  skipToStageState,
  startMatchState,
} from './refereeLifecycle';
import {
  executeRefereeCommandState,
  resetRobotToRuleDefaultsState,
  setBaseShieldState,
  setDartGateState,
} from './refereeCommands';
import {
  clearRecordedShotSpeedsState,
  setPerformanceState,
  setRobotChassisTelemetryState,
  setRobotOnlineState,
  setRobotProfileState,
} from './refereeRobotControls';
import { hydrateMatchFields } from './refereeMatchSync';
import { hydrateRobots } from './refereeRobotSync';
import { applyRuneCorrection, hydrateRune, type RuneCorrection } from './refereeRuneSync';

export interface RefereeEngineOptions {
  /** In sessions, only real players and host-activated seats participate. */
  defaultRobotsOffline?: boolean;
  initialResetSequence?: number;
}

/** Authoritative match state. Domain modules receive explicit state and typed inputs. */
export class RefereeEngine2027 {
  private readonly state: RefereeRuntimeState;
  private readonly defaultRobotsOffline: boolean;
  private runeCorrection: RuneCorrection | null = null;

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
  get sequence(): number { return this.state.sequence; }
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
  getMatchTotalSeconds(): number { return this.state.rules.matchSeconds; }

  getTeamInternalStats(team: 'red' | 'blue') {
    return buildTeamStats(this.state, team);
  }

  /** Monotonically raises `resetSequence` so arena switches never regress below previous rounds. */
  setResetSequence(seq: number): void {
    if (Number.isSafeInteger(seq) && seq > this.state.resetSequence) {
      this.state.resetSequence = seq;
    }
  }

  /** Recover the match from an authoritative room tick or handover checkpoint. */
  hydrateFromMatchTick(
    tick: MatchTickMsg,
    options?: { preserveOnlineRobotId?: number; smoothRune?: boolean },
  ): void {
    if (!tick || typeof tick !== 'object') return;
    hydrateMatchFields(this.state, tick);
    if (tick.rune) this.runeCorrection = hydrateRune(this.state, tick.rune, options?.smoothRune);
    updateRuneOpportunitiesState(this.state);
    hydrateRobots(this.state, tick, options?.preserveOnlineRobotId);
  }

  getRuneSides(): [RuneSideState, RuneSideState] {
    return copyRuneSides(this.state);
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
    setRobotProfileState(this.state, robotId, profileId);
  }

  setRobotOnline(
    robotId: number,
    online: boolean,
    options?: { forceUnjoined?: boolean },
  ): void {
    setRobotOnlineState(this.state, robotId, online, options);
  }

  requestArmorArea(team: 'red' | 'blue', sequence: number, center?: { x: number; y: number }): boolean {
    return changeArmorArea(this.state, team, sequence, center);
  }

  setShooterTelemetry(robotId: number, online: boolean, packetLossRatio = 0): void {
    setShooterTelemetryState(this.state, robotId, online, packetLossRatio);
  }

  executeSentryCommand(robotId: number, command: number): boolean {
    return executeSentryCommandState(this.state, robotId, command);
  }

  setRobotChassisTelemetry(robotId: number, measuredPowerWatts: number, superCapEnergyRatio: number): void {
    setRobotChassisTelemetryState(this.state, robotId, measuredPowerWatts, superCapEnergyRatio);
  }

  setBaseShield(team: 'red' | 'blue', enabled: boolean): void {
    setBaseShieldState(this.state, team, enabled);
  }

  /** Native `RefereeRoom.SetDartGate` (RMUC §5.7.3): opening gate starts a single 30 s window; closing clears it. */
  setDartGate(team: 'red' | 'blue', fullyOpen: boolean): void {
    setDartGateState(this.state, team, fullyOpen);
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
    return setPerformanceState(this.state, robotId, chassisPriority, weaponPriority);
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
    return startMatchState(this.state);
  }

  skipToStage(target: MatchStage): void {
    if (this.state.rules.isFreeRoam) return;
    if (target === MATCH_STAGE.NotStarted) this.resetMatch();
    else skipToStageState(this.state, target);
  }

  pause(): void {
    pauseMatchState(this.state);
  }

  resume(): void {
    resumeMatchState(this.state);
  }

  resetRobot(robotId: number, options?: { isPilotedPlayer?: boolean }): boolean {
    return resetRobotToRuleDefaultsState(this.state, robotId, options);
  }

  resetMatch(preservedOnlineRobotIds?: Iterable<number>): void {
    this.runeCorrection = null;
    resetMatchState(this.state, this.defaultRobotsOffline, preservedOnlineRobotIds);
  }

  abortMatch(manualWinner?: 'red' | 'blue'): void {
    abortMatchState(this.state, manualWinner);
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

  applyRobotDamage(
    attackerId: number, victimId: number, rawDamage?: number,
    ammoType?: '17mm' | '42mm', xMm?: number, yMm?: number,
  ): number {
    return applyRobotDamageState(this.state, attackerId, victimId, rawDamage, ammoType, xMm, yMm);
  }
  applyBaseDamage(
    defender: 'red' | 'blue', rawDamage: number, attackerId?: number,
    ammoType?: '17mm' | '42mm', xMm?: number, yMm?: number,
  ): number {
    return applyBaseDamageState(this.state, defender, rawDamage, attackerId, ammoType, xMm, yMm);
  }
  applyOutpostDamage(
    defender: 'red' | 'blue', rawDamage: number, attackerId?: number,
    ammoType?: '17mm' | '42mm', xMm?: number, yMm?: number,
  ): number {
    return applyOutpostDamageState(this.state, defender, rawDamage, attackerId, ammoType, xMm, yMm);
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

  resetOutpost(side: 'red' | 'blue'): void {
    resetOutpostState(this.state, side, createCombatCallbacks(this.state));
    this.state.sequence++;
  }

  advance(elapsedSeconds: number): void {
    const before = this.state.runeMotion;
    advanceRefereeState(this.state, elapsedSeconds);
    applyRuneCorrection(before, this.state.runeMotion, this.runeCorrection);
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
    return collectCollidableRobotIds(this.state);
  }

  getArenaPropState() {
    return buildArenaPropState(this.state);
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
    clearRecordedShotSpeedsState(this.state, robotId);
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
  CUSTOM_COOLING_RATE_MAX, CUSTOM_COOLING_RATE_MIN,
  CUSTOM_HEAT_LIMIT_MAX, CUSTOM_HEAT_LIMIT_MIN,
  CUSTOM_MAX_HP_MAX, CUSTOM_MAX_HP_MIN,
  CUSTOM_POWER_LIMIT_MAX_W, CUSTOM_POWER_LIMIT_MIN_W,
} from './refereeRobotControls';
export { computeRuneRing } from './refereePowerRune';
export { HERO_42MM_RAW_DAMAGE, INFANTRY_17MM_RAW_DAMAGE, getExperienceThreshold2027 } from './RuleSet2027';
export {
  CUSTOM_OVERRIDE_ALL,
  CUSTOM_OVERRIDE_COOLING_RATE,
  CUSTOM_OVERRIDE_HEAT_LIMIT,
  CUSTOM_OVERRIDE_MAX_HP,
  CUSTOM_OVERRIDE_POWER_LIMIT,
  getCustomOverrideMask,
} from './refereeInternalTypes';
export {
  MATCH_STAGE,
  type RefereeActionResult,
  type RefereeBuffState,
  type RefereeEvent,
  type RuneSideState,
  type ShotPermission,
};
