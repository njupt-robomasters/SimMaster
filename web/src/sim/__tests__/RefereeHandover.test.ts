import { describe, expect, it } from 'vitest';
import { buildMatchTickFromSnapshot } from '@/net/MultiplayerSessionBridge';
import { decodeEnvelope, encodeEnvelope } from '@/net/ProtoCodec';
import { createIdleAutoAimTelemetry } from '../autoaim/WebSimpleAutoAim';
import { projectMatchTick } from '../session/matchProjection';
import { assembleWebMatchSnapshot } from '../sessionFrameAssembler';
import {
  MATCH_STAGE, RefereeBuffKind, RefereeBuffSource, RefereeEngine2027,
} from '../referee';

function project(referee: RefereeEngine2027, path: 'Ch1' | 'Ch3') {
  const tick = buildMatchTickFromSnapshot(referee.getSnapshot(), 45, 12345, { referee });
  return path === 'Ch1' ? decodeEnvelope(encodeEnvelope({ matchTick: tick })).matchTick! :
    JSON.parse(JSON.stringify(tick)) as typeof tick;
}

const supply = new Map([[7, { x: 2, y: 2.0, z: 0 }]]);

describe.each(['Ch1', 'Ch3'] as const)('%s referee handover', (path) => {
  it('keeps physical departure, active grace and the visible countdown distinct across handover', () => {
    const host = new RefereeEngine2027('rmuc2027_7v7');
    host.skipToStage(MATCH_STAGE.InProgress);
    host.updateField(new Map([[3, { x: 3, y: 7.5, z: 0.24 }]]));
    host.updateField(new Map([[3, { x: 8.77, y: 7.5, z: 0.24 }]]));
    host.advance(0.05);
    const wire = project(host, path);
    expect(wire.robotBuffs?.find(b => b.robotId === 3 &&
      b.sourceCode === RefereeBuffSource.BaseTerritory)?.sustainedActive).toBe(true);
    const deputy = new RefereeEngine2027(host.arenaId);
    deputy.hydrateFromMatchTick(wire);
    const base = assembleWebMatchSnapshot(deputy.getSnapshot(), createIdleAutoAimTelemetry(), 3, null);
    const hud = projectMatchTick(base, wire, 3).robots.find(r => r.robotId === 3)!;
    expect(hud.rfidMask1 & (1 << 2)).toBe(0);
    expect((hud.activeZoneMask ?? 0) & (1 << 2)).toBe(1 << 2);
    const defense = hud.buffs.find(b => b.sourceCode === RefereeBuffSource.BaseTerritory);
    expect(defense?.isSustainedActive).toBe(false);
    expect(defense?.remainingSeconds).toBeCloseTo(1.95, 8);
    for (const ref of [host, deputy]) {
      ref.advance(1.94);
      expect(ref.applyRobotDamage(103, 3, 20)).toBe(10);
      ref.advance(0.01);
      expect(ref.applyRobotDamage(103, 3, 20)).toBe(20);
    }
  });

  it('credits only unclaimed supply minutes to a returning sentry', () => {
    const host = new RefereeEngine2027('rmuc2027_7v7');
    host.skipToStage(MATCH_STAGE.InProgress);
    host.applyCommand('set-match-time', undefined, 295);
    host.updateField(supply);
    const ammo = host.getRobotInternal(7)!.ammoRemaining;
    expect(host.getRobotInternal(7)!.sentryMinutesCollected).toBe(2);

    const deputy = new RefereeEngine2027(host.arenaId);
    deputy.hydrateFromMatchTick(project(host, path));
    deputy.updateField(supply);
    expect(deputy.getRobotInternal(7)!.ammoRemaining).toBe(ammo);
    deputy.applyCommand('set-match-time', undefined, 235);
    deputy.advance(0.1);
    expect(deputy.getRobotInternal(7)!.ammoRemaining).toBe(ammo + 100);
    host.hydrateFromMatchTick(project(deputy, path));
    host.updateField(supply);
    expect(host.getRobotInternal(7)!.ammoRemaining).toBe(ammo + 100);
  });

  it('keeps both teams’ claimed comeback tiers through a tied score and a second handover', () => {
    const host = new RefereeEngine2027('rmul2027_3v3');
    host.skipToStage(MATCH_STAGE.InProgress);
    const initial = host.getSnapshot().redGold;
    const score = (ref: RefereeEngine2027, red: number, blue: number) => {
      ref.applyCommand('set-red-control', undefined, red);
      ref.applyCommand('set-blue-control', undefined, blue);
      ref.advance(0.02);
    };
    score(host, 200, 600);
    score(host, 600, 400);
    score(host, 500, 500);
    expect(host.getSnapshot()).toMatchObject({ redGold: initial + 400, blueGold: initial + 200 });

    const deputy = new RefereeEngine2027(host.arenaId);
    deputy.hydrateFromMatchTick(project(host, path));
    score(deputy, 200, 600);
    expect(deputy.getSnapshot().redGold).toBe(initial + 400);
    score(deputy, 600, 200);
    expect(deputy.getSnapshot().blueGold).toBe(initial + 400);
    host.hydrateFromMatchTick(project(deputy, path));
    host.advance(0.02);
    expect(host.getSnapshot().blueGold).toBe(initial + 400);
  });

  it('retains fractional XP and applies a cooling multiplier once, including the next 10 Hz tick', () => {
    const host = new RefereeEngine2027('rmuc2027_7v7');
    host.skipToStage(MATCH_STAGE.InProgress);
    host.hydrateFromMatchTick({ robots: [{ robotId: 3, experience: 11, experienceTenths: 7 }] });
    host.addBuff(3, { kind: RefereeBuffKind.CoolingMultiplier, value: 1.5, remainingSeconds: 60,
      sourceCode: RefereeBuffSource.TerrainLeap, source: 'terrain.TunnelPassage', isSustainedActive: false });
    expect(host.tryFire(3, 15, { measuredDischarge: true }).allowed).toBe(true);
    host.advance(0.06);
    const deputy = new RefereeEngine2027(host.arenaId);
    deputy.hydrateFromMatchTick(project(host, path));
    const robot = (ref: RefereeEngine2027) => ref.getSnapshot().robots.find(r => r.robotId === 3)!;
    expect(robot(host).currentHeat).toBeGreaterThan(0);
    expect.soft(robot(deputy).experience).toBe(robot(host).experience);
    expect.soft(robot(deputy).coolingRate).toBe(robot(host).coolingRate);
    host.advance(0.05);
    deputy.advance(0.05);
    expect(robot(deputy).currentHeat).toBeCloseTo(robot(host).currentHeat, 8);
  });

  it('retains the tower that granted healing, rune step timers and the event counter', () => {
    const host = new RefereeEngine2027('rmuc2027_7v7');
    host.skipToStage(MATCH_STAGE.InProgress);
    host.addBuff(3, { kind: RefereeBuffKind.Healing, value: 5, remainingSeconds: 3,
      sourceCode: RefereeBuffSource.OutpostTerritory, source: 'terrain.OutpostPoint',
      outpostSide: 'red', isSustainedActive: false });
    host.hydrateFromMatchTick({ rune: {
      red: { inStepMode: true, autoStepRemaining: 1.5 },
      blue: { inStepMode: true, autoStepRemaining: 2.5 },
    } });
    const deputy = new RefereeEngine2027(host.arenaId);
    deputy.hydrateFromMatchTick(project(host, path));
    expect.soft(deputy.getRobotInternal(3)!.buffs[0].outpostSide).toBe('red');
    expect.soft(deputy.getRuneSides()).toEqual(host.getRuneSides());
    for (const ref of [host, deputy]) {
      ref.drainEvents();
      ref.issueYellowCard(3);
    }
    const events = host.drainEvents();
    expect(events.length).toBeGreaterThan(0);
    expect(deputy.drainEvents()[0].seq).toBe(events[0].seq);
  });

  it('rearms round announcements and clears an expired buyback across consecutive rounds', () => {
    const host = new RefereeEngine2027('rmuc2027_7v7');
    const deputy = new RefereeEngine2027(host.arenaId);
    host.skipToStage(MATCH_STAGE.InProgress);
    host.applyCommand('set-match-time', undefined, 120);
    host.applyRobotDamage(3, 103, 2000);
    deputy.hydrateFromMatchTick(project(host, path));
    deputy.hydrateFromMatchTick({ robots: [{ robotId: 3, respawnCount: 2, respawnPowerBoost: 2 }] });

    host.resetMatch();
    host.skipToStage(MATCH_STAGE.InProgress);
    host.applyCommand('set-match-time', undefined, 241);
    deputy.hydrateFromMatchTick(project(host, path));
    expect.soft(deputy.getRobotInternal(3)!.respawnCount).toBe(0);
    expect.soft(deputy.getRobotInternal(3)!.respawnPowerBoostRemaining).toBe(0);
    for (const referee of [host, deputy]) {
      referee.drainEvents();
      referee.advance(1.1);
      referee.applyRobotDamage(3, 103, 2000);
    }
    const expected = host.drainEvents().map(e => e.message);
    expect(expected.some(message => message.includes('第一滴血'))).toBe(true);
    expect(deputy.drainEvents().map(e => e.message)).toEqual(expected);
  });

  it('rearms the four-minute and low-base warnings after a new round is handed over', () => {
    const host = new RefereeEngine2027('rmuc2027_7v7');
    const deputy = new RefereeEngine2027(host.arenaId);
    const exposeBase = () => {
      host.skipToStage(MATCH_STAGE.InProgress);
      host.applyOutpostDamage('red', 1000, 103);
      host.advance(5.1);
    };
    exposeBase();
    host.applyCommand('set-match-time', undefined, 120);
    host.applyBaseDamage('red', 6100, 103);
    expect(host.getSnapshot().redBaseHp).toBeLessThan(4000);
    deputy.hydrateFromMatchTick(project(host, path));

    host.resetMatch();
    exposeBase();
    host.applyCommand('set-match-time', undefined, 181);
    deputy.hydrateFromMatchTick(project(host, path));
    for (const referee of [host, deputy]) {
      referee.drainEvents();
      referee.advance(1.1);
      referee.applyBaseDamage('red', 6000, 103);
      expect(referee.getSnapshot().redBaseHp).toBe(4000);
      const codes = () => referee.drainEvents().map(event => event.code);
      const before = codes();
      expect(before.filter(code => code === 'match_milestone_4min')).toHaveLength(1);
      expect(before).not.toContain('base_low_hp_accel');
      referee.applyBaseDamage('red', 1, 103);
      referee.applyBaseDamage('red', 1, 103);
      expect(codes().filter(code => code === 'base_low_hp_accel')).toHaveLength(1);
    }
  });

  it('preserves damage, ammunition and penalties, and clears stale first shot, first damage and dart window', () => {
    const host = new RefereeEngine2027('rmuc2027_7v7');
    host.skipToStage(MATCH_STAGE.InProgress);
    expect(host.tryFire(3, 15, { measuredDischarge: true }).allowed).toBe(true);
    host.applyRobotDamage(3, 103, 40);
    host.issueYellowCard(4);
    host.issueRedCard(104);
    const deputy = new RefereeEngine2027(host.arenaId);
    deputy.hydrateFromMatchTick({ blue: { firstShot: 7, firstDamage: 8, dartWindowSeconds: 12 } });
    deputy.hydrateFromMatchTick(project(host, path));
    for (const id of [3, 4, 103, 104]) {
      const source = host.getRobotInternal(id)!;
      const actual = deputy.getRobotInternal(id)!;
      for (const key of ['hp', 'heat', 'ammoRemaining', 'damageDealt', 'kills', 'ejected', 'yellowCards',
        'yellowWindowSeconds', 'screenBlockSeconds', 'penaltyPercent', 'penaltyOffenderId', 'chassisCutSeconds'] as const) {
        expect(actual[key], id + ' ' + key).toBe(source[key]);
      }
    }
    expect(deputy.getTeamInternalStats('red')).toEqual(host.getTeamInternalStats('red'));
    expect(deputy.getTeamInternalStats('blue')).toEqual(host.getTeamInternalStats('blue'));
  });
});
