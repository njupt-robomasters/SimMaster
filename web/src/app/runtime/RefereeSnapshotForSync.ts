import type { MatchSnapshot } from '@/contracts';

function safeFinite(value: number | undefined, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function safeInt(value: number | undefined, fallback = 0): number {
  return Math.round(safeFinite(value, fallback));
}

function safeUint32(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return (Math.trunc(value) >>> 0);
}

function warning(record: MatchSnapshot['redWarning']) {
  if (!record) return undefined;
  const level = Math.min(4, Math.max(0, safeInt(record.level)));
  return {
    level,
    offendingRobotId: level === 2 || level === 3 ? Math.min(255, Math.max(0, safeInt(record.offendingRobotId))) : 0,
    count: Math.min(255, Math.max(0, safeInt(record.count))),
  };
}

function postureTimers(values: number[]) {
  return [0, 1, 2].map(index => Math.max(0, safeFinite(values[index])));
}

/**
 * Project the shared referee state for `sim.refereeSync`. Keep local histories and aiming
 * telemetry in the HUD. Normalize non-finite values before JSON serialization.
 */
export function sanitizeMatchSnapshotForRefereeSync(snapshot: MatchSnapshot): MatchSnapshot {
  return {
    arenaId: snapshot.arenaId,
    sequence: safeInt(snapshot.sequence),
    resetSequence: safeInt(snapshot.resetSequence),
    stage: safeInt(snapshot.stage),
    phaseRemainingSeconds: Math.max(0, safeFinite(snapshot.phaseRemainingSeconds)),
    elapsedSeconds: Math.max(0, safeFinite(snapshot.elapsedSeconds)),
    redGold: Math.max(0, safeInt(snapshot.redGold)),
    blueGold: Math.max(0, safeInt(snapshot.blueGold)),
    redBaseHp: Math.max(0, safeInt(snapshot.redBaseHp)),
    blueBaseHp: Math.max(0, safeInt(snapshot.blueBaseHp)),
    redOutpostHp: Math.max(0, safeInt(snapshot.redOutpostHp)),
    blueOutpostHp: Math.max(0, safeInt(snapshot.blueOutpostHp)),
    redScore: Math.max(0, safeInt(snapshot.redScore)),
    blueScore: Math.max(0, safeInt(snapshot.blueScore)),
    redControl: Math.max(0, safeInt(snapshot.redControl)),
    blueControl: Math.max(0, safeInt(snapshot.blueControl)),
    winnerTeam: (safeInt(snapshot.winnerTeam) === 1 ? 1 : safeInt(snapshot.winnerTeam) === 2 ? 2 : 0) as 0 | 1 | 2,
    winReasonCode: Math.max(0, safeInt(snapshot.winReasonCode)),
    currentRound: Math.max(1, safeInt(snapshot.currentRound, 1)),
    totalRounds: Math.max(1, safeInt(snapshot.totalRounds, 1)),
    muzzleSpeedMps: Math.max(0, safeFinite(snapshot.muzzleSpeedMps, 0)),
    pausedFromStage: snapshot.pausedFromStage !== undefined ? safeInt(snapshot.pausedFromStage) : undefined,
    redDamageDealt: snapshot.redDamageDealt !== undefined ? Math.max(0, safeInt(snapshot.redDamageDealt)) : undefined,
    blueDamageDealt: snapshot.blueDamageDealt !== undefined ? Math.max(0, safeInt(snapshot.blueDamageDealt)) : undefined,
    redAmmoPurchased: snapshot.redAmmoPurchased !== undefined ? Math.max(0, safeInt(snapshot.redAmmoPurchased)) : undefined,
    blueAmmoPurchased: snapshot.blueAmmoPurchased !== undefined ? Math.max(0, safeInt(snapshot.blueAmmoPurchased)) : undefined,
    redWarning: warning(snapshot.redWarning),
    blueWarning: warning(snapshot.blueWarning),
    redFortressAmmo: snapshot.redFortressAmmo !== undefined ? Math.max(0, safeInt(snapshot.redFortressAmmo)) : undefined,
    blueFortressAmmo: snapshot.blueFortressAmmo !== undefined ? Math.max(0, safeInt(snapshot.blueFortressAmmo)) : undefined,
    redDartWindowSeconds: snapshot.redDartWindowSeconds == null
      ? snapshot.redDartWindowSeconds : Math.max(0, safeFinite(snapshot.redDartWindowSeconds)),
    blueDartWindowSeconds: snapshot.blueDartWindowSeconds == null
      ? snapshot.blueDartWindowSeconds : Math.max(0, safeFinite(snapshot.blueDartWindowSeconds)),
    redDartInfo: snapshot.redDartInfo !== undefined ? Math.max(0, safeInt(snapshot.redDartInfo)) : undefined,
    blueDartInfo: snapshot.blueDartInfo !== undefined ? Math.max(0, safeInt(snapshot.blueDartInfo)) : undefined,
    robots: (snapshot.robots ?? []).map((r) => ({
      team: r.team,
      profileId: r.profileId,
      isAlive: r.isAlive,
      isOnline: r.isOnline,
      isDisabled: r.isDisabled,
      isHeatLocked: r.isHeatLocked,
      isRedCardEjected: r.isRedCardEjected,
      inSupplyZone: r.inSupplyZone,
      hasParticipated: r.hasParticipated,
      robotId: safeInt(r.robotId),
      hp: Math.max(0, safeInt(r.hp)),
      maxHp: Math.max(1, safeInt(r.maxHp, 200)),
      level: Math.max(1, safeInt(r.level, 1)),
      experience: Math.max(0, safeFinite(r.experience)),
      ammoRemaining: safeInt(r.ammoRemaining),
      ammoReserve: Math.max(0, safeInt(r.ammoReserve)),
      launcherCaliberMm: r.launcherCaliberMm,
      assemblyActive: r.assemblyActive,
      assemblyEscapeSeconds: r.assemblyEscapeSeconds === undefined ? undefined : Math.max(0, safeFinite(r.assemblyEscapeSeconds)),
      heavyInstalled: r.heavyInstalled,
      shooterOffline: r.shooterOffline,
      activeZoneMask: safeUint32(r.activeZoneMask) & 0x3fff,
      canConfirmRespawn: r.canConfirmRespawn,
      canBuyRespawn: r.canBuyRespawn,
      buyRespawnCost: r.buyRespawnCost !== undefined ? Math.max(0, safeInt(r.buyRespawnCost)) : undefined,
      sentry: r.sentry && {
        posture: safeInt(r.sentry.posture),
        enhanced: r.sentry.enhanced,
        remaining: postureTimers(r.sentry.remaining),
        enhancedRemaining: postureTimers(r.sentry.enhancedRemaining),
        ammoPurchased: Math.max(0, safeInt(r.sentry.ammoPurchased)),
        remoteAmmoOrders: Math.max(0, safeInt(r.sentry.remoteAmmoOrders)),
        remoteHealOrders: Math.max(0, safeInt(r.sentry.remoteHealOrders)),
        runeAvailable: r.sentry.runeAvailable,
      },
      currentHeat: Math.max(0, safeFinite(r.currentHeat)),
      heatLimit: Math.max(0, safeInt(r.heatLimit)),
      coolingRate: Math.max(0, safeFinite(r.coolingRate)),
      baseCoolingRate: r.baseCoolingRate !== undefined ? Math.max(0, safeFinite(r.baseCoolingRate)) : undefined,
      chassisPowerWatts: Math.max(0, safeFinite(r.chassisPowerWatts)),
      chassisPowerLimitWatts: Math.max(0, safeFinite(r.chassisPowerLimitWatts)),
      superCapEnergyRatio: Math.max(0, Math.min(1, safeFinite(r.superCapEnergyRatio, 1))),
      chassisCutSeconds: Math.max(0, safeFinite(r.chassisCutSeconds)),
      overpowerRemainingSeconds: Math.max(0, safeFinite(r.overpowerRemainingSeconds)),
      respawnRemainingSeconds: Math.max(0, safeFinite(r.respawnRemainingSeconds)),
      respawnTotalSeconds: Math.max(0, safeFinite(r.respawnTotalSeconds)),
      invulnerableSeconds: Math.max(0, safeFinite(r.invulnerableSeconds)),
      weaknessRemainingSeconds: Math.max(0, safeFinite(r.weaknessRemainingSeconds)),
      fireLockRemainingSeconds: Math.max(0, safeFinite(r.fireLockRemainingSeconds)),
      yellowCards: Math.max(0, safeInt(r.yellowCards)),
      yellowWindowSeconds: r.yellowWindowSeconds !== undefined ? Math.max(0, safeFinite(r.yellowWindowSeconds)) : undefined,
      screenBlockSeconds: r.screenBlockSeconds !== undefined ? Math.max(0, safeFinite(r.screenBlockSeconds)) : undefined,
      isMatchFireLocked: r.isMatchFireLocked !== undefined ? Boolean(r.isMatchFireLocked) : undefined,
      damageDealt: Math.max(0, safeInt(r.damageDealt)),
      kills: Math.max(0, safeInt(r.kills)),
      rfidMask1: safeUint32(r.rfidMask1),
      rfidMask2: safeUint32(r.rfidMask2),
      chassisPowerOn: r.chassisPowerOn !== undefined ? Boolean(r.chassisPowerOn) : undefined,
      gimbalPowerOn: r.gimbalPowerOn !== undefined ? Boolean(r.gimbalPowerOn) : undefined,
      shooterPowerOn: r.shooterPowerOn !== undefined ? Boolean(r.shooterPowerOn) : undefined,
      outOfCombatSeconds: r.outOfCombatSeconds !== undefined ? Math.max(0, safeFinite(r.outOfCombatSeconds)) : undefined,
      buffs: (r.buffs ?? []).map((b) => ({
        ...b,
        kind: safeInt(b.kind),
        value: safeFinite(b.value),
        remainingSeconds: Math.max(0, safeFinite(b.remainingSeconds)),
        totalSeconds: Math.max(0, safeFinite(b.totalSeconds)),
        sourceCode: b.sourceCode !== undefined ? safeInt(b.sourceCode) : undefined,
      })),
    })),
    territories: (snapshot.territories ?? []).map((t) => ({
      ...t,
      kind: safeInt(t.kind),
      captureProgressSeconds: Math.max(0, safeFinite(t.captureProgressSeconds)),
      fullControlProgressSeconds: Math.max(0, safeFinite(t.fullControlProgressSeconds)),
    })),
    controlZones: snapshot.controlZones?.map((z) => ({
      ...z,
      id: safeInt(z.id),
      redCaptureProgressSeconds: Math.max(0, safeFinite(z.redCaptureProgressSeconds)),
      blueCaptureProgressSeconds: Math.max(0, safeFinite(z.blueCaptureProgressSeconds)),
    })),
    rune: {
      ...snapshot.rune,
      angleRad: safeFinite(snapshot.rune?.angleRad),
      direction: safeInt(snapshot.rune?.direction, 1),
      redStage: safeInt(snapshot.rune?.redStage),
      blueStage: safeInt(snapshot.rune?.blueStage),
      redLitMask: safeInt(snapshot.rune?.redLitMask),
      blueLitMask: safeInt(snapshot.rune?.blueLitMask),
      redRemainingSec: Math.max(0, safeFinite(snapshot.rune?.redRemainingSec)),
      blueRemainingSec: Math.max(0, safeFinite(snapshot.rune?.blueRemainingSec)),
      ...(snapshot.rune?.redOpportunities !== undefined ? { redOpportunities: Math.max(0, safeInt(snapshot.rune.redOpportunities)) } : {}),
      ...(snapshot.rune?.blueOpportunities !== undefined ? { blueOpportunities: Math.max(0, safeInt(snapshot.rune.blueOpportunities)) } : {}),
    },
    customUiGraphics: (snapshot.customUiGraphics ?? []).map((g) => ({
      ...g,
      name: safeUint32(g.name),
      type: safeInt(g.type),
      layer: safeInt(g.layer),
      color: safeInt(g.color),
      width: safeInt(g.width),
      x: safeInt(g.x),
      y: safeInt(g.y),
      endX: safeInt(g.endX),
      endY: safeInt(g.endY),
      radius: safeInt(g.radius),
      startAngle: safeInt(g.startAngle),
      endAngle: safeInt(g.endAngle),
      fontSize: safeInt(g.fontSize),
      text: typeof g.text === 'string' ? g.text : '',
    })),
  };
}
