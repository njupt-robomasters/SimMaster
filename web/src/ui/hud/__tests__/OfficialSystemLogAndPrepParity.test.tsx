import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MatchStage, type MatchRobotSnapshot, type MatchSnapshot } from '@/contracts';
import { I18nProvider } from '@/i18n';
import { MATCH_STAGE, RefereeEngine2027 } from '@/sim/referee';
import { HudConsole } from '@/ui/arena/HudConsole';
import { RefereeActionGrid } from '@/ui/arena/console/RefereeActionGrid';
import { ArenaHudRoot } from '../ArenaHudRoot';
import { BottomLeftStatusPanel } from '../BottomLeftStatusPanel';
import { OfficialScoreboardPlateSvg } from '../scoreboard/ScoreboardPlatesSvg';
import { getStageMeta } from '../utils/robotRosterMeta';
import {
  OFFICIAL_SYS_LOG_COLORS,
  formatMatchNoticeClock,
  formatOfficialRefereeEvent,
  getOfficialMatchDurationSeconds,
  shouldClearNoticesOnStageTransition,
  type RefereeNoticeFormatContext,
} from '../utils/officialBattleMessageFormatter';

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
    phaseRemainingSeconds: 360,
    elapsedSeconds: 60,
    redGold: 800,
    blueGold: 800,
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
    robots: [makeRobot({ robotId: 3, team: 'red' }), makeRobot({ robotId: 103, team: 'blue' })],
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

function makeDeterministicRng(seedStart = 0.21) {
  let s = seedStart;
  return () => {
    s = (s + 0.237) % 0.997;
    return s;
  };
}

describe('Requirement 1 — Spectator Mode hides Bottom-Left 系统 & 机器人 boxes and bottom scrim', () => {
  it('returns empty markup from BottomLeftStatusPanel when spectator or robot missing', () => {
    const snap = makeSnapshot();
    const notices = [{ id: 1, timestamp24h: '6:00', message: '获得 100 金币', tone: 'info' as const }];

    const specWithRobot = renderToStaticMarkup(
      React.createElement(BottomLeftStatusPanel, {
        robot: makeRobot(),
        snapshot: snap,
        isSpectator: true,
        notices,
      }),
    );
    expect(specWithRobot).toBe('');

    const noRobot = renderToStaticMarkup(
      React.createElement(BottomLeftStatusPanel, {
        robot: undefined,
        snapshot: snap,
        isSpectator: false,
        notices,
      }),
    );
    expect(noRobot).toBe('');

    const hudSpecHtml = renderToStaticMarkup(
      React.createElement(ArenaHudRoot, {
        snapshot: snap,
        viewerTeam: 'spectator',
        isSpectator: true,
        localRobotId: null,
        attachedRobotId: 3,
        cameraMode: 2,
        notices,
        renderStats: {
          backendId: 'three-webgpu',
          backendBadge: 'WebGPU',
          gpuName: 'Test GPU',
          fps: 60,
          frameTimeMs: 16.6,
          drawCalls: 10,
          triangles: 1000,
          activeArenaId: 'rmuc2027_7v7',
        },
        perf: {
          worldTimeScale: 1,
          localRobotTimeScale: 1,
          physicsStepMs: 2,
          physicsHz: 200,
          isLocalSlowdownActive: false,
          engineBackend: 'mujoco-wasm',
        },
        minimapVisibility: 0,
      }),
    );
    expect(hudSpecHtml).not.toContain('data-bottom-left-status-panel');
    expect(hudSpecHtml).not.toContain('data-sys-ticker');
    expect(hudSpecHtml).not.toContain('data-bot-ticker');
  });
});

describe('Requirement 2 — Official 系统 log styling, Unity 3-color palette & inline M:SS', () => {
  it('renders official #D5FEF7 / #00EE8B / #FE393A colors, inline clock without 62px grid column, and 106px height', () => {
    const robot = makeRobot({ robotId: 3, team: 'red' });
    const html = renderToStaticMarkup(
      React.createElement(BottomLeftStatusPanel, {
        robot,
        snapshot: makeSnapshot({ robots: [robot] }),
        notices: [
          { id: '1', timestamp24h: '06:00', message: '获得 100 金币', tone: 'info' },
          { id: '2', timestamp24h: '5:42', message: '当前机器人已升到2级', tone: 'success' },
          { id: '3', timestamp24h: '5:10', message: '当前机器人功率已超限', tone: 'error' },
          { id: '4', timestamp24h: '', message: '选手 已登录 红 3 步兵', tone: 'warning' },
        ],
      }),
    );

    expect(html).toContain('data-sys-ticker="true"');
    expect(html).toContain('data-bot-ticker="true"');
    expect(html).toContain('height:106px');
    expect(html).toContain('p-[8px]');
    expect(html).toContain('gap-[4px]');
    expect(html).toContain('text-[14.5px]');
    expect(html).toContain('leading-[1.3]');
    expect(html).not.toContain('grid-cols-[62px_1fr]');

    // Exact Unity 3-color palette (warning maps to red #FE393A)
    expect(OFFICIAL_SYS_LOG_COLORS).toEqual({
      info: '#D5FEF7',
      success: '#00EE8B',
      warning: '#FE393A',
      error: '#FE393A',
    });
    expect(html).toContain('color:#D5FEF7');
    expect(html).toContain('color:#00EE8B');
    expect(html).toContain('color:#FE393A');
    expect(html).not.toContain('#FFDA65');
    expect(html).not.toContain('#77F1AE');

    // Inline M:SS with single space; empty timestamp renders with ZERO prefix/space
    expect(html).toContain('>6:00 获得 100 金币<');
    expect(html).toContain('>5:42 当前机器人已升到2级<');
    expect(html).toContain('>5:10 当前机器人功率已超限<');
    expect(html).toContain('>选手 已登录 红 3 步兵<');
  });
});

describe('Requirement 3 — Official BattleMessage templates, timestamps, stage auto-clear & referee emitters', () => {
  it('enforces live-InProgress-only M:SS clock, fixes 1V1 duration to 120s, and clears log on Prep/Countdown5s/InProgress', () => {
    expect(getOfficialMatchDurationSeconds('rmul2027_1v1')).toBe(120);
    expect(getOfficialMatchDurationSeconds('rmul2027_3v3')).toBe(300);
    expect(getOfficialMatchDurationSeconds('rmuc2027_7v7')).toBe(420);

    expect(formatMatchNoticeClock({ stage: MatchStage.NotStarted, phaseRemainingSeconds: 420 })).toBe('');
    expect(formatMatchNoticeClock({ stage: MatchStage.Preparation, phaseRemainingSeconds: 180 })).toBe('');
    expect(formatMatchNoticeClock({ stage: MatchStage.SelfCheck, phaseRemainingSeconds: 15 })).toBe('');
    expect(formatMatchNoticeClock({ stage: MatchStage.Countdown5s, phaseRemainingSeconds: 5 })).toBe('');
    expect(formatMatchNoticeClock({ stage: MatchStage.Paused, phaseRemainingSeconds: 300 })).toBe('');
    expect(formatMatchNoticeClock({ stage: MatchStage.Settlement, phaseRemainingSeconds: 0 })).toBe('');
    expect(formatMatchNoticeClock({ stage: MatchStage.InProgress, phaseRemainingSeconds: 0 })).toBe('');
    expect(formatMatchNoticeClock({ stage: MatchStage.InProgress, phaseRemainingSeconds: 359.2 })).toBe('6:00');
    expect(formatMatchNoticeClock({ stage: MatchStage.InProgress, phaseRemainingSeconds: 9.4 })).toBe('0:10');

    expect(shouldClearNoticesOnStageTransition(MatchStage.NotStarted, MatchStage.Preparation)).toBe(true);
    expect(shouldClearNoticesOnStageTransition(MatchStage.SelfCheck, MatchStage.Countdown5s)).toBe(true);
    expect(shouldClearNoticesOnStageTransition(MatchStage.Countdown5s, MatchStage.InProgress)).toBe(true);
    expect(shouldClearNoticesOnStageTransition(MatchStage.InProgress, MatchStage.InProgress)).toBe(false);
    expect(shouldClearNoticesOnStageTransition(MatchStage.Preparation, MatchStage.SelfCheck)).toBe(false);
    expect(shouldClearNoticesOnStageTransition(MatchStage.InProgress, MatchStage.Paused)).toBe(false);
  });

  it('emits and formats authoritative 7V7 & 3V3 referee events with exact official wording, colors & filtering', () => {
    const red3Ctx: RefereeNoticeFormatContext = {
      stage: MatchStage.InProgress,
      matchRemainingSeconds: 360,
      resetSequence: 1,
      viewerTeam: 'red',
      localRobotId: 3,
    };
    const red4Ctx: RefereeNoticeFormatContext = { ...red3Ctx, localRobotId: 4 };
    const blue3Ctx: RefereeNoticeFormatContext = { ...red3Ctx, viewerTeam: 'blue', localRobotId: 103 };

    // 1. Periodic gold + Sentry ammo + Local/Remote ammo + Remote heal (effective & invalid) + Level up
    const ref = new RefereeEngine2027('rmuc2027_7v7', makeDeterministicRng());
    ref.skipToStage(MATCH_STAGE.InProgress);
    ref.drainEvents();

    // Advance 61s -> triggers 359s periodic_gold (+100) and 60s sentry_ammo (+100)
    ref.updateField(new Map([[7, { x: 12.0, y: 5.5, z: 0 }], [3, { x: 12.0, y: 5.5, z: 0 }], [1, { x: 12.0, y: 5.5, z: 0 }]]));
    ref.advance(61.1);
    const evts1 = ref.drainEvents();
    const goldEv = evts1.find((e) => e.code === 'periodic_gold')!;
    const sentryEv = evts1.find((e) => e.code === 'sentry_ammo')!;
    expect(formatOfficialRefereeEvent(goldEv, red3Ctx)[0]).toMatchObject({
      message: '获得 100 金币',
      tone: 'info',
      timestamp24h: '5:59',
    });
    expect(formatOfficialRefereeEvent(sentryEv, red3Ctx)[0]).toMatchObject({
      message: '7号机器人已获得 17mm 弹丸补给 100 发',
      tone: 'info',
    });
    expect(formatOfficialRefereeEvent(sentryEv, blue3Ctx)).toEqual([]); // team-private

    // Local supply exchange (17mm & 42mm)
    expect(ref.buyAmmo(3, { amount: 50 })).toBe(true);
    expect(ref.buyAmmo(1, { amount: 10 })).toBe(true);
    const buyEvts = ref.drainEvents().filter((e) => e.code === 'exchange_bullet');
    expect(formatOfficialRefereeEvent(buyEvts[0], red3Ctx)[0]).toMatchObject({
      message: '3号机器人兑换17mm弹丸, 消耗50金币',
      tone: 'info',
    });
    expect(formatOfficialRefereeEvent(buyEvts[1], red3Ctx)[0]).toMatchObject({
      message: '1号机器人兑换42mm弹丸, 消耗150金币',
      tone: 'info',
    });
    expect(formatOfficialRefereeEvent(buyEvts[0], blue3Ctx)).toEqual([]);

    // Remote ammo start -> 6s effective
    expect(ref.buyAmmo(3, { remote: true })).toBe(true);
    const remAmmoStart = ref.drainEvents().find((e) => e.code === 'remote_ammo_start')!;
    expect(formatOfficialRefereeEvent(remAmmoStart, red3Ctx)[0]).toMatchObject({
      message: '3号机器人远程兑换 17mm 弹丸，消耗150金币',
      tone: 'info',
    });
    ref.advance(6.1);
    const remAmmoEff = ref.drainEvents().find((e) => e.code === 'remote_ammo_effective')!;
    expect(formatOfficialRefereeEvent(remAmmoEff, red3Ctx)[0]).toMatchObject({
      message: '3号机器人远程兑换 17mm 弹丸已生效',
      tone: 'success',
    });

    // Remote heal start -> 6s effective; and interrupted -> invalid
    ref.applyRobotDamage(103, 3, 120);
    ref.advance(6.1);
    ref.drainEvents();
    const healRes = ref.buyRemoteHealth(3);
    expect(healRes.accepted).toBe(true);
    const remHealStart = ref.drainEvents().find((e) => e.code === 'remote_heal_start')!;
    expect(formatOfficialRefereeEvent(remHealStart, red3Ctx)[0]).toMatchObject({
      message: expect.stringMatching(/^3号机器人远程兑换 60% 血量，消耗\d+金币$/),
      tone: 'info',
    });
    ref.advance(6.1);
    const remHealEff = ref.drainEvents().find((e) => e.code === 'remote_heal_effective')!;
    expect(formatOfficialRefereeEvent(remHealEff, red3Ctx)[0]).toMatchObject({
      message: '3号机器人远程兑换 60% 血量已生效',
      tone: 'success',
    });

    // Interrupted remote heal on death -> remote_heal_invalid + buy_respawn + respawned
    ref.applyRobotDamage(103, 3, 120);
    ref.advance(6.1);
    ref.drainEvents();
    expect(ref.buyRemoteHealth(3).accepted).toBe(true);
    ref.drainEvents();
    ref.applyRobotDamage(103, 3, 250); // kills Red 3 -> cancels remote heal
    const deathEvts = ref.drainEvents();
    const healInvalid = deathEvts.find((e) => e.code === 'remote_heal_invalid')!;
    expect(formatOfficialRefereeEvent(healInvalid, red3Ctx)[0]).toMatchObject({
      message: '3号机器人远程兑换 60% 血量无效',
      tone: 'error',
    });

    expect(ref.buyRespawn(3).accepted).toBe(true);
    const buyRespEv = ref.drainEvents().find((e) => e.code === 'buy_respawn')!;
    expect(formatOfficialRefereeEvent(buyRespEv, red3Ctx)[0]).toMatchObject({
      message: expect.stringMatching(/^3号机器人兑换立即复活，消耗\d+金币$/),
      tone: 'info',
    });

    // Normal read-bar respawned (own success vs enemy error)
    ref.applyRobotDamage(103, 4, 500);
    ref.advance(45);
    ref.drainEvents();
    expect(ref.beginRespawn(4)).toBe(true);
    const respEv = ref.drainEvents().find((e) => e.code === 'respawned')!;
    expect(formatOfficialRefereeEvent(respEv, red3Ctx)[0]).toMatchObject({
      message: '我方4号机器人已复活',
      tone: 'success',
    });
    expect(formatOfficialRefereeEvent(respEv, blue3Ctx)[0]).toMatchObject({
      message: '敌方4号机器人已复活',
      tone: 'error',
    });

    // Level up (self-filtered!) -> deal damage to Blue 103 so Red 3 earns >= 550 XP
    ref.drainEvents();
    ref.applyRobotDamage(3, 103, 180); // 180 * 4 = 720 XP -> Level 2
    const lvEv = ref.drainEvents().find((e) => e.code === 'robot_level_up')!;
    expect(formatOfficialRefereeEvent(lvEv, red3Ctx)[0]).toMatchObject({
      message: '当前机器人已升到2级',
      tone: 'success',
    });
    expect(formatOfficialRefereeEvent(lvEv, red4Ctx)).toEqual([]); // self-filtered from teammate

    // Overpower, Yellow Card 1 & 2, Red Card, Launcher Overspeed (normal & permanent), Launcher Overheat (normal & permanent)
    expect(ref.applyChassisOverpower(3)).toBe(true);
    const opEv = ref.drainEvents().find((e) => e.code === 'chassis_overpower')!;
    expect(formatOfficialRefereeEvent(opEv, red3Ctx)[0]).toMatchObject({
      message: '当前机器人功率已超限',
      tone: 'error',
    });
    expect(formatOfficialRefereeEvent(opEv, red4Ctx)).toEqual([]);

    ref.issueYellowCard(3);
    const yc1 = ref.drainEvents().find((e) => e.code === 'yellow_card')!;
    expect(formatOfficialRefereeEvent(yc1, red3Ctx)[0]).toMatchObject({
      message: '黄牌已累计1张，累计达3张将罚下机器人',
      tone: 'error',
    });
    ref.issueYellowCard(3);
    const yc2 = ref.drainEvents().find((e) => e.code === 'yellow_card')!;
    expect(formatOfficialRefereeEvent(yc2, red3Ctx)[0]).toMatchObject({
      message: '黄牌已累计2张，再次收到将罚下机器人',
      tone: 'error',
    });
    ref.issueYellowCard(3); // escalates to red_card
    const rc = ref.drainEvents().find((e) => e.code === 'red_card')!;
    expect(formatOfficialRefereeEvent(rc, blue3Ctx)[0]).toMatchObject({
      message: '红方3号机器人违规罚下',
      tone: 'error',
    });

    // Launcher overspeed & overheat (normal & permanent)
    const refGun = new RefereeEngine2027('rmul2027_1v1');
    refGun.skipToStage(MATCH_STAGE.InProgress);
    refGun.drainEvents();
    refGun.tryFire(3, 27); // normal overspeed
    const osNorm = refGun.drainEvents().find((e) => e.code === 'launcher_overspeed')!;
    expect(formatOfficialRefereeEvent(osNorm, red3Ctx)[0]).toMatchObject({
      message: '当前机器人射击初速度已超限',
      tone: 'error',
    });
    refGun.tryFire(103, 36); // permanent overspeed
    const osPerm = refGun.drainEvents().find((e) => e.code === 'launcher_overspeed')!;
    expect(formatOfficialRefereeEvent(osPerm, blue3Ctx)[0]).toMatchObject({
      message: '当前机器人射击初速度严重超限！发射机构锁定且不再解锁',
      tone: 'error',
    });

    const refHeat = new RefereeEngine2027('rmul2027_1v1');
    refHeat.skipToStage(MATCH_STAGE.InProgress);
    for (let i = 0; i < 8; i++) refHeat.tryFire(3, 24);
    refHeat.drainEvents();
    refHeat.tryFire(3, 24); // heat = 90 > 80 -> normal overheat
    const ohNorm = refHeat.drainEvents().find((e) => e.code === 'launcher_overheat')!;
    expect(formatOfficialRefereeEvent(ohNorm, red3Ctx)[0]).toMatchObject({
      message: '当前机器人射击热量已超限',
      tone: 'error',
    });
    // Severe overheat event formatting
    const ohPermFormatted = formatOfficialRefereeEvent(
      {
        seq: 99,
        timestampSec: 100,
        code: 'launcher_overheat',
        message: '[#3] 当前机器人热量严重超限！发射机构锁定且不再解锁',
        tone: 'error',
        targetTeam: 1,
      },
      red3Ctx,
    );
    expect(ohPermFormatted[0]).toMatchObject({
      message: '当前机器人热量严重超限！发射机构锁定且不再解锁',
      tone: 'error',
    });

    // 2. 3V3 Comeback bonus
    const ref3v3 = new RefereeEngine2027('rmul2027_3v3');
    ref3v3.skipToStage(MATCH_STAGE.InProgress);
    ref3v3.drainEvents();
    ref3v3.setControlZoneOccupancy(0, true, false);
    ref3v3.setControlZoneOccupancy(1, true, false);
    ref3v3.advance(106);
    const cbEv = ref3v3.drainEvents().find((e) => e.code === 'comeback_bonus')!;
    expect(formatOfficialRefereeEvent(cbEv, blue3Ctx)[0]).toMatchObject({
      message: '我方胜利点落后 200 ，获得 200 金币',
      tone: 'info',
    });
    expect(formatOfficialRefereeEvent(cbEv, { ...red3Ctx, viewerTeam: 'spectator', localRobotId: null })[0]).toMatchObject({
      message: '蓝方胜利点落后 200 ，获得 200 金币',
      tone: 'info',
    });

    // 3. Outpost rebuilt + Fortress captured + Base destroyed + Small/Large Power Rune
    const refFort = new RefereeEngine2027('rmuc2027_7v7', makeDeterministicRng());
    refFort.skipToStage(MATCH_STAGE.InProgress);
    refFort.advance(180);
    refFort.drainEvents();
    refFort.recordOutpostDestroyed('blue');
    refFort.advance(5.0);
    const rebuildEv = refFort.drainEvents().find((e) => e.code === 'outpost_rebuilt')!;
    expect(formatOfficialRefereeEvent(rebuildEv, red3Ctx)[0]).toMatchObject({
      message: '红方前哨站重建成功',
      tone: 'success',
    });
    expect(formatOfficialRefereeEvent(rebuildEv, blue3Ctx)[0]).toMatchObject({
      message: '红方前哨站重建成功',
      tone: 'error',
    });

    for (let i = 0; i < 105; i++) {
      refFort.updateField(new Map([[3, { x: -7.3, y: 0, z: 0 }]]));
      refFort.advance(0.1);
    }
    const fortEv = refFort.drainEvents().find((e) => e.code === 'fortress_captured')!;
    expect(formatOfficialRefereeEvent(fortEv, red3Ctx)).toMatchObject([
      { message: '蓝方堡垒区已被红方占领完成', tone: 'success' },
      { message: '基地护甲展开', tone: 'success' },
    ]);
    expect(formatOfficialRefereeEvent(fortEv, blue3Ctx)).toMatchObject([
      { message: '蓝方堡垒区已被红方占领完成', tone: 'error' },
      { message: '基地护甲展开', tone: 'error' },
    ]);

    // Base destroyed
    refFort.applyBaseDamage('blue', 10000, 3);
    const baseEv = refFort.drainEvents().find((e) => e.code === 'base_destroyed')!;
    expect(formatOfficialRefereeEvent(baseEv, red3Ctx)[0]).toMatchObject({
      message: '摧毁敌方基地',
      tone: 'success',
    });
    expect(formatOfficialRefereeEvent(baseEv, blue3Ctx)[0]).toMatchObject({
      message: '我方基地已被摧毁',
      tone: 'error',
    });

    // Small & Large Power Rune wording (note enemy large has NO trailing exclamation mark)
    const smallRuneEv = { seq: 1, timestampSec: 300, code: 'power_rune_active', message: '红方小能量机关已激活！', targetTeam: 0 as const };
    const largeRuneEv = { seq: 2, timestampSec: 180, code: 'power_rune_active', message: '红方大能量机关已激活！', targetTeam: 0 as const };
    expect(formatOfficialRefereeEvent(smallRuneEv, red3Ctx)[0]).toMatchObject({ message: '小能量机关已激活！', tone: 'success' });
    expect(formatOfficialRefereeEvent(smallRuneEv, blue3Ctx)[0]).toMatchObject({ message: '敌方激活小能量机关！', tone: 'error' });
    expect(formatOfficialRefereeEvent(largeRuneEv, red3Ctx)[0]).toMatchObject({ message: '大能量机关已激活！', tone: 'success' });
    expect(formatOfficialRefereeEvent(largeRuneEv, blue3Ctx)[0]).toMatchObject({ message: '敌方激活大能量机关', tone: 'error' });
  });
});

describe('Requirement 4 — Official Preparation Stage hex colors across Referee Console, StageMeta & Scoreboard Clock', () => {
  it('uses exact #55B59C / #EF3B31 / #F2F5F8 / dynamic amber (#F29708 in-match vs #5B3F16 non-match)', () => {
    const standbyGridHtml = renderToStaticMarkup(
      React.createElement(RefereeActionGrid, {
        matchStage: MatchStage.NotStarted,
        verdictMenuOpen: false,
        onDispatch: () => {},
        onVerdictChoice: () => {},
      }),
    );
    expect(standbyGridHtml).toContain('background-color:#55B59C');
    expect(standbyGridHtml).toContain('border:1px solid #66C4AC');
    expect(standbyGridHtml).toContain('background-color:#EF3B31');
    expect(standbyGridHtml).toContain('border:1px solid #F5554C');
    expect(standbyGridHtml).toContain('background-color:#F2F5F8');
    expect(standbyGridHtml).toContain('color:#1A1A1A');
    expect(standbyGridHtml).toContain('background-color:#5B3F16');
    expect(standbyGridHtml).toContain('color:#E8C37D');
    expect(standbyGridHtml).not.toContain('#2E7D63');

    const liveGridHtml = renderToStaticMarkup(
      React.createElement(RefereeActionGrid, {
        matchStage: MatchStage.InProgress,
        verdictMenuOpen: false,
        onDispatch: () => {},
        onVerdictChoice: () => {},
      }),
    );
    expect(liveGridHtml).toContain('background-color:#F29708');
    expect(liveGridHtml).not.toContain('background-color:#5B3F16');

    const consoleHtml = renderToStaticMarkup(
      React.createElement(I18nProvider, {
        language: 'zh-CN',
        children: React.createElement(HudConsole, { defaultTab: 'referee' }),
      }),
    );
    expect(consoleHtml).toContain('bg-[#55B59C]');
    expect(consoleHtml).toContain('border-[#66C4AC]');
    expect(consoleHtml).not.toContain('bg-[#2E7D63]');
  });

  it('uses official gamestatus_cyan (#7CEEF0/#DBFEF8), gamestatus_yellow (#FEE6BA/#F6C84C), and TopRoundItem clock colors (#CFFAF4/#FF5853)', () => {
    const prep = getStageMeta(MatchStage.Preparation, 'rmuc2027_7v7');
    expect(prep.color).toBe('#7CEEF0');
    expect(prep.accentColor).toBe('#DBFEF8');

    const selfCheck = getStageMeta(MatchStage.SelfCheck, 'rmuc2027_7v7');
    expect(selfCheck.color).toBe('#7CEEF0');
    expect(selfCheck.accentColor).toBe('#DBFEF8');

    const paused = getStageMeta(MatchStage.Paused, 'rmuc2027_7v7');
    expect(paused.color).toBe('#FEE6BA');
    expect(paused.accentColor).toBe('#F6C84C');

    const normalPlate = renderToStaticMarkup(
      React.createElement(OfficialScoreboardPlateSvg, {
        redScore: 0,
        blueScore: 0,
        clockText: '3:00',
        roundText: 'Round 1/3',
        phaseSubText: prep.labelZh,
        phaseSubColor: prep.color,
        isUrgent: false,
        canEdit: false,
      }),
    );
    expect(normalPlate).toContain('fill="#CFFAF4"');
    expect(normalPlate).toContain('fill="#7CEEF0"');

    const urgentPlate = renderToStaticMarkup(
      React.createElement(OfficialScoreboardPlateSvg, {
        redScore: 0,
        blueScore: 0,
        clockText: '0:09',
        roundText: 'Round 1/3',
        phaseSubText: '比赛阶段',
        phaseSubColor: '#1CE08A',
        isUrgent: true,
        canEdit: false,
      }),
    );
    expect(urgentPlate).toContain('fill="#FF5853"');
  });
});
