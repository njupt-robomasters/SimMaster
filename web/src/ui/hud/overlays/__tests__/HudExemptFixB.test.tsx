import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it } from 'vitest';
import { MatchStage, type MatchRobotSnapshot, type MatchSnapshot } from '@/contracts';
import { I18nProvider } from '@/i18n';
import { useAppStore } from '@/store';
import { PlayerSettingsPanelView } from '@/ui/arena/PlayerSettingsPanelView';
import { BottomLeftStatusPanel } from '../../BottomLeftStatusPanel';
import { PenaltyScreen } from '../../PenaltyScreen';
import { SettlementOverlay } from '../../SettlementOverlay';
import { DeliveryCountdownBanner } from '../DeliveryCountdownBanner';
import { RespawnCardModal } from '../RespawnCardModal';
import { SupplyExchangeModals } from '../SupplyExchangeModals';
import { computeSupplyAmountStepper, deriveSupplyModalsState } from '../supplyModalState';

function makeRobot(overrides: Partial<MatchRobotSnapshot> = {}): MatchRobotSnapshot {
  return {
    robotId: 3,
    team: 'red',
    profileId: 'wheel_leg',
    hp: 200,
    maxHp: 200,
    level: 1,
    experience: 0,
    ammoRemaining: 50,
    ammoReserve: 0,
    currentHeat: 0,
    heatLimit: 100,
    coolingRate: 20,
    chassisPowerWatts: 40,
    chassisPowerLimitWatts: 45,
    superCapEnergyRatio: 1,
    chassisCutSeconds: 0,
    overpowerRemainingSeconds: 0,
    respawnRemainingSeconds: 0,
    respawnTotalSeconds: 15,
    invulnerableSeconds: 0,
    weaknessRemainingSeconds: 0,
    fireLockRemainingSeconds: 0,
    isAlive: true,
    isOnline: true,
    isDisabled: false,
    isHeatLocked: false,
    isRedCardEjected: false,
    yellowCards: 0,
    inSupplyZone: true,
    damageDealt: 0,
    kills: 0,
    rfidMask1: 0,
    rfidMask2: 0,
    buffs: [],
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<MatchSnapshot> = {}): MatchSnapshot {
  return {
    sequence: 1,
    resetSequence: 1,
    arenaId: 'rmuc2027_7v7',
    stage: MatchStage.InProgress,
    phaseRemainingSeconds: 300,
    elapsedSeconds: 120,
    redGold: 800,
    blueGold: 600,
    redBaseHp: 10000,
    blueBaseHp: 10000,
    redOutpostHp: 1000,
    blueOutpostHp: 1000,
    redScore: 0,
    blueScore: 0,
    redControl: 0,
    blueControl: 0,
    winnerTeam: 0,
    winReasonCode: 0,
    currentRound: 1,
    totalRounds: 3,
    robots: [
      makeRobot({ robotId: 1, team: 'red', ammoRemaining: 10 }),
      makeRobot({ robotId: 3, team: 'red', ammoRemaining: 50 }),
      makeRobot({ robotId: 103, team: 'blue', ammoRemaining: 50 }),
    ],
    territories: [],
    rune: {
      angleRad: 0,
      direction: 1,
      redStage: 0,
      blueStage: 0,
      redLitMask: 0,
      blueLitMask: 0,
      redRemainingSec: 0,
      blueRemainingSec: 0,
      isLarge: false,
      isStopped: false,
    },
    customUiGraphics: [],
    muzzleSpeedMps: 24,
    ...overrides,
  };
}

describe('HUD-EXEMPT-FIX-B + D6/D7/D10/D11/D12 Parity Tests', () => {
  beforeEach(() => {
    useAppStore.getState().resetStore();
  });

  it('aligns P-key PlayerSettingsPanelView (D10 1380px 4 sub-cards, D11 重装, P1 #11-#17 copy/tooltips/check icon)', () => {
    const html = renderToStaticMarkup(
      <I18nProvider language="zh-CN"><PlayerSettingsPanelView isOpen onClose={() => {}} /></I18nProvider>,
    );

    // D10: 1380px width & 4 distinct bordered sub-cards in Native dark palette
    expect(html).toContain('w-[1380px]');
    expect(html).toContain('border-[#363D48]');
    expect(html).toContain('bg-[#1D2026]/95');

    // D11: 2027 Heavy 重装 naming (NO 英雄) & perf dropdowns
    expect(html).toContain('R1 - 红 1 重装');
    expect(html).toContain('B1 - 蓝 1 重装');
    expect(html).not.toContain('英雄');
    expect(html).toContain('底盘类型');
    expect(html).toContain('发射机构类型');

    // P1 #11: exact reset warning
    expect(html).toContain('一键重置所有设置项，请谨慎使用');

    // Official read-only decoder and VSync rows belong to the player panel.
    expect(html).toContain('图传方向');
    expect(html).toContain('图传解码方式');
    expect(html).not.toContain('画质预设');
    expect(html).toContain('垂直同步');

    // P1 #13-#16: exact official tooltip strings for wired controls
    expect(html).toContain(
      '每局比赛需设置机器人性能，准备及自检阶段允许修改性能设置，比赛过程中不允许修改已有性能设置；若比赛前未手动选择，比赛开始后底盘和发射机构类型将被系统设置为指定类型',
    );
    expect(html).toContain('自定义客户端和官方客户端同时仅能通过一个来源生成发送给机器人的键鼠指令。');

    // P1 #17: logged-in circular green ✓ check icon (#8AE59D)
    expect(html).toContain('data-login-check-icon');
    expect(html).toContain('#8AE59D');
  });

  it('supports Heavy 42mm I-key stepper (±1/2/5/10, 15 gold/rd) and Infantry 17mm O-key copy', () => {
    const snap = makeSnapshot({ redGold: 800 });
    const heavy = snap.robots[0]; // robotId = 1
    const infantry = snap.robots[1]; // robotId = 3

    // Stepper math for 42mm (step 1)
    expect(computeSupplyAmountStepper(5, 2, 50, 1)).toBe(7);
    expect(computeSupplyAmountStepper(5, -10, 50, 1)).toBe(1);
    expect(computeSupplyAmountStepper(5, 10, 12, 1)).toBe(12);

    const heavyDerived = deriveSupplyModalsState({
      snapshot: snap,
      robot: heavy,
      viewerTeam: 'red',
      activeModal: 'ammo',
      supplyAmount: 5,
      teamAmmoQuotaTotal: 1000,
      outOfCombatSeconds: 0,
    });
    expect(heavyDerived.isHero).toBe(true);
    expect(heavyDerived.supplyStep).toBe(1);
    expect(heavyDerived.unitCost).toBe(15);
    expect(heavyDerived.localSupplyCost).toBe(75);
    expect(heavyDerived.maxPurchasable).toBe(Math.floor(800 / 15));

    const heavyHtml = renderToStaticMarkup(
      React.createElement(SupplyExchangeModals, {
        snapshot: snap,
        robot: heavy,
        viewerTeam: 'red',
        activeModal: 'ammo',
      }),
    );
    expect(heavyHtml).toContain('42mm弹丸补给面板');
    expect(heavyHtml).not.toContain('I键关闭面板');
    expect(heavyHtml).toContain('已有/可兑换允许发弹量');
    expect(heavyHtml).toContain('10/53');
    expect(heavyHtml).toContain('>-1<');
    expect(heavyHtml).toContain('>+1<');
    expect(heavyHtml).toContain('>-5<');
    expect(heavyHtml).toContain('>+5<');
    expect(heavyHtml).toContain('>5<');
    expect(heavyHtml).not.toContain('5 发');
    expect(heavyHtml).not.toContain('消耗 75 金币');
    expect(heavyHtml).not.toContain('确认后立即发放允许发弹量');
    expect(heavyHtml).not.toContain('ESC');

    const infHtml = renderToStaticMarkup(
      React.createElement(SupplyExchangeModals, {
        snapshot: snap,
        robot: infantry,
        viewerTeam: 'red',
        activeModal: 'ammo',
      }),
    );
    expect(infHtml).toContain('17mm弹丸补给面板');
    expect(infHtml).not.toContain('O键关闭面板');
    expect(infHtml).toContain('已有/可兑换允许发弹量');
    expect(infHtml).toContain('>-100<');
    expect(infHtml).toContain('>+100<');
    expect(infHtml).not.toContain('单价');
    expect(infHtml).not.toContain('剩余配额');
    expect(infHtml).not.toContain('ESC');
  });

  it('renders official 3-card H-key remote exchange (CTRL+1 HP, CTRL+2 17mm, CTRL+3 42mm) with caliber gating and zero extra text', () => {
    const snap = makeSnapshot({ redGold: 800 });
    const heavy = snap.robots[0];
    const infantry = snap.robots[1];

    const heavyRemoteHtml = renderToStaticMarkup(
      React.createElement(SupplyExchangeModals, {
        snapshot: snap,
        robot: heavy,
        viewerTeam: 'red',
        activeModal: 'hp',
      }),
    );
    expect(heavyRemoteHtml).toContain('60%血量');
    expect(heavyRemoteHtml).toContain('17mm弹丸');
    expect(heavyRemoteHtml).toContain('42mm弹丸');
    expect(heavyRemoteHtml).toContain('CTRL + 1');
    expect(heavyRemoteHtml).toContain('CTRL + 2');
    expect(heavyRemoteHtml).toContain('CTRL + 3');
    expect(heavyRemoteHtml).toContain('按&quot;H&quot;关闭远程兑换面板');
    expect(heavyRemoteHtml).not.toContain('脱战就绪');
    expect(heavyRemoteHtml).not.toContain('确认后 6 秒生效');
    expect(heavyRemoteHtml).not.toContain('H键关闭面板');
    expect(heavyRemoteHtml).not.toContain('10 发 · 150 金币');
    expect(heavyRemoteHtml).not.toContain('100 发 · 150 金币');
    expect(heavyRemoteHtml).not.toContain('ESC');
    // For Heavy: CTRL+2 (ammo17) disabled, CTRL+3 (ammo42) enabled
    expect(heavyRemoteHtml).toContain('data-remote-card="ammo17" disabled=""');
    expect(heavyRemoteHtml).not.toContain('data-remote-card="ammo42" disabled=""');

    const infRemoteHtml = renderToStaticMarkup(
      React.createElement(SupplyExchangeModals, {
        snapshot: snap,
        robot: infantry,
        viewerTeam: 'red',
        activeModal: 'hp',
      }),
    );
    // For Infantry: CTRL+2 (ammo17) enabled, CTRL+3 (ammo42) disabled
    expect(infRemoteHtml).not.toContain('data-remote-card="ammo17" disabled=""');
    expect(infRemoteHtml).toContain('data-remote-card="ammo42" disabled=""');
  });

  it('positions DeliveryCountdownBanner centered at top 244px without duplicate translate and renders official RespawnCardModal buttons', () => {
    const bannerHtml = renderToStaticMarkup(
      React.createElement(DeliveryCountdownBanner, {
        delivery: { kind: 'ammo', remainingSeconds: 4.5, totalSeconds: 6, amount: 10 },
        hudScale: 1,
      }),
    );
    expect(bannerHtml).toContain('top:244px');
    expect(bannerHtml).toContain('left-1/2');
    expect(bannerHtml).toContain('transform:translateX(-50%) scale(1)');
    expect(bannerHtml).not.toContain('-translate-x-1/2');

    const respawnHtml = renderToStaticMarkup(
      React.createElement(RespawnCardModal, {
        is7v7: true,
        timedRespawn: true,
        respawnCost: 180,
        respawnRemaining: 8,
        respawnReady: false,
        respawnPct: 40,
        canBuyImmediateRespawn: true,
      }),
    );
    expect(respawnHtml).toContain('买活[ F1 ]');
    expect(respawnHtml).toContain('免费复活[ Y ]');
  });

  it('renders official Blue (#38B6FF) / Red (#F03A30) YellowWarningMask, Red Card grayscale ServerKillMask, and fixes 1V1 SettlementOverlay ammo fired readout', () => {
    const bluePenaltyHtml = renderToStaticMarkup(
      React.createElement(PenaltyScreen, {
        penalty: {
          kind: 'yellow',
          offenderLabel: 'B3',
          robotName: '蓝 3 步兵',
          penaltyPercent: 15,
          remainingSeconds: 4.2,
        },
      }),
    );
    expect(bluePenaltyHtml).toContain('#38B6FF');
    expect(bluePenaltyHtml).toContain('data-offender-team="blue"');
    expect(bluePenaltyHtml).toContain('>B3违规<');
    expect(bluePenaltyHtml).toContain('蓝方3号机器人违规，扣血15%，');
    expect(bluePenaltyHtml).toContain('>5s<');
    expect(bluePenaltyHtml).toContain('后解除界面遮挡');
    expect(bluePenaltyHtml).toContain('z-[8]');
    expect(bluePenaltyHtml).not.toContain('<svg');

    const redTeamYellowHtml = renderToStaticMarkup(
      React.createElement(PenaltyScreen, {
        penalty: {
          kind: 'yellow',
          offenderLabel: 'R3',
          robotName: '红 3 步兵',
          penaltyPercent: 15,
          remainingSeconds: 3.1,
        },
      }),
    );
    expect(redTeamYellowHtml).toContain('#F03A30');
    expect(redTeamYellowHtml).toContain('data-offender-team="red"');
    expect(redTeamYellowHtml).toContain('>R3违规<');
    expect(redTeamYellowHtml).toContain('红方3号机器人违规，扣血15%，');
    expect(redTeamYellowHtml).toContain('>4s<');

    // Red card renders grayscale-only FPV + compact 罚下 plaque (ZERO opaque blackout)
    const redCardHtml = renderToStaticMarkup(
      React.createElement(PenaltyScreen, {
        penalty: {
          kind: 'red',
          offenderLabel: 'R3',
          robotName: '红 3 步兵',
          penaltyPercent: 100,
          remainingSeconds: 0,
        },
      }),
    );
    expect(redCardHtml).toContain('grayscale(1)');
    expect(redCardHtml).toContain('background:transparent');
    expect(redCardHtml).toContain('pointer-events-none');
    expect(redCardHtml).toContain('>罚下<');
    expect(redCardHtml).toContain('严重违反规则规定；被处以红牌警告，不可复活');
    expect(redCardHtml).not.toContain('data-penalty-headline');

    // 1V1 Settlement MUST NOT read ammoReserve (999) when shotsFired/ammoFired is provided
    const red1v1 = Object.assign(makeRobot({ robotId: 3, team: 'red', ammoReserve: 999, ammoRemaining: 0 }), {
      shotsFired: 47,
    });
    const blue1v1 = Object.assign(makeRobot({ robotId: 103, team: 'blue', ammoReserve: 888, ammoRemaining: 0 }), {
      ammoFired: 29,
    });
    const settle1v1Html = renderToStaticMarkup(
      React.createElement(SettlementOverlay, {
        snapshot: makeSnapshot({
          arenaId: 'rmul2027_1v1',
          stage: MatchStage.Settlement,
          winnerTeam: 1,
          winReasonCode: 10,
          robots: [red1v1, blue1v1],
        }),
        viewerTeam: 'red',
        stageOverride: 2,
      }),
    );
    expect(settle1v1Html).toContain('发弹量');
    expect(settle1v1Html).toContain('>47<');
    expect(settle1v1Html).toContain('>29<');
    expect(settle1v1Html).not.toContain('>999<');
    expect(settle1v1Html).not.toContain('>888<');
  });

  it('renders BottomLeftStatusPanel D6 official buff icons, crossed-swords combat icon, and yellow-card [!] X1 badge', () => {
    const robot = makeRobot({
      robotId: 3,
      yellowCards: 1,
      buffs: [
        { kind: 0, value: 0.5, remainingSeconds: 10, totalSeconds: 20 }, // defense
        { kind: 2, value: 3, remainingSeconds: 10, totalSeconds: 20 }, // cooling
      ],
    });
    const html = renderToStaticMarkup(
      React.createElement(BottomLeftStatusPanel, {
        robot,
        snapshot: makeSnapshot({ robots: [robot] }),
        outOfCombatSeconds: 4.2,
      }),
    );

    expect(html).toContain('data-combat-crossed-swords');
    expect(html).toContain('5s 后脱战');
    expect(html).toContain('data-portrait-yellow-card-badge');
    expect(html).toContain('X1');
    // Official Defense buff icon keeps golden shield + inner lightning bolt cutout
    expect(html).toContain('#F4C461');
    expect(html).toContain('M8.9 3.0 L5.4 8.3 H8.0 L7.1 12.6 L10.8 7.2 H8.2 Z');
    // D7 preserved readouts & bars
    expect(html).toContain('40 W');
    expect(html).toContain('2000 J');
    expect(html).toContain('底盘功率上限 45 W');
    expect(html).toContain('#48E5AA');
    expect(html).toContain('#CAFCF8');

    // Vulnerability buff renders leading minus sign (-15%) in BottomLeftStatusPanel
    const vulnRobot = makeRobot({
      robotId: 3,
      buffs: [{ kind: 5, value: 0.15, remainingSeconds: 6, totalSeconds: 10 }],
    });
    const vulnHtml = renderToStaticMarkup(
      React.createElement(BottomLeftStatusPanel, {
        robot: vulnRobot,
        snapshot: makeSnapshot({ robots: [vulnRobot] }),
      }),
    );
    expect(vulnHtml).toContain('>-15%<');
  });
});
