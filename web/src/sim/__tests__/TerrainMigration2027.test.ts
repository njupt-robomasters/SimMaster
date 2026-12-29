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
      read(ref, side * 12.55, side * -4.62, id);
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
    read(host, 5.78, 5.04);
    host.advance(0.7);
    host.pause();
    const deputy = transfer(host);
    deputy.advance(9);
    deputy.resume();
    read(deputy, 5.78, 5.04); // Still on the first card, without restarting its timer.
    deputy.advance(2.3 + extra);
    read(deputy, 5.78, 5.9);
    expect(deputy.getRobotInternal(3)!.experience).toBe(extra ? 0 : 300);
    expect(effect(deputy, 'terrain.RoadCrossing')?.remainingSeconds).toBe(extra ? undefined : 5);
  });

  it('rebases road cooldown without re-awarding first-crossing XP', () => {
    const cross = (ref: RefereeEngine2027) => {
      read(ref, 5.78, 5.04);
      read(ref, 5.78, 5.9);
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

  it.each([0, 0.0001])('keeps the separate 5s high-ground window + %fs', extra => {
    const host = start();
    read(host, 5.23, 0);
    host.advance(4.5);
    const deputy = transfer(host);
    deputy.advance(0.5 + extra);
    read(deputy, 3.2, 0);
    expect(Boolean(effect(deputy, 'terrain.HighGroundCrossing'))).toBe(!extra);
    expect(deputy.getRobotInternal(3)!.experience).toBe(extra ? 0 : 300);
  });

  const tunnels = SEVEN_TUNNEL_GATES.flatMap(gate => [1, -1].map(side => ({ gate, side })));
  it.each(tunnels)('shares XP both ways on tunnel $gate.route, half $side', ({ gate, side }) => {
    const card = (ref: RefereeEngine2027, index: number) => read(ref,
      side * (gate.centerX + index * 0.59 * gate.axisX),
      side * (gate.centerY + index * 0.59 * gate.axisY), 3, 0);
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
    expect(host.getRobotInternal(3)!.experience).toBe(300);
  });

  it('restores 3v3 two-card passage and expires its cooling multiplier once', () => {
    const host = start('rmul2027_3v3');
    const initial = host.getRobotSnapshot(3)!.coolingRate;
    read(host, 4.75, -3);
    const deputy = transfer(host);
    read(deputy, 1.91, -3.48);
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
