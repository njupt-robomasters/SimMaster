import { describe, expect, it } from 'vitest';
import { MatchStage } from '@/contracts';
import { PenaltyScreen } from '@/ui/hud/PenaltyScreen';
import { SettlementOverlay } from '@/ui/hud/SettlementOverlay';
import { makeRobot, makeSnapshot, renderWithI18n } from '@/test';

describe('Penalty screen masks and 1V1 settlement shot totals', () => {
  it('renders team-colored yellow-card vision masks for blue and red offenders and grayscale red-card mask', () => {
    const bluePenaltyHtml = renderWithI18n(
      <PenaltyScreen
        penalty={{
          kind: 'yellow',
          offenderLabel: 'B3',
          robotName: '蓝 3 步兵',
          penaltyPercent: 15,
          remainingSeconds: 4.2,
        }}
      />,
    );
    expect(bluePenaltyHtml).toContain('#38B6FF');
    expect(bluePenaltyHtml).toContain('data-offender-team="blue"');
    expect(bluePenaltyHtml).toContain('>B3违规<');
    expect(bluePenaltyHtml).toContain('蓝方3号机器人违规，扣血15%，');
    expect(bluePenaltyHtml).toContain('>5s<');
    expect(bluePenaltyHtml).toContain('后解除界面遮挡');
    expect(bluePenaltyHtml).not.toContain('<svg');

    const redYellowHtml = renderWithI18n(
      <PenaltyScreen
        penalty={{
          kind: 'yellow',
          offenderLabel: 'R3',
          robotName: '红 3 步兵',
          penaltyPercent: 15,
          remainingSeconds: 3.1,
        }}
      />,
    );
    expect(redYellowHtml).toContain('#F03A30');
    expect(redYellowHtml).toContain('data-offender-team="red"');
    expect(redYellowHtml).toContain('>R3违规<');
    expect(redYellowHtml).toContain('红方3号机器人违规，扣血15%，');
    expect(redYellowHtml).toContain('>4s<');

    const redCardHtml = renderWithI18n(
      <PenaltyScreen
        penalty={{
          kind: 'red',
          offenderLabel: 'R3',
          robotName: '红 3 步兵',
          penaltyPercent: 100,
          remainingSeconds: 0,
        }}
      />,
    );
    expect(redCardHtml).toContain('grayscale(1)');
    expect(redCardHtml).toContain('background:transparent');
    expect(redCardHtml).toContain('pointer-events-none');
    expect(redCardHtml).toContain('>罚下<');
    expect(redCardHtml).toContain('严重违反规则规定；被处以红牌警告，不可复活');
    expect(redCardHtml).not.toContain('data-penalty-headline');
  });

  it('displays authoritative team fired counts in 1V1 SettlementOverlay independent of magazine reserves', () => {
    const red1v1 = makeRobot({ robotId: 3, team: 'red', ammoReserve: 999, ammoRemaining: 0 });
    const blue1v1 = makeRobot({ robotId: 103, team: 'blue', ammoReserve: 888, ammoRemaining: 0 });
    const settle1v1Html = renderWithI18n(
      <SettlementOverlay
        snapshot={makeSnapshot({
          arenaId: 'rmul2027_1v1',
          stage: MatchStage.Settlement,
          winnerTeam: 1,
          winReasonCode: 10,
          robots: [red1v1, blue1v1],
          redAmmoFired: 47,
          blueAmmoFired: 29,
        })}
        viewerTeam="red"
        stageOverride={2}
      />,
    );
    expect(settle1v1Html).toContain('发弹量');
    expect(settle1v1Html).toContain('>47<');
    expect(settle1v1Html).toContain('>29<');
    expect(settle1v1Html).not.toContain('>999<');
    expect(settle1v1Html).not.toContain('>888<');
  });
});
