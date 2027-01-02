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
import { MATCH_STAGE, RefereeBuffKind, RefereeBuffSource, RefereeEngine2027, RefereeTerritoryKind } from '@/sim/referee';
import { buildMatchTickFromSnapshot } from '@/net/MultiplayerSessionBridge';
import { decodeEnvelope, encodeEnvelope } from '@/net/ProtoCodec';
import { derivePenaltyScreenState } from '@/app/ArenaViewportController';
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

async function mount(node: React.ReactElement): Promise<HTMLDivElement> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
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
  it.each(['rmul2027_3v3', 'rmul2027_1v1', 'lab_flat'] as const)(
    'closes the props debugger and hides its entry and tooltip on %s', async (arenaId) => {
      const host = await mount(
        <I18nProvider language="zh-CN" loadDictionary={async () => ({})}>
          <HudConsole defaultTab="props" />
        </I18nProvider>,
      );
      expect(host.querySelector('[data-prop-locate-btn]')).not.toBeNull();
      act(() => useAppStore.getState().setArenaId(arenaId));
      expect(host.textContent).toContain('裁判操作');
      expect(host.textContent).not.toContain('道具');
      expect(host.querySelector('[data-prop-locate-btn]')).toBeNull();
      act(() => host.querySelector<HTMLButtonElement>('button[title="收起到右侧边缘"]')!.click());
      const collapsed = host.querySelector<HTMLButtonElement>('[data-hud-console-collapsed] button')!;
      expect(collapsed.title).toBe('展开裁判控制台');
      expect(collapsed.textContent).not.toContain('道具');
      act(() => collapsed.click());
      act(() => useAppStore.getState().setArenaId('rmuc2027_7v7'));
      expect(host.textContent).toContain('场地道具');
      expect(host.querySelector('[data-prop-locate-btn]')).toBeNull();
    },
  );

  it('keeps HudConsole (裁判操作 / 场地道具) fully visible when showMinimap=false and bidirectionally syncs P-key and minimap toggle', async () => {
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
            assistInfoEnhanced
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

    const host = await mount(<Harness />);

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

  it('stacks simultaneous capture banner + 6s delivery countdown + 4-color toast vertically inside one centered [data-under-gold-stack="true"] with zero overlapping fixed children', async () => {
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

    const host = await mount(
      <I18nProvider language="zh-CN" loadDictionary={async () => ({})}>
        <ArenaHudRoot
          snapshot={snap}
          viewerTeam="red"
          localRobotId={3}
          cameraMode={1}
          assistInfoEnhanced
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

describe('3. Official Yellow Card (YellowWarningMask) & Red Card Grayscale (ServerKillMask)', () => {
  it('renders official YellowWarningMask copy, geometry & z-[8] layering and grayscale-only Red Card ServerKillMask', async () => {
    expect(formatYellowCardCountdownText(5.0)).toBe('5s后解除界面遮挡');
    expect(formatYellowCardCountdownText(4.01)).toBe('5s后解除界面遮挡');
    expect(formatYellowCardCountdownText(4.000000000000003)).toBe('4s后解除界面遮挡');
    expect(formatYellowCardCountdownText(4.0001)).toBe('5s后解除界面遮挡');
    expect(formatYellowCardCountdownText(3.0)).toBe('3s后解除界面遮挡');
    expect(formatYellowCardCountdownText(0.2)).toBe('1s后解除界面遮挡');
    expect(formatYellowCardCountdownText(0)).toBe('1s后解除界面遮挡');

    // Red Card renders grayscale-only FPV (NO opaque screen blackout) + compact 584x144 罚下 plaque
    const redMarkup = renderToStaticMarkup(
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
    );
    expect(redMarkup).toContain('data-penalty-screen="red"');
    expect(redMarkup).toContain('data-red-card-grayscale="true"');
    expect(redMarkup).toContain('grayscale(1)');
    expect(redMarkup).toContain('background:transparent');
    expect(redMarkup).not.toContain('radial-gradient');
    expect(redMarkup).toContain('z-[8]');
    expect(redMarkup).toContain('pointer-events-none');
    expect(redMarkup).toContain('h-[144px]');
    expect(redMarkup).toContain('max-w-[584px]');
    expect(redMarkup).toContain('data-plaque-edge-bar="left"');
    expect(redMarkup).toContain('data-plaque-edge-bar="right"');
    expect(redMarkup).toContain('>罚下<');
    expect(redMarkup).toContain('严重违反规则规定；被处以红牌警告，不可复活');
    expect(redMarkup).not.toContain('data-penalty-headline');
    expect(redMarkup).not.toContain('<svg');

    // Teammate & Dual Yellow Card formatting
    const teammateMarkup = renderToStaticMarkup(
      <PenaltyScreen
        penalty={{
          kind: 'yellow',
          offenderLabel: 'R3',
          robotName: '红 3 步兵',
          penaltyPercent: 30,
          remainingSeconds: 3.0,
          offenderRobotId: 3,
          isTeammateOffender: true,
        }}
      />,
    );
    expect(teammateMarkup).toContain('>R3违规<');
    expect(teammateMarkup).not.toContain('R3 违规');
    expect(teammateMarkup).toContain('红方3号机器人违规，队友扣血30%，');
    expect(teammateMarkup).toContain('>3s<');
    expect(teammateMarkup).not.toContain('3.0s');
    expect(teammateMarkup).toContain('后解除界面遮挡');

    const dualMarkup = renderToStaticMarkup(
      <PenaltyScreen
        penalty={{
          kind: 'yellow',
          offenderLabel: '',
          robotName: '',
          penaltyPercent: 15,
          remainingSeconds: 4.1,
          isDual: true,
          offenderRobotId: 0,
        }}
      />,
    );
    expect(dualMarkup).not.toContain('data-penalty-headline');
    expect(dualMarkup).toContain('>双方黄牌<');
    expect(dualMarkup).toContain('双方违规，扣血15%，');
    expect(dualMarkup).toContain('>5s<');
    expect(dualMarkup).not.toContain('<svg');

    // A seated manager keeps the simulator controls, never live competition HUD elements.
    const host = await mount(
      <I18nProvider language="zh-CN" loadDictionary={async () => ({})}>
        <ArenaHudRoot
          snapshot={makeSnapshot({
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
                text: 'CUSTOM UI',
              },
            ],
          })}
          viewerTeam="red"
          localRobotId={3}
          cameraMode={1}
          assistInfoEnhanced
          canManageRoom
          renderStats={BASE_RENDER_STATS}
          perf={BASE_PERF}
          penaltyState={{
            kind: 'yellow',
            offenderLabel: 'R3',
            robotName: '红 3 步兵',
            penaltyPercent: 15,
            remainingSeconds: 2.3,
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
    expect(penaltyEl!.querySelectorAll('[data-plaque-edge-bar]')).toHaveLength(2);
    expect(penaltyEl!.querySelector('svg')).toBeNull();
    expect(penaltyEl!.querySelector('[data-penalty-headline]')?.textContent).toBe('R3违规');
    expect(penaltyEl!.querySelector('[data-penalty-title]')?.textContent).toBe('黄牌警告');
    expect(penaltyEl!.querySelector('[data-penalty-body]')?.textContent).toBe(
      '红方3号机器人违规，扣血15%，3s后解除界面遮挡',
    );
    expect(penaltyEl!.textContent).not.toContain('3.0s');

    expect(host.querySelector('[data-hud-console]')).not.toBeNull();
    expect(host.querySelector('[data-referee-controls]')).not.toBeNull();
    expect(host.querySelector('[data-official-scoreboard]')).toBeNull();
    expect(host.querySelector('[data-official-minimap-frameless]')).toBeNull();
    expect(host.querySelector('[data-bottom-left-status-panel]')).toBeNull();
    expect(host.querySelector('[data-under-gold-stack="true"]')).toBeNull();
    expect(host.querySelector('[data-heat-reticle-canvas="true"]')).toBeNull();
    expect(host.querySelector('canvas[aria-label="0x0301 Custom UI"]')).toBeNull();
  });

  it('masks live HUD and retains permitted controls on a grayscale red card and enforces CardPenalty.cs 15%/30%/5% teammate + dual yellow parity over Proto3', async () => {
    // 1. ArenaHudRoot with local robot red-card ejected (no explicit penaltyState override)
    const ejectedSnap = makeSnapshot({
      robots: [
        makeRobot({ robotId: 3, team: 'red', hp: 0, isAlive: false, isRedCardEjected: true, yellowCards: 3 }),
        makeRobot({ robotId: 103, team: 'blue' }),
      ],
    });
    const host = await mount(
      <I18nProvider language="zh-CN" loadDictionary={async () => ({})}>
        <ArenaHudRoot
          snapshot={ejectedSnap}
          viewerTeam="red"
          localRobotId={3}
          cameraMode={1}
          assistInfoEnhanced
          renderStats={BASE_RENDER_STATS}
          perf={BASE_PERF}
          rightDockSlot={<HudConsole defaultCollapsed={false} />}
        />
      </I18nProvider>,
    );

    const redEl = host.querySelector<HTMLElement>('[data-penalty-screen="red"]');
    expect(redEl).not.toBeNull();
    expect(redEl!.className).toContain('pointer-events-none');
    expect(redEl!.className).toContain('z-[8]');
    expect(redEl!.style.background).toBe('transparent');
    expect(redEl!.getAttribute('data-red-card-grayscale')).toBe('true');
    expect(redEl!.querySelector('[data-penalty-title]')?.textContent).toBe('罚下');
    expect(redEl!.querySelector('[data-penalty-body]')?.textContent).toBe(
      '严重违反规则规定；被处以红牌警告，不可复活',
    );
    expect(redEl!.querySelector('[data-penalty-headline]')).toBeNull();
    expect(host.querySelector('[data-hud-console]')).not.toBeNull();
    expect(host.querySelector('[data-referee-controls]')).not.toBeNull();
    expect(host.querySelector('[data-official-minimap-frameless]')).toBeNull();
    expect(host.querySelector('[data-bottom-left-status-panel]')).toBeNull();
    expect(host.querySelector('[data-heat-reticle-canvas="true"]')).toBeNull();
    expect(host.querySelector('[data-respawn-screen]')).toBeNull();

    // 2. CardPenalty.cs parity: single yellow card #1 on Red 3 -> offender (-15%, +5s) & alive teammate Red 4 (-5%, +2s, min 1 HP floor); enemy Blue 103 untouched
    const hostRef = new RefereeEngine2027('rmuc2027_7v7');
    hostRef.skipToStage(MATCH_STAGE.InProgress);
    // Put Red 1 at 2 HP to verify min 1 HP floor for teammate penalty
    hostRef.applyCommand('set_hp', 1, 2);
    // Kill Red 6 to verify dead teammates stay at 0 HP and 0 screen block
    hostRef.applyCommand('set_hp', 6, 0);
    const blue103InitialHp = hostRef.getSnapshot().robots.find((r) => r.robotId === 103)!.hp;

    hostRef.applyCommand('yellow-card', 3);
    const snap1 = hostRef.getSnapshot();
    const r3First = snap1.robots.find((r) => r.robotId === 3)!;
    const r4Teammate = snap1.robots.find((r) => r.robotId === 4)!;
    const r1Floor = snap1.robots.find((r) => r.robotId === 1)!;
    const r6Dead = snap1.robots.find((r) => r.robotId === 6)!;
    const b103Enemy = snap1.robots.find((r) => r.robotId === 103)!;

    expect(r3First.hp).toBe(r3First.maxHp - Math.round(r3First.maxHp * 0.15)); // 200 -> 170
    expect(r3First.screenBlockSeconds).toBeCloseTo(5.0, 5);
    expect(r3First.penaltyPercent).toBe(15);
    expect(r3First.penaltyOffenderId).toBe(3);

    expect(r4Teammate.hp).toBe(r4Teammate.maxHp - Math.round(r4Teammate.maxHp * 0.05)); // 200 -> 190
    expect(r4Teammate.screenBlockSeconds).toBeCloseTo(2.0, 5);
    expect(r4Teammate.penaltyPercent).toBe(5);
    expect(r4Teammate.penaltyOffenderId).toBe(3);
    expect(r4Teammate.yellowCards).toBe(0);

    expect(r1Floor.hp).toBe(1); // min 1 HP floor
    expect(r1Floor.screenBlockSeconds).toBeCloseTo(2.0, 5);
    expect(r6Dead.hp).toBe(0);
    expect(r6Dead.screenBlockSeconds).toBe(0);
    expect(b103Enemy.hp).toBe(blue103InitialHp);
    expect(b103Enemy.screenBlockSeconds).toBe(0);

    const offenderState = derivePenaltyScreenState(r3First)!;
    expect(offenderState).toMatchObject({
      kind: 'yellow',
      offenderLabel: 'R3',
      penaltyPercent: 15,
      isDual: false,
      isOffender: true,
      isTeammateOffender: false,
    });
    const teammateState = derivePenaltyScreenState(r4Teammate)!;
    expect(teammateState).toMatchObject({
      kind: 'yellow',
      offenderLabel: 'R3',
      penaltyPercent: 5,
      remainingSeconds: 2.0,
      isDual: false,
      isOffender: false,
      isTeammateOffender: true,
    });
    const teammateHtml = renderToStaticMarkup(<PenaltyScreen penalty={teammateState} />);
    expect(teammateHtml).toContain('>R3违规<');
    expect(teammateHtml).toContain('红方3号机器人违规，队友扣血5%，');
    expect(teammateHtml).toContain('>2s<');

    // Proto3 MatchTick round-trip preserves offender (15%, offender=3) AND teammate (5%, offender=3)
    const wire1 = encodeEnvelope({
      matchTick: buildMatchTickFromSnapshot(snap1, 10, 1000, { referee: hostRef }),
    });
    const guestRef = new RefereeEngine2027('rmuc2027_7v7');
    guestRef.hydrateFromMatchTick(decodeEnvelope(wire1).matchTick!);
    const guestR3First = guestRef.getSnapshot().robots.find((r) => r.robotId === 3)!;
    const guestR4Teammate = guestRef.getSnapshot().robots.find((r) => r.robotId === 4)!;
    expect(guestR3First.penaltyPercent).toBe(15);
    expect(guestR3First.penaltyOffenderId).toBe(3);
    expect(guestR4Teammate.penaltyPercent).toBe(5);
    expect(guestR4Teammate.penaltyOffenderId).toBe(3);

    // 3. Repeat yellow card #2 within 30s on Red 3 -> 30% penalty propagated cleanly to plaque
    hostRef.applyCommand('yellow-card', 3);
    const r3Second = hostRef.getSnapshot().robots.find((r) => r.robotId === 3)!;
    expect(r3Second.penaltyPercent).toBe(30);
    const secondState = derivePenaltyScreenState(r3Second)!;
    expect(secondState).toMatchObject({ kind: 'yellow', penaltyPercent: 30, isOffender: true });
    const secondHtml = renderToStaticMarkup(<PenaltyScreen penalty={secondState} />);
    expect(secondHtml).toContain('红方3号机器人违规，扣血30%，');

    // 4. Dual yellow card (`yellow-both`) -> -5% HP, +2s screen block, offenderId = 0 -> `isDual: true` across Proto3 wire!
    const dualRef = new RefereeEngine2027('rmuc2027_7v7');
    dualRef.skipToStage(MATCH_STAGE.InProgress);
    dualRef.applyCommand('yellow-both');
    const dualSnap = dualRef.getSnapshot();
    const dualR3 = dualSnap.robots.find((r) => r.robotId === 3)!;
    const dualB103 = dualSnap.robots.find((r) => r.robotId === 103)!;
    expect(dualR3.hp).toBe(dualR3.maxHp - Math.round(dualR3.maxHp * 0.05));
    expect(dualB103.hp).toBe(dualB103.maxHp - Math.round(dualB103.maxHp * 0.05));
    expect(dualR3.screenBlockSeconds).toBeCloseTo(2.0, 5);
    expect(dualR3.penaltyPercent).toBe(5);
    expect(dualR3.penaltyOffenderId).toBe(0);
    expect(derivePenaltyScreenState(dualR3)).toMatchObject({
      kind: 'yellow',
      isDual: true,
      offenderLabel: '',
      penaltyPercent: 5,
    });

    const wireDual = encodeEnvelope({
      matchTick: buildMatchTickFromSnapshot(dualSnap, 11, 2000, { referee: dualRef }),
    });
    const guestDualRef = new RefereeEngine2027('rmuc2027_7v7');
    guestDualRef.hydrateFromMatchTick(decodeEnvelope(wireDual).matchTick!);
    for (const id of [7, 107]) {
      const sentry = guestDualRef.getRobotSnapshot(id)!;
      expect(sentry).toMatchObject({ chassisCutSeconds: 0, chassisPowerOn: true, yellowCards: 0 });
      expect(derivePenaltyScreenState(sentry)).toMatchObject({
        kind: 'yellow', isDual: true, penaltyPercent: 5, remainingSeconds: 2,
      });
    }
    const guestDualR3 = guestDualRef.getSnapshot().robots.find((r) => r.robotId === 3)!;
    expect(guestDualR3.penaltyPercent).toBe(5);
    expect(guestDualR3.penaltyOffenderId).toBe(0);
    const guestDualState = derivePenaltyScreenState(guestDualR3)!;
    expect(guestDualState).toMatchObject({
      kind: 'yellow',
      isDual: true,
      offenderLabel: '',
      penaltyPercent: 5,
    });
    const guestDualHtml = renderToStaticMarkup(<PenaltyScreen penalty={guestDualState} />);
    expect(guestDualHtml).not.toContain('data-penalty-headline');
    expect(guestDualHtml).toContain('>双方黄牌<');
    expect(guestDualHtml).toContain('双方违规，扣血5%，');
    expect(guestDualHtml).toContain('>2s<');
  });
});
