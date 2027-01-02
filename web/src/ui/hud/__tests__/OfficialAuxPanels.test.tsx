// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MatchStage,
  type MatchRobotSnapshot,
  type MatchSnapshot,
} from '@/contracts';
import type { MinimapRobotPose } from '../hudTypes';
import { BigMapOverlay } from '../overlays/BigMapOverlay';
import { TabMatchStatsModal } from '../overlays/TabMatchStatsModal';
import {
  DIAG_OFFLINE_COLOR,
  DIAG_ONLINE_COLOR,
  TildeDiagnosticsModal,
  computeDamageBreakdownRows,
  computeDiagnosticModules,
} from '../overlays/TildeDiagnosticsModal';
import {
  F12ShortcutsHelpModal,
} from '../overlays/F12ShortcutsHelpModal';
import { OfficialAuxPanelsHost } from '../overlays/OfficialAuxPanelsHost';

beforeEach(() => {
  const language = vi.spyOn(navigator, 'language', 'get').mockReturnValue('zh-CN');
  return () => language.mockRestore();
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

function makeFull7v7Snapshot(overrides: Partial<MatchSnapshot> = {}): MatchSnapshot {
  return {
    sequence: 42,
    resetSequence: 1,
    arenaId: 'rmuc2027_7v7',
    stage: MatchStage.InProgress,
    phaseRemainingSeconds: 295,
    elapsedSeconds: 125,
    redGold: 850,
    blueGold: 620,
    redBaseHp: 9400,
    blueBaseHp: 8100,
    redOutpostHp: 1000,
    blueOutpostHp: 500,
    redScore: 1,
    blueScore: 0,
    redControl: 145,
    blueControl: 95,
    winnerTeam: 0,
    winReasonCode: 0,
    currentRound: 1,
    totalRounds: 3,
    robots: [
      makeRobot({
        robotId: 1,
        team: 'red',
        hp: 310,
        maxHp: 350,
        level: 4,
        chassisPowerLimitWatts: 75,
        heatLimit: 200,
        coolingRate: 24,
        damageDealt: 640,
        kills: 2,
      }),
      makeRobot({
        robotId: 3,
        team: 'red',
        hp: 185,
        maxHp: 225,
        level: 2,
        chassisPowerLimitWatts: 50,
        heatLimit: 120,
        coolingRate: 18,
        damageDealt: 320,
        kills: 1,
        rfidMask1: 1,
      }),
      makeRobot({
        robotId: 4,
        team: 'red',
        hp: 0,
        maxHp: 200,
        level: 1,
        isAlive: false,
        chassisPowerLimitWatts: 45,
        heatLimit: 100,
        coolingRate: 12,
        damageDealt: 90,
        kills: 0,
      }),
      makeRobot({
        robotId: 6,
        team: 'red',
        hp: 200,
        maxHp: 200,
        level: 1,
        chassisPowerLimitWatts: 0,
        heatLimit: 200,
        coolingRate: 40,
        damageDealt: 150,
        kills: 0,
      }),
      makeRobot({
        robotId: 7,
        team: 'red',
        hp: 400,
        maxHp: 400,
        level: 1,
        chassisPowerLimitWatts: 100,
        heatLimit: 400,
        coolingRate: 80,
        damageDealt: 260,
        kills: 1,
      }),
      makeRobot({
        robotId: 101,
        team: 'blue',
        hp: 290,
        maxHp: 350,
        level: 10,
        chassisPowerLimitWatts: 100,
        heatLimit: 260,
        coolingRate: 30,
        damageDealt: 510,
        kills: 1,
      }),
      makeRobot({
        robotId: 103,
        team: 'blue',
        hp: 200,
        maxHp: 200,
        level: 3,
        chassisPowerLimitWatts: 55,
        heatLimit: 140,
        coolingRate: 20,
        damageDealt: 280,
        kills: 1,
      }),
      makeRobot({
        robotId: 104,
        team: 'blue',
        hp: 200,
        maxHp: 200,
        level: 1,
        isOnline: false,
        damageDealt: 0,
        kills: 0,
      }),
      makeRobot({
        robotId: 106,
        team: 'blue',
        hp: 200,
        maxHp: 200,
        level: 1,
        chassisPowerLimitWatts: 0,
        heatLimit: 200,
        coolingRate: 40,
        damageDealt: 80,
        kills: 0,
      }),
      makeRobot({
        robotId: 107,
        team: 'blue',
        hp: 360,
        maxHp: 400,
        level: 1,
        chassisPowerLimitWatts: 100,
        heatLimit: 400,
        coolingRate: 80,
        damageDealt: 190,
        kills: 0,
      }),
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
    muzzleSpeedMps: 24.1,
    ...overrides,
  };
}

let hostEl: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(node: React.ReactElement): HTMLDivElement {
  hostEl = document.createElement('div');
  document.body.appendChild(hostEl);
  root = createRoot(hostEl);
  act(() => {
    root!.render(node);
  });
  return hostEl;
}

function dispatchKey(
  type: 'keydown' | 'keyup',
  code: string,
  opts: Partial<KeyboardEventInit> = {},
  target: EventTarget = window,
): KeyboardEvent {
  const evt = new KeyboardEvent(type, {
    code,
    key: opts.key ?? code,
    bubbles: true,
    cancelable: true,
    ...opts,
  });
  act(() => {
    target.dispatchEvent(evt);
  });
  return evt;
}

afterEach(() => {
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  if (hostEl) {
    hostEl.remove();
    hostEl = null;
  }
});

describe('TabMatchStatsModal — SSR & 2027 roster accuracy', () => {
  it('renders side-by-side Red vs Blue tactical stats using 2027 重装 terminology, L1..L10 levels, metrics & Gold/Control summary', () => {
    const snapshot = { ...makeFull7v7Snapshot(), redDamageDealt: 1580, blueDamageDealt: 0 };
    const html = renderToStaticMarkup(
      React.createElement(TabMatchStatsModal, {
        snapshot,
        localRobotId: 3,
        hudScale: 1,
      }),
    );

    expect(html).toContain('data-official-aux-panel="tab"');
    expect(html).toContain('pointer-events-none');
    expect(html).toContain('z-[45]');

    // 2027 slot 1 uses 重装, NEVER 英雄
    expect(html).toContain('R1 重装');
    expect(html).toContain('B1 重装');
    expect(html).toContain('R3 步兵');
    expect(html).toContain('R7 哨兵');
    expect(html).toContain('B7 哨兵');
    expect(html).not.toContain('英雄');

    // Levels L1..L10, HP / MaxHP, Power Limit, Heat & Cooling, Damage, Kills
    expect(html).toContain('L4');
    expect(html).toContain('L10');
    expect(html).toContain('310 / 350');
    expect(html).toContain('75W');
    expect(html).toContain('200');
    expect(html).toContain('24/s');
    expect(html).toContain('640');
    expect(html).toContain('data-local-player="true"');

    // Team Gold, Control, Remaining HP & Total Damage Comparison
    expect(html).toContain('总伤害对比');
    expect(html).toContain('1580'); // Includes 120 in damage not attributed to a shooter.
    expect(html).not.toContain('>1460<');
    expect(html).not.toContain('>1060<'); // Authoritative zero must not fall back to the sum of individual counters.
    expect(html).toContain('850'); // Red Gold
    expect(html).toContain('620'); // Blue Gold
    expect(html).toContain('145'); // Red Control
    expect(html).toContain('95'); // Blue Control
    expect(html).toContain('阵亡');
    expect(html).toContain('离线');
  });
});

describe('TildeDiagnosticsModal — Damage Breakdown & Strict Green/Red Referee Module Grid', () => {
  it('renders 5 damage breakdown categories with accurate percentages and all 13 referee modules strictly in #A8FD2D / #FF4545 with ZERO cyan', () => {
    const robot = makeRobot({
      robotId: 1,
      team: 'red',
      rfidMask1: 0, // RFID offline -> red
      chassisCutSeconds: 2.0, // chassisPower offline -> red
      isHeatLocked: true, // shooterPower offline -> red
    });

    const rows = computeDamageBreakdownRows(robot, {
      projectile17mm: 170,
      projectile42mm: 100,
      collision: 20,
      moduleOffline: 0,
      penalty: 10,
    });
    expect(rows.map((r) => [r.label, r.amount, r.percent])).toEqual([
      ['17mm 弹丸', 170, 57],
      ['42mm 弹丸', 100, 33],
      ['撞击', 20, 7],
      ['模块离线', 0, 0],
      ['警告', 10, 3],
    ]);

    const offline = computeDamageBreakdownRows(robot, { offline: 11, moduleOffline: 4, penalty: 5 });
    expect(offline).toHaveLength(5);
    expect(offline.find((r) => r.key === 'moduleOffline')).toMatchObject({ amount: 15, percent: 75 });
    expect(offline.find((r) => r.key === 'penalty')).toMatchObject({ amount: 5, percent: 25 });
    const zeroRows = computeDamageBreakdownRows(robot);
    expect(zeroRows.every((r) => r.amount === 0 && r.percent === 0)).toBe(true);

    const modules = computeDiagnosticModules(robot);
    expect(modules).toHaveLength(13);
    expect(modules.find((m) => m.key === 'armor0')?.online).toBe(true);
    expect(modules.find((m) => m.key === 'speedMonitor')?.online).toBe(true);
    expect(modules.find((m) => m.key === 'vtm')?.online).toBe(true);
    expect(modules.find((m) => m.key === 'rfid')?.online).toBe(false);
    expect(modules.find((m) => m.key === 'chassisPower')?.online).toBe(false);
    expect(modules.find((m) => m.key === 'gimbalPower')?.online).toBe(true);
    expect(modules.find((m) => m.key === 'shooterPower')?.online).toBe(false);

    const html = renderToStaticMarkup(
      React.createElement(TildeDiagnosticsModal, {
        localRobot: robot,
        damageBreakdown: {
          projectile17mm: 170,
          projectile42mm: 100,
          collision: 20,
          moduleOffline: 0,
          penalty: 10,
        },
      }),
    );

    expect(html).toContain('data-official-aux-panel="tilde"');
    expect(html).toContain('R1 重装');
    expect(html).not.toContain('英雄');

    // All 5 damage breakdown rows
    for (const label of ['17mm 弹丸', '42mm 弹丸', '撞击', '模块离线', '警告']) {
      expect(html).toContain(label);
    }
    expect(html).toContain('57%');
    expect(html).toContain('33%');

    // All 13 referee module labels
    for (const label of [
      '装甲0',
      '装甲1',
      '装甲2',
      '装甲3',
      '测速模块',
      '图传',
      'RFID',
      'Wi-Fi',
      '灯条',
      '超级电容',
      '底盘电源',
      '云台电源',
      '发射电源',
    ]) {
      expect(html).toContain(label);
    }

    // Strict green #A8FD2D / red #FF4545 lamp verification & ZERO cyan anywhere!
    const container = mount(
      React.createElement(TildeDiagnosticsModal, {
        localRobot: robot,
      }),
    );
    const cells = Array.from(container.querySelectorAll<HTMLElement>('[data-diag-module]'));
    expect(cells).toHaveLength(13);
    for (const cell of cells) {
      const online = cell.getAttribute('data-diag-online') === 'true';
      const color = cell.getAttribute('data-diag-color');
      expect(color).toBe(online ? DIAG_ONLINE_COLOR : DIAG_OFFLINE_COLOR);
    }

    const forbiddenCyanTokens = [
      '#38BDF8',
      '#00DBFF',
      '#3AF0E2',
      '#7CE6FC',
      '#52E8FF',
      '#44ECF1',
      '#00B4D8',
      'cyan',
      'sky-',
      'teal-',
    ];
    const lowerHtml = html.toLowerCase();
    for (const token of forbiddenCyanTokens) {
      expect(lowerHtml).not.toContain(token.toLowerCase());
    }
  });
});

describe('F12ShortcutsHelpModal', () => {
  it.each(['rmuc2027_7v7', 'rmul2027_3v3'] as const)('shows the four official controls for %s', (arenaId) => {
    const container = document.createElement('div');
    container.innerHTML = renderToStaticMarkup(<F12ShortcutsHelpModal arenaId={arenaId} />);
    const region = container.querySelector('[data-official-aux-panel="f12"]')!;
    const controls = Array.from(region.querySelectorAll('[data-shortcut-key]'));
    expect(controls.map((e) => e.getAttribute('data-shortcut-key'))).toEqual(['P', '~', 'Tab', 'O / I']);
    expect(controls[0].parentElement?.classList.contains('grid-cols-2')).toBe(true);
    expect(region.textContent).toBe(
      '帮助提示P设置面板，可设置客户端ID、鼠标灵敏度、自定义数据、准星等' +
      '~显示机器人模块状态、各项扣血值及所占比例等' +
      'Tab显示比赛中双方的机器人状态、性能体系属性、等级血量、总伤害量等信息' +
      'O / I加弹界面，需要识别补给区RFID卡',
    );
  });
});

describe('OfficialAuxPanelsHost — Hold/Release, Window Blur, Spectator Tab Non-Interference & forcedPanel', () => {
  it('supports deterministic forcedPanel rendering in SSR for all 3 panels and null', () => {
    const snapshot = makeFull7v7Snapshot();
    const localRobot = snapshot.robots[1];

    expect(
      renderToStaticMarkup(
        React.createElement(OfficialAuxPanelsHost, {
          snapshot,
          localRobot,
          isSpectator: false,
          forcedPanel: 'tab',
        }),
      ),
    ).toContain('data-official-aux-panel="tab"');

    expect(
      renderToStaticMarkup(
        React.createElement(OfficialAuxPanelsHost, {
          snapshot,
          localRobot,
          isSpectator: false,
          forcedPanel: 'tilde',
        }),
      ),
    ).toContain('data-official-aux-panel="tilde"');

    expect(
      renderToStaticMarkup(
        React.createElement(OfficialAuxPanelsHost, {
          snapshot,
          localRobot,
          isSpectator: false,
          forcedPanel: 'f12',
        }),
      ),
    ).toContain('data-official-aux-panel="f12"');

    expect(
      renderToStaticMarkup(
        React.createElement(OfficialAuxPanelsHost, {
          snapshot,
          localRobot,
          isSpectator: false,
          forcedPanel: null,
        }),
      ),
    ).toBe('');
  });

  it('handles Tab, Backquote (~), and bare F12 hold/release cleanly for logged-in players and auto-releases on window blur', () => {
    const snapshot = makeFull7v7Snapshot();
    const localRobot = snapshot.robots[1]; // R3
    const container = mount(
      React.createElement(OfficialAuxPanelsHost, {
        snapshot,
        localRobot,
        isSpectator: false,
        disabled: false,
        hudScale: 1,
      }),
    );

    expect(container.querySelector('[data-official-aux-panel]')).toBeNull();

    // 1. Hold Tab -> prevents default browser focus shift & shows Tab panel
    const tabDown = dispatchKey('keydown', 'Tab', { key: 'Tab' });
    expect(tabDown.defaultPrevented).toBe(true);
    expect(container.querySelector('[data-official-aux-panel="tab"]')).not.toBeNull();

    // Repeat Tab keydown while holding must continue preventing default focus tabbing
    const tabRepeat = dispatchKey('keydown', 'Tab', { key: 'Tab', repeat: true });
    expect(tabRepeat.defaultPrevented).toBe(true);
    expect(container.querySelector('[data-official-aux-panel="tab"]')).not.toBeNull();

    // Release Tab -> panel hides cleanly
    dispatchKey('keyup', 'Tab', { key: 'Tab' });
    expect(container.querySelector('[data-official-aux-panel]')).toBeNull();

    // 2. Hold Backquote (~) -> shows Tilde diagnostics panel, blur auto-releases
    const tildeDown = dispatchKey('keydown', 'Backquote', { key: '`' });
    expect(tildeDown.defaultPrevented).toBe(true);
    expect(container.querySelector('[data-official-aux-panel="tilde"]')).not.toBeNull();

    act(() => {
      window.dispatchEvent(new Event('blur'));
    });
    expect(container.querySelector('[data-official-aux-panel]')).toBeNull();

    // 3. Hold bare F12 -> prevents default & shows F12 help panel; keyup hides
    const f12Down = dispatchKey('keydown', 'F12', { key: 'F12' });
    expect(f12Down.defaultPrevented).toBe(true);
    expect(container.querySelector('[data-official-aux-panel="f12"]')).not.toBeNull();

    dispatchKey('keyup', 'F12', { key: 'F12' });
    expect(container.querySelector('[data-official-aux-panel]')).toBeNull();

    // 4. Ctrl+Shift+I (DevTools) is NEVER intercepted
    const devTools = dispatchKey('keydown', 'KeyI', {
      key: 'I',
      ctrlKey: true,
      shiftKey: true,
    });
    expect(devTools.defaultPrevented).toBe(false);
    expect(container.querySelector('[data-official-aux-panel]')).toBeNull();
  });

  it('NEVER hijacks spectator Tab target cycling (no preventDefault, no Tab modal), while still allowing ~ and F12', () => {
    const snapshot = makeFull7v7Snapshot();
    const container = mount(
      React.createElement(OfficialAuxPanelsHost, {
        snapshot,
        localRobot: undefined,
        isSpectator: true,
        disabled: false,
      }),
    );

    const tabDown = dispatchKey('keydown', 'Tab', { key: 'Tab' });
    expect(tabDown.defaultPrevented).toBe(false);
    expect(container.querySelector('[data-official-aux-panel="tab"]')).toBeNull();

    // Backquote and F12 remain available
    dispatchKey('keydown', 'Backquote', { key: '`' });
    expect(container.querySelector('[data-official-aux-panel="tilde"]')).not.toBeNull();
    dispatchKey('keyup', 'Backquote', { key: '`' });
    expect(container.querySelector('[data-official-aux-panel]')).toBeNull();

    dispatchKey('keydown', 'F12', { key: 'F12' });
    expect(container.querySelector('[data-official-aux-panel="f12"]')).not.toBeNull();
    dispatchKey('keyup', 'F12', { key: 'F12' });
    expect(container.querySelector('[data-official-aux-panel]')).toBeNull();
  });

  it('ignores keys while typing inside editable controls and dismisses active panel when disabled becomes true', () => {
    const snapshot = makeFull7v7Snapshot();
    const localRobot = snapshot.robots[1];
    const container = mount(
      React.createElement(
        'div',
        null,
        React.createElement('input', { type: 'text', 'data-test-input': 'true' }),
        React.createElement(OfficialAuxPanelsHost, {
          snapshot,
          localRobot,
          isSpectator: false,
          disabled: false,
        }),
      ),
    );

    const input = container.querySelector<HTMLInputElement>('[data-test-input]')!;
    const tildeInInput = dispatchKey('keydown', 'Backquote', { key: '`' }, input);
    const tabInInput = dispatchKey('keydown', 'Tab', { key: 'Tab' }, input);
    const f12InInput = dispatchKey('keydown', 'F12', { key: 'F12' }, input);
    expect(tildeInInput.defaultPrevented).toBe(false);
    expect(tabInInput.defaultPrevented).toBe(false);
    expect(f12InInput.defaultPrevented).toBe(false);
    expect(container.querySelector('[data-official-aux-panel]')).toBeNull();

    // Open Tab panel, then flip disabled -> true => immediately auto-dismisses
    dispatchKey('keydown', 'Tab', { key: 'Tab' });
    expect(container.querySelector('[data-official-aux-panel="tab"]')).not.toBeNull();

    act(() => {
      root!.render(
        React.createElement(OfficialAuxPanelsHost, {
          snapshot,
          localRobot,
          isSpectator: false,
          disabled: true,
        }),
      );
    });
    expect(container.querySelector('[data-official-aux-panel]')).toBeNull();

    // While disabled, keys are ignored and not prevented
    const f12Disabled = dispatchKey('keydown', 'F12', { key: 'F12' });
    expect(f12Disabled.defaultPrevented).toBe(false);
    expect(container.querySelector('[data-official-aux-panel]')).toBeNull();
  });
});

describe('BigMapOverlay & OfficialAuxPanelsHost KeyM — 2027 Tactical Big Map', () => {
  const sampleRobots: MinimapRobotPose[] = [
    { robotId: 3, team: 'red', x: 4, y: 1, yawRad: 0, isAlive: true, isLocalPlayer: true },
    { robotId: 1, team: 'red', x: 8, y: -2, yawRad: 0.4, isAlive: true },
    { robotId: 103, team: 'blue', x: -4, y: 0, yawRad: Math.PI, isAlive: true },
    { robotId: 101, team: 'blue', x: -8, y: 2, yawRad: Math.PI, isAlive: true },
  ];

  it('renders crisp 2027 arena asset, structures, 3v3 control zones, observer cone, pings, and enforces assistInfoEnhanced fairness', () => {
    const snap7v7 = makeFull7v7Snapshot();
    const now = Date.now();

    const props = {
      snapshot: snap7v7, viewerTeam: 'red' as const, robots: sampleRobots,
      pings: [
        { id: 9, x: 0, y: 0, team: 'red' as const, label: '集火', createdAtMs: now, ttlMs: 3200 },
        { id: 10, x: 1, y: 1, team: 'blue' as const, createdAtMs: now, ttlMs: 3200 },
      ],
    };

    const htmlTeamOnly = renderToStaticMarkup(<BigMapOverlay {...props} assistInfoEnhanced={false} />);
    expect(htmlTeamOnly).toContain('data-official-aux-panel="map"');
    expect(htmlTeamOnly).toContain('RMUC 2027 7V7');
    // SSR has no asset provider. The interactive surface remains available without a second image request.
    expect(htmlTeamOnly).toContain('data-bigmap-surface');
    expect(htmlTeamOnly).not.toContain('/minimap.png');
    expect(htmlTeamOnly).toContain('data-bigmap-structure="red-base"');
    expect(htmlTeamOnly).toContain('data-bigmap-structure="blue-outpost"');
    expect(htmlTeamOnly).toContain('data-bigmap-robot="1"');
    expect(htmlTeamOnly).toContain('data-bigmap-ping="9"');
    expect(htmlTeamOnly).not.toContain('data-bigmap-ping="10"');
    expect(htmlTeamOnly).toContain('data-bigmap-robot="3"');
    expect(htmlTeamOnly).not.toContain('data-bigmap-robot="103"');
    expect(htmlTeamOnly).not.toContain('data-bigmap-robot="101"');

    // Enhanced mode (assistInfoEnhanced=true): both teams rendered
    const htmlAll = renderToStaticMarkup(
      React.createElement(BigMapOverlay, {
        snapshot: snap7v7,
        viewerTeam: 'red',
        assistInfoEnhanced: true,
        robots: sampleRobots,
      }),
    );
    expect(htmlAll).toContain('data-bigmap-robot="101"');
    expect(htmlAll).toContain('data-bigmap-robot="103"');

    // 3V3 arena in spectator mode renders ZERO phantom cyan observer dot/FOV cone (and ignores assistInfoEnhanced=false)
    const snap3v3 = makeFull7v7Snapshot({ arenaId: 'rmul2027_3v3' });
    const html3v3 = renderToStaticMarkup(
      React.createElement(BigMapOverlay, {
        snapshot: snap3v3,
        viewerTeam: 'spectator',
        assistInfoEnhanced: false,
        robots: sampleRobots.map((r) => ({ ...r, isLocalPlayer: false })),
        observerPose: { x: 0, y: 0, yawRad: 0 },
      }),
    );
    expect(html3v3).toContain('RMUL 2027 3V3');
    expect(html3v3).not.toContain('data-bigmap-zone');
    expect(html3v3).not.toContain('data-bigmap-observer');
    expect(html3v3).not.toContain('#00DBFF');
  });

  it('triggers onMinimapPing on left-click, onTacticalMove on right-click, and onClose on button click', () => {
    const snap = makeFull7v7Snapshot();
    const onMinimapPing = vi.fn();
    const onTacticalMove = vi.fn();
    const onClose = vi.fn();
    const container = mount(
      React.createElement(BigMapOverlay, {
        snapshot: snap,
        viewerTeam: 'red',
        assistInfoEnhanced: true,
        robots: sampleRobots,
        onMinimapPing,
        onTacticalMove,
        onClose,
      }),
    );

    const svg = container.querySelector<SVGSVGElement>('[data-bigmap-surface]')!;
    act(() => {
      svg.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: 378, clientY: 196 }));
    });
    expect(onMinimapPing).toHaveBeenCalledTimes(1);
    expect(onMinimapPing.mock.calls[0][2]).toBe('rmuc2027_7v7');

    act(() => {
      svg.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 378, clientY: 196 }));
    });
    expect(onTacticalMove).toHaveBeenCalledTimes(1);

    const closeBtn = container.querySelector<HTMLButtonElement>('[data-bigmap-close]')!;
    act(() => {
      closeBtn.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('toggles Big Map with non-repeat KeyM, dismisses with Escape or blocking modal, and ignores editable inputs', () => {
    const snapshot = makeFull7v7Snapshot();
    const localRobot = snapshot.robots[1];

    // Deterministic SSR forcedPanel="map"
    expect(
      renderToStaticMarkup(
        React.createElement(OfficialAuxPanelsHost, {
          snapshot,
          localRobot,
          forcedPanel: 'map',
          viewerTeam: 'red',
          assistInfoEnhanced: true,
          minimapRobots: sampleRobots,
        }),
      ),
    ).toContain('data-official-aux-panel="map"');

    const container = mount(
      React.createElement(
        'div',
        null,
        React.createElement('input', { type: 'text', 'data-map-test-input': 'true' }),
        React.createElement(OfficialAuxPanelsHost, {
          snapshot,
          localRobot,
          isSpectator: false,
          viewerTeam: 'red',
          assistInfoEnhanced: true,
          minimapRobots: sampleRobots,
        }),
      ),
    );

    // KeyM inside input is ignored
    const input = container.querySelector<HTMLInputElement>('[data-map-test-input]')!;
    const inInput = dispatchKey('keydown', 'KeyM', { key: 'm' }, input);
    expect(inInput.defaultPrevented).toBe(false);
    expect(container.querySelector('[data-official-aux-panel="map"]')).toBeNull();

    // Tap KeyM -> opens & stays open on quick keyup; repeat KeyM does not flicker it closed
    const mOpen = dispatchKey('keydown', 'KeyM', { key: 'm' });
    expect(mOpen.defaultPrevented).toBe(true);
    expect(container.querySelector('[data-official-aux-panel="map"]')).not.toBeNull();
    dispatchKey('keydown', 'KeyM', { key: 'm', repeat: true });
    expect(container.querySelector('[data-official-aux-panel="map"]')).not.toBeNull();
    dispatchKey('keyup', 'KeyM', { key: 'm' });
    expect(container.querySelector('[data-official-aux-panel="map"]')).not.toBeNull();

    // Escape dismisses Big Map cleanly
    const esc = dispatchKey('keydown', 'Escape', { key: 'Escape' });
    expect(esc.defaultPrevented).toBe(true);
    expect(container.querySelector('[data-official-aux-panel="map"]')).toBeNull();

    // Tap KeyM again to open, then tap KeyM again to toggle closed
    dispatchKey('keydown', 'KeyM', { key: 'm' });
    expect(container.querySelector('[data-official-aux-panel="map"]')).not.toBeNull();
    dispatchKey('keydown', 'KeyM', { key: 'm' });
    expect(container.querySelector('[data-official-aux-panel="map"]')).toBeNull();

    // Blocking modal prevents KeyM from opening Big Map
    const modal = document.createElement('div');
    modal.setAttribute('data-player-settings-panel', '');
    document.body.appendChild(modal);
    try {
      const mBlocked = dispatchKey('keydown', 'KeyM', { key: 'm' });
      expect(mBlocked.defaultPrevented).toBe(false);
      expect(container.querySelector('[data-official-aux-panel="map"]')).toBeNull();
    } finally {
      modal.remove();
    }
  });
});
