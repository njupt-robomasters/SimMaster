import { describe, expect, it } from 'vitest';
import { buildMatchTickFromSnapshot } from '@/net/MultiplayerSessionBridge';
import { decodeEnvelope, encodeEnvelope } from '@/net/ProtoCodec';
import { MATCH_STAGE, RefereeBuffKind, RefereeBuffSource, RefereeEngine2027, WebLocalSession } from '@/sim';
import { computeRobotUnitStatus, formatOfficialBuffItems } from '../hudUtils';

function killedInfantry(arenaId: 'rmuc2027_7v7' | 'rmul2027_3v3' = 'rmuc2027_7v7') {
  const ref = new RefereeEngine2027(arenaId);
  ref.skipToStage(MATCH_STAGE.InProgress);
  ref.applyRobotDamage(103, 3, 500);
  expect(ref.getRobotSnapshot(3)?.isAlive).toBe(false);
  return ref;
}

describe('2027 respawn protection', () => {
  it.each(['rmuc2027_7v7', 'rmul2027_3v3'] as const)('keeps RFID weakness after the 30 s protection ends in %s', (arena) => {
    const ref = killedInfantry(arena);
    const robot = () => ref.getRobotSnapshot(3)!;
    ref.advance(robot().respawnRemainingSeconds);
    if (arena === 'rmuc2027_7v7') {
      expect(robot().isAlive).toBe(false);
      expect(ref.beginRespawn(3)).toBe(true);
    } else {
      // RMUL §3.3: a completed read bar revives the robot without player input.
      expect(robot()).toMatchObject({ isAlive: true, hp: 70, canConfirmRespawn: false });
    }
    expect(robot().invulnerableSeconds).toBe(30);
    expect(computeRobotUnitStatus(robot()).text).toBe('虚弱');
    ref.advance(31);
    expect(robot().invulnerableSeconds).toBe(0);
    expect(computeRobotUnitStatus(robot()).text).toBe('虚弱');
    expect(robot().shooterPowerOn).toBe(false);
  });

  it('prevents projectile damage through 25% defense until protection expires', () => {
    const ref = killedInfantry();
    ref.advance(ref.getRobotSnapshot(3)!.respawnRemainingSeconds + 0.1);
    expect(ref.beginRespawn(3)).toBe(true);
    ref.addBuff(3, {
      kind: RefereeBuffKind.Defense, value: 0.25, remainingSeconds: 40,
      source: 'power-rune', sourceCode: RefereeBuffSource.PowerRune, isSustainedActive: false,
    });
    const revived = ref.getRobotSnapshot(3)!;
    expect(formatOfficialBuffItems(revived)).toMatchObject([
      { icon: 'invincible', valueText: '30s' }, { icon: 'defense', valueText: '25%' },
    ]);
    expect(ref.applyRobotDamage(103, 3, 20)).toBe(0);
    expect(ref.getRobotSnapshot(3)?.hp).toBe(revived.hp);
    ref.advance(30);
    expect(ref.applyRobotDamage(103, 3, 20)).toBe(15);
    ref.updateField(new Map([[3, { x: 12, y: 5.5, z: 0 }]]));
    expect(ref.getRobotSnapshot(3)?.weaknessRemainingSeconds).toBe(0);
  });

  it('shows a countdown only for the 3 s buyback', () => {
    const ref = killedInfantry();
    expect(ref.buyRespawn(3).accepted).toBe(true);
    const status = () => computeRobotUnitStatus(ref.getRobotSnapshot(3)!).text;
    expect(status()).toBe('虚弱 3s');
    ref.advance(1.1);
    expect(status()).toBe('虚弱 2s');
    ref.advance(1.89);
    expect(status()).toBe('虚弱 1s');
    ref.advance(0.01);
    expect(status()).not.toContain('虚弱');
  });

  it('restores the exact buyback power timer, base watts and next death delay on authority transfer', () => {
    const host = killedInfantry();
    const base = host.getRobotSnapshot(3)!.chassisPowerLimitWatts;
    expect(host.buyRespawn(3).accepted).toBe(true);
    host.advance(1.5);
    const restored = new RefereeEngine2027('rmuc2027_7v7');
    const sync = () => {
      const matchTick = buildMatchTickFromSnapshot(host.getSnapshot(), 100, 1234, { referee: host });
      restored.hydrateFromMatchTick(decodeEnvelope(encodeEnvelope({ matchTick })).matchTick!);
    };
    sync();
    sync();
    expect(restored.getRobotInternal(3)).toMatchObject({
      chassisPowerWatts: base, respawnCount: 1,
      respawnPowerBoostRemaining: host.getRobotInternal(3)!.respawnPowerBoostRemaining,
    });
    for (const ref of [host, restored]) {
      expect(ref.getRobotSnapshot(3)?.chassisPowerLimitWatts).toBe(base * 2);
      ref.advance(2.49);
      expect(ref.getRobotSnapshot(3)?.chassisPowerLimitWatts).toBe(base * 2);
      ref.advance(0.02);
      expect(ref.getRobotSnapshot(3)?.chassisPowerLimitWatts).toBe(base);
      ref.applyRobotDamage(103, 3, 500);
      expect(ref.getRobotSnapshot(3)?.respawnTotalSeconds).toBe(30);
    }
    host.resetMatch();
    sync();
    expect(restored.getRobotInternal(3)?.respawnCount).toBe(0);
  });

  it('preserves the RMUL cumulative respawn delay after automatic revival', () => {
    const host = killedInfantry('rmul2027_3v3');
    host.advance(4.99);
    expect(host.getRobotSnapshot(3)?.isAlive).toBe(false);
    host.advance(0.01);
    expect(host.getRobotSnapshot(3)).toMatchObject({ hp: 70, readBarRespawn: true, invulnerableSeconds: 30 });
    const restored = new RefereeEngine2027('rmul2027_3v3');
    const matchTick = buildMatchTickFromSnapshot(host.getSnapshot(), 100, 1234, { referee: host });
    restored.hydrateFromMatchTick(decodeEnvelope(encodeEnvelope({ matchTick })).matchTick!);
    for (const ref of [host, restored]) {
      ref.advance(31);
      ref.applyRobotDamage(103, 3, 500);
      expect(ref.getRobotSnapshot(3)?.respawnTotalSeconds).toBe(10);
    }
  });

  it('retains the RFID condition through a Ch1 snapshot and authority migration', async () => {
    const host = killedInfantry();
    host.advance(host.getRobotSnapshot(3)!.respawnRemainingSeconds + 0.1);
    host.beginRespawn(3);
    const tick = buildMatchTickFromSnapshot(host.getSnapshot(), 100, 1234, { referee: host });
    const wire = decodeEnvelope(encodeEnvelope({ matchTick: tick })).matchTick!;
    expect(wire.robots?.find(r => r.robotId === 3)?.readBarRespawn).toBe(true);
    const guest = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });
    try {
      await guest.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3);
      guest.applyAuthoritativeMatchTick(wire);
      const rendered = guest.getLatestMatchSnapshot().robots.find(r => r.robotId === 3)!;
      expect(computeRobotUnitStatus(rendered).text).toBe('虚弱');
      guest.getRefereeEngine().hydrateFromMatchTick(wire);
      guest.getRefereeEngine().advance(31);
      const migrated = guest.getRefereeEngine().getRobotSnapshot(3)!;
      expect(migrated.invulnerableSeconds).toBe(0);
      expect(computeRobotUnitStatus(migrated).text).toBe('虚弱');
    } finally {
      guest.dispose();
    }
  });
});
