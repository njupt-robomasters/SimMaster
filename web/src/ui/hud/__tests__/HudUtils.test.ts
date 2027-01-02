import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  MatchStage,
  type MatchRobotSnapshot,
  type MatchSnapshot,
  type SightGraphicPrimitive,
} from '@/contracts';
import { ArenaHudRoot } from '../ArenaHudRoot';
import { RefereeBuffKind, RefereeBuffSource, RefereeTerritoryKind } from '@/sim/referee/RuleSet2027';
import { resolveFortressState } from '../scoreboard/scoreboardHelpers';
import { fortressStatus } from '../utils/minimapMath';
import { formatReticleTelemetry } from '../HeatReticleCanvas';
import { MatchStartOverlay } from '../MatchStartOverlay';
import { PowerRuneHudCluster } from '../overlays/PowerRuneHudCluster';
import { PenaltyScreen } from '../PenaltyScreen';
import { OfficialRobotRosterCardItem } from '../scoreboard/RobotRosterCardItem';
import { OfficialEconomyFortressBarSvg, OfficialOutpostRing } from '../scoreboard/ScoreboardPlatesSvg';
import { OfficialMouseInputStrip, filterOfficialControlInput } from '@/ui/arena/OfficialMouseInputStrip';
import {
  CUSTOM_UI_BLUE_PRIMARY,
  CUSTOM_UI_PALETTE,
  HUD_VIRTUAL_HEIGHT,
  computeAmmoQuotaStatus,
  computeExpArcPath,
  computeExpProgress,
  computeHudScale,
  computeImmediateRespawnCost,
  computeLargeRuneTableStats,
  baseZonePixels,
  computeMinimapFieldRect,
  RMUC_7V7_STRUCTURES,
  computeModuleStatus11,
  computeRemoteHealthCost,
  computeScoreboardEditBounds,
  computeSupplyStepper,
  computeVirtualViewportTransform,
  customUiArcPoint,
  customUiToCanvasPoint,
  derive3v3ControlZones,
  filterVisibleRobotsForMinimap,
  formatMatchClock,
  formatOfficialBuffItems,
  formatRenderBackendBadge,
  formatRttMs,
  getArenaDimensions,
  getCustomUiColor,
  getRosterForArena,
  getWinReasonInfo,
  isUrgentCountdown,
  minimapPixelToWorld,
  resolveSettlementMvpRobotId,
  sortCustomUiGraphics,
  worldToMinimapPixel,
  worldYawToMinimapAngleRad,
  yawFromQuatZUp,
} from '../hudUtils';
import type { MinimapRobotPose } from '../hudTypes';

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
    sequence: 12,
    resetSequence: 1,
    arenaId: 'rmuc2027_7v7',
    stage: MatchStage.InProgress,
    phaseRemainingSeconds: 255,
    elapsedSeconds: 165,
    redGold: 850,
    blueGold: 620,
    redBaseHp: 9200,
    blueBaseHp: 7800,
    redOutpostHp: 1000,
    blueOutpostHp: 450,
    redScore: 1,
    blueScore: 0,
    redControl: 120,
    blueControl: 80,
    winnerTeam: 0,
    winReasonCode: 0,
    currentRound: 1,
    totalRounds: 3,
    robots: [makeRobot({ robotId: 3, team: 'red' }), makeRobot({ robotId: 103, team: 'blue' })],
    territories: [],
    rune: {
      angleRad: 0.3,
      direction: 1,
      redStage: 0,
      blueStage: 0,
      redLitMask: 0b00111,
      blueLitMask: 0b00001,
      redRemainingSec: 0,
      blueRemainingSec: 0,
      isLarge: false,
      isStopped: false,
    },
    customUiGraphics: [],
    muzzleSpeedMps: 23.8,
    ...overrides,
  };
}

describe('Continuous 1920x1080 HUD scaling', () => {
  it('computes exact scale across 1280x720, 1920x1080, small, and 4K viewports', () => {
    expect(computeHudScale(1920, 1080)).toBeCloseTo(1, 5);
    expect(computeHudScale(1280, 720)).toBeCloseTo(1280 / 1920, 5);
    expect(computeHudScale(640, 360)).toBe(0.5); // clamped floor
    expect(computeHudScale(7680, 4320)).toBe(2.0); // clamped ceiling
  });
});

describe('Minimap coordinate mapping (Z-up meters <-> pixels)', () => {
  it.each(['red', 'blue'] as const)('separates %s base control, defense, retained capture and armor opening', team => {
    const snapshot = makeSnapshot({ territories: [{
      team, kind: RefereeTerritoryKind.Base, fullOwner: team, temporaryOwner: team,
      captureProgressSeconds: 2, fullControlProgressSeconds: 0, highGroundHolder: 'none',
    }] });
    expect(resolveFortressState(snapshot, team)).toBe('neutral');
    const defender = snapshot.robots.find(r => r.team === team)!;
    defender.buffs.push({ kind: RefereeBuffKind.Defense, sourceCode: RefereeBuffSource.Fortress,
      isSustainedActive: true, value: 0.5, remainingSeconds: 2, totalSeconds: 2 });
    expect(resolveFortressState(snapshot, team)).toBe('occupied');
    const attacker = snapshot.robots.find(r => r.team !== team)!;
    attacker.captureSeconds = 6;
    attacker.captureHoldSeconds = 2;
    attacker.activeZoneMask = 0;
    expect(resolveFortressState(snapshot, team)).toBe('contested');
    expect(fortressStatus(snapshot, team)).toMatchObject({ holding: true, progress: 0.6 });
    attacker.captureSeconds = 0;
    snapshot.openBaseMask = team === 'red' ? 1 : 2;
    expect(fortressStatus(snapshot, team)).toMatchObject({ open: true, progress: 1 });
    expect(resolveFortressState(snapshot, attacker.team)).toBe('neutral');
  });

  it('maps Red (0, y) left, Blue (W, y) right, and +Y upward on RMUC 7v7', () => {
    const rect = computeMinimapFieldRect(400, 240, 'rmuc2027_7v7', 10);
    const dims = getArenaDimensions('rmuc2027_7v7');
    expect(dims).toEqual({ widthM: 28, depthM: 15 });

    const redBase = worldToMinimapPixel(RMUC_7V7_STRUCTURES.redBase.x, RMUC_7V7_STRUCTURES.redBase.y, 'rmuc2027_7v7', rect);
    const blueBase = worldToMinimapPixel(RMUC_7V7_STRUCTURES.blueBase.x, RMUC_7V7_STRUCTURES.blueBase.y, 'rmuc2027_7v7', rect);
    const center = worldToMinimapPixel(14, 7.5, 'rmuc2027_7v7', rect);
    const redOutpost = worldToMinimapPixel(10.9, 3.636, 'rmuc2027_7v7', rect);
    const blueOutpost = worldToMinimapPixel(17.1, 11.364, 'rmuc2027_7v7', rect);

    expect(redBase.x).toBeLessThan(center.x);
    expect(blueBase.x).toBeGreaterThan(center.x);
    expect(redBase.y).toBeCloseTo(center.y, 4);
    expect(blueBase.y).toBeCloseTo(center.y, 4);
    expect(redOutpost.x).toBeLessThan(center.x);
    expect(redOutpost.y).toBeGreaterThan(center.y);
    expect(blueOutpost.x).toBeGreaterThan(center.x);
    expect(blueOutpost.y).toBeLessThan(center.y);
  });

  it('aligns the two distinct base outlines with the 1344×720 STEP map at 48 px per metre', () => {
    const map = computeMinimapFieldRect(1344, 720, 'rmuc2027_7v7', 0);
    expect(map.scale).toBe(48);
    const red = baseZonePixels('red', map), blue = baseZonePixels('blue', map);
    expect(red).toHaveLength(10);
    expect(blue).toHaveLength(10);
    expect(red[0].x).toBeCloseTo(258.87, 1);
    expect(red[0].y).toBeCloseTo(313.06, 1);
    expect(blue[0].x).toBeCloseTo(1083.84, 1);
    expect(blue[0].y).toBeCloseTo(402.27, 1);
    for (const [w, h, exact] of [[400, 214, false], [756, 405, true]] as const) {
      const rect = computeMinimapFieldRect(w, h, 'rmuc2027_7v7');
      if (exact) {
        expect(rect).toMatchObject({ x: 0, y: 0, width: w, height: h });
      } else {
        expect(rect.width / rect.height).toBeCloseTo(28 / 15, 6);
      }
      for (const point of Object.values(RMUC_7V7_STRUCTURES)) {
        const px = worldToMinimapPixel(point.x, point.y, 'rmuc2027_7v7', rect);
        const back = minimapPixelToWorld(px.x, px.y, 'rmuc2027_7v7', rect);
        expect(back.x).toBeCloseTo(point.x, 8);
        expect(back.y).toBeCloseTo(point.y, 8);
      }
      const edge = baseZonePixels('red', rect)[0];
      expect(minimapPixelToWorld(edge.x, edge.y, 'rmuc2027_7v7', rect).x).toBeCloseTo(5.39308, 5);
    }
  });

  it('round-trips worldToMinimapPixel <-> minimapPixelToWorld across all arenas', () => {
    const arenas = ['rmuc2027_7v7', 'rmul2027_3v3', 'rmul2027_1v1', 'lab_flat'] as const;
    for (const arenaId of arenas) {
      const rect = computeMinimapFieldRect(396, 226, arenaId, 5);
      const samples = arenaId === 'lab_flat'
        ? [
          { x: 0, y: 0 },
          { x: 1.5, y: -1.2 },
          { x: -2.1, y: 1.8 },
        ]
        : [
          { x: 0, y: 0 },
          { x: 1.5, y: 1.2 },
          { x: 3.1, y: 3.8 },
        ];
      for (const s of samples) {
        const px = worldToMinimapPixel(s.x, s.y, arenaId, rect);
        const world = minimapPixelToWorld(px.x, px.y, arenaId, rect);
        expect(world.x).toBeCloseTo(s.x, 4);
        expect(world.y).toBeCloseTo(s.y, 4);
      }
    }
  });

  it('clamps out-of-bounds minimap clicks cleanly to arena dimensions', () => {
    const rect = computeMinimapFieldRect(300, 200, 'rmul2027_1v1', 6);
    const bottomLeft = minimapPixelToWorld(-500, 9999, 'rmul2027_1v1', rect);
    expect(bottomLeft.x).toBe(0);
    expect(bottomLeft.y).toBe(0);
    const topRight = minimapPixelToWorld(9999, -500, 'rmul2027_1v1', rect);
    expect(topRight.x).toBe(5);
    expect(topRight.y).toBe(5);
  });

  it('extracts Z-up quaternion yaw and maps heading into minimap screen angle', () => {
    const q = { x: 0, y: 0, z: Math.SQRT1_2, w: Math.SQRT1_2 };
    const yaw = yawFromQuatZUp(q);
    expect(yaw).toBeCloseTo(Math.PI / 2, 5);

    expect(worldYawToMinimapAngleRad(0)).toBeCloseTo(0, 5);
    expect(worldYawToMinimapAngleRad(Math.PI / 2)).toBeCloseTo(-Math.PI / 2, 5);
  });
});

describe('Minimap fairness visibility filtering', () => {
  const sampleRobots: MinimapRobotPose[] = [
    { robotId: 1, team: 'red', x: 5, y: 0, yawRad: 0, isAlive: true, isLocalPlayer: true },
    { robotId: 3, team: 'red', x: 3, y: 2, yawRad: 0, isAlive: true },
    { robotId: 101, team: 'blue', x: -5, y: 0, yawRad: Math.PI, isAlive: true },
    { robotId: 103, team: 'blue', x: -2, y: -1, yawRad: Math.PI, isAlive: true },
  ];

  it('hides enemy markers when assistInfoEnhanced is false (1:1 official client)', () => {
    expect(filterVisibleRobotsForMinimap(sampleRobots, 'red', false).map((r) => r.robotId)).toEqual([3, 1]);
    expect(filterVisibleRobotsForMinimap(sampleRobots, 'blue', false).map((r) => r.robotId)).toEqual([101, 103]);
  });

  it('stacks destroyed robots below living robots and the local player above all', () => {
    const poses = sampleRobots.map(r => ({ ...r, isAlive: r.robotId !== 103 }));
    expect(filterVisibleRobotsForMinimap(poses, 'red', true).map(r => r.robotId)).toEqual([103, 3, 101, 1]);
    expect(poses[0].robotId).toBe(1);
  });

  it('assistInfoEnhanced=true and spectator mode always show both teams', () => {
    expect(filterVisibleRobotsForMinimap(sampleRobots, 'red', true)).toHaveLength(4);
    expect(filterVisibleRobotsForMinimap(sampleRobots, 'spectator', false)).toHaveLength(4);
    expect(filterVisibleRobotsForMinimap(sampleRobots, 'spectator', true)).toHaveLength(4);
  });
});

describe('Custom UI 0x0301 color, layer sorting & coordinate transforms', () => {
  it('supports all 9 official colors with blue-team override on index 0', () => {
    expect(CUSTOM_UI_PALETTE).toHaveLength(9);
    expect(getCustomUiColor(0, false)).toBe('#FF4949');
    expect(getCustomUiColor(0, true)).toBe(CUSTOM_UI_BLUE_PRIMARY);
    expect(getCustomUiColor(6, true)).toBe('#44ECF1');
    expect(getCustomUiColor(8, false)).toBe('#FFFFFF');
    expect(getCustomUiColor(-5, false)).toBe('#FF4949');
    expect(getCustomUiColor(99, false)).toBe('#FFFFFF');
  });

  it('sorts primitives strictly by layer ascending with deterministic name tie-break', () => {
    const make = (name: number, layer: number): SightGraphicPrimitive => ({
      name,
      layer,
      type: 0,
      color: 0,
      width: 2,
      x: 0,
      y: 0,
      endX: 10,
      endY: 10,
      radius: 0,
      startAngle: 0,
      endAngle: 0,
      fontSize: 0,
      text: '',
    });
    const sorted = sortCustomUiGraphics([make(30, 5), make(10, 2), make(5, 2), make(1, 9)]);
    expect(sorted.map((g) => `${g.layer}:${g.name}`)).toEqual(['2:5', '2:10', '5:30', '9:1']);
  });

  it('converts virtual 1920x1080 bottom-left coordinates and clockwise arc endpoints', () => {
    expect(customUiToCanvasPoint(100, 0)).toEqual({ x: 100, y: HUD_VIRTUAL_HEIGHT });
    expect(customUiToCanvasPoint(960, 540)).toEqual({ x: 960, y: 540 });

    const top = customUiArcPoint(100, 200, 50, 40, 0);
    expect(top.x).toBeCloseTo(100, 4);
    expect(top.y).toBeCloseTo(160, 4);
    const right = customUiArcPoint(100, 200, 50, 40, 90);
    expect(right.x).toBeCloseTo(150, 4);
    expect(right.y).toBeCloseTo(200, 4);
  });

  it('computes uniform letterboxed viewport transform for arbitrary aspect ratios', () => {
    const wide = computeVirtualViewportTransform(2560, 1080);
    expect(wide.scale).toBeCloseTo(1, 4);
    expect(wide.offsetX).toBeCloseTo(320, 4);
    expect(wide.offsetY).toBeCloseTo(0, 4);
  });
});

describe('EXP arc math & 2-Row 11-Item OfficialModuleStatusStrip flags', () => {
  it('computes exact 2027 EXP thresholds, ratio, label, and SVG arc path', () => {
    const lv1Zero = computeExpProgress(1, 0);
    expect(lv1Zero.currentThreshold).toBe(0);
    expect(lv1Zero.nextThreshold).toBe(550);
    expect(lv1Zero.ratio).toBe(0);
    expect(lv1Zero.label).toBe('Lv.1 经验 0/550');

    const lv2Mid = computeExpProgress(2, 825);
    expect(lv2Mid.currentThreshold).toBe(550);
    expect(lv2Mid.nextThreshold).toBe(1100);
    expect(lv2Mid.ratio).toBeCloseTo(0.5, 4);
    expect(lv2Mid.label).toBe('Lv.2 经验 825/1100');

    const lv10Max = computeExpProgress(10, 5200);
    expect(lv10Max.ratio).toBe(1);
    expect(lv10Max.label).toBe('Lv.10 经验 5200');

    expect(computeExpArcPath(57.5, 55.5, 51.4, 0)).toBe('');
    const halfArc = computeExpArcPath(57.5, 55.5, 51.4, 0.5);
    expect(halfArc).toMatch(/^M [\d.-]+ [\d.-]+ A 51\.40 51\.40 0 0 1 [\d.-]+ [\d.-]+$/);
  });

  it('produces official dynamic module lamps, keeps 自定义客户端, strict RFID green/red, and yellow warning states', () => {
    const infantry = makeRobot({
      robotId: 3,
      rfidMask1: 0b100,
      chassisCutSeconds: 2.5,
      isHeatLocked: true,
    });
    const items = computeModuleStatus11(infantry, { customUiGraphics: [], arenaId: 'rmuc2027_7v7' });
    expect(items).toHaveLength(11);
    expect(items.filter((i) => i.row === 0).map((i) => i.label)).toEqual([
      '机器人',
      '遥控器',
      '自定义客户端',
      '图传',
      'RFID识别',
    ]);
    expect(items.filter((i) => i.row === 1).map((i) => i.label)).toEqual([
      '模块',
      'UWB',
      'Marker',
      '底盘',
      '云台',
      '17mm电源',
    ]);

    // RFID strictly emits 'online' | 'offline' (NEVER 'active')
    expect(items.find((i) => i.key === 'rfid')?.state).toBe('online');
    expect(items.find((i) => i.key === 'rfid')?.online).toBe(true);
    expect(items.find((i) => i.key === 'chassis')?.state).toBe('fault');
    expect(items.find((i) => i.key === 'shooter')?.state).toBe('fault');
    expect(items.find((i) => i.key === 'customClient')?.online).toBe(false);
    expect(items.find((i) => i.key === 'marker')?.online).toBe(false);

    const noRfid = computeModuleStatus11(makeRobot({ robotId: 3, rfidMask1: 0, rfidMask2: 0 }), {
      customUiGraphics: [],
    });
    expect(noRfid.find((i) => i.key === 'rfid')?.state).toBe('offline');

    // Heavy/Hero slot 1 -> 42mm电源
    const heroItems = computeModuleStatus11(makeRobot({ robotId: 101 }), { customUiGraphics: [] });
    expect(heroItems.find((i) => i.key === 'shooter')?.label).toBe('42mm电源');

    // 3V3 hides UWB & Marker
    const items3v3 = computeModuleStatus11(makeRobot({ robotId: 3 }), {
      customUiGraphics: [],
      arenaId: 'rmul2027_3v3',
    });
    expect(items3v3.filter((i) => i.row === 1).map((i) => i.label)).toEqual([
      '模块',
      '底盘',
      '云台',
      '17mm电源',
    ]);

    // Engineer (slot 2) hides 17mm/42mm电源
    const engineerItems = computeModuleStatus11(makeRobot({ robotId: 2 }), {
      customUiGraphics: [],
      arenaId: 'rmuc2027_7v7',
    });
    expect(engineerItems.find((i) => i.key === 'shooter')).toBeUndefined();

    // Aerial (slot 6) replaces RFID识别 with 激光检测模块
    const aerialItems = computeModuleStatus11(makeRobot({ robotId: 6 }), {
      customUiGraphics: [],
      arenaId: 'rmuc2027_7v7',
    });
    expect(aerialItems.find((i) => i.key === 'rfid')?.label).toBe('激光检测模块');

    // Degraded VTM (2..10 Mbps) & module fault emit official yellow 'warning' state
    const degradedItems = computeModuleStatus11(
      makeRobot({ robotId: 3 }),
      { customUiGraphics: [], arenaId: 'rmuc2027_7v7' },
      { videoRateMbps: 6, modulesWarning: true },
    );
    expect(degradedItems.find((i) => i.key === 'video')?.state).toBe('warning');
    expect(degradedItems.find((i) => i.key === 'video')?.online).toBe(true);
    expect(degradedItems.find((i) => i.key === 'modules')?.state).toBe('warning');

    const offlineVtmItems = computeModuleStatus11(
      makeRobot({ robotId: 3 }),
      { customUiGraphics: [] },
      { videoRateMbps: 1.2 },
    );
    expect(offlineVtmItems.find((i) => i.key === 'video')?.state).toBe('offline');
  });
});

describe('5-Group Large Power Rune table, Supply Stepper & Remote Exchange math', () => {
  it('computes 5-group large rune hits, total score, average ring, and excluded rings', () => {
    const stats = computeLargeRuneTableStats([10, 9, 8, -1, 7, 0, 0, 0, 0, 0], 2, 4);
    expect(stats.hits).toBe(4);
    expect(stats.totalScore).toBe(34);
    expect(stats.average).toBeCloseTo(8.5, 4);
    expect(stats.excludedRingsText).toBe('1 2 3');
    expect(stats.rows).toHaveLength(5);
    expect(stats.rows[0].state).toBe('completed');
    expect(stats.rows[1].state).toBe('completed');
    expect(stats.rows[2].state).toBe('current');
    expect(stats.rows[3].state).toBe('pending');
    expect(stats.rows[1].hit2).toBe(-1);

    const min1 = computeLargeRuneTableStats([], 0, 1);
    expect(min1.excludedRingsText).toBe('—');
    expect(min1.average).toBe(0);
  });

  it('clamps O-key supply stepper increments and computes dynamic H-key remote HP cost', () => {
    expect(computeSupplyStepper(50, 100, 420)).toBe(150);
    expect(computeSupplyStepper(50, -100, 420)).toBe(10);
    expect(computeSupplyStepper(50, 'max', 425)).toBe(420);
    expect(computeSupplyStepper(250, 'clear', 425)).toBe(10);
    expect(computeSupplyStepper(50, 50, 80)).toBe(80);

    // Remote Health Cost: 50 + ceil((elapsed/60)*20)
    expect(computeRemoteHealthCost(0)).toBe(50);
    expect(computeRemoteHealthCost(60)).toBe(70);
    expect(computeRemoteHealthCost(180)).toBe(110);
  });

  it('formats scoreboard edit bounds accurately per arena mode', () => {
    const s7 = makeSnapshot({ arenaId: 'rmuc2027_7v7', redBaseHp: 9000, redGold: 800 });
    expect(computeScoreboardEditBounds('red-base-hp', s7)).toMatchObject({ max: 10000, step: 200, current: 9000 });
    expect(computeScoreboardEditBounds('red-gold', s7)).toMatchObject({ max: 99999, step: 100, current: 800 });

    expect(computeScoreboardEditBounds('blue-outpost-hp', s7).step).toBe(200);
    expect(computeScoreboardEditBounds('blue-control', s7)).toMatchObject({ max: Infinity, step: 0 });
    const s3 = makeSnapshot({ arenaId: 'rmul2027_3v3', redControl: 450 });
    expect(computeScoreboardEditBounds('red-base-hp', s3)).toMatchObject({ max: 600, step: 0, current: 450 });

    const s1 = makeSnapshot({ arenaId: 'rmul2027_1v1', robots: [makeRobot({ robotId: 3, hp: 160, maxHp: 200 })] });
    expect(computeScoreboardEditBounds('red-base-hp', s1)).toMatchObject({ max: 200, step: 20, current: 160 });
  });
});

describe('Official Buff formatting, 3V3 Control Zones, Settlement & Roster helpers', () => {
  it('prioritizes strength, active occupancy and then remaining time for equal-strength effects', () => {
    const robot = makeRobot({ coolingRate: 20, buffs: [
      { kind: 0, value: 0.5, remainingSeconds: 1.8, totalSeconds: 2 },
      { kind: 0, value: 0.5, remainingSeconds: 21, totalSeconds: 30 },
      { kind: 0, value: 0.25, remainingSeconds: 2, totalSeconds: 2, isSustainedActive: true },
      { kind: 1, value: 10, remainingSeconds: 1, totalSeconds: 2, isSustainedActive: true },
      { kind: 2, value: 1.5, remainingSeconds: 50, totalSeconds: 60 },
      { kind: 3, value: 10, remainingSeconds: 1, totalSeconds: 2, isSustainedActive: true },
    ] });
    const items = formatOfficialBuffItems(robot);
    expect(items.find((b) => b.icon === 'defense')).toMatchObject({ valueText: '50%', remainingSeconds: 21 });
    expect(items.find((b) => b.icon === 'healing')).toMatchObject({ sustained: true, remainingSeconds: 2 });
    expect(items.find((b) => b.icon === 'cooling')).toMatchObject({ sustained: true, valueText: '+10/s' });
  });

  it('nets Defense vs Vulnerability and formats official circular buff strip items (with leading minus on Vulnerability)', () => {
    const robot = makeRobot({
      invulnerableSeconds: 4.2,
      ammoReserve: 120,
      buffs: [
        { kind: 0, value: 0.5, remainingSeconds: 10, totalSeconds: 20 }, // Defense 50%
        { kind: 5, value: 0.2, remainingSeconds: 8, totalSeconds: 10 }, // Vulnerability 20% -> net Defense 30%
        { kind: 4, value: 2.0, remainingSeconds: 15, totalSeconds: 45 }, // Attack x2
        { kind: 2, value: 3.0, remainingSeconds: 12, totalSeconds: 30 }, // Cooling x3
      ],
    });
    const buffs = formatOfficialBuffItems(robot);
    expect(buffs.find((b) => b.icon === 'invincible')?.valueText).toBe('5s');
    expect(buffs.find((b) => b.icon === 'reserve')?.valueText).toBe('120');
    expect(buffs.find((b) => b.icon === 'defense')?.valueText).toBe('30%');
    expect(buffs.find((b) => b.icon === 'attack')?.valueText).toBe('×2');
    expect(buffs.find((b) => b.icon === 'cooling')?.valueText).toBe('×3');

    // Vulnerability (`易伤`) includes leading minus sign (`-15%`, `-25%`, `-100%`)
    const vuln15 = formatOfficialBuffItems(
      makeRobot({ buffs: [{ kind: 5, value: 0.15, remainingSeconds: 8, totalSeconds: 10 }] }),
    );
    expect(vuln15.find((b) => b.icon === 'vulnerability')).toMatchObject({
      valueText: '-15%',
      detail: '易伤减益 · -15% · 8s',
    });

    const vuln25Net = formatOfficialBuffItems(
      makeRobot({
        buffs: [
          { kind: 0, value: 0.25, remainingSeconds: 10, totalSeconds: 20 },
          { kind: 5, value: 0.5, remainingSeconds: 6, totalSeconds: 10 },
        ],
      }),
    );
    expect(vuln25Net.find((b) => b.icon === 'vulnerability')?.valueText).toBe('-25%');

    const vuln100 = formatOfficialBuffItems(
      makeRobot({ buffs: [{ kind: 5, value: 1.0, remainingSeconds: 2, totalSeconds: 2 }] }),
    );
    expect(vuln100.find((b) => b.icon === 'vulnerability')?.valueText).toBe('-100%');
  });

  it('derives 3V3 control zones and official 7v7/lab roster slots with 重装 slot 1', () => {
    const r7 = getRosterForArena('rmuc2027_7v7', 'blue');
    expect(r7.map((s) => s.slotNumber)).toEqual([1, 3, 4, 6, 7]);
    expect(r7[0].roleLabel).toBe('重装');

    const zones = derive3v3ControlZones(makeSnapshot({ arenaId: 'rmul2027_3v3' }));
    expect(zones.map((z) => z.title)).toEqual(['红方高地', '中央控制区', '蓝方高地']);

    const mvp = resolveSettlementMvpRobotId(
      [makeRobot({ robotId: 3, team: 'red', damageDealt: 400, kills: 1 }), makeRobot({ robotId: 4, team: 'red', damageDealt: 900, kills: 2 })],
      1,
    );
    expect(mvp).toBe(4);
  });

  it('formats all 16 official MatchWinReasonCode values with Chinese/English descriptions', () => {
    for (let code = 0; code <= 15; code++) {
      const info = getWinReasonInfo(code);
      expect(info.code).toBe(code);
      expect(info.labelZh.length).toBeGreaterThan(0);
      expect(info.labelEn.length).toBeGreaterThan(0);
    }
    expect(getWinReasonInfo(1).labelZh).toBe('敌方基地被摧毁');
    expect(getWinReasonInfo(12).isDraw).toBe(true);
    expect(getWinReasonInfo(13).isAborted).toBe(true);
    expect(getWinReasonInfo(999).labelEn).toBe('Match Complete');
  });

  it('formats official M:SS clock, FREE roam mode, and 10s urgent countdown threshold', () => {
    expect(formatMatchClock(420)).toBe('7:00');
    expect(formatMatchClock(65.2)).toBe('1:06');
    expect(formatMatchClock(10)).toBe('0:10');
    expect(formatMatchClock(-3)).toBe('0:00');
    expect(formatMatchClock(999, true, MatchStage.InProgress)).toBe('FREE');
    expect(formatMatchClock(15, true, MatchStage.SelfCheck)).toBe('0:15');

    expect(isUrgentCountdown(MatchStage.Countdown5s, 5)).toBe(true);
    expect(isUrgentCountdown(MatchStage.InProgress, 10)).toBe(true);
    expect(isUrgentCountdown(MatchStage.InProgress, 9.4)).toBe(true);
    expect(isUrgentCountdown(MatchStage.InProgress, 10.1)).toBe(false);
    expect(isUrgentCountdown(MatchStage.InProgress, 29.9)).toBe(false);
    expect(isUrgentCountdown(MatchStage.InProgress, 120)).toBe(false);
  });

  it('computes official immediate respawn cost and 1000-round ammo quota', () => {
    expect(computeImmediateRespawnCost(0, 1)).toBe(20);
    expect(computeImmediateRespawnCost(60, 3)).toBe(140);
    expect(computeImmediateRespawnCost(125, 5)).toBe(340);

    const quota = computeAmmoQuotaStatus(300, 1000);
    expect(quota.used).toBe(300);
    expect(quota.remaining).toBe(700);
    expect(quota.ratio).toBeCloseTo(0.7, 4);
    expect(computeAmmoQuotaStatus(100, 100)).toEqual({ used: 100, remaining: 0, total: 100, ratio: 0 });
  });

  it('formats render backend badge labels and RTT floor consistently', () => {
    expect(formatRenderBackendBadge('three-webgpu')).toBe('Three.js · WebGPU');
    expect(formatRenderBackendBadge('three-webgl2')).toBe('Three.js · WebGL2');
    expect(formatRenderBackendBadge('render-shm', 'D3D12')).toBe('光追渲染器 · D3D12');
    expect(formatRenderBackendBadge('render-shm', 'Render · D3D12')).toBe('光追渲染器 · D3D12');
    expect(formatRttMs(0.4)).toBe('<1 ms');
    expect(formatRttMs(42.7)).toBe('43 ms');
    expect(formatRttMs(undefined)).toBe('-- ms');
  });
});

describe('ArenaHudRoot & New Overlays SSR smoke tests', () => {
  it('renders 1:1 2027 HUD, SYS/BOT feeds, 11-item LEDs, Large Rune table, O-key Supply, Delivery & Settlement', () => {
    const red3 = makeRobot({
      robotId: 3,
      team: 'red',
      hp: 180,
      maxHp: 200,
      level: 3,
      experience: 1400,
      ammoRemaining: 20,
      ammoReserve: 100,
      currentHeat: 75,
      heatLimit: 100,
      chassisPowerWatts: 48,
      chassisPowerLimitWatts: 50,
      superCapEnergyRatio: 0.62,
      chassisCutSeconds: 3.2,
      yellowCards: 1,
      damageDealt: 420,
      kills: 2,
      rfidMask1: 1,
      buffs: [{ kind: 0, value: 0.5, remainingSeconds: 8, totalSeconds: 10 }],
    });
    const blue3 = makeRobot({
      robotId: 103,
      team: 'blue',
      hp: 120,
      maxHp: 200,
      level: 2,
      isOnline: false,
      damageDealt: 210,
      kills: 1,
    });

    const snapshot = makeSnapshot({
      robots: [red3, blue3],
      rune: {
        angleRad: 0.3,
        direction: 1,
        redStage: 1,
        blueStage: 0,
        redLitMask: 0b00111,
        blueLitMask: 0b00001,
        redRemainingSec: 14,
        blueRemainingSec: 0,
        isLarge: true,
        isStopped: false,
      },
      customUiGraphics: [
        {
          name: 1,
          type: 7,
          layer: 0,
          color: 6,
          width: 2,
          x: 100,
          y: 200,
          endX: 0,
          endY: 0,
          radius: 0,
          startAngle: 0,
          endAngle: 0,
          fontSize: 18,
          text: 'AIM OK',
        },
      ],
    });

    const html = renderToStaticMarkup(
      React.createElement(ArenaHudRoot, {
        snapshot,
        viewerTeam: 'red',
        localRobotId: 3,
        cameraMode: 1,
        renderStats: {
          backendId: 'three-webgpu',
          backendBadge: 'WebGPU',
          gpuName: 'Test GPU',
          fps: 120,
          frameTimeMs: 8.3,
          drawCalls: 42,
          triangles: 50000,
          activeArenaId: 'rmuc2027_7v7',
        },
        perf: {
          worldTimeScale: 1,
          localRobotTimeScale: 0.72,
          physicsStepMs: 4.5,
          physicsHz: 200,
          isLocalSlowdownActive: true,
          engineBackend: 'mujoco-wasm',
        },
        rttMs: 18,
        assistInfoEnhanced: true,
        notices: [{ id: 1, timestamp24h: '12:00:05', message: '比赛开始', tone: 'success' }],
        largeRuneDetails: {
          rings: [10, 9, 8, -1, 0, 0, 0, 0, 0, 0],
          groups: 2,
          minimumRing: 4,
          opportunities: 1,
        },
        pendingDelivery: { kind: 'hp', remainingSeconds: 4.2, totalSeconds: 6, amount: 120 },
        activeSupplyModal: 'ammo',
        settlementStageOverride: 2,
      }),
    );

    expect(html).toContain('Three.js · WebGPU');
    expect(html).not.toContain('本机降速');
    expect(html).toContain('底盘断电保护');
    expect(html).toContain('0x0301 Custom UI');
    expect(html).toContain('17mm弹丸补给面板');
    expect(html).toContain('RFID识别');
    expect(html).toContain('自定义客户端');
    expect(html).toContain('17mm电源');
    expect(html).toContain('平均环数');
    expect(html).toContain('总臂数');
    expect(html).toContain('已开启,14s后结束 已激活(1)');
    expect(html).not.toContain('(总');
    expect(html).toContain('第1组');
    expect(html).not.toContain('剩余重建次数');
    expect(html).toContain('data-outpost-ring="red"');
    expect(html).toContain('data-control-progress-bar="true"');
    expect(html).toContain('data-economy-fortress-bar="true"');
    expect(html).toContain('data-base-invincible="true"');
    expect(html).not.toContain('>无敌<');
    expect(html).toContain('远程回血');
    expect(html).toContain('按下 ESC 关闭该面板');
    expect(html).not.toContain('再来一局');
    expect(html).not.toContain('返回赛场');
    expect(html).not.toContain('返回大厅');
    expect(html).toContain('离线');
    // P0/P1 visual parity regressions: clearance >= 42px above 36px ControlHintStrip, real Blue gold, nowrap 控制, zero height="auto" SVGs
    expect(html).toContain('bottom:42px');
    expect(html).toContain('whitespace-nowrap');
    expect(html).toContain('>620<');
    expect(html).not.toMatch(/<svg[^>]*height="auto"/);

    // lab_flat with default 0 base HP renders full 10000 Base HP bars matching native 06-native-arena-lab-flat
    const labHtml = renderToStaticMarkup(
      React.createElement(ArenaHudRoot, {
        snapshot: makeSnapshot({
          arenaId: 'lab_flat',
          redBaseHp: 0,
          blueBaseHp: 0,
          redGold: 9999,
          blueGold: 9999,
        }),
        viewerTeam: 'red',
        localRobotId: 3,
        cameraMode: 1,
        renderStats: {
          backendId: 'three-webgpu',
          backendBadge: 'WebGPU',
          gpuName: 'Test GPU',
          fps: 75,
          frameTimeMs: 13.3,
          drawCalls: 24,
          triangles: 12000,
          activeArenaId: 'lab_flat',
        },
        perf: {
          worldTimeScale: 1,
          localRobotTimeScale: 1,
          physicsStepMs: 2.0,
          physicsHz: 200,
          isLocalSlowdownActive: false,
          engineBackend: 'mujoco-wasm',
        },
        assistInfoEnhanced: true,
      }),
    );
    expect(labHtml).toContain('>10000<');
    expect(labHtml).toContain('蓝方金币 9999');

    // Standby pre-match clock shows official format duration (07:00 / 05:00 / 02:00 / FREE),
    // dims idle unoccupied roster slots (isOnline=false, hasParticipated=false), and O-key supply shows 0 / 1000
    const standbyRobots = [
      makeRobot({ robotId: 1, team: 'red', ammoRemaining: 0, isOnline: false, hasParticipated: false }),
      makeRobot({ robotId: 3, team: 'red', ammoRemaining: 0, isOnline: true, hasParticipated: true, chassisPowerWatts: 0 }),
      makeRobot({ robotId: 4, team: 'red', ammoRemaining: 0, isOnline: false, hasParticipated: false }),
      makeRobot({ robotId: 6, team: 'red', ammoRemaining: 0, isOnline: false, hasParticipated: false }),
      makeRobot({ robotId: 7, team: 'red', ammoRemaining: 300, isOnline: false, hasParticipated: false }),
      makeRobot({ robotId: 103, team: 'blue', ammoRemaining: 0, isOnline: false, hasParticipated: false }),
    ];
    const standby7v7Html = renderToStaticMarkup(
      React.createElement(ArenaHudRoot, {
        snapshot: makeSnapshot({
          arenaId: 'rmuc2027_7v7',
          stage: MatchStage.NotStarted,
          phaseRemainingSeconds: 0,
          redGold: 800,
          robots: standbyRobots,
        }),
        viewerTeam: 'red',
        localRobotId: 3,
        attachedRobotId: 3,
        cameraMode: 3,
        renderStats: {
          backendId: 'three-webgpu',
          backendBadge: 'WebGPU',
          gpuName: 'Test GPU',
          fps: 60,
          frameTimeMs: 16.6,
          drawCalls: 20,
          triangles: 10000,
          activeArenaId: 'rmuc2027_7v7',
        },
        perf: {
          worldTimeScale: 1,
          localRobotTimeScale: 1,
          physicsStepMs: 2.0,
          physicsHz: 200,
          isLocalSlowdownActive: false,
          engineBackend: 'mujoco-wasm',
        },
        assistInfoEnhanced: false,
        activeSupplyModal: 'ammo',
      }),
    );
    expect(standby7v7Html).toContain('>7:00<');
    expect(standby7v7Html).toContain('未参战');
    expect(standby7v7Html).toContain('0/1000');
    expect(standby7v7Html).not.toContain('0/700');
    expect(standby7v7Html).not.toContain('>清零<');

    // Logged-in local robot (#3) MUST immediately show active (NOT 未参战) even when attachedRobotId=null and chassisPowerWatts=0
    const loggedInStandbyHtml = renderToStaticMarkup(
      React.createElement(ArenaHudRoot, {
        snapshot: makeSnapshot({
          arenaId: 'rmuc2027_7v7',
          stage: MatchStage.NotStarted,
          phaseRemainingSeconds: 0,
          robots: standbyRobots,
        }),
        viewerTeam: 'red',
        isSpectator: false,
        localRobotId: 3,
        attachedRobotId: null,
        cameraMode: 1,
        renderStats: {
          backendId: 'three-webgpu',
          backendBadge: 'WebGPU',
          gpuName: 'Test GPU',
          fps: 60,
          frameTimeMs: 16.6,
          drawCalls: 20,
          triangles: 10000,
          activeArenaId: 'rmuc2027_7v7',
        },
        perf: {
          worldTimeScale: 1,
          localRobotTimeScale: 1,
          physicsStepMs: 2.0,
          physicsHz: 200,
          isLocalSlowdownActive: false,
          engineBackend: 'mujoco-wasm',
        },
        assistInfoEnhanced: false,
      }),
    );
    const card3Match = loggedInStandbyHtml.match(/data-roster-card="3"[\s\S]*?<\/button>/);
    const card4Match = loggedInStandbyHtml.match(/data-roster-card="4"[\s\S]*?<\/button>/);
    expect(card3Match?.[0]).toBeTruthy();
    expect(card3Match?.[0]).not.toContain('未参战');
    expect(card4Match?.[0]).toContain('未参战');

    const standby3v3Html = renderToStaticMarkup(
      React.createElement(ArenaHudRoot, {
        snapshot: makeSnapshot({
          arenaId: 'rmul2027_3v3',
          stage: MatchStage.NotStarted,
          phaseRemainingSeconds: 0,
          robots: [makeRobot({ robotId: 3, team: 'red', ammoRemaining: 0 })],
        }),
        viewerTeam: 'red',
        localRobotId: 3,
        attachedRobotId: 3,
        cameraMode: 3,
        renderStats: {
          backendId: 'three-webgpu',
          backendBadge: 'WebGPU',
          gpuName: 'Test GPU',
          fps: 60,
          frameTimeMs: 16.6,
          drawCalls: 20,
          triangles: 10000,
          activeArenaId: 'rmul2027_3v3',
        },
        perf: {
          worldTimeScale: 1,
          localRobotTimeScale: 1,
          physicsStepMs: 2.0,
          physicsHz: 200,
          isLocalSlowdownActive: false,
          engineBackend: 'mujoco-wasm',
        },
        assistInfoEnhanced: false,
      }),
    );
    expect(standby3v3Html).toContain('>5:00<');

    const standby1v1Html = renderToStaticMarkup(
      React.createElement(ArenaHudRoot, {
        snapshot: makeSnapshot({
          arenaId: 'rmul2027_1v1',
          stage: MatchStage.NotStarted,
          phaseRemainingSeconds: 0,
          robots: [makeRobot({ robotId: 3, team: 'red', ammoRemaining: 0 })],
        }),
        viewerTeam: 'red',
        localRobotId: 3,
        attachedRobotId: 3,
        cameraMode: 3,
        renderStats: {
          backendId: 'three-webgpu',
          backendBadge: 'WebGPU',
          gpuName: 'Test GPU',
          fps: 60,
          frameTimeMs: 16.6,
          drawCalls: 20,
          triangles: 10000,
          activeArenaId: 'rmul2027_1v1',
        },
        perf: {
          worldTimeScale: 1,
          localRobotTimeScale: 1,
          physicsStepMs: 2.0,
          physicsHz: 200,
          isLocalSlowdownActive: false,
          engineBackend: 'mujoco-wasm',
        },
        assistInfoEnhanced: false,
      }),
    );
    expect(standby1v1Html).toContain('>2:00<');
  });

  it('verifies official HUD parity fixes: Roster ammo icons/⊘, Hidden Gold Eye, Reticle telemetry, PowerRune gating & D4, Mouse strip 400px & VT13 filter', () => {
    // 1. Roster card slanted ammo bar: 17mm bullets, 42mm R-ball, red ⊘ no-fire, hidden for notJoined/offline/Engineer
    const infantryMeta = getRosterForArena('rmuc2027_7v7', 'blue').find((m) => m.slotNumber === 3)!;
    const heavyMeta = getRosterForArena('rmuc2027_7v7', 'blue').find((m) => m.slotNumber === 1)!;
    const engineerMeta = { ...infantryMeta, robotId: 2, slotNumber: 2, roleLabel: '工程' };

    const infAmmoHtml = renderToStaticMarkup(
      React.createElement(OfficialRobotRosterCardItem, {
        meta: infantryMeta,
        unit: makeRobot({ robotId: 103, team: 'blue', ammoRemaining: 80 }),
        mirrorRight: true,
        isSelected: false,
        canSeeTeamInfo: true,
        matchStage: MatchStage.InProgress,
        hasRosterMembership: true,
        onHoverStart: () => {},
        onHoverEnd: () => {},
      }),
    );
    expect(infAmmoHtml).toContain('data-ammo-icon="17mm"');
    expect(infAmmoHtml).not.toContain('data-ammo-nofire');

    const heavyNoFireHtml = renderToStaticMarkup(
      React.createElement(OfficialRobotRosterCardItem, {
        meta: heavyMeta,
        unit: {
          ...makeRobot({ robotId: 101, team: 'blue', ammoRemaining: 10 }),
          shooterPowered: false,
        } as MatchRobotSnapshot,
        mirrorRight: true,
        isSelected: false,
        canSeeTeamInfo: true,
        matchStage: MatchStage.InProgress,
        hasRosterMembership: true,
        onHoverStart: () => {},
        onHoverEnd: () => {},
      }),
    );
    expect(heavyNoFireHtml).toContain('data-ammo-icon="42mm"');
    expect(heavyNoFireHtml).toContain('data-ammo-nofire="true"');

    const zeroAmmoHtml = renderToStaticMarkup(
      React.createElement(OfficialRobotRosterCardItem, {
        meta: infantryMeta,
        unit: makeRobot({ robotId: 103, team: 'blue', ammoRemaining: 0 }),
        mirrorRight: true,
        isSelected: false,
        canSeeTeamInfo: true,
        matchStage: MatchStage.InProgress,
        hasRosterMembership: true,
        onHoverStart: () => {},
        onHoverEnd: () => {},
      }),
    );
    expect(zeroAmmoHtml).toContain('data-ammo-nofire="true"');

    const offlineHtml = renderToStaticMarkup(
      React.createElement(OfficialRobotRosterCardItem, {
        meta: infantryMeta,
        unit: makeRobot({ robotId: 103, team: 'blue', isOnline: false, damageDealt: 100, ammoRemaining: 50 }),
        mirrorRight: true,
        isSelected: false,
        canSeeTeamInfo: true,
        matchStage: MatchStage.InProgress,
        hasRosterMembership: true,
        onHoverStart: () => {},
        onHoverEnd: () => {},
      }),
    );
    expect(offlineHtml).not.toContain('data-roster-ammo-bar');

    const engineerHtml = renderToStaticMarkup(
      React.createElement(OfficialRobotRosterCardItem, {
        meta: engineerMeta,
        unit: makeRobot({ robotId: 2, team: 'red', ammoRemaining: 0 }),
        mirrorRight: false,
        isSelected: false,
        canSeeTeamInfo: true,
        matchStage: MatchStage.InProgress,
        hasRosterMembership: true,
        onHoverStart: () => {},
        onHoverEnd: () => {},
      }),
    );
    expect(engineerHtml).not.toContain('data-roster-ammo-bar');

    // 2. 2027 Outpost 5s capture/full-control ring (Plan B, zero obsolete 2026 rebuild copy) & Enemy Hidden Gold blue crossed-eye SVG
    const outpostHtml = renderToStaticMarkup(
      React.createElement(OfficialOutpostRing, {
        team: 'red',
        territory: {
          team: 'red',
          kind: 0,
          fullOwner: 'red',
          temporaryOwner: 'none',
          captureProgressSeconds: 2.5,
          fullControlProgressSeconds: 0,
          highGroundHolder: 'none',
          redActive: false,
          blueActive: true,
        },
        hp: 1000,
      }),
    );
    expect(outpostHtml).not.toContain('剩余重建次数');
    expect(outpostHtml).toContain('data-outpost-ring-state="capturing"');
    expect(outpostHtml).toContain('data-outpost-ring-progress="0.500"');
    expect(outpostHtml).toContain('data-outpost-ring-team="blue"');

    const hiddenEyeHtml = renderToStaticMarkup(
      React.createElement(OfficialEconomyFortressBarSvg, {
        redGold: 800,
        blueGold: 600,
        showRed: true,
        showBlue: false,
        isBlueViewer: false,
        redFortressState: 'neutral',
        blueFortressState: 'neutral',
        canEdit: false,
      }),
    );
    expect(hiddenEyeHtml).toContain('>800<');
    expect(hiddenEyeHtml).toContain('data-hidden-gold-eye="blue"');
    expect(hiddenEyeHtml).not.toContain('>—<');

    // 3. FPV Reticle telemetry: '-' default speed when unfired/reset, always 允许发弹量 (never 欠弹量), zero duplicate +N reserve
    const idleReticle = formatReticleTelemetry(makeRobot({ ammoRemaining: -12, ammoReserve: 1000 }), 0);
    expect(idleReticle.speedText).toBe('-');
    expect(idleReticle.ammoLabel).toBe('允许发弹量');
    expect(idleReticle.ammoText).toBe('-12');
    expect(idleReticle.ammoAlert).toBe(true);
    expect('reserveText' in idleReticle).toBe(false);

    const normalReticle = formatReticleTelemetry(makeRobot({ ammoRemaining: 120, ammoReserve: 0 }), 24.3);
    expect(normalReticle.speedText).toBe('24.3');
    expect(normalReticle.ammoAlert).toBe(false);

    // 4. PowerRuneHudCluster: strict Infantry alive/online gating, flush-left borderless fade, D4 standby toggle
    const heavyRuneHtml = renderToStaticMarkup(
      React.createElement(PowerRuneHudCluster, {
        snapshot: makeSnapshot({ stage: MatchStage.NotStarted }),
        robot: makeRobot({ robotId: 1, isOnline: true, isAlive: true }),
        viewerTeam: 'red',
        hudScale: 1,
      }),
    );
    expect(heavyRuneHtml).toBe('');

    const deadInfRuneHtml = renderToStaticMarkup(
      React.createElement(PowerRuneHudCluster, {
        snapshot: makeSnapshot({ stage: MatchStage.InProgress }),
        robot: makeRobot({ robotId: 3, isOnline: true, isAlive: false }),
        viewerTeam: 'red',
        hudScale: 1,
      }),
    );
    expect(deadInfRuneHtml).toBe('');

    const standbyInfRuneHtml = renderToStaticMarkup(
      React.createElement(PowerRuneHudCluster, {
        snapshot: makeSnapshot({ stage: MatchStage.NotStarted }),
        robot: makeRobot({ robotId: 3, isOnline: true, isAlive: true }),
        viewerTeam: 'red',
        hudScale: 1,
      }),
    );
    expect(standbyInfRuneHtml).toContain('data-power-rune-fade-strip');
    expect(standbyInfRuneHtml).toContain('data-rune-practice-toggle');
    expect(standbyInfRuneHtml).toContain('left:0');
    expect(standbyInfRuneHtml).not.toContain('clip-path');

    // 5. OfficialMouseInputStrip: 400px default width, blank idle rows, 16-key VT13 filter, 4-way movement & 2 serial lamps
    expect(filterOfficialControlInput('')).toBe('');
    expect(filterOfficialControlInput('WASD 待机')).toBe('');
    expect(filterOfficialControlInput('W A ShiftLeft KeyP Space KeyF ControlLeft')).toBe('W A SHIFT F CTRL');
    expect(filterOfficialControlInput('Q', { leftHeld: true, wheelDirection: 1 })).toBe('Q LMB SCROLL▲');

    const idleMouseHtml = renderToStaticMarkup(
      React.createElement(OfficialMouseInputStrip, {
        mouseMoveX: -8,
        mouseMoveY: 5,
        vtmSerialActive: true,
        customControllerSerialActive: false,
      }),
    );
    expect(idleMouseHtml).toContain('width:400px');
    expect(idleMouseHtml).not.toContain('WASD 待机');
    expect(idleMouseHtml).not.toContain('>—<');
    expect(idleMouseHtml).toContain('data-mouse-dir="left" data-active="true"');
    expect(idleMouseHtml).toContain('data-mouse-dir="down" data-active="true"');
    expect(idleMouseHtml).toContain('data-serial-indicator="vtm" data-active="true"');
    expect(idleMouseHtml).toContain('data-serial-indicator="custom-controller" data-active="false"');
  });

  it('renders MatchStartOverlay (15s self-check & 5s countdown) and PenaltyScreen (yellow & red card)', () => {
    const checkHtml = renderToStaticMarkup(
      React.createElement(MatchStartOverlay, {
        snapshot: makeSnapshot({ stage: MatchStage.SelfCheck, phaseRemainingSeconds: 12 }),
        viewerTeam: 'red',
      }),
    );
    expect(checkHtml).toContain('裁判系统自检');
    expect(checkHtml).toContain('12 s');

    const startHtml = renderToStaticMarkup(
      React.createElement(MatchStartOverlay, {
        snapshot: makeSnapshot({ stage: MatchStage.InProgress, elapsedSeconds: 0.4 }),
        viewerTeam: 'blue',
      }),
    );
    expect(startHtml).toContain('比赛开始');

    const yellowHtml = renderToStaticMarkup(
      React.createElement(PenaltyScreen, {
        penalty: {
          kind: 'yellow',
          offenderLabel: 'R3',
          robotName: '红 3 步兵',
          penaltyPercent: 15,
          remainingSeconds: 4.6,
        },
      }),
    );
    expect(yellowHtml).toContain('>R3违规<');
    expect(yellowHtml).toContain('>黄牌警告<');
    expect(yellowHtml).toContain('红方3号机器人违规，扣血15%，');
    expect(yellowHtml).toContain('>5s<');
    expect(yellowHtml).toContain('后解除界面遮挡');
    expect(yellowHtml).toContain('z-[8]');
    expect(yellowHtml).not.toContain('<svg');

    // Red Card renders grayscale FPV + compact 罚下 plaque (ZERO opaque blackout)
    const redHtml = renderToStaticMarkup(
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
    expect(redHtml).toContain('grayscale(1)');
    expect(redHtml).toContain('background:transparent');
    expect(redHtml).toContain('>罚下<');
    expect(redHtml).toContain('严重违反规则规定；被处以红牌警告，不可复活');
    expect(redHtml).not.toContain('data-penalty-headline');
    expect(redHtml).not.toContain('<svg');
  });
});
