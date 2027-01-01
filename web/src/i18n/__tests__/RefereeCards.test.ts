import { describe, expect, it } from 'vitest';
import { RefereeEngine2027 } from '@/sim/referee/RefereeEngine2027';
import { formatRefereeNotice } from '../formatRefereeNotice';

describe('deferred red card notices', () => {
  it.each(['red-card', 'eject-all'])('reports %s during self-check and paused self-check', (action) => {
    const engine = new RefereeEngine2027('rmuc2027_7v7');
    engine.applyCommand('self-check');
    const preSnapshot = engine.getSnapshot();
    expect(formatRefereeNotice(action, 3, undefined, { preSnapshot })?.message).toContain('开赛时');

    engine.applyCommand('pause');
    engine.applyCommand(action, 3);
    const snapshot = engine.getSnapshot();
    expect(snapshot.robots.find((r) => r.robotId === 3)).toMatchObject({
      pendingRedCard: true, isRedCardEjected: false,
    });
    expect(formatRefereeNotice(action, 3, undefined, { snapshot, language: 'en-US' })?.message)
      .toContain('will be ejected at match start');
  });

  it('distinguishes a third yellow during self-check from an immediate ejection in play', () => {
    const engine = new RefereeEngine2027('rmuc2027_7v7');
    engine.applyCommand('self-check');
    engine.applyCommand('yellow-card', 3);
    engine.applyCommand('yellow-card', 3);
    const preSnapshot = engine.getSnapshot();
    engine.applyCommand('yellow-card', 3);
    const snapshot = engine.getSnapshot();
    expect(snapshot.robots.find((r) => r.robotId === 3)).toMatchObject({
      yellowCards: 3, pendingRedCard: true, isRedCardEjected: false,
    });
    for (const context of [{ preSnapshot }, { snapshot }]) {
      expect(formatRefereeNotice('yellow-card', 3, undefined, context)?.message)
        .toContain('累计 3 次黄牌，开赛时罚下');
    }
    engine.applyCommand('countdown-5s');
    expect(formatRefereeNotice('yellow-card', 3, undefined, { snapshot: engine.getSnapshot() })?.message)
      .toContain('开赛时罚下');
    engine.applyCommand('start-running');
    const started = engine.getSnapshot();
    expect(started.robots.find((r) => r.robotId === 3)?.isRedCardEjected).toBe(true);
    expect(formatRefereeNotice('yellow-card', 3, undefined, { snapshot: started })?.message)
      .toContain('累计 3 次黄牌，已红牌罚下');
  });
});
