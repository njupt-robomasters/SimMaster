// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_LOBBY_RULES, MatchStage, type MatchRobotSnapshot, type MatchSnapshot } from '@/contracts';
import { I18nProvider } from '@/i18n';
import { useAppStore } from '@/store';
import { GlobalTopChromeView } from '@/ui/arena/GlobalTopChromeView';
import { QuickAudioPopover } from '@/ui/arena/QuickAudioPopover';
import { RoomFairnessSection } from '@/ui/arena/room/RoomFairnessSection';
import { RefereeActionGrid } from '@/ui/arena/console/RefereeActionGrid';
import { ArenaHudRoot } from '../ArenaHudRoot';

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

describe('ArenaHudRoot Right-Edge Collapse/Expand Tab & Referee Verdict Parity', () => {
  it('renders native right-edge collapse/expand tab (« / ») and toggles right console + minimap column', () => {
    const host = mount(
      <I18nProvider language="zh-CN" loadDictionary={async () => ({})}>
        <ArenaHudRoot
          snapshot={makeSnapshot()}
          viewerTeam="red"
          localRobotId={3}
          cameraMode={2}
          minimapVisibility={2}
          renderStats={{
            backendId: 'three-webgpu',
            backendBadge: 'WebGPU',
            gpuName: 'Test GPU',
            fps: 60,
            frameTimeMs: 16.6,
            drawCalls: 10,
            triangles: 1000,
            activeArenaId: 'rmuc2027_7v7',
          }}
          perf={{
            worldTimeScale: 1,
            localRobotTimeScale: 1,
            physicsStepMs: 2,
            physicsHz: 200,
            isLocalSlowdownActive: false,
            engineBackend: 'mujoco-wasm',
          }}
          rightDockSlot={<div data-test-console-slot="true">console</div>}
        />
      </I18nProvider>,
    );

    const tab = host.querySelector('[data-right-edge-collapse-tab]') as HTMLButtonElement | null;
    expect(tab).not.toBeNull();
    expect(tab!.textContent?.trim()).toBe('»');
    expect(tab!.getAttribute('aria-expanded')).toBe('true');
    expect(tab!.getAttribute('title')).toBe('展开 / 收起右侧赛事与小地图面板');
    expect(host.querySelector('[data-official-minimap-dock]')).not.toBeNull();
    expect(host.querySelector('[data-test-console-slot]')).not.toBeNull();

    // Collapse right column
    act(() => {
      tab!.click();
    });
    expect(tab!.textContent?.trim()).toBe('«');
    expect(tab!.getAttribute('aria-expanded')).toBe('false');
    expect(host.querySelector('[data-official-minimap-dock]')).toBeNull();
    expect(host.querySelector('[data-test-console-slot]')).toBeNull();

    // Re-expand right column
    act(() => {
      tab!.click();
    });
    expect(tab!.textContent?.trim()).toBe('»');
    expect(tab!.getAttribute('aria-expanded')).toBe('true');
    expect(host.querySelector('[data-official-minimap-dock]')).not.toBeNull();
    expect(host.querySelector('[data-test-console-slot]')).not.toBeNull();
  });

  it('aligns RefereeActionGrid verdict wording with native HudConsole.axaml and maps Red Loses -> blue-win, Blue Loses -> red-win, Abort -> draw', () => {
    const onVerdict = vi.fn();
    const host = mount(
      <I18nProvider language="zh-CN" loadDictionary={async () => ({})}>
        <RefereeActionGrid
          matchStage={MatchStage.InProgress}
          verdictMenuOpen
          onDispatch={() => {}}
          onVerdictChoice={onVerdict}
        />
      </I18nProvider>,
    );

    const redLosesBtn = host.querySelector('[data-verdict-choice="red-loses"]') as HTMLButtonElement;
    const blueLosesBtn = host.querySelector('[data-verdict-choice="blue-loses"]') as HTMLButtonElement;
    const abortBtn = host.querySelector('[data-verdict-choice="abort"]') as HTMLButtonElement;
    expect(redLosesBtn.textContent?.trim()).toBe('判红方负');
    expect(blueLosesBtn.textContent?.trim()).toBe('判蓝方负');
    expect(abortBtn.textContent?.trim()).toBe('中止比赛');

    act(() => {
      redLosesBtn.click();
      blueLosesBtn.click();
      abortBtn.click();
    });
    expect(onVerdict.mock.calls).toEqual([['blue-win'], ['red-win'], ['draw']]);
  });
});

describe('P0 i18n English Translation Parity across Owned Arena Components', () => {
  it('translates GlobalTopChromeView, QuickAudioPopover, RoomFairnessSection, RefereeActionGrid and ArenaHudRoot cleanly to en-US', () => {
    const renderEn = (node: React.ReactElement) =>
      renderToStaticMarkup(<I18nProvider language="en-US">{node}</I18nProvider>);

    const chromeEn = renderEn(
      React.createElement(GlobalTopChromeView, { showRobotPill: true, inline: true }),
    );
    expect(chromeEn).toContain('Robot &amp; Control');
    expect(chromeEn).toContain('Graphics');
    expect(chromeEn).toContain('Audio');
    expect(chromeEn).not.toContain('战车与操控');
    expect(chromeEn).not.toContain('画质');
    expect(chromeEn).not.toContain('音频');

    const audioEn = renderEn(React.createElement(QuickAudioPopover, { onClose: () => {} }));
    expect(audioEn).toContain('Audio Control');
    expect(audioEn).toContain('Mute All');
    expect(audioEn).toContain('SFX Volume');
    expect(audioEn).toContain('BGM Volume');
    expect(audioEn).toContain('Test');
    expect(audioEn).not.toContain('音频控制');
    expect(audioEn).not.toContain('全局静音');

    const fairnessEn = renderEn(
      React.createElement(RoomFairnessSection, {
        arenaId: 'rmuc2027_7v7',
        rules: DEFAULT_LOBBY_RULES,
        canManageRoom: false,
        onArenaChange: () => {},
        onRulePatch: () => {},
      }),
    );
    expect(fairnessEn).toContain('Read-only: only the host and admins can modify room fairness settings');
    expect(fairnessEn).toContain('Arena Map');
    expect(fairnessEn).toContain('Flat');
    expect(fairnessEn).toContain('Match &amp; Control Rules');
    expect(fairnessEn).toContain('Allow Direct Control');
    expect(fairnessEn).toContain('Visibility &amp; Info');
    expect(fairnessEn).toContain('Minimap Visibility');
    expect(fairnessEn).toContain('Full Map');
    expect(fairnessEn).not.toContain('允许游戏直控');
    expect(fairnessEn).not.toContain('全图可见');

    const refereeEn = renderEn(
      React.createElement(RefereeActionGrid, {
        matchStage: MatchStage.Paused,
        verdictMenuOpen: true,
        onDispatch: () => {},
        onVerdictChoice: () => {},
      }),
    );
    expect(refereeEn).toContain('Start Prep');
    expect(refereeEn).toContain('15s Check');
    expect(refereeEn).toContain('5s Countdown');
    expect(refereeEn).toContain('Resume Match');
    expect(refereeEn).toContain('Reset Match');
    expect(refereeEn).toContain('Verdict');
    expect(refereeEn).toContain('Red Loses');
    expect(refereeEn).toContain('Blue Loses');
    expect(refereeEn).toContain('Abort Match');
    expect(refereeEn).toContain('Yellow Both');
    expect(refereeEn).toContain('Eject All');
    expect(refereeEn).toContain('Revive All');
    expect(refereeEn).not.toContain('进入准备阶段');
    expect(refereeEn).not.toContain('判红方负');

    const hudEn = renderEn(
      React.createElement(ArenaHudRoot, {
        snapshot: makeSnapshot(),
        viewerTeam: 'red',
        localRobotId: 3,
        cameraMode: 2,
        minimapVisibility: 2,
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
      }),
    );
    expect(hudEn).toContain('title="Toggle match panel and minimap"');
  });
});
