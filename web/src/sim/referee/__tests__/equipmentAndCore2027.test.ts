import { describe, expect, it } from 'vitest';
import { decodeEnvelope, encodeEnvelope } from '@/net/ProtoCodec';
import { buildMatchTickFromSnapshot } from '@/net/sync/buildMatchTick';
import {
  MATCH_STAGE, RefereeBuffKind, RefereeBuffSource, RefereeEngine2027, RuneStage,
} from '..';

const arena = 'rmuc2027_7v7';
const supply = { x: 12, y: 5.5, z: 0 };
const worksite = { x: 1, y: -0.5, z: 0 };

function running() {
  const ref = new RefereeEngine2027(arena);
  ref.skipToStage(MATCH_STAGE.InProgress);
  return ref;
}

function migrate(referee: RefereeEngine2027, method: 'proto' | 'object' = 'proto') {
  const snapshot = referee.getSnapshot();
  const tick = buildMatchTickFromSnapshot(snapshot, snapshot.sequence, 1000, { referee });
  const restored = method === 'proto'
    ? decodeEnvelope(encodeEnvelope({ matchTick: tick })).matchTick!
    : JSON.parse(JSON.stringify(tick)) as typeof tick;
  const deputy = new RefereeEngine2027(arena);
  deputy.hydrateFromMatchTick(restored);
  return deputy;
}

function complete(ref: RefereeEngine2027, level: number) {
  ref.applyCommand('assembly-start', 1, level);
  ref.applyCommand('assembly-ready', 1);
  ref.applyCommand('assembly-complete', 1, level);
}

describe('RMUC §5.4.3 core awards from adjudicated field events', () => {
  it('requires a worksite, the previous level, the minute boundary and a ready core', () => {
    const ref = running();
    complete(ref, 1);
    expect(ref.getSnapshot().redAssemblyLevel).toBe(0);
    ref.updateField(new Map([[1, worksite]]));
    expect((ref.getRobotSnapshot(1)?.activeZoneMask ?? 0) & 2).toBe(2);
    ref.applyCommand('assembly-start', 1, 1);
    ref.applyCommand('assembly-complete', 1, 1);
    expect(ref.getSnapshot().redAssemblyLevel).toBe(0);
    ref.applyCommand('assembly-ready', 1);
    ref.applyCommand('assembly-complete', 1, 1);
    expect(ref.getRobotSnapshot(1)).toMatchObject({ hp: 450, level: 5, heavyUnlocked: false });
    complete(ref, 2);
    expect(ref.getSnapshot().redAssemblyLevel).toBe(1);
    ref.advance(9.99);
    expect(ref.getSnapshot().redGold).toBe(800);
    ref.advance(0.01);
    expect(ref.getSnapshot().redGold).toBe(840);
    ref.advance(50);
    expect(ref.getSnapshot().redGold).toBe(1140);
    complete(ref, 2);
    expect(ref.getRobotSnapshot(1)).toMatchObject({ hp: 500, level: 7, heavyUnlocked: false });
    ref.advance(60);
    complete(ref, 3);
    expect(ref.getRobotSnapshot(1)).toMatchObject({ hp: 500, level: 10, heavyUnlocked: true, heavyInstalled: false });
    expect(ref.applyRobotDamage(103, 3)).toBe(15);
    expect(ref.applyOutpostDamage('red', 20, 103)).toBe(15);
    complete(ref, 2);
    complete(ref, 1);
    expect(ref.getTeamInternalStats('red').assemblyIncome).toBe(92);
    ref.advance(60);
    complete(ref, 4);
    complete(ref, 4);
    expect(ref.getTeamInternalStats('red')).toMatchObject({ assemblyLevel: 4, assemblyIncome: 132 });
    expect(ref.applyOutpostDamage('red', 20, 103)).toBe(10);
    ref.updateField(new Map([[1, supply]]));
    expect(ref.getRobotSnapshot(1)).toMatchObject({ hp: 600, heavyInstalled: true });
  });

  it('prevents overlap with a fourth task and times its 45 seconds from arrival', () => {
    const ref = running();
    ref.updateField(new Map([[1, worksite], [101, { x: -1, y: 0.5, z: 0 }]]));
    ref.advance(180);
    for (let level = 1; level <= 3; level++) complete(ref, level);
    ref.applyCommand('assembly-start', 101, 1);
    ref.applyCommand('assembly-start', 1, 4);
    expect(ref.getTeamInternalStats('red').assembly).toBeUndefined();
    ref.applyCommand('assembly-cancel', 101);
    ref.applyCommand('assembly-start', 1, 4);
    ref.applyCommand('assembly-start', 101, 1);
    expect(ref.getTeamInternalStats('blue').assembly).toBeUndefined();
    ref.advance(10);
    ref.applyCommand('assembly-ready', 1);
    ref.advance(44.99);
    expect(ref.getTeamInternalStats('red').assembly?.timeLeft).toBeCloseTo(0.01);
    ref.advance(0.01);
    ref.applyCommand('assembly-complete', 1, 4);
    expect(ref.getTeamInternalStats('red').assemblyLevel).toBe(3);
    complete(ref, 4);
    expect(ref.getTeamInternalStats('red').assemblyLevel).toBe(4);
  });

  it('limits protection to 45 seconds across attempts, with a fresh meter only on a new high', () => {
    const ref = running();
    ref.updateField(new Map([[1, worksite]]));
    ref.applyCommand('assembly-start', 1, 1);
    ref.advance(30);
    ref.applyCommand('assembly-cancel', 1);
    ref.applyCommand('assembly-start', 1, 1);
    ref.advance(14.99);
    expect(ref.applyRobotDamage(103, 1)).toBe(0);
    ref.advance(0.01);
    expect(ref.applyRobotDamage(103, 1)).toBe(10);
    ref.applyCommand('assembly-ready', 1);
    ref.applyCommand('assembly-complete', 1, 1);
    ref.applyCommand('assembly-start', 1, 1);
    expect(ref.applyRobotDamage(103, 1)).toBe(0);
    ref.advance(10);
    ref.applyCommand('assembly-ready', 1);
    ref.applyCommand('assembly-complete', 1, 1);
    expect(ref.getTeamInternalStats('red').assembly?.immunityUsed).toBeCloseTo(10);
  });

  it('counts card absence from the last physical detection and cancels the unfinished attempt at 15 seconds', () => {
    const ref = running();
    ref.updateField(new Map([[1, worksite]]));
    ref.applyCommand('assembly-start', 1, 1);
    ref.updateField(new Map([[1, supply]]));
    ref.advance(14.99);
    expect(ref.getTeamInternalStats('red').assembly?.difficulty).toBe(1);
    ref.advance(0.01);
    ref.applyCommand('assembly-ready', 1);
    ref.applyCommand('assembly-complete', 1, 1);
    expect(ref.getSnapshot().redAssemblyLevel).toBe(0);
  });

  it('briefly leaves drive and gimbal on after a death at the core, but never after ejection', () => {
    const ref = running();
    ref.updateField(new Map([[1, worksite]]));
    ref.applyCommand('assembly-start', 1, 1);
    ref.applyCommand('set-hp', 1, 0);
    expect(ref.getRobotSnapshot(1)).toMatchObject({
      isAlive: false, chassisPowerOn: true, gimbalPowerOn: true, shooterPowerOn: false,
      assemblyActive: false, assemblyEscapeSeconds: 15,
    });
    ref.advance(14.99);
    expect(ref.getRobotSnapshot(1)?.chassisPowerOn).toBe(true);
    ref.issueRedCard(1);
    expect(ref.getRobotSnapshot(1)).toMatchObject({
      assemblyEscapeSeconds: 0, chassisPowerOn: false, gimbalPowerOn: false,
    });
  });
});

describe('sentry 0x0120 and posture', () => {
  it('uses preparation-only semi-automatic mode and charges no intervention fee', () => {
    const ref = new RefereeEngine2027(arena);
    ref.startMatch();
    ref.applyCommand('sentry-mode', 7, 1);
    ref.skipToStage(MATCH_STAGE.InProgress);
    ref.applyCommand('sentry-mode', 7, 0);
    expect(ref.getRobotSnapshot(7)).toMatchObject({
      maxHp: 200, heatLimit: 100, baseCoolingRate: 10, chassisPowerLimitWatts: 90, sentry: { posture: 3 },
    });
    ref.applyCommand('sentry-intervention', 7, 2 << 21);
    expect(ref.getSnapshot().redGold).toBe(800);
    expect(ref.getRobotSnapshot(7)).toMatchObject({ chassisPowerLimitWatts: 30, sentry: { posture: 2 } });
  });

  it('combines cooling buffs before applying a one-third reduction and respects the switch cooldown', () => {
    const ref = running();
    expect(ref.getRobotSnapshot(7)).toMatchObject({ chassisPowerLimitWatts: 150, coolingRate: 10 });
    expect(ref.applyRobotDamage(103, 7)).toBe(25);
    ref.applyCommand('sentry-intervention', 7, 2 << 21);
    expect(ref.getSnapshot().redGold).toBe(750);
    expect(ref.applyRobotDamage(103, 7)).toBe(10);
    ref.applyCommand('sentry-intervention', 7, 1 << 21);
    expect(ref.getSnapshot().redGold).toBe(750);
    for (const [kind, value] of [
      [RefereeBuffKind.CoolingMultiplier, 3], [RefereeBuffKind.CoolingBonus, 75],
    ] as const) {
      ref.addBuff(7, {
        kind, value, remainingSeconds: 10, sourceCode: RefereeBuffSource.Custom,
        source: 'cooling', isSustainedActive: false,
      });
    }
    expect(ref.getRobotSnapshot(7)).toMatchObject({ coolingRate: 35, chassisPowerLimitWatts: 50 });
    ref.advance(5);
    expect(ref.executeSentryCommand(7, 4 << 21)).toBe(true);
    expect(ref.tryFire(7, 24).allowed).toBe(true);
    expect(ref.getRobotSnapshot(7)?.currentHeat).toBe(0);
    ref.advance(15);
    expect(ref.executeSentryCommand(7, 4 << 21)).toBe(false);
    expect(ref.getRobotSnapshot(7)).toMatchObject({
      coolingRate: 90, sentry: { posture: 1, enhanced: false, enhancedRemaining: [0, 15, 15] },
    });
  });

  it('accumulates enhanced movement time toward the normal 180-second allowance', () => {
    const ref = running();
    ref.advance(170);
    expect(ref.executeSentryCommand(7, 6 << 21)).toBe(true);
    expect(ref.getRobotSnapshot(7)?.chassisPowerLimitWatts).toBe(200);
    ref.advance(15);
    expect(ref.getRobotSnapshot(7)).toMatchObject({
      chassisPowerLimitWatts: 120, sentry: { posture: 3, enhanced: false, remaining: [180, 180, 0] },
    });
  });

  it('commits lower valid fields once, rejects jumps and invalid higher fields, and isolates each team', () => {
    const ref = running();
    ref.updateField(new Map([[7, supply]]));
    const buyTen = 10 << 2;
    expect(ref.executeSentryCommand(3, buyTen)).toBe(false);
    expect(ref.executeSentryCommand(7, buyTen | (1 << 25))).toBe(false);
    expect(ref.executeSentryCommand(7, buyTen | (7 << 21))).toBe(false);
    expect(ref.getRobotSnapshot(7)?.ammoRemaining).toBe(310);
    expect(ref.executeSentryCommand(7, buyTen)).toBe(true);
    expect(ref.executeSentryCommand(7, buyTen | (2 << 13))).toBe(false);
    expect(ref.executeSentryCommand(7, buyTen | (1 << 13) | (1 << 17))).toBe(true);
    expect(ref.getSnapshot()).toMatchObject({ redGold: 590, redAmmoPurchased: 110, blueAmmoPurchased: 0 });
    expect(ref.getRobotSnapshot(7)?.sentry).toMatchObject({
      ammoPurchased: 10, remoteAmmoOrders: 1, remoteHealOrders: 1,
    });
    ref.advance(6);
    expect(ref.getRobotSnapshot(7)?.ammoRemaining).toBe(410);
  });

  it('accepts both consent bits together and prioritizes free confirmation when eligible', () => {
    const ref = running();
    ref.applyCommand('set-hp', 7, 0);
    const cost = ref.getRobotSnapshot(7)!.buyRespawnCost!;
    expect(ref.executeSentryCommand(7, 1)).toBe(false);
    expect(ref.executeSentryCommand(7, 3)).toBe(true);
    expect(ref.getRobotSnapshot(7)?.hp).toBe(400);
    expect(ref.getSnapshot().redGold).toBe(800 - cost);
    ref.applyCommand('set-hp', 7, 0);
    ref.advance(30);
    expect(ref.executeSentryCommand(7, 3)).toBe(true);
    expect(ref.getRobotSnapshot(7)?.hp).toBe(40);
    expect(ref.getSnapshot().redGold).toBe(800 - cost);
  });

  it('does not replay a monotone purchase after an administrative reset', () => {
    const ref = running();
    ref.updateField(new Map([[7, supply]]));
    const command = (10 << 2) | (2 << 21);
    expect(ref.executeSentryCommand(7, command)).toBe(true);
    ref.advance(1);
    ref.applyCommand('reset-robot', 7);
    ref.updateField(new Map([[7, supply]]));
    expect(ref.executeSentryCommand(7, command)).toBe(true);
    expect(ref.getSnapshot().redGold).toBe(790);
    expect(ref.getRobotSnapshot(7)?.sentry).toMatchObject({ posture: 2, remaining: [180, 179, 180] });
  });

  it('routes the sentry rune bit separately from infantry input', () => {
    const ref = running();
    ref.advance(60);
    expect(ref.getRobotSnapshot(7)?.sentry?.runeAvailable).toBe(true);
    expect(ref.triggerPowerRune(7)).toBe(false);
    expect(ref.executeSentryCommand(7, 1 << 24)).toBe(true);
    expect(ref.getSnapshot().rune.redStage).toBe(RuneStage.Activating);
    expect(ref.getRobotSnapshot(7)?.sentry?.runeAvailable).toBe(false);
  });
});

describe.each(['proto', 'object'] as const)('equipment and penalty checkpoint (%s)', method => {
  it('exposes passive protection on HUD and HIL without materializing it into the wire timer list', () => {
    const host = running();
    host.updateField(new Map([[1, worksite]]));
    host.advance(120);
    for (let level = 1; level <= 3; level++) complete(host, level);
    const bare = buildMatchTickFromSnapshot(host.getSnapshot(), 1, 0);
    expect(bare.robotBuffs?.filter(b => (b.sourceCode ?? 0) >= RefereeBuffSource.Assembly)).toEqual([]);
    const other = migrate(host, method);
    for (const ref of [host, other]) {
      expect(ref.getRobotSnapshot(1)?.buffs).toContainEqual(expect.objectContaining({
        kind: RefereeBuffKind.Defense, sourceCode: RefereeBuffSource.HeavyProtection, value: 0.5,
      }));
      const posture = ref.getRobotSnapshot(7)!.buffs.filter(b => b.sourceCode === RefereeBuffSource.SentryPosture);
      expect(posture).toMatchObject([{
        kind: RefereeBuffKind.Vulnerability, value: 0.25, totalSeconds: 420, isSustainedActive: true,
      }]);
      expect(ref.getRobotSnapshot(7)?.buffs).toContainEqual(expect.objectContaining({
        kind: RefereeBuffKind.Defense, sourceCode: RefereeBuffSource.Assembly, value: 0.25,
      }));
      expect(ref.applyRobotDamage(103, 7, 20)).toBe(20);
      ref.advance(60);
      expect(ref.getRobotSnapshot(1)?.buffs.some(b => b.sourceCode === RefereeBuffSource.HeavyProtection)).toBe(false);
      expect(ref.applyRobotDamage(103, 1, 20)).toBe(15);
    }
  });

  it('restores sentry rates exactly once, unsigned order counters, both ammo balances and warnings', () => {
    const host = running();
    host.updateField(new Map([[7, supply], [1, supply]]));
    host.executeSentryCommand(7, (10 << 2) | (5 << 21));
    host.buyAmmo(1, { amount: 2 });
    host.advance(3.2);
    host.issueYellowCard(3);
    host.applyRobotDamage(103, 3, 20);
    const other = migrate(host, method);
    expect(other.getSnapshot()).toMatchObject({
      redAmmoPurchased: 10, redAmmo42Purchased: 2,
      redWarning: { level: 2, offendingRobotId: 3, count: 1 },
    });
    expect(other.getRobotSnapshot(3)?.damageBreakdown).toEqual(host.getRobotSnapshot(3)?.damageBreakdown);
    for (const referee of [host, other]) {
      expect(referee.getRobotSnapshot(7)).toMatchObject({
        chassisPowerLimitWatts: 50, coolingRate: 10, sentry: { posture: 2, enhanced: true, ammoPurchased: 10 },
      });
      referee.advance(11.8);
      expect(referee.getRobotSnapshot(7)?.sentry?.enhanced).toBe(false);
      expect(referee.getRobotSnapshot(7)?.chassisPowerLimitWatts).toBe(50);
    }
  });

  it('preserves unfinished assembly, partial income intervals and ammunition shield timers', () => {
    const host = running();
    host.updateField(new Map([[1, worksite]]));
    complete(host, 1);
    host.advance(9.75);
    host.applyCommand('assembly-start', 1, 1);
    host.applyCommand('assembly-ready', 1);
    const deputy = migrate(host, method);
    deputy.advance(0.25);
    expect(deputy.getSnapshot().redGold).toBe(840);
    deputy.applyCommand('assembly-complete', 1, 1);
    expect(deputy.getTeamInternalStats('red').assemblyIncome).toBe(44);
    deputy.applyCommand('set-match-time', undefined, 120);
    deputy.updateField(new Map([[1, supply]]));
    expect(deputy.buyAmmo(1)).toBe(true);
    expect(deputy.tryFire(1, 16).allowed).toBe(true);
    deputy.advance(3.5);
    const restored = migrate(deputy, method);
    expect(restored.applyOutpostDamage('blue', 200, 1)).toBe(200);
    restored.advance(0.5);
    expect(restored.applyOutpostDamage('blue', 200, 1)).toBe(0);
  });

  it('applies self-check red cards only at the start of the match', () => {
    const host = new RefereeEngine2027(arena);
    host.skipToStage(MATCH_STAGE.SelfCheck);
    host.issueRedCard(3);
    const other = migrate(host, method);
    expect(other.getRobotSnapshot(3)).toMatchObject({ pendingRedCard: true, isRedCardEjected: false });
    other.advance(20);
    expect(other.getRobotSnapshot(3)).toMatchObject({
      pendingRedCard: false, isRedCardEjected: true, hp: 0, chassisPowerOn: false,
    });
    expect(other.getSnapshot().redWarning).toMatchObject({ level: 3, offendingRobotId: 3, count: 1 });
  });

  it('retains a reinforced area and resets the historical sample window on authority change', () => {
    const ref = running();
    ref.advance(120);
    ref.updateField(new Map([[3, supply], [103, { x: -12, y: -5.5, z: 0 }]]));
    ref.buyAmmo(3, { amount: 20 });
    ref.buyAmmo(103, { amount: 20 });
    const center = { x: 50, y: 50 };
    for (let i = 0; i < 10; i++) {
      expect(ref.requestArmorArea('red', 1, center)).toBe(false);
      expect(ref.tryFire(3, 24).allowed).toBe(true);
      expect(ref.tryFire(103, 24).allowed).toBe(true);
      ref.applyOutpostDamage('red', 20, 103, '17mm', i + 30, i + 30);
      ref.applyOutpostDamage('blue', 20, 3, '17mm', i + 30, i + 30);
      ref.advance(1);
    }
    expect(ref.requestArmorArea('red', 1, center)).toBe(true);
    expect(ref.requestArmorArea('red', 1, center)).toBe(false);
    const other = migrate(ref, method);
    expect(other.requestArmorArea('red', 2)).toBe(false);
    expect(other.applyOutpostDamage('red', 20, 103, '17mm', 50, 50)).toBe(10);
    expect(other.applyOutpostDamage('red', 20, 103, '17mm', 0, 0)).toBe(30);
  });
});
