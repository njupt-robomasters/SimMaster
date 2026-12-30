import { expect, it } from 'vitest';
import { RefereeEngine2027 } from '@/sim/referee/RefereeEngine2027';
import { sanitizeMatchSnapshotForRefereeSync } from '../RefereeSnapshotForSync';

// Freeze the wire fields clients exchange on a controller handoff.
const matchFields = [
  'arenaId', 'blueAmmoPurchased', 'blueBaseHp', 'blueControl',
  'blueDamageDealt', 'blueDartInfo', 'blueDartWindowSeconds', 'blueGold',
  'blueOutpostHp', 'blueScore', 'controlZones', 'currentRound',
  'customUiGraphics', 'elapsedSeconds', 'muzzleSpeedMps', 'pausedFromStage',
  'phaseRemainingSeconds', 'redAmmoPurchased', 'redBaseHp', 'redControl',
  'redDamageDealt', 'redDartInfo', 'redDartWindowSeconds', 'redGold',
  'redOutpostHp', 'redScore', 'resetSequence', 'robots',
  'rune', 'sequence', 'stage', 'territories',
  'totalRounds', 'winReasonCode', 'winnerTeam',
];

const unitFields = [
  'ammoRemaining', 'ammoReserve', 'baseCoolingRate', 'buffs',
  'chassisCutSeconds', 'chassisPowerLimitWatts', 'chassisPowerOn', 'chassisPowerWatts',
  'coolingRate', 'currentHeat', 'damageDealt', 'experience',
  'fireLockRemainingSeconds', 'gimbalPowerOn', 'hasParticipated', 'heatLimit',
  'hp', 'inSupplyZone', 'invulnerableSeconds', 'isAlive',
  'isDisabled', 'isHeatLocked', 'isMatchFireLocked', 'isOnline',
  'isRedCardEjected', 'kills', 'level', 'maxHp',
  'outOfCombatSeconds', 'overpowerRemainingSeconds', 'profileId', 'respawnRemainingSeconds',
  'respawnTotalSeconds', 'rfidMask1', 'rfidMask2', 'robotId',
  'screenBlockSeconds', 'shooterPowerOn', 'superCapEnergyRatio', 'team',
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
