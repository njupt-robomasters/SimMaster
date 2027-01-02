import { describe, expect, it } from 'vitest';
import { buildMatchTickFromSnapshot } from '@/net/MultiplayerSessionBridge';
import { decodeEnvelope, encodeEnvelope } from '@/net/ProtoCodec';
import { MATCH_STAGE, RefereeBuffKind, RefereeBuffSource, RefereeEngine2027 } from '../referee';
import { SEVEN_TUNNEL_GATES } from '../referee/RuleSet2027';

function start(arena: 'rmuc2027_7v7' | 'rmul2027_3v3' = 'rmuc2027_7v7') {
  const referee = new RefereeEngine2027(arena);
  referee.skipToStage(MATCH_STAGE.InProgress);
  return referee;
}

function read(ref: RefereeEngine2027, x: number, y: number, id = 3, z = 0.2) {
  ref.updateField(new Map([[id, { x, y, z }]]));
}

function effect(ref: RefereeEngine2027, source: string) {
  return ref.getRobotInternal(3)!.buffs.find(b => b.source === source);
}

describe.each(['Ch1', 'Ch3'] as const)('%s terrain handover', path => {
  function transfer(host: RefereeEngine2027, deputy = new RefereeEngine2027(host.arenaId)) {
    const tick = buildMatchTickFromSnapshot(host.getSnapshot(), 45, 12345, { referee: host });
    deputy.hydrateFromMatchTick(path === 'Ch1' ? decodeEnvelope(encodeEnvelope({ matchTick: tick })).matchTick! :
      JSON.parse(JSON.stringify(tick)) as typeof tick);
    return deputy;
  }

  it.each([3, 103])('grants sniper XP once per round for robot %i', id => {
    const host = start();
    const side = id === 3 ? 1 : -1;
    const visit = (ref: RefereeEngine2027) => {
      read(ref, 14 - side * 12.55, 7.5 + side * 4.62, id);
      const robot = ref.getRobotInternal(id)!;
      expect(robot.experience).toBe(300);
      expect(robot.buffs.map(b => b.source)).toEqual(['terrain.SniperPoint']);
    };
    visit(host);
    const deputy = transfer(host);
    visit(deputy);
    visit(transfer(deputy, host));
    host.resetMatch();
    host.skipToStage(MATCH_STAGE.InProgress);
    visit(transfer(host, deputy));
  });

  it.each([0, 0.0001])('preserves the road window across pause at 3s + %fs', extra => {
    const host = start();
    read(host, 8.22, 2.46);
    host.advance(0.7);
    host.pause();
    const deputy = transfer(host);
    deputy.advance(9);
    deputy.resume();
    read(deputy, 8.22, 2.46); // Still on the first card, without restarting its timer.
    deputy.advance(2.3 + extra);
    read(deputy, 8.22, 1.6);
    expect(deputy.getRobotInternal(3)!.experience).toBe(extra ? 0 : 300);
    expect(effect(deputy, 'terrain.RoadCrossing')?.remainingSeconds).toBe(extra ? undefined : 5);
  });

  it('rebases road cooldown without re-awarding first-crossing XP', () => {
    const cross = (ref: RefereeEngine2027) => {
      read(ref, 8.22, 2.46);
      read(ref, 8.22, 1.6);
    };
    const host = start();
    cross(host);
    host.advance(6);
    const deputy = start();
    deputy.advance(25);
    transfer(host, deputy);
    deputy.advance(8.99);
    cross(deputy);
    expect(effect(deputy, 'terrain.RoadCrossing')).toBeUndefined();
    deputy.advance(0.01);
    cross(deputy);
    expect(effect(deputy, 'terrain.RoadCrossing')?.value).toBe(0.25);
    expect(deputy.getRobotInternal(3)!.experience).toBe(300);
  });

  it('preserves independent grace deadlines and local purchase rights across a paused handover', () => {
    const host = start();
    read(host, 2, 1.5);
    read(host, 4.8, 7.5);
    host.advance(0.85);
    read(host, 14, 7.5);
    host.advance(0.34);
    host.pause();
    const deputy = transfer(host);
    deputy.advance(7);
    const r = deputy.getRobotInternal(3)!;
    expect(r.rfidMask).toBe(0n);
    expect(r.activeZoneMask).toBe(5);
    expect(r.atSupply).toBe(true);
    deputy.resume();
    deputy.advance(0.81);
    expect(r.atSupply).toBe(false);
    expect(r.activeZoneMask).toBe(4);
    expect(r.canBuyHere).toBe(true);
    transfer(deputy, host);
    expect(host.getRobotInternal(3)!.canBuyHere).toBe(true);
    host.advance(0.85);
    expect(host.getRobotInternal(3)!.canBuyHere).toBe(false);
    expect(host.getRobotInternal(3)!.activeZoneMask).toBe(0);
  });

  it('keeps the defender queue in arrival order and transfers the unspent team reserve once', () => {
    const host = start();
    const fort = { x: 6.55, y: 7.5, z: 0.16 };
    const positions = new Map([[103, { x: 10.9, y: 3.64, z: 0.35 }], [4, fort]]);
    host.updateField(positions);
    positions.set(7, fort);
    host.updateField(positions);
    positions.set(3, fort);
    host.updateField(positions);
    host.advance(5);
    expect(host.isFortressActive(4)).toBe(true);
    expect(host.tryFire(4, 20).allowed).toBe(true);
    expect(host.getSnapshot().redFortressAmmo).toBe(99);
    positions.delete(4);
    host.updateField(positions);
    host.advance(0.42);
    const deputy = transfer(host);
    deputy.advance(1.57);
    expect(deputy.getRobotSnapshot(4)!.ammoReserve).toBe(99);
    expect(deputy.getRobotSnapshot(7)!.ammoReserve).toBe(0);
    deputy.advance(0.01);
    expect(deputy.getRobotSnapshot(4)!.ammoReserve).toBe(0);
    expect(deputy.getRobotSnapshot(7)!.ammoReserve).toBe(99);
    expect(deputy.getRobotSnapshot(3)!.ammoReserve).toBe(0);
    deputy.setRobotOnline(7, false);
    expect(deputy.getRobotSnapshot(3)!.ammoReserve).toBe(99);
    expect(deputy.getSnapshot().redFortressAmmo).toBe(99);
  });

  it('separates enemy fortress activation grace from the suspended capture timer', () => {
    const host = start();
    host.advance(180);
    host.updateField(new Map([
      [3, { x: 21.45, y: 7.5, z: 0.16 }],
      [4, { x: 17.1, y: 11.36, z: 0.35 }],
    ]));
    host.advance(7);
    host.updateField(new Map());
    host.advance(1.6);
    const deputy = transfer(host);
    deputy.advance(0.4);
    expect(deputy.getRobotSnapshot(3)!.captureSeconds).toBeCloseTo(4, 6);
    expect(deputy.getRobotSnapshot(3)!.captureHoldSeconds).toBe(3);
    deputy.advance(2.99);
    transfer(deputy, host);
    expect(host.getRobotSnapshot(3)!.captureSeconds).toBeCloseTo(4, 6);
    host.advance(0.01);
    expect(host.getRobotSnapshot(3)!.captureSeconds).toBe(0);
    expect(host.openBaseBitmask).toBe(0);
  });

  it('counts a neutral 3v3 zone to the grace deadline, then keeps its partial progress', () => {
    const host = start('rmul2027_3v3');
    read(host, 6, 4);
    host.advance(0.73);
    read(host, 6, 1);
    host.advance(0.46);
    const deputy = transfer(host);
    deputy.advance(4.28);
    const zone = deputy.getSnapshot().controlZones!.find(z => z.id === 2)!;
    expect(zone.redActive).toBe(false);
    expect(zone.redCaptureProgressSeconds).toBeCloseTo(2.73, 6);
    expect(zone.owner).toBe('none');
  });

  it.each(['road', 'tunnel'])('ignores the 120s cooling duration with %s first', first => {
    const road = (ref: RefereeEngine2027) => {
      read(ref, 8.22, 2.46);
      read(ref, 8.22, 1.6);
    };
    const tunnel = (ref: RefereeEngine2027) => {
      const gate = SEVEN_TUNNEL_GATES[0];
      for (const index of [-1, 0, 1]) read(ref, gate.centerX, gate.centerY + 0.59 * index, 3, 0);
    };
    const host = start();
    (first === 'road' ? road : tunnel)(host);
    host.advance(4);
    const deputy = transfer(host);
    (first === 'road' ? tunnel : road)(deputy);
    expect(effect(deputy, 'terrain.DoubleCrossing')).toMatchObject({ value: 0.5, remainingSeconds: 5 });
  });

  it('uses the original 30s highland reward even when only 1s remains', () => {
    const host = start();
    read(host, 8.77, 7.5);
    read(host, 10.8, 7.5);
    host.advance(29);
    const deputy = transfer(host);
    read(deputy, 8.22, 2.46);
    read(deputy, 8.22, 1.6);
    expect(effect(deputy, 'terrain.DoubleCrossing')).toMatchObject({ value: 0.5, remainingSeconds: 30 });
  });

  it.each([0, 0.0001])('keeps the separate 5s high-ground window + %fs', extra => {
    const host = start();
    read(host, 8.77, 7.5);
    host.advance(4.5);
    const deputy = transfer(host);
    deputy.advance(0.5 + extra);
    read(deputy, 10.8, 7.5);
    expect(Boolean(effect(deputy, 'terrain.HighGroundCrossing'))).toBe(!extra);
    expect(deputy.getRobotInternal(3)!.experience).toBe(extra ? 0 : 300);
  });

  const tunnels = SEVEN_TUNNEL_GATES.flatMap(gate => [1, -1].map(side => ({ gate, side })));
  it.each(tunnels)('shares XP both ways on tunnel $gate.route, half $side', ({ gate, side }) => {
    const card = (ref: RefereeEngine2027, index: number) => {
      const rx = gate.centerX + index * 0.59 * gate.axisX;
      const ry = gate.centerY + index * 0.59 * gate.axisY;
      read(ref, side === 1 ? rx : 28 - rx, side === 1 ? ry : 15 - ry, 3, 0);
    };
    const host = start();
    card(host, -1);
    card(host, 0);
    const deputy = transfer(host);
    card(deputy, 1);
    expect(effect(deputy, 'terrain.TunnelPassage')).toMatchObject({ value: 1.5, remainingSeconds: 120 });
    expect(deputy.getRobotInternal(3)!.experience).toBe(300);
    transfer(deputy, host);
    card(host, -1);
    expect(effect(host, 'terrain.TunnelCrossing')?.value).toBe(0.25);
    expect(effect(host, 'terrain.DoubleCrossing')?.value).toBe(0.5);
    expect(effect(host, 'terrain.DoubleCrossing')?.remainingSeconds).toBe(30);
    expect(host.getRobotInternal(3)!.experience).toBe(300);
  });

  it('restores 3v3 two-card passage and expires its cooling multiplier once', () => {
    const host = start('rmul2027_3v3');
    const initial = host.getRobotSnapshot(3)!.coolingRate;
    read(host, 1.25, 7);
    const deputy = transfer(host);
    read(deputy, 4.09, 7.48);
    expect(effect(deputy, 'terrain.TunnelPassage')).toMatchObject({ value: 1.5, remainingSeconds: 60 });
    transfer(deputy, host);
    expect(host.getRobotInternal(3)!.experience).toBe(0);
    expect(host.getRobotSnapshot(3)!.coolingRate).toBe(initial * 1.5);
    host.advance(61);
    expect(host.getRobotSnapshot(3)!.coolingRate).toBe(initial);
  });

  it('refreshes a named custom source in place after handover', () => {
    const host = start();
    const buff = { source: '自定义增益', sourceCode: RefereeBuffSource.Custom, kind: RefereeBuffKind.Defense,
      value: 0.25, remainingSeconds: 3, isSustainedActive: false };
    host.addBuff(3, buff);
    const deputy = transfer(host);
    deputy.addBuff(3, { ...buff, remainingSeconds: 5 });
    expect(deputy.getRobotInternal(3)!.buffs).toEqual([{ ...buff, remainingSeconds: 5, totalSeconds: 5 }]);
  });
});
