import { expect, it } from 'vitest';
import { RefereeEngine2027 } from '@/sim/referee/RefereeEngine2027';
import { sanitizeMatchSnapshotForRefereeSync } from '../RefereeSnapshotForSync';

// Freeze the wire fields clients exchange on a controller handoff.
const matchFields = [
  'arenaId', 'blueAmmoPurchased', 'blueBaseHp', 'blueControl',
  'blueDamageDealt', 'blueDartInfo', 'blueDartWindowSeconds', 'blueFortressAmmo', 'blueGold',
  'blueOutpostHp', 'blueScore', 'blueWarning', 'controlZones', 'currentRound',
  'customUiGraphics', 'elapsedSeconds', 'muzzleSpeedMps', 'pausedFromStage',
  'phaseRemainingSeconds', 'redAmmoPurchased', 'redBaseHp', 'redControl',
  'redDamageDealt', 'redDartInfo', 'redDartWindowSeconds', 'redFortressAmmo', 'redGold',
  'redOutpostHp', 'redScore', 'redWarning', 'resetSequence', 'robots',
  'rune', 'sequence', 'stage', 'territories',
  'totalRounds', 'winReasonCode', 'winnerTeam',
];

const unitFields = [
  'activeZoneMask', 'ammoRemaining', 'ammoReserve', 'assemblyActive', 'assemblyEscapeSeconds', 'baseCoolingRate', 'buffs',
  'buyRespawnCost', 'canBuyRespawn', 'canConfirmRespawn',
  'chassisCutSeconds', 'chassisPowerLimitWatts', 'chassisPowerOn', 'chassisPowerWatts',
  'coolingRate', 'currentHeat', 'damageDealt', 'experience',
  'fireLockRemainingSeconds', 'gimbalPowerOn', 'hasParticipated', 'heatLimit', 'heavyInstalled',
  'hp', 'inSupplyZone', 'invulnerableSeconds', 'isAlive',
  'isDisabled', 'isHeatLocked', 'isMatchFireLocked', 'isOnline',
  'isRedCardEjected', 'kills', 'launcherCaliberMm', 'level', 'maxHp',
  'outOfCombatSeconds', 'overpowerRemainingSeconds', 'profileId', 'respawnRemainingSeconds',
  'respawnTotalSeconds', 'rfidMask1', 'rfidMask2', 'robotId',
  'screenBlockSeconds', 'sentry', 'shooterOffline', 'shooterPowerOn', 'superCapEnergyRatio', 'team',
  'weaknessRemainingSeconds', 'yellowCards', 'yellowWindowSeconds',
];

it('sends all Engine referee fields and excludes client-only histories and aim telemetry', () => {
  const ref = new RefereeEngine2027('rmuc2027_7v7');
  ref.setCustomUiGraphics([{
    name: 13, type: 7, layer: 5, color: 2, width: 2, x: 10, y: 50,
    endX: 0, endY: 0, radius: 0, startAngle: 0, endAngle: 0, fontSize: 14, text: '测试',
  }]);
  const source = { ...ref.getSnapshot(), autoAimTelemetry: { target: 3 }, redDartInfo: 2, blueDartInfo: 4 };
  const payload = sanitizeMatchSnapshotForRefereeSync(source);
  expect(Object.keys(payload).sort()).toEqual(matchFields);
  expect(Object.keys(payload.robots[0]).sort()).toEqual(unitFields);
  expect(payload.robots[0]).not.toHaveProperty('damageBreakdown');
  expect(payload.customUiGraphics).toEqual(source.customUiGraphics);
  expect(payload.robots.map((r) => r.robotId)).toEqual(source.robots.map((r) => r.robotId));
  expect(JSON.stringify(payload).length).toBeLessThan(JSON.stringify(source).length);
});

it('projects only the authority fields used by 2027 frames and sanitizes non-finite sentry timers', () => {
  const snapshot = new RefereeEngine2027('rmuc2027_7v7').getSnapshot();
  snapshot.redWarning = { level: 1, offendingRobotId: 7, count: 2 };
  snapshot.blueWarning = { level: 4, offendingRobotId: 107, count: 1 };
  snapshot.redFortressAmmo = 156;
  snapshot.redAmmoPurchased = 77;
  snapshot.redAmmo42Purchased = 55;
  const sentry = snapshot.robots.find(robot => robot.robotId === 7)!;
  Object.assign(sentry, { ammoReserve: 0, launcherCaliberMm: 17, activeZoneMask: 0x17fff, rfidMask1: 0 });
  sentry.sentry = {
    posture: 1, enhanced: false, remaining: [Infinity, 0.1, -1], enhancedRemaining: [5, NaN, 8],
    ammoPurchased: 10, remoteAmmoOrders: 2, remoteHealOrders: 0, runeAvailable: true,
  };
  const payload = sanitizeMatchSnapshotForRefereeSync(snapshot);
  expect(payload).toMatchObject({
    redWarning: { level: 1, offendingRobotId: 0, count: 2 },
    blueWarning: { level: 4, offendingRobotId: 0, count: 1 },
    redFortressAmmo: 156, redAmmoPurchased: 77,
  });
  expect(payload).not.toHaveProperty('redAmmo42Purchased');
  expect(payload.robots.find(r => r.robotId === 7)).toMatchObject({
    launcherCaliberMm: 17, ammoReserve: 0, activeZoneMask: 0x3fff, rfidMask1: 0,
    sentry: {
      posture: 1, enhanced: false, remaining: [0, 0.1, 0], enhancedRemaining: [5, 0, 8],
      ammoPurchased: 10, remoteAmmoOrders: 2, remoteHealOrders: 0, runeAvailable: true,
    },
  });
});
