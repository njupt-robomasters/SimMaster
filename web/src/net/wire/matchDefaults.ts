import type {
  MatchTickMsg, PowerRuneTickMsg, RobotBuffSnapshotMsg, RobotMatchStatusMsg, RuneSideTickMsg,
  TeamStatsMsg, TerritoryControlStateMsg, ZoneStateMsg,
} from './matchMessages';

function normalizeDecodedTeamStats(stats: TeamStatsMsg): void {
  if (stats.control === undefined) stats.control = 0;
  if (stats.damage === undefined) stats.damage = 0;
  if (stats.shots === undefined) stats.shots = 0;
  if (stats.hp === undefined) stats.hp = 0;
  if (stats.logistics === undefined) stats.logistics = 0;
  if (stats.shield === undefined) stats.shield = false;
  if (stats.ammoPurchased === undefined) stats.ammoPurchased = 0;
  stats.ammo42Purchased ??= 0;
  stats.assemblyLevel ??= 0;
  stats.assemblyIncome ??= 0;
  stats.assemblyClock ??= 0;
  stats.maxBaseDeficit ??= 0;
  stats.maxControlDeficit ??= 0;
  stats.dualYellowCards ??= 0;
  if (stats.controlRemainder === undefined) stats.controlRemainder = 0;
  if (stats.compensationSteps === undefined) stats.compensationSteps = 0;
  if (stats.armor) {
    stats.armor.used ??= 0;
    stats.armor.x ??= 0;
    stats.armor.y ??= 0;
    stats.armor.radius ??= 0;
    stats.armor.active ??= false;
    stats.armor.shots ??= 0;
    stats.armor.recentShots ??= 0;
    stats.armor.recentHits ??= 0;
    stats.armor.hits ??= [];
  }
  // proto3_optional fields (`firstDamage`, `firstShot`, `dartWindowSeconds`, `minimumBaseHp`)
  // intentionally remain `undefined` when absent on the wire.
}

function normalizeDecodedRobotMatchStatus(robot: RobotMatchStatusMsg): void {
  if (robot.rfidMask_1 !== undefined && robot.rfidMask1 === undefined) {
    robot.rfidMask1 = robot.rfidMask_1;
  }
  if (robot.rfidMask_2 !== undefined && robot.rfidMask2 === undefined) {
    robot.rfidMask2 = robot.rfidMask_2;
  }
  if (robot.robotId === undefined) robot.robotId = 0;
  if (robot.hp === undefined) robot.hp = 0;
  if (robot.maxHp === undefined) robot.maxHp = 0;
  if (robot.heatLimit === undefined) robot.heatLimit = 0;
  if (robot.ammoRemaining === undefined) robot.ammoRemaining = 0;
  if (robot.level === undefined) robot.level = 0;
  if (robot.rfidMask1 === undefined) robot.rfidMask1 = 0;
  if (robot.rfidMask2 === undefined) robot.rfidMask2 = 0;
  if (robot.currentHeat === undefined) robot.currentHeat = 0;
  if (robot.cooling === undefined) robot.cooling = 0;
  if (robot.reserve === undefined) robot.reserve = 0;
  if (robot.experience === undefined) robot.experience = 0;
  if (robot.online === undefined) robot.online = false;
  if (robot.locked === undefined) robot.locked = false;
  if (robot.disabled === undefined) robot.disabled = false;
  if (robot.combat === undefined) robot.combat = 0;
  if (robot.respawn === undefined) robot.respawn = 0;
  if (robot.invulnerable === undefined) robot.invulnerable = 0;
  if (robot.chassis === undefined) robot.chassis = 0;
  if (robot.weapon === undefined) robot.weapon = 0;
  if (robot.damage === undefined) robot.damage = 0;
  if (robot.kills === undefined) robot.kills = 0;
  if (robot.supply === undefined) robot.supply = false;
  if (robot.delivery === undefined) robot.delivery = 0;
  if (robot.chassisPowerWatts === undefined) robot.chassisPowerWatts = 0;
  if (robot.experienceTenths === undefined) robot.experienceTenths = 0;
  if (robot.isWeak === undefined) robot.isWeak = false;
  if (robot.invulnerableElapsed === undefined) robot.invulnerableElapsed = 0;
  if (robot.respawnPowerBoost === undefined) robot.respawnPowerBoost = 0;
  if (robot.respawnCount === undefined) robot.respawnCount = 0;
  if (robot.baseChassisPowerLimitWatts === undefined) robot.baseChassisPowerLimitWatts = 0;
  if (robot.isFortressActive === undefined) robot.isFortressActive = false;
  if (robot.weaknessRemaining === undefined) robot.weaknessRemaining = 0;
  if (robot.weaknessTotal === undefined) robot.weaknessTotal = 0;
  if (robot.invulnerableTotal === undefined) robot.invulnerableTotal = 0;
  if (robot.pendingAmmoDelay === undefined) robot.pendingAmmoDelay = 0;
  if (robot.pendingHealDelay === undefined) robot.pendingHealDelay = 0;
  if (robot.respawnTotal === undefined) robot.respawnTotal = 0;
  if (robot.pendingAmmo === undefined) robot.pendingAmmo = 0;
  if (robot.pendingHealAmount === undefined) robot.pendingHealAmount = 0;
  if (robot.readBarRespawn === undefined) robot.readBarRespawn = false;
  if (robot.redCardEjected === undefined) robot.redCardEjected = false;
  robot.pendingRedCard ??= false;
  robot.healingRemainder ??= 0;
  robot.offlineRemainder ??= 0;
  robot.offlineModules ??= 0;
  robot.moduleTimer ??= 0;
  if (robot.yellowCards === undefined) robot.yellowCards = 0;
  if (robot.hasEverJoined === undefined) robot.hasEverJoined = false;
  if (robot.yellowWindowSeconds === undefined) robot.yellowWindowSeconds = 0;
  if (robot.screenBlockSeconds === undefined) robot.screenBlockSeconds = 0;
  if (robot.chassisCutSeconds === undefined) robot.chassisCutSeconds = 0;
  if (robot.sentryMinutesCollected === undefined) robot.sentryMinutesCollected = 0;
  if (robot.penaltyPercent === undefined) robot.penaltyPercent = 0;
  if (robot.penaltyOffenderId === undefined) robot.penaltyOffenderId = 0;
  if (robot.fireLockRemainingSeconds === undefined) robot.fireLockRemainingSeconds = 0;
  if (robot.fireLockTotalSeconds === undefined) robot.fireLockTotalSeconds = 0;
  if (robot.isMatchFireLocked === undefined) robot.isMatchFireLocked = false;
  if (robot.isHeatLocked === undefined) robot.isHeatLocked = false;
  if (robot.isLoggedOut === undefined) robot.isLoggedOut = false;
  if (robot.heatAtLock === undefined) robot.heatAtLock = 0;
  if (robot.lastAcceptedShot === undefined) robot.lastAcceptedShot = 0;
  if (robot.captureSeconds === undefined) robot.captureSeconds = 0;
  if (robot.captureHoldSeconds === undefined) robot.captureHoldSeconds = 0;
  if (robot.overpowerRemainingSeconds === undefined) robot.overpowerRemainingSeconds = 0;
  if (robot.customOverride === undefined) robot.customOverride = false;
  if (robot.customOverrideMask === undefined) {
    robot.customOverrideMask = robot.customOverride ? 0x0f : 0;
  }
  if (robot.chassisPowerLimitWatts === undefined) robot.chassisPowerLimitWatts = 0;
  // proto3_optional `customCoolingRate` intentionally remains `undefined` when absent.
}

function normalizeDecodedZoneState(zone: ZoneStateMsg): void {
  if (zone.id === undefined) zone.id = 0;
  if (zone.owner === undefined) zone.owner = 0;
  if (zone.red === undefined) zone.red = 0;
  if (zone.blue === undefined) zone.blue = 0;
  if (zone.redActive === undefined) zone.redActive = false;
  if (zone.blueActive === undefined) zone.blueActive = false;
}

function normalizeDecodedTerritory(t: TerritoryControlStateMsg): void {
  if (t.team === undefined) t.team = 0;
  if (t.territoryKind === undefined) t.territoryKind = 0;
  if (t.fullOwner === undefined) t.fullOwner = 0;
  if (t.temporaryOwner === undefined) t.temporaryOwner = 0;
  if (t.captureProgressSeconds === undefined) t.captureProgressSeconds = 0;
  if (t.fullControlProgressSeconds === undefined) t.fullControlProgressSeconds = 0;
  if (t.redActive === undefined) t.redActive = false;
  if (t.blueActive === undefined) t.blueActive = false;
  if (t.highGroundHolder === undefined) t.highGroundHolder = 0;
}

function normalizeDecodedRobotBuff(b: RobotBuffSnapshotMsg): void {
  if (b.robotId === undefined) b.robotId = 0;
  if (b.buffKind === undefined) b.buffKind = 0;
  if (b.value === undefined) b.value = 0;
  if (b.remainingSeconds === undefined) b.remainingSeconds = 0;
  if (b.sourceCode === undefined) b.sourceCode = 0;
  if (b.totalDurationSeconds === undefined) b.totalDurationSeconds = 0;
  if (b.sustainedActive === undefined) b.sustainedActive = false;
  if (b.outpostSide === undefined) b.outpostSide = 0;
}

function normalizeDecodedRuneSide(side: RuneSideTickMsg): void {
  if (side.stage === undefined) side.stage = 0;
  if (side.large === undefined) side.large = false;
  if (side.noTimeout === undefined) side.noTimeout = false;
  if (side.opportunities === undefined) side.opportunities = 0;
  if (side.completedLarge === undefined) side.completedLarge = 0;
  if (side.lit === undefined) side.lit = 0;
  if (side.locked === undefined) side.locked = 0;
  if (side.groups === undefined) side.groups = 0;
  if (side.remaining === undefined) side.remaining = 0;
  if (side.armTime === undefined) side.armTime = 0;
  if (side.blanking === undefined) side.blanking = 0;
  if (side.bonusExperience === undefined) side.bonusExperience = 0;
  if (side.average === undefined) side.average = 0;
  if (side.inStepMode === undefined) side.inStepMode = false;
  if (side.autoStepRemaining === undefined) side.autoStepRemaining = 0;
}

function normalizeDecodedPowerRune(rune: PowerRuneTickMsg): void {
  if (rune.angle === undefined) rune.angle = 0;
  if (rune.direction === undefined) rune.direction = 0;
  if (rune.time === undefined) rune.time = 0;
  if (rune.amplitude === undefined) rune.amplitude = 0;
  if (rune.frequency === undefined) rune.frequency = 0;
  if (rune.granted === undefined) rune.granted = 0;
  if (rune.practiceLarge === undefined) rune.practiceLarge = false;
  if (rune.stopped === undefined) rune.stopped = false;
  if (rune.red) normalizeDecodedRuneSide(rune.red);
  if (rune.blue) normalizeDecodedRuneSide(rune.blue);
}

export function normalizeDecodedMatchTick(tick: MatchTickMsg): void {
  if (tick.stage === undefined) tick.stage = 0;
  if (tick.phaseRemainingSeconds === undefined) tick.phaseRemainingSeconds = 0;
  if (tick.redGold === undefined) tick.redGold = 0;
  if (tick.blueGold === undefined) tick.blueGold = 0;
  if (tick.redBaseHp === undefined) tick.redBaseHp = 0;
  if (tick.blueBaseHp === undefined) tick.blueBaseHp = 0;
  if (tick.redOutpostHp === undefined) tick.redOutpostHp = 0;
  if (tick.blueOutpostHp === undefined) tick.blueOutpostHp = 0;
  if (tick.winnerTeam === undefined) tick.winnerTeam = 0;
  if (tick.winReasonCode === undefined) tick.winReasonCode = 0;
  if (tick.elapsed === undefined) tick.elapsed = 0;
  if (tick.stoppedOutposts === undefined) tick.stoppedOutposts = 0;
  if (tick.redRebuilds === undefined) tick.redRebuilds = 0;
  if (tick.blueRebuilds === undefined) tick.blueRebuilds = 0;
  if (tick.openBaseMask === undefined) tick.openBaseMask = 0;
  if (tick.redOutpostOwner === undefined) tick.redOutpostOwner = 0;
  if (tick.blueOutpostOwner === undefined) tick.blueOutpostOwner = 0;
  if (tick.totalSeconds === undefined) tick.totalSeconds = 0;
  if (tick.pausedFromPhase === undefined) tick.pausedFromPhase = 0;
  if (tick.redScore === undefined) tick.redScore = 0;
  if (tick.blueScore === undefined) tick.blueScore = 0;
  if (tick.sequence === undefined) tick.sequence = 0;
  if (tick.eventSequence === undefined) tick.eventSequence = 0;
  if (tick.heatAccumulator === undefined) tick.heatAccumulator = 0;
  if (tick.lastEventSeverity === undefined) tick.lastEventSeverity = 0;
  if (tick.resetSequence === undefined) tick.resetSequence = 0;
  if (tick.redFortressSeconds === undefined) tick.redFortressSeconds = 0;
  if (tick.blueFortressSeconds === undefined) tick.blueFortressSeconds = 0;
  if (tick.serverUnixMs === undefined) tick.serverUnixMs = 0;
  if (tick.metaRevision === undefined) tick.metaRevision = 0;
  if (tick.redFortressSpent === undefined) tick.redFortressSpent = 0;
  if (tick.blueFortressSpent === undefined) tick.blueFortressSpent = 0;

  if (tick.red) normalizeDecodedTeamStats(tick.red);
  if (tick.blue) normalizeDecodedTeamStats(tick.blue);
  if (tick.zones) {
    for (const zone of tick.zones) normalizeDecodedZoneState(zone);
  }
  if (tick.territories) {
    for (const t of tick.territories) normalizeDecodedTerritory(t);
  }
  if (tick.robotBuffs) {
    for (const b of tick.robotBuffs) normalizeDecodedRobotBuff(b);
  }
  if (tick.rune) normalizeDecodedPowerRune(tick.rune);
  if (tick.robots) {
    // Proto3 omits empty repeated fields on the wire (`defaults: false`).
    // A wire-decoded MatchTick carrying `robots` is an authoritative snapshot whose empty
    // `robotBuffs` must explicitly clear stale Guest buffs.
    if (tick.robotBuffs === undefined) {
      tick.robotBuffs = [];
    }
    for (const robot of tick.robots) {
      normalizeDecodedRobotMatchStatus(robot);
    }
  }
}
