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
  NON_MATCH_LOG_CLOCK,
  OFFICIAL_SYS_LOG_COLORS,
  formatMatchNoticeClock,
  formatOfficialRefereeEvent,
  formatSeatLoginNotice,
  formatSecondsAsMatchClock,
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
        assistInfoEnhanced: false,
      }),
    );
    expect(hudSpecHtml).not.toContain('data-bottom-left-status-panel');
    expect(hudSpecHtml).not.toContain('data-sys-ticker');
    expect(hudSpecHtml).not.toContain('data-bot-ticker');
  });
});

describe('Requirement 2 — Official 系统 log styling, Unity 3-color palette & aligned MM:SS / 00:00 clock', () => {
  it('renders official #D5FEF7 / #00EE8B / #FE393A colors, tabular-nums MM:SS alignment, unified 00:00 for empty/--:-- non-match entries, and 106px height', () => {
    const robot = makeRobot({ robotId: 3, team: 'red' });
    const html = renderToStaticMarkup(
      React.createElement(BottomLeftStatusPanel, {
        robot,
        snapshot: makeSnapshot({ robots: [robot] }),
        notices: [
          { id: '1', timestamp24h: '06:00', message: '获得 100 金币', tone: 'info' },
          { id: '2', timestamp24h: '5:42', message: '当前机器人已升到2级', tone: 'success' },
          { id: '3', timestamp24h: '--:--', message: '当前机器人功率已超限', tone: 'error' },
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
    expect(html).toContain('tabular-nums');
    expect(html).not.toContain('grid-cols-[62px_1fr]');
    expect(html).not.toContain('--:--');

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

    // Every 「系统」 row renders aligned fixed-width MM:SS (normalized 5:42 -> 05:42) or unified 00:00
    expect(html).toContain('data-log-clock="true">06:00 </span><span class="min-w-0 truncate">获得 100 金币</span>');
    expect(html).toContain('data-log-clock="true">05:42 </span><span class="min-w-0 truncate">当前机器人已升到2级</span>');
    expect(html).toContain('data-log-clock="true">00:00 </span><span class="min-w-0 truncate">当前机器人功率已超限</span>');
    expect(html).toContain('data-log-clock="true">00:00 </span><span class="min-w-0 truncate">选手 已登录 红 3 步兵</span>');
  });
});

describe('Requirement 3 — Official BattleMessage templates, unified 00:00 / MM:SS timestamps, stage auto-clear & 2027 referee emitters', () => {
  it('enforces unified 00:00 prefix in all non-match stages, MM:SS in active match, fixes 1V1 duration to 120s, and clears log on Prep/Countdown5s/InProgress', () => {
    expect(NON_MATCH_LOG_CLOCK).toBe('00:00');
    expect(getOfficialMatchDurationSeconds('rmul2027_1v1')).toBe(120);
    expect(getOfficialMatchDurationSeconds('rmul2027_3v3')).toBe(300);
    expect(getOfficialMatchDurationSeconds('rmuc2027_7v7')).toBe(420);

    // Format helper pads single-digit minutes to MM:SS and normalizes <=0 / non-finite to 00:00
    expect(formatSecondsAsMatchClock(0)).toBe('00:00');
    expect(formatSecondsAsMatchClock(-5)).toBe('00:00');
    expect(formatSecondsAsMatchClock(Number.NaN)).toBe('00:00');
    expect(formatSecondsAsMatchClock(9.4)).toBe('00:10');
    expect(formatSecondsAsMatchClock(359.2)).toBe('06:00');

    // Non-match stages uniformly display 00:00
    expect(formatMatchNoticeClock(null)).toBe('00:00');
    expect(formatMatchNoticeClock({ stage: MatchStage.NotStarted, phaseRemainingSeconds: 420 })).toBe('00:00');
    expect(formatMatchNoticeClock({ stage: MatchStage.Preparation, phaseRemainingSeconds: 180 })).toBe('00:00');
    expect(formatMatchNoticeClock({ stage: MatchStage.SelfCheck, phaseRemainingSeconds: 15 })).toBe('00:00');
    expect(formatMatchNoticeClock({ stage: MatchStage.Countdown5s, phaseRemainingSeconds: 5 })).toBe('00:00');
    expect(formatMatchNoticeClock({ stage: MatchStage.Paused, phaseRemainingSeconds: 300 })).toBe('00:00');
    expect(formatMatchNoticeClock({ stage: MatchStage.Paused, pausedFromStage: MatchStage.Preparation, phaseRemainingSeconds: 120 })).toBe('00:00');
    expect(formatMatchNoticeClock({ stage: MatchStage.Settlement, phaseRemainingSeconds: 0 })).toBe('00:00');
    expect(formatMatchNoticeClock({ stage: MatchStage.InProgress, arenaId: 'lab_flat', phaseRemainingSeconds: 900 })).toBe('00:00');

    // Active match stages (InProgress & mid-match Official Pause) display authoritative MM:SS
    expect(formatMatchNoticeClock({ stage: MatchStage.InProgress, phaseRemainingSeconds: 0 })).toBe('00:00');
    expect(formatMatchNoticeClock({ stage: MatchStage.InProgress, phaseRemainingSeconds: 359.2 })).toBe('06:00');
    expect(formatMatchNoticeClock({ stage: MatchStage.InProgress, phaseRemainingSeconds: 9.4 })).toBe('00:10');
    expect(formatMatchNoticeClock({ stage: MatchStage.Paused, pausedFromStage: MatchStage.InProgress, phaseRemainingSeconds: 245 })).toBe('04:05');

    expect(shouldClearNoticesOnStageTransition(MatchStage.NotStarted, MatchStage.Preparation)).toBe(true);
    expect(shouldClearNoticesOnStageTransition(MatchStage.SelfCheck, MatchStage.Countdown5s)).toBe(true);
    expect(shouldClearNoticesOnStageTransition(MatchStage.Countdown5s, MatchStage.InProgress)).toBe(true);
    expect(shouldClearNoticesOnStageTransition(MatchStage.InProgress, MatchStage.InProgress)).toBe(false);
    expect(shouldClearNoticesOnStageTransition(MatchStage.Preparation, MatchStage.SelfCheck)).toBe(false);
    expect(shouldClearNoticesOnStageTransition(MatchStage.InProgress, MatchStage.Paused)).toBe(false);
    for (const stage of [MatchStage.Preparation, MatchStage.Countdown5s, MatchStage.InProgress]) {
      expect(shouldClearNoticesOnStageTransition(MatchStage.Paused, stage, stage)).toBe(false);
    }
    expect(shouldClearNoticesOnStageTransition(MatchStage.Paused, MatchStage.InProgress, MatchStage.Countdown5s)).toBe(true);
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

    // Advance past 60s -> triggers 360s periodic_gold (+100) and 60s sentry_ammo (+100)
    ref.updateField(new Map([[7, { x: 2.0, y: 2.0, z: 0 }], [3, { x: 2.0, y: 2.0, z: 0 }], [1, { x: 2.0, y: 2.0, z: 0 }]]));
    ref.advance(61.1);
    const evts1 = ref.drainEvents();
    const goldEv = evts1.find((e) => e.code === 'periodic_gold')!;
    const sentryEv = evts1.find((e) => e.code === 'sentry_ammo')!;
    expect(formatOfficialRefereeEvent(goldEv, red3Ctx)[0]).toMatchObject({
      message: '获得 100 金币',
      tone: 'info',
      timestamp24h: '06:00',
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
      message: '1号机器人兑换42mm弹丸, 消耗100金币',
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
    refFort.updateField(new Map([[3, { x: 16.8, y: 11.3, z: 0 }]]));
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
      refFort.updateField(new Map([[3, { x: 21.3, y: 7.5, z: 0 }]]));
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
    expect(formatOfficialRefereeEvent(smallRuneEv, red3Ctx)[0]).toMatchObject({ message: '小能量机关已激活！', tone: 'success', timestamp24h: '05:00' });
    expect(formatOfficialRefereeEvent(smallRuneEv, blue3Ctx)[0]).toMatchObject({ message: '敌方激活小能量机关！', tone: 'error', timestamp24h: '05:00' });
    expect(formatOfficialRefereeEvent(largeRuneEv, red3Ctx)[0]).toMatchObject({ message: '大能量机关已激活！', tone: 'success', timestamp24h: '03:00' });
    expect(formatOfficialRefereeEvent(largeRuneEv, blue3Ctx)[0]).toMatchObject({ message: '敌方激活大能量机关', tone: 'error', timestamp24h: '03:00' });
  });

  it('expands 2027 RMUC/RMUL official-style broadcasts with 00:00 non-match prefix, MM:SS match clock, team perspectives & EN parity', () => {
    const red3Live: RefereeNoticeFormatContext = {
      stage: MatchStage.InProgress,
      arenaId: 'rmuc2027_7v7',
      matchRemainingSeconds: 360,
      resetSequence: 2,
      viewerTeam: 'red',
      localRobotId: 3,
    };
    const blue3Live: RefereeNoticeFormatContext = { ...red3Live, viewerTeam: 'blue', localRobotId: 103 };
    const red4Live: RefereeNoticeFormatContext = { ...red3Live, localRobotId: 4 };
    const specLive: RefereeNoticeFormatContext = { ...red3Live, viewerTeam: 'spectator', localRobotId: null };
    const prepCtx: RefereeNoticeFormatContext = { ...red3Live, stage: MatchStage.Preparation, matchRemainingSeconds: 180 };
    const enRedLive: RefereeNoticeFormatContext = { ...red3Live, language: 'en-US' };

    // 1. Match lifecycle stages (non-match -> 00:00, live start -> MM:SS)
    const refFlow = new RefereeEngine2027('rmuc2027_7v7', makeDeterministicRng());
    refFlow.startMatch();
    const prepEv = refFlow.drainEvents().find((e) => e.code === 'match_prep')!;
    expect(formatOfficialRefereeEvent(prepEv, prepCtx)[0]).toMatchObject({
      timestamp24h: '00:00',
      message: '进入准备阶段',
      tone: 'info',
    });

    refFlow.skipToStage(MatchStage.SelfCheck);
    const scEv = refFlow.drainEvents().find((e) => e.code === 'match_self_check')!;
    expect(formatOfficialRefereeEvent(scEv, { ...prepCtx, stage: MatchStage.SelfCheck })[0]).toMatchObject({
      timestamp24h: '00:00',
      message: '进入 15 秒裁判系统自检阶段',
      tone: 'info',
    });

    refFlow.skipToStage(MatchStage.Countdown5s);
    const cdEv = refFlow.drainEvents().find((e) => e.code === 'match_countdown')!;
    expect(formatOfficialRefereeEvent(cdEv, { ...prepCtx, stage: MatchStage.Countdown5s })[0]).toMatchObject({
      timestamp24h: '00:00',
      message: '比赛即将开始，进入 5 秒倒计时',
      tone: 'info',
    });

    refFlow.skipToStage(MatchStage.InProgress);
    const startEv = refFlow.drainEvents().find((e) => e.code === 'match_start')!;
    expect(formatOfficialRefereeEvent(startEv, red3Live)[0]).toMatchObject({
      timestamp24h: '07:00',
      message: '比赛开始！',
      tone: 'success',
    });
    expect(formatOfficialRefereeEvent(startEv, enRedLive)[0]).toMatchObject({
      timestamp24h: '07:00',
      message: 'Match started!',
      tone: 'success',
    });

    // Pause / Resume during active match preserves frozen MM:SS
    refFlow.advance(60);
    refFlow.drainEvents();
    refFlow.pause();
    const pauseEv = refFlow.drainEvents().find((e) => e.code === 'match_paused')!;
    expect(
      formatOfficialRefereeEvent(pauseEv, {
        ...red3Live,
        stage: MatchStage.Paused,
        pausedFromStage: MatchStage.InProgress,
      })[0],
    ).toMatchObject({
      timestamp24h: '06:00',
      message: '官方暂停，比赛计时已冻结',
      tone: 'info',
    });
    refFlow.resume();
    const resumeEv = refFlow.drainEvents().find((e) => e.code === 'match_resumed')!;
    expect(formatOfficialRefereeEvent(resumeEv, red3Live)[0]).toMatchObject({
      timestamp24h: '06:00',
      message: '比赛已恢复',
      tone: 'success',
    });

    // 2. 7V7 Power Rune refresh (1:30), 3-min milestone (outpost stop + large rune + fortress), 4-min supply heal upgrade
    refFlow.advance(31); // t = 91s -> 1:30 small rune refresh
    const runeReadyEv = refFlow.drainEvents().find((e) => e.code === 'power_rune_ready')!;
    expect(formatOfficialRefereeEvent(runeReadyEv, red3Live)[0]).toMatchObject({
      message: '小能量机关已刷新可激活次数',
      tone: 'info',
    });

    // Trigger power rune activation -> broadcasts activating notice
    expect(refFlow.triggerPowerRune(3)).toBe(true);
    const runeActEv = refFlow.drainEvents().find((e) => e.code === 'power_rune_activating')!;
    expect(formatOfficialRefereeEvent(runeActEv, red3Live)[0]).toMatchObject({
      message: '我方正在激活小能量机关',
      tone: 'success',
    });
    expect(formatOfficialRefereeEvent(runeActEv, blue3Live)[0]).toMatchObject({
      message: '敌方正在激活小能量机关',
      tone: 'error',
    });

    refFlow.advance(90); // t = 181s -> crosses 3:00 milestone
    const m3Ev = refFlow.drainEvents().find((e) => e.code === 'match_milestone_3min')!;
    expect(formatOfficialRefereeEvent(m3Ev, red3Live)[0]).toMatchObject({
      timestamp24h: '04:00',
      message: '比赛满 3 分钟，前哨站停止旋转，大能量机关与敌方堡垒已开放',
      tone: 'info',
    });

    refFlow.advance(60); // t = 241s -> crosses 4:00 milestone
    const m4Ev = refFlow.drainEvents().find((e) => e.code === 'match_milestone_4min')!;
    expect(formatOfficialRefereeEvent(m4Ev, red3Live)[0]).toMatchObject({
      timestamp24h: '03:00',
      message: '比赛满 4 分钟，补给区脱战回血速率提升至 25%/s',
      tone: 'info',
    });

    // 3. First Blood + subsequent combat kill + non-combat destruction + Dual Yellow Card
    refFlow.applyRobotDamage(3, 103, 500); // First Blood!
    const fbEv = refFlow.drainEvents().find((e) => e.code === 'robot_destroyed')!;
    expect(formatOfficialRefereeEvent(fbEv, red3Live)[0]).toMatchObject({
      message: '红 3 步兵 击毁 蓝 3 步兵（第一滴血）',
      tone: 'success',
    });
    expect(formatOfficialRefereeEvent(fbEv, blue3Live)[0]).toMatchObject({
      message: '红 3 步兵 击毁 蓝 3 步兵（第一滴血）',
      tone: 'error',
    });
    expect(formatOfficialRefereeEvent(fbEv, enRedLive)[0]).toMatchObject({
      message: 'Red 3 Infantry destroyed Blue 3 Infantry (First Blood)',
      tone: 'success',
    });

    refFlow.applyRobotDamage(3, 104, 500); // Second kill -> no First Blood suffix
    const kill2Ev = refFlow.drainEvents().find((e) => e.code === 'robot_destroyed')!;
    expect(formatOfficialRefereeEvent(kill2Ev, red3Live)[0]).toMatchObject({
      message: '红 3 步兵 击毁 蓝 4 步兵',
      tone: 'success',
    });

    refFlow.executeRefereeCommand('yellow-both');
    const ybEv = refFlow.drainEvents().find((e) => e.code === 'yellow_both')!;
    expect(formatOfficialRefereeEvent(ybEv, red3Live)[0]).toMatchObject({
      message: '双方黄牌警告',
      tone: 'error',
    });
    expect(formatOfficialRefereeEvent(ybEv, enRedLive)[0]).toMatchObject({
      message: 'Both teams issued a yellow card warning',
      tone: 'error',
    });

    // 4. Outpost temporary destroy, capture, restore + Base <4000 4x respawn milestone + Dart gate + Match End
    const refTer = new RefereeEngine2027('rmuc2027_7v7', makeDeterministicRng());
    refTer.skipToStage(MatchStage.InProgress);
    refTer.drainEvents();

    // Blue captures Red outpost territory -> outpost_captured
    refTer.updateField(new Map([[103, { x: 11.2, y: 3.7, z: 0 }]]));
    refTer.advance(5.0);
    const outCapEv = refTer.drainEvents().find((e) => e.code === 'outpost_captured')!;
    expect(formatOfficialRefereeEvent(outCapEv, red3Live)[0]).toMatchObject({
      message: '我方前哨阵地已被敌方临时控制，基地失去无敌保护',
      tone: 'error',
    });
    expect(formatOfficialRefereeEvent(outCapEv, blue3Live)[0]).toMatchObject({
      message: '我方已临时控制敌方前哨阵地',
      tone: 'success',
    });

    // Red takes the point. The blue RFID lingers 2s, then 5s of uncontested red occupancy restores it.
    refTer.updateField(new Map([[3, { x: 11.2, y: 3.7, z: 0 }]]));
    refTer.advance(7.0);
    const outRestEv = refTer.drainEvents().find((e) => e.code === 'outpost_restored')!;
    expect(formatOfficialRefereeEvent(outRestEv, red3Live)[0]).toMatchObject({
      message: '我方已恢复前哨阵地完全控制',
      tone: 'success',
    });
    expect(formatOfficialRefereeEvent(outRestEv, blue3Live)[0]).toMatchObject({
      message: '敌方已恢复前哨阵地完全控制',
      tone: 'error',
    });

    // Sniper Peak first-time +300 XP -> terrain_leap_first (self-filtered!)
    refTer.updateField(new Map([[3, { x: 1.45, y: 12.12, z: 0 }]]));
    const leapEv = refTer.drainEvents().find((e) => e.code === 'terrain_leap_first')!;
    expect(formatOfficialRefereeEvent(leapEv, red3Live)[0]).toMatchObject({
      message: '首次占领制高点，获得 300 经验',
      tone: 'success',
    });
    expect(formatOfficialRefereeEvent(leapEv, red4Live)).toEqual([]); // self-filtered

    // Destroy Blue outpost -> outpost_destroyed_temporary
    refTer.applyOutpostDamage('blue', 1000, 3);
    const outDestEv = refTer.drainEvents().find((e) => e.code === 'outpost_destroyed_temporary')!;
    expect(formatOfficialRefereeEvent(outDestEv, red3Live)[0]).toMatchObject({
      message: '敌方前哨站被击毁，敌方前哨阵地转为临时控制',
      tone: 'success',
    });
    expect(formatOfficialRefereeEvent(outDestEv, blue3Live)[0]).toMatchObject({
      message: '我方前哨站被击毁，前哨阵地转为临时控制，基地失去无敌保护',
      tone: 'error',
    });

    // Blue base drops below 4000 HP -> base_low_hp_accel (fires once)
    refTer.applyBaseDamage('blue', 6500, 3);
    const lowHpEv = refTer.drainEvents().find((e) => e.code === 'base_low_hp_accel')!;
    expect(formatOfficialRefereeEvent(lowHpEv, red3Live)[0]).toMatchObject({
      message: '敌方基地血量低于 4000，敌方复活读条加速至 4 倍',
      tone: 'success',
    });
    expect(formatOfficialRefereeEvent(lowHpEv, blue3Live)[0]).toMatchObject({
      message: '我方基地血量低于 4000，复活读条加速至 4 倍',
      tone: 'error',
    });

    // Dart gate opened -> dart_gate_opened
    refTer.setDartGate('red', true);
    const dartEv = refTer.drainEvents().find((e) => e.code === 'dart_gate_opened')!;
    expect(formatOfficialRefereeEvent(dartEv, red3Live)[0]).toMatchObject({
      message: '我方飞镖发射站闸门已开启（30 秒窗口）',
      tone: 'success',
    });
    expect(formatOfficialRefereeEvent(dartEv, blue3Live)[0]).toMatchObject({
      message: '敌方飞镖发射站闸门已开启，请注意隐蔽',
      tone: 'error',
    });

    // Destroy Blue base -> match_end (Settlement stage -> 00:00 prefix!)
    refTer.applyBaseDamage('blue', 4000, 3);
    const endEv = refTer.drainEvents().find((e) => e.code === 'match_end')!;
    expect(formatOfficialRefereeEvent(endEv, { ...red3Live, stage: MatchStage.Settlement })[0]).toMatchObject({
      timestamp24h: '00:00',
      message: '比赛结束，红方获胜（敌方基地被摧毁）',
      tone: 'success',
    });
    expect(formatOfficialRefereeEvent(endEv, { ...blue3Live, stage: MatchStage.Settlement })[0]).toMatchObject({
      timestamp24h: '00:00',
      message: '比赛结束，红方获胜（敌方基地被摧毁）',
      tone: 'error',
    });
    expect(formatOfficialRefereeEvent(endEv, { ...enRedLive, stage: MatchStage.Settlement })[0]).toMatchObject({
      timestamp24h: '00:00',
      message: 'Match over: Red wins (Enemy Base Destroyed)',
      tone: 'success',
    });

    // 5. 3V3 Control Zone capture broadcast
    const refZone = new RefereeEngine2027('rmul2027_3v3', makeDeterministicRng());
    refZone.skipToStage(MatchStage.InProgress);
    refZone.drainEvents();
    refZone.setControlZoneOccupancy(2, true, false);
    refZone.advance(5.1);
    const czEv = refZone.drainEvents().find((e) => e.code === 'control_zone_captured')!;
    expect(formatOfficialRefereeEvent(czEv, red3Live)[0]).toMatchObject({
      message: '我方已占领中央控制区',
      tone: 'success',
    });
    expect(formatOfficialRefereeEvent(czEv, blue3Live)[0]).toMatchObject({
      message: '敌方已占领中央控制区',
      tone: 'error',
    });
    expect(formatOfficialRefereeEvent(czEv, specLive)[0]).toMatchObject({
      message: '红方已占领中央控制区',
      tone: 'info',
    });

    // 6. Base shield toggle, Dart hit, all Terrain Leap variants, Draw/Aborted/Manual match end, and BOT box non-injection
    refTer.setBaseShield('red', true);
    const shieldOnEv = refTer.drainEvents().find((e) => e.code === 'base_shield_changed')!;
    expect(formatOfficialRefereeEvent(shieldOnEv, red3Live)[0]).toMatchObject({
      message: '红方基地无敌护盾已开启',
      tone: 'success',
    });
    expect(formatOfficialRefereeEvent(shieldOnEv, enRedLive)[0]).toMatchObject({
      message: 'Red Base shield enabled',
      tone: 'success',
    });

    const dartHitEv = { seq: 70, timestampSec: 120, code: 'dart_hit', message: '红方飞镖命中前哨站', targetTeam: 0 as const };
    expect(formatOfficialRefereeEvent(dartHitEv, red3Live)[0]).toMatchObject({
      timestamp24h: '02:00',
      message: '我方飞镖命中敌方前哨站',
      tone: 'success',
    });
    expect(formatOfficialRefereeEvent(dartHitEv, blue3Live)[0]).toMatchObject({
      timestamp24h: '02:00',
      message: '敌方飞镖命中我方前哨站',
      tone: 'error',
    });

    for (const [msg, expectedZh, expectedEn] of [
      ['[#3] 首次跨越公路成功，获得 300 经验', '首次跨越公路成功，获得 300 经验', 'First Road Leap bonus: +300 XP'],
      ['[#3] 首次跨越高地成功，获得 300 经验', '首次跨越高地成功，获得 300 经验', 'First High Ground Leap bonus: +300 XP'],
      ['[#3] 首次穿越隧道成功，获得 300 经验', '首次穿越隧道成功，获得 300 经验', 'First Tunnel Passage bonus: +300 XP'],
      ['[#3] 首次跨越隧道成功，获得 300 经验', '首次跨越隧道成功，获得 300 经验', 'First Tunnel Leap bonus: +300 XP'],
    ] as const) {
      const ev = { seq: 71, timestampSec: 200, code: 'terrain_leap_first', message: msg, targetTeam: 1 as const };
      expect(formatOfficialRefereeEvent(ev, red3Live)[0]?.message).toBe(expectedZh);
      expect(formatOfficialRefereeEvent(ev, enRedLive)[0]?.message).toBe(expectedEn);
    }

    const refDraw = new RefereeEngine2027('rmul2027_1v1');
    refDraw.skipToStage(MatchStage.InProgress);
    refDraw.drainEvents();
    refDraw.abortMatch();
    const abortEv = refDraw.drainEvents().find((e) => e.code === 'match_end')!;
    expect(formatOfficialRefereeEvent(abortEv, { ...red3Live, stage: MatchStage.Settlement })[0]).toMatchObject({
      timestamp24h: '00:00',
      message: '比赛已中止',
      tone: 'info',
    });
    expect(
      formatOfficialRefereeEvent(
        { seq: 80, timestampSec: 0, code: 'match_end', message: '比赛结束，双方平局', targetTeam: 0 },
        { ...enRedLive, stage: MatchStage.Settlement },
      )[0],
    ).toMatchObject({
      timestamp24h: '00:00',
      message: 'Match over: Draw',
      tone: 'info',
    });

    // 7. Bilingual seat login/logout notices & BOT ticker keeps clean 0x0301 payloads without fake 00:00
    expect(formatSeatLoginNotice({ isSpectator: false, displayName: 'Alex', robotId: 3, language: 'zh-CN' })).toBe(
      'Alex 已登录 红 3 步兵',
    );
    expect(formatSeatLoginNotice({ isSpectator: false, displayName: 'Alex', robotId: 103, language: 'en-US' })).toBe(
      'Alex logged into Blue 3 Infantry',
    );
    expect(formatSeatLoginNotice({ isSpectator: true, robotId: 0, language: 'zh-CN' })).toBe(
      '已登出战车 · 返回观战席',
    );
    expect(formatSeatLoginNotice({ isSpectator: true, robotId: 0, language: 'en-US' })).toBe(
      'Logged out · Returned to Spectator',
    );

    const botHtml = renderToStaticMarkup(
      React.createElement(BottomLeftStatusPanel, {
        robot: makeRobot({ robotId: 3, team: 'red' }),
        snapshot: makeSnapshot({ stage: MatchStage.NotStarted, phaseRemainingSeconds: 0 }),
        notices: [{ id: 's1', timestamp24h: '', message: '进入准备阶段', tone: 'info' }],
        robotNotices: [{ id: 'b1', timestamp24h: '', message: '0x0301 SYNC OK', tone: 'info' }],
      }),
    );
    expect(botHtml).toContain('data-log-clock="true">00:00 </span><span class="min-w-0 truncate">进入准备阶段</span>');
    expect(botHtml).toContain('<span class="min-w-0 truncate">0x0301 SYNC OK</span>');
    expect(botHtml).not.toContain('00:00 </span><span class="min-w-0 truncate">0x0301 SYNC OK</span>');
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
