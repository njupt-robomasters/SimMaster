import type { ArenaId } from '@/contracts';
import { defaultSeatProfile } from '../seatVehicles';
import {
  getRobotBaseAttributes2027,
  getRosterForArena,
  getRuleSet2027,
  MatchWinReasonCode,
  RefereeTerritoryKind,
  type InfantryAttributes,
  type RuleSetConfig,
} from './RuleSet2027';
import {
  createEmptyRuneSide,
  isSentryId,
  MATCH_STAGE,
  type RefereeRuntimeState,
  type RobotInternalState,
  type TeamInternalState,
} from './refereeInternalTypes';

export function resolveInitialAmmoForRobot(rules: RuleSetConfig, robotId: number): number {
  if (!isSentryId(robotId)) return rules.initialAmmo;
  if (rules.arenaId === 'rmuc2027_7v7') return 300;
  if (rules.arenaId === 'rmul2027_3v3') return 750;
  return 999;
}

export function createRobotInternal(
  id: number,
  team: 'red' | 'blue',
  attrs: InfantryAttributes,
  ammo: number,
  defaultOnline = true,
): RobotInternalState {
  return {
    id,
    team,
    profileId: defaultSeatProfile(id),
    hp: attrs.maxHp,
    maxHp: attrs.maxHp,
    maxHpOverride: null,
    heat: 0,
    heatLimit: attrs.heatLimit,
    heatLimitOverride: null,
    coolingPerSecond: attrs.coolingPerSecond,
    coolingRateOverride: null,
    chassisPowerWatts: attrs.chassisPowerWatts,
    powerLimitOverride: null,
    customPerformanceOverride: false,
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
    participated: defaultOnline,
    forcedLogin: false,
    atSupply: false,
    canBuyHere: false,
    rfidMask: 0n,
    ejected: false,
    yellowCards: 0,
    yellowWindowSeconds: 0,
    screenBlockSeconds: 0,
    penaltyPercent: 0,
    penaltyOffenderId: 0,
    damageDealt: 0,
    kills: 0,
    isOnline: defaultOnline,
    heatLockActive: false,
    matchLockActive: false,
    fireLockRemaining: 0,
    fireLockTotal: 0,
    heatAtLock: 0,
    lastAcceptedShot: 0,
    lastShotSpeedMps: 0,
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
  defaultRobotsOffline = false,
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
    recentEvents: [],
    eventSequence: 0,
    customUiGraphics: Object.freeze([]),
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
    lastMuzzleSpeedMps: 0,
    lastShooterRobotId: null,
    runes: [createEmptyRuneSide(1), createEmptyRuneSide(1)],
    runeMotion: { angle: 0, direction: 1, time: 0, amplitude: 0, frequency: 0 },
    runeGranted: 0,
    runePracticeLarge: false,
    runeStopped: false,
    firstBloodClaimed: false,
    baseLowHpNotified: [false, false],
    milestone3MinNotified: false,
    milestone4MinNotified: false,
  };
  resetRoundRuntimeState(state, defaultRobotsOffline);
  return state;
}

export function resetRoundRuntimeState(
  state: RefereeRuntimeState,
  defaultRobotsOffline = false,
): void {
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
  state.customUiGraphics = Object.freeze([]);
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
  state.lastMuzzleSpeedMps = 0;
  state.lastShooterRobotId = null;
  state.firstBloodClaimed = false;
  state.baseLowHpNotified[0] = state.baseLowHpNotified[1] = false;
  state.milestone3MinNotified = false;
  state.milestone4MinNotified = false;
  state.pendingEvents.length = 0;
  state.recentEvents.length = 0;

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
    const ammo = resolveInitialAmmoForRobot(state.rules, entry.robotId);
    state.robots.set(
      entry.robotId,
      createRobotInternal(entry.robotId, entry.team, attrs, ammo, !defaultRobotsOffline),
    );
  }
}
