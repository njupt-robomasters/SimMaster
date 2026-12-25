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
import {
  CUSTOM_UI_BLUE_PRIMARY,
  CUSTOM_UI_PALETTE,
  HUD_VIRTUAL_HEIGHT,
  computeAmmoQuotaStatus,
  computeImmediateRespawnCost,
  computeMinimapFieldRect,
  computeVirtualViewportTransform,
  customUiArcPoint,
  customUiToCanvasPoint,
  filterVisibleRobotsForMinimap,
  formatMatchClock,
  formatRenderBackendBadge,
  formatRttMs,
  getArenaDimensions,
  getCustomUiColor,
  getWinReasonInfo,
  isUrgentCountdown,
  minimapPixelToWorld,
  sortCustomUiGraphics,
  worldToMinimapPixel,
  worldYawToMinimapAngleRad,
  yawFromQuatZUp,
} from '../hudUtils';
import type { MinimapRobotPose } from '../hudTypes';

describe('Minimap coordinate mapping (Z-up meters <-> pixels)', () => {
  it('maps Red (+X) left, Blue (-X) right, and +Y downward on RMUC 7v7', () => {
    const rect = computeMinimapFieldRect(400, 240, 'rmuc2027_7v7', 10);
    const dims = getArenaDimensions('rmuc2027_7v7');
    expect(dims).toEqual({ widthM: 28, depthM: 16 });

    const redBase = worldToMinimapPixel(11.56, 0, 'rmuc2027_7v7', rect);
    const blueBase = worldToMinimapPixel(-11.56, 0, 'rmuc2027_7v7', rect);
    const center = worldToMinimapPixel(0, 0, 'rmuc2027_7v7', rect);
    const redOutpost = worldToMinimapPixel(3.1, 3.864, 'rmuc2027_7v7', rect);
    const blueOutpost = worldToMinimapPixel(-3.1, -3.864, 'rmuc2027_7v7', rect);

    expect(redBase.x).toBeLessThan(center.x);
    expect(blueBase.x).toBeGreaterThan(center.x);
    expect(redBase.y).toBeCloseTo(center.y, 4);
    expect(blueBase.y).toBeCloseTo(center.y, 4);
    // Red outpost (+3.1, +3.864) appears left-of-center & lower half; Blue outpost upper right
    expect(redOutpost.x).toBeLessThan(center.x);
    expect(redOutpost.y).toBeGreaterThan(center.y);
    expect(blueOutpost.x).toBeGreaterThan(center.x);
    expect(blueOutpost.y).toBeLessThan(center.y);
  });

  it('round-trips worldToMinimapPixel <-> minimapPixelToWorld across all arenas', () => {
    const arenas = ['rmuc2027_7v7', 'rmul2027_3v3', 'rmul2027_1v1', 'lab_flat'] as const;
    for (const arenaId of arenas) {
      const rect = computeMinimapFieldRect(312, 176, arenaId, 5);
      const samples = [
        { x: 0, y: 0 },
        { x: 1.5, y: -1.2 },
        { x: -2.1, y: 1.8 },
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
    const farCorner = minimapPixelToWorld(-500, 9999, 'rmul2027_1v1', rect);
    expect(farCorner.x).toBe(2.5);
    expect(farCorner.y).toBe(2.5);
  });

  it('extracts Z-up quaternion yaw and maps heading into minimap screen angle', () => {
    // 90 deg CCW around +Z: (0, 0, sin(pi/4), cos(pi/4))
    const q = { x: 0, y: 0, z: Math.SQRT1_2, w: Math.SQRT1_2 };
    const yaw = yawFromQuatZUp(q);
    expect(yaw).toBeCloseTo(Math.PI / 2, 5);

    // +X (yaw=0) points left (pi rad) on broadcast minimap; +Y (yaw=pi/2) points down (+pi/2)
    expect(worldYawToMinimapAngleRad(0)).toBeCloseTo(Math.PI, 5);
    expect(worldYawToMinimapAngleRad(Math.PI / 2)).toBeCloseTo(Math.PI / 2, 5);
  });
});

describe('Minimap fairness visibility filtering', () => {
  const sampleRobots: MinimapRobotPose[] = [
    { robotId: 1, team: 'red', x: 5, y: 0, yawRad: 0, isAlive: true, isLocalPlayer: true },
    { robotId: 3, team: 'red', x: 3, y: 2, yawRad: 0, isAlive: true },
    { robotId: 101, team: 'blue', x: -5, y: 0, yawRad: Math.PI, isAlive: true },
    { robotId: 103, team: 'blue', x: -2, y: -1, yawRad: Math.PI, isAlive: true },
  ];

  it('mode 0 (official) hides unspotted enemies from players and shows spotted ones', () => {
    const hidden = filterVisibleRobotsForMinimap(sampleRobots, 'red', 0);
    expect(hidden.map((r) => r.robotId)).toEqual([1, 3]);

    const spotted = filterVisibleRobotsForMinimap(sampleRobots, 'red', 0, new Set([103]));
    expect(spotted.map((r) => r.robotId)).toEqual([1, 3, 103]);
  });

  it('mode 1 (team) strictly hides all enemy robots even if spotted', () => {
    const blueView = filterVisibleRobotsForMinimap(sampleRobots, 'blue', 1, new Set([1, 3]));
    expect(blueView.map((r) => r.robotId)).toEqual([101, 103]);
  });

  it('mode 2 (all) and spectator mode always show both teams', () => {
    expect(filterVisibleRobotsForMinimap(sampleRobots, 'red', 2)).toHaveLength(4);
    expect(filterVisibleRobotsForMinimap(sampleRobots, 'spectator', 0)).toHaveLength(4);
    expect(filterVisibleRobotsForMinimap(sampleRobots, 'spectator', 1)).toHaveLength(4);
  });
});

describe('Custom UI 0x0301 color, layer sorting & coordinate transforms', () => {
  it('supports all 9 official colors with blue-team override on index 0', () => {
    expect(CUSTOM_UI_PALETTE).toHaveLength(9);
    expect(getCustomUiColor(0, false)).toBe('#FF4949');
    expect(getCustomUiColor(0, true)).toBe(CUSTOM_UI_BLUE_PRIMARY);
    expect(getCustomUiColor(6, true)).toBe('#44ECF1');
    expect(getCustomUiColor(8, false)).toBe('#FFFFFF');
    // Out-of-range safely clamps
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

describe('Settlement win reason, match clock & economy helpers', () => {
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

  it('formats MM:SS clock, FREE roam mode, and urgent countdown threshold', () => {
    expect(formatMatchClock(420)).toBe('07:00');
    expect(formatMatchClock(65.2)).toBe('01:06');
    expect(formatMatchClock(-3)).toBe('00:00');
    expect(formatMatchClock(999, true, MatchStage.InProgress)).toBe('FREE');
    expect(formatMatchClock(15, true, MatchStage.SelfCheck)).toBe('00:15');

    expect(isUrgentCountdown(MatchStage.Countdown5s, 5)).toBe(true);
    expect(isUrgentCountdown(MatchStage.InProgress, 29.9)).toBe(true);
    expect(isUrgentCountdown(MatchStage.InProgress, 120)).toBe(false);
  });

  it('computes official immediate respawn cost and 1000-round ammo quota', () => {
    expect(computeImmediateRespawnCost(0, 1)).toBe(20);
    expect(computeImmediateRespawnCost(60, 3)).toBe(140);
    expect(computeImmediateRespawnCost(125, 5)).toBe(340);

    const dummyRobot = (ammoRemaining: number, ammoReserve: number): MatchRobotSnapshot => ({
      robotId: 3,
      team: 'red',
      profileId: 'infantry',
      hp: 200,
      maxHp: 200,
      level: 1,
      experience: 0,
      ammoRemaining,
      ammoReserve,
      currentHeat: 0,
      heatLimit: 100,
      coolingRate: 20,
      chassisPowerWatts: 40,
      chassisPowerLimitWatts: 50,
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
      inSupplyZone: false,
      damageDealt: 0,
      kills: 0,
      rfidMask1: 0,
      rfidMask2: 0,
      buffs: [],
    });

    const quota = computeAmmoQuotaStatus([dummyRobot(100, 150), dummyRobot(-20, 50)], 1000);
    expect(quota.used).toBe(300);
    expect(quota.remaining).toBe(700);
    expect(quota.ratio).toBeCloseTo(0.7, 4);
  });

  it('formats render backend badge labels and RTT floor consistently', () => {
    expect(formatRenderBackendBadge('three-webgpu')).toBe('Three.js · WebGPU');
    expect(formatRenderBackendBadge('three-webgl2')).toBe('Three.js · WebGL2');
    expect(formatRenderBackendBadge('simrender-shm', 'D3D12')).toBe('SimRender · D3D12');
    expect(formatRttMs(0.4)).toBe('<1 ms');
    expect(formatRttMs(42.7)).toBe('43 ms');
    expect(formatRttMs(undefined)).toBe('-- ms');
  });
});

describe('ArenaHudRoot composite SSR smoke test', () => {
  it('renders live HUD, local slowdown alert, chassis cut bar, custom UI, and settlement card cleanly', () => {
    const baseRobot = (robotId: number, team: 'red' | 'blue'): MatchRobotSnapshot => ({
      robotId,
      team,
      profileId: 'wheel_leg',
      hp: team === 'red' ? 180 : 120,
      maxHp: 200,
      level: 3,
      experience: 140,
      ammoRemaining: team === 'red' ? -15 : 80,
      ammoReserve: 100,
      currentHeat: 75,
      heatLimit: 100,
      coolingRate: 20,
      chassisPowerWatts: 48,
      chassisPowerLimitWatts: 50,
      superCapEnergyRatio: 0.62,
      chassisCutSeconds: team === 'red' ? 3.2 : 0,
      overpowerRemainingSeconds: 0,
      respawnRemainingSeconds: 0,
      respawnTotalSeconds: 15,
      invulnerableSeconds: 0,
      weaknessRemainingSeconds: 0,
      fireLockRemainingSeconds: 0,
      isAlive: true,
      isOnline: team === 'red',
      isDisabled: false,
      isHeatLocked: false,
      isRedCardEjected: false,
      yellowCards: team === 'red' ? 1 : 0,
      inSupplyZone: false,
      damageDealt: team === 'red' ? 420 : 210,
      kills: team === 'red' ? 2 : 1,
      rfidMask1: 1,
      rfidMask2: 0,
      buffs: [{ kind: 1, value: 0.5, remainingSeconds: 8, totalSeconds: 10 }],
    });

    const snapshot: MatchSnapshot = {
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
      robots: [baseRobot(3, 'red'), baseRobot(103, 'blue')],
      territories: [
        {
          team: 'red',
          kind: 0,
          fullOwner: 'red',
          temporaryOwner: 'none',
          captureProgressSeconds: 4,
          fullControlProgressSeconds: 5,
          highGroundHolder: 'red',
        },
      ],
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
      muzzleSpeedMps: 23.8,
    };

    const html = renderToStaticMarkup(
      React.createElement(ArenaHudRoot, {
        snapshot,
        viewerTeam: 'red',
        localRobotId: 3,
        cameraMode: 2,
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
        minimapVisibility: 0,
        notices: [{ id: 1, timestamp24h: '12:00:05', message: '比赛开始', tone: 'success' }],
        pendingDelivery: { kind: 'hp', remainingSeconds: 4.2, totalSeconds: 6, amount: 120 },
        activeSupplyModal: 'ammo',
        settlementStageOverride: 2,
      }),
    );

    expect(html).toContain('Three.js · WebGPU');
    expect(html).toContain('本机降速 0.72×');
    expect(html).toContain('底盘断电保护');
    expect(html).toContain('0x0301 Custom UI');
    expect(html).toContain('17mm 弹丸补给');
    expect(html).toContain('远程回血');
    expect(html).toContain('再来一局');
    expect(html).toContain('返回大厅');
    expect(html).toContain('离线');
  });
});
