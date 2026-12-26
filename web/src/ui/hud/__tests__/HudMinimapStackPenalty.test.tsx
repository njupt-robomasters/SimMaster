// @vitest-environment jsdom
import React, { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MatchStage,
  type MatchRobotSnapshot,
  type MatchSnapshot,
  type MatchTerritorySnapshot,
} from '@/contracts';
import { I18nProvider } from '@/i18n';
import { RefereeBuffKind, RefereeBuffSource, RefereeTerritoryKind } from '@/sim/referee';
import { useAppStore } from '@/store';
import { HudConsole } from '@/ui/arena/HudConsole';
import {
  PlayerSettingsPanelView,
  type OfficialHudUiPrefs,
} from '@/ui/arena/PlayerSettingsPanelView';
import { ToastStack } from '@/ui/common/ToastStack';
import { ArenaHudRoot } from '../ArenaHudRoot';
import { PenaltyScreen, formatYellowCardCountdownText } from '../PenaltyScreen';
import {
  CAPTURE_BANNER_COLORS,
  evaluateFortressBanner,
  evaluateTerritoryBanner,
} from '../overlays/UnderGoldCaptureBanners';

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
    captureSeconds: 0,
    captureHoldSeconds: 0,
    buffs: [],
    ...overrides,
  };
}

function makeTerritory(overrides: Partial<MatchTerritorySnapshot> = {}): MatchTerritorySnapshot {
  return {
    team: 'blue',
    kind: RefereeTerritoryKind.Outpost,
    fullOwner: 'blue',
    temporaryOwner: 'none',
    captureProgressSeconds: 0,
    fullControlProgressSeconds: 0,
    highGroundHolder: 'none',
    redActive: false,
    blueActive: false,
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
    elapsedSeconds: 190,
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
    robots: [
      makeRobot({ robotId: 3, team: 'red' }),
      makeRobot({ robotId: 103, team: 'blue' }),
    ],
    territories: [],
    controlZones: [],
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

const BASE_RENDER_STATS = {
  backendId: 'three-webgpu' as const,
  backendBadge: 'WebGPU',
  gpuName: 'Test GPU',
  fps: 60,
  frameTimeMs: 16.6,
  drawCalls: 10,
  triangles: 1000,
  activeArenaId: 'rmuc2027_7v7' as const,
};

const BASE_PERF = {
  worldTimeScale: 1,
  localRobotTimeScale: 1,
  physicsStepMs: 2,
  physicsHz: 200,
  isLocalSlowdownActive: false,
  engineBackend: 'mujoco-wasm' as const,
};

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(node: React.ReactElement): HTMLDivElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(node);
  });
  return container;
}

beforeEach(() => {
  useAppStore.getState().resetStore();
  window.localStorage?.clear?.();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});

afterEach(() => {
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
  vi.restoreAllMocks();
});

describe('1. P-Key showMinimap <-> Minimap Collapse Bidirectional Sync (Never Hides HudConsole)', () => {
  it('keeps HudConsole (裁判操作 / 场地道具) fully visible when showMinimap=false and bidirectionally syncs P-key and minimap toggle', () => {
    function Harness() {
      const [uiPrefs, setUiPrefs] = useState<OfficialHudUiPrefs>({
        showCrosshair: true,
        showMinimap: true,
        showCustomUi: true,
        keyboardControlSource: 'official',
        videoOrientation: 'normal',
      });
      return (
        <I18nProvider language="zh-CN" loadDictionary={async () => ({})}>
          <ArenaHudRoot
            snapshot={makeSnapshot()}
            viewerTeam="red"
            localRobotId={3}
            cameraMode={2}
            minimapVisibility={2}
            renderStats={BASE_RENDER_STATS}
            perf={BASE_PERF}
            showMinimap={uiPrefs.showMinimap}
            onShowMinimapChange={(show) => setUiPrefs((p) => ({ ...p, showMinimap: show }))}
            rightDockSlot={<HudConsole defaultCollapsed={false} />}
          />
          <PlayerSettingsPanelView
            isOpen
            onClose={() => {}}
            uiPrefs={uiPrefs}
            onUiPrefsChange={(patch) => setUiPrefs((p) => ({ ...p, ...patch }))}
          />
        </I18nProvider>
      );
    }

    const host = mount(<Harness />);

    const minimapSelect = host.querySelector<HTMLSelectElement>('select[aria-label="小地图设置"]');
    expect(minimapSelect).not.toBeNull();
    expect(minimapSelect!.value).toBe('show');
    expect(host.querySelector('[data-official-minimap-frameless]')).not.toBeNull();
    expect(host.querySelector('[data-hud-console]')).not.toBeNull();
    expect(host.textContent).toContain('裁判操作');
    expect(host.textContent).toContain('场地道具');

    // Step 1: Turn OFF 小地图设置 in P-key panel -> minimap collapses to expand bar, HudConsole STAYS mounted & usable!
    act(() => {
      const nativeSetter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
      nativeSetter.call(minimapSelect!, 'hide');
      minimapSelect!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(minimapSelect!.value).toBe('hide');
    expect(host.querySelector('[data-official-minimap-frameless]')).toBeNull();
    const expandBtn = host.querySelector<HTMLButtonElement>('[data-minimap-expand-btn]');
    expect(expandBtn).not.toBeNull();
    expect(expandBtn!.textContent).toContain('小地图');
    expect(expandBtn!.textContent).toContain('▴');
    // HudConsole (裁判操作 / 场地道具) MUST remain visible!
    expect(host.querySelector('[data-hud-console]')).not.toBeNull();
    expect(host.textContent).toContain('裁判操作');
    expect(host.textContent).toContain('场地道具');

    // Step 2: Click minimap expand bar -> minimap expands AND P-key dropdown flips back to 'show'!
    act(() => {
      expandBtn!.click();
    });
    expect(minimapSelect!.value).toBe('show');
    expect(host.querySelector('[data-official-minimap-frameless]')).not.toBeNull();
    expect(host.querySelector('[data-hud-console]')).not.toBeNull();

    // Step 3: Click minimap's own collapse button `▾` -> minimap collapses AND P-key dropdown flips to 'hide', HudConsole stays visible!
    const collapseBtn = host.querySelector<HTMLButtonElement>('[data-minimap-collapse-btn]');
    expect(collapseBtn).not.toBeNull();
    act(() => {
      collapseBtn!.click();
    });
    expect(minimapSelect!.value).toBe('hide');
    expect(host.querySelector('[data-official-minimap-frameless]')).toBeNull();
    expect(host.querySelector('[data-minimap-expand-btn]')).not.toBeNull();
    expect(host.querySelector('[data-hud-console]')).not.toBeNull();
  });
});

describe('2. Outpost/Fortress Capture Color Policy (Blue Active / Amber Negative / Zero Red) + Zero-Overlap Under-Gold Stack', () => {
  it('uses Theme Blue (#1FA4F5) for Red & Blue active capture/recovery, Amber (#F4A261/#FFD376) for retreat/contested/hold, NEVER Red', () => {
    const redOnBlueOutpost = makeRobot({ robotId: 3, team: 'red', rfidMask1: 1 << 9 });
    const blueOnRedOutpost = makeRobot({ robotId: 103, team: 'blue', rfidMask1: 1 << 8 });

    // Red capturing Blue Outpost -> Blue (#1FA4F5), NEVER Red
    const redCaptureOutpost = evaluateTerritoryBanner(
      makeSnapshot({
        robots: [redOnBlueOutpost, makeRobot({ robotId: 103, team: 'blue' })],
        territories: [
          makeTerritory({
            team: 'blue',
            fullOwner: 'blue',
            captureProgressSeconds: 2.5,
            redActive: true,
            blueActive: false,
          }),
        ],
      }),
      3,
      0,
    );
    expect(redCaptureOutpost?.mode).toBe('capture');
    expect(redCaptureOutpost?.barColor).toBe(CAPTURE_BANNER_COLORS.blue);
    expect(redCaptureOutpost?.accentColor).toBe(CAPTURE_BANNER_COLORS.blue);

    // Blue capturing Red Outpost -> Blue (#1FA4F5)
    const blueCaptureOutpost = evaluateTerritoryBanner(
      makeSnapshot({
        robots: [makeRobot({ robotId: 3, team: 'red' }), blueOnRedOutpost],
        territories: [
          makeTerritory({
            team: 'red',
            fullOwner: 'red',
            captureProgressSeconds: 2.5,
            redActive: false,
            blueActive: true,
          }),
        ],
      }),
      103,
      0,
    );
    expect(blueCaptureOutpost?.mode).toBe('capture');
    expect(blueCaptureOutpost?.barColor).toBe('#1FA4F5');

    // Outpost retreat (Red OR Blue) -> Amber (#FFD376 / #F4A261), NEVER Red
    const redRetreat = evaluateTerritoryBanner(
      makeSnapshot({
        robots: [makeRobot({ robotId: 3, team: 'red' }), makeRobot({ robotId: 103, team: 'blue' })],
        territories: [
          makeTerritory({
            team: 'blue',
            fullOwner: 'blue',
            captureProgressSeconds: 1.8,
            redActive: false,
            blueActive: false,
          }),
        ],
      }),
      3,
      0,
    );
    expect(redRetreat?.mode).toBe('retreat');
    expect(redRetreat?.barColor).toBe('#FFD376');
    expect(redRetreat?.accentColor).toBe('#F4A261');

    // Outpost contested -> Amber (#FFD376 / #F4A261)
    const contested = evaluateTerritoryBanner(
      makeSnapshot({
        robots: [redOnBlueOutpost, makeRobot({ robotId: 103, team: 'blue', rfidMask1: 1 << 9 })],
        territories: [
          makeTerritory({
            team: 'blue',
            fullOwner: 'blue',
            captureProgressSeconds: 3.0,
            redActive: true,
            blueActive: true,
          }),
        ],
      }),
      3,
      0,
    );
    expect(contested?.mode).toBe('contested');
    expect(contested?.barColor).toBe('#FFD376');
    expect(contested?.accentColor).toBe('#F4A261');

    // Outpost recovery (even when Red holds temp ownership) -> Blue (#1FA4F5)
    const recovery = evaluateTerritoryBanner(
      makeSnapshot({
        territories: [
          makeTerritory({
            team: 'blue',
            fullOwner: 'blue',
            temporaryOwner: 'red',
            fullControlProgressSeconds: 1.5,
          }),
        ],
      }),
      3,
      0,
    );
    expect(recovery?.mode).toBe('recovery');
    expect(recovery?.barColor).toBe('#1FA4F5');
    expect(recovery?.accentColor).toBe('#1FA4F5');

    // Red team capturing enemy fortress -> Blue (#1FA4F5), NEVER Red; Hold retention -> Amber
    const redFortressActive = makeRobot({
      robotId: 3,
      team: 'red',
      captureSeconds: 5.0,
      captureHoldSeconds: 3.0,
      buffs: [
        {
          kind: RefereeBuffKind.Vulnerability,
          value: 1,
          remainingSeconds: 2,
          totalSeconds: 2,
          sourceCode: RefereeBuffSource.Fortress,
          isSustainedActive: true,
        },
      ],
    });
    const fortActive = evaluateFortressBanner(makeSnapshot({ robots: [redFortressActive] }), 3, 0);
    expect(fortActive?.mode).toBe('capture');
    expect(fortActive?.barColor).toBe('#1FA4F5');
    expect(fortActive?.accentColor).toBe('#1FA4F5');

    const redFortressHold = makeRobot({
      robotId: 3,
      team: 'red',
      captureSeconds: 5.0,
      captureHoldSeconds: 2.2,
      buffs: [],
    });
    const fortHold = evaluateFortressBanner(makeSnapshot({ robots: [redFortressHold] }), 3, 0);
    expect(fortHold?.mode).toBe('hold');
    expect(fortHold?.barColor).toBe('#FFD376');
    expect(fortHold?.accentColor).toBe('#F4A261');
  });

  it('stacks simultaneous capture banner + 6s delivery countdown + 4-color toast vertically inside one centered [data-under-gold-stack="true"] with zero overlapping fixed children', () => {
    useAppStore.getState().setScreen('arena');
    useAppStore.getState().pushToast('info', '已切换至第一人称 (FPV)');

    const redCapturing = makeRobot({
      robotId: 3,
      team: 'red',
      rfidMask1: 1 << 9,
      captureSeconds: 4.0,
      captureHoldSeconds: 3.0,
      buffs: [
        {
          kind: RefereeBuffKind.Vulnerability,
          value: 1,
          remainingSeconds: 2,
          totalSeconds: 2,
          sourceCode: RefereeBuffSource.Fortress,
          isSustainedActive: true,
        },
      ],
    });
    const snap = makeSnapshot({
      robots: [redCapturing, makeRobot({ robotId: 103, team: 'blue' })],
      territories: [
        makeTerritory({
          team: 'blue',
          fullOwner: 'blue',
          captureProgressSeconds: 2.4,
          redActive: true,
          blueActive: false,
        }),
      ],
    });

    const host = mount(
      <I18nProvider language="zh-CN" loadDictionary={async () => ({})}>
        <ArenaHudRoot
          snapshot={snap}
          viewerTeam="red"
          localRobotId={3}
          cameraMode={1}
          minimapVisibility={2}
          renderStats={BASE_RENDER_STATS}
          perf={BASE_PERF}
          pendingDelivery={{ kind: 'ammo', remainingSeconds: 4.2, totalSeconds: 6, amount: 100 }}
        />
        {/* Mirrors App.tsx mounting global ToastStack with hideInArena to verify zero duplicate toasts */}
        <ToastStack hideInArena />
      </I18nProvider>,
    );

    const stack = host.querySelector<HTMLElement>('[data-under-gold-stack="true"]');
    expect(stack).not.toBeNull();
    expect(stack!.className).toContain('fixed');
    expect(stack!.className).toContain('left-1/2');
    expect(stack!.className).not.toContain('-translate-x-1/2');
    expect(stack!.style.transform).toContain('translateX(-50%)');
    expect(stack!.className).toContain('flex-col');

    const captureEl = stack!.querySelector<HTMLElement>('[data-under-gold-capture-banners]');
    const deliveryEl = stack!.querySelector<HTMLElement>('[data-remote-delivery-banner]');
    const toastHostEl = stack!.querySelector<HTMLElement>('[data-under-gold-toast-host="true"]');

    expect(captureEl).not.toBeNull();
    expect(deliveryEl).not.toBeNull();
    expect(toastHostEl).not.toBeNull();

    // Strict top-to-bottom DOM order: Capture -> Delivery -> Toast
    expect(captureEl!.compareDocumentPosition(deliveryEl!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(deliveryEl!.compareDocumentPosition(toastHostEl!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // None of the embedded children use `fixed` positioning (zero sibling overlap!)
    expect(captureEl!.className).not.toContain('fixed');
    expect(deliveryEl!.className).not.toContain('fixed');
    expect(toastHostEl!.className).not.toContain('fixed');

    // Only ONE delivery banner & ONE toast host exist across the entire document (no duplicates!)
    expect(host.querySelectorAll('[data-remote-delivery-banner]')).toHaveLength(1);
    expect(host.querySelectorAll('[data-arena-toast-host]')).toHaveLength(1);

    // Outpost & Fortress banners inside the stack contain Blue, zero Red
    expect(captureEl!.innerHTML).toContain('#1FA4F5');
    expect(captureEl!.innerHTML).not.toContain('#FF4655');
    expect(captureEl!.innerHTML).not.toContain('#E63946');
  });
});

describe('3. Non-Blocking Viewport-Only Yellow Card Mask & Red Card Zero-Shield', () => {
  it('renders concise Yellow Card copy at z-[8] pointer-events-none strictly below HUD controls and renders null for Red Card', () => {
    expect(formatYellowCardCountdownText(5.0)).toBe('5 秒后解除遮挡');
    expect(formatYellowCardCountdownText(4.01)).toBe('5 秒后解除遮挡');
    expect(formatYellowCardCountdownText(3.9)).toBe('4 秒后解除遮挡');
    expect(formatYellowCardCountdownText(0.2)).toBe('1 秒后解除遮挡');

    // Red card NEVER renders a vision shield
    expect(
      renderToStaticMarkup(
        <PenaltyScreen
          penalty={{
            kind: 'red',
            offenderLabel: 'R3',
            robotName: '红 3 步兵',
            penaltyPercent: 100,
            remainingSeconds: 0,
            yellowCards: 3,
          }}
        />,
      ),
    ).toBe('');

    // Yellow card renders inside ArenaHudRoot below ALL HUD layers, even when canManageRoom=false!
    const host = mount(
      <I18nProvider language="zh-CN" loadDictionary={async () => ({})}>
        <ArenaHudRoot
          snapshot={makeSnapshot()}
          viewerTeam="red"
          localRobotId={3}
          cameraMode={1}
          minimapVisibility={2}
          canManageRoom={false}
          renderStats={BASE_RENDER_STATS}
          perf={BASE_PERF}
          penaltyState={{
            kind: 'yellow',
            offenderLabel: 'R3',
            robotName: '红 3 步兵',
            penaltyPercent: 15,
            remainingSeconds: 4.3,
            yellowCards: 1,
          }}
          rightDockSlot={<HudConsole defaultCollapsed={false} />}
        />
      </I18nProvider>,
    );

    const penaltyEl = host.querySelector<HTMLElement>('[data-penalty-screen="yellow"]');
    expect(penaltyEl).not.toBeNull();
    expect(penaltyEl!.className).toContain('pointer-events-none');
    expect(penaltyEl!.className).toContain('z-[8]');
    expect(penaltyEl!.className).not.toContain('z-[45]');
    expect(penaltyEl!.textContent).toContain('黄牌警告');
    expect(penaltyEl!.textContent).toContain('5 秒后解除遮挡');
    expect(penaltyEl!.textContent).not.toContain('视野屏蔽倒计时');
    expect(penaltyEl!.textContent).not.toContain('扣血');

    // All HUD controls stay mounted & clickable ON TOP of z-[8] viewport mask
    expect(host.querySelector('[data-hud-console]')).not.toBeNull();
    expect(host.querySelector('[data-official-minimap-dock]')).not.toBeNull();
    expect(host.querySelector('[data-under-gold-stack="true"]')).not.toBeNull();
  });
});
