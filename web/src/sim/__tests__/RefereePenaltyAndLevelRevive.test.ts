import { describe, expect, it } from 'vitest';
import { derivePenaltyScreenState } from '@/app/ArenaViewportController';
import { formatRefereeNotice } from '@/i18n/formatRefereeNotice';
import { MATCH_STAGE, RefereeEngine2027 } from '@/sim';

describe('Referee penalty escalation and level-command revival', () => {
  it('escalates the 3rd yellow card immediately to red-card ejection and clears the yellow screen block', () => {
    const ref = new RefereeEngine2027('rmuc2027_7v7');
    ref.skipToStage(MATCH_STAGE.InProgress);
    ref.drainEvents();

    expect(ref.issueYellowCard(3)).toBe(true);
    let r3 = ref.getSnapshot().robots.find((r) => r.robotId === 3)!;
    expect(r3.yellowCards).toBe(1);
    expect(r3.isRedCardEjected).toBe(false);
    expect(r3.isAlive).toBe(true);
    expect(r3.screenBlockSeconds).toBeCloseTo(5.0, 5);
    expect(derivePenaltyScreenState(r3)).toMatchObject({ kind: 'yellow', yellowCards: 1 });

    expect(ref.issueYellowCard(3)).toBe(true);
    r3 = ref.getSnapshot().robots.find((r) => r.robotId === 3)!;
    expect(r3.yellowCards).toBe(2);
    expect(r3.isRedCardEjected).toBe(false);
    expect(r3.isAlive).toBe(true);
    expect(r3.screenBlockSeconds).toBeGreaterThan(5.0);
    expect(derivePenaltyScreenState(r3)).toMatchObject({ kind: 'yellow', yellowCards: 2 });

    ref.drainEvents();
    const preSnap = ref.getSnapshot();
    expect(ref.issueYellowCard(3)).toBe(true);
    const postSnap = ref.getSnapshot();
    r3 = postSnap.robots.find((r) => r.robotId === 3)!;
    expect(r3.yellowCards).toBe(3);
    expect(r3.isRedCardEjected).toBe(true);
    expect(r3.isAlive).toBe(false);
    expect(r3.hp).toBe(0);
    expect(r3.screenBlockSeconds).toBe(0);

    const events = ref.drainEvents();
    expect(events.some((e) => e.code === 'red_card')).toBe(true);
    expect(events.some((e) => e.code === 'yellow_card')).toBe(false);

    expect(derivePenaltyScreenState(r3)).toMatchObject({
      kind: 'red',
      offenderLabel: 'R3',
      remainingSeconds: 0,
      yellowCards: 3,
    });
    expect(derivePenaltyScreenState({ ...r3, screenBlockSeconds: 5.0 })).toMatchObject({
      kind: 'red',
      remainingSeconds: 0,
    });

    const noticeZh = formatRefereeNotice('yellow-card', 3, undefined, {
      snapshot: postSnap,
      preSnapshot: preSnap,
      language: 'zh-CN',
    });
    expect(noticeZh?.kind).toBe('warning');
    expect(noticeZh?.message).toBe('裁判指令：红 3 步兵 累计 3 次黄牌，已红牌罚下');

    const noticeEn = formatRefereeNotice('yellow-card', 3, undefined, {
      snapshot: postSnap,
      preSnapshot: preSnap,
      language: 'en-US',
    });
    expect(noticeEn?.message).toBe(
      'Referee: Red 3 Infantry reached 3 yellow cards and was ejected by red card',
    );
  });

  it('revives dead or red-carded robots and refills HP to 100% of new maxHp on set-level', () => {
    const ref = new RefereeEngine2027('rmuc2027_7v7');
    ref.skipToStage(MATCH_STAGE.InProgress);

    ref.applyCommand('set_hp', 3, 75);
    expect(ref.getSnapshot().robots.find((r) => r.robotId === 3)?.hp).toBe(75);
    ref.applyCommand('set-level', 3, 5);
    let r3 = ref.getSnapshot().robots.find((r) => r.robotId === 3)!;
    expect(r3.level).toBe(5);
    expect(r3.maxHp).toBe(300);
    expect(r3.hp).toBe(300);
    expect(r3.isAlive).toBe(true);

    ref.applyCommand('set_hp', 3, 0);
    const deadPreSnap = ref.getSnapshot();
    expect(deadPreSnap.robots.find((r) => r.robotId === 3)?.isAlive).toBe(false);
    expect(deadPreSnap.robots.find((r) => r.robotId === 3)?.respawnRemainingSeconds).toBeGreaterThan(0);

    ref.applyCommand('set-level', 3, 4);
    const revivedPostSnap = ref.getSnapshot();
    r3 = revivedPostSnap.robots.find((r) => r.robotId === 3)!;
    expect(r3.level).toBe(4);
    expect(r3.isAlive).toBe(true);
    expect(r3.hp).toBe(r3.maxHp);
    expect(r3.respawnRemainingSeconds).toBe(0);
    expect(r3.weaknessRemainingSeconds).toBe(0);

    const revivedNotice = formatRefereeNotice('set-level', 3, 4, {
      snapshot: revivedPostSnap,
      preSnapshot: deadPreSnap,
      language: 'zh-CN',
    });
    expect(revivedNotice?.message).toBe(
      `裁判指令：红 3 步兵 等级已调至 Lv.4（已复活并回满血量至 ${r3.maxHp}）`,
    );

    ref.issueRedCard(3);
    expect(ref.getSnapshot().robots.find((r) => r.robotId === 3)?.isRedCardEjected).toBe(true);
    ref.applyCommand('set-level', 3, 3);
    r3 = ref.getSnapshot().robots.find((r) => r.robotId === 3)!;
    expect(r3.level).toBe(3);
    expect(r3.isRedCardEjected).toBe(false);
    expect(r3.isAlive).toBe(true);
    expect(r3.yellowCards).toBe(0);
    expect(r3.hp).toBe(r3.maxHp);
  });
});
