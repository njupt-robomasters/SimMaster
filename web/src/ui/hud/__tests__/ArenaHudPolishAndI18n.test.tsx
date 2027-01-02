// @vitest-environment jsdom
import React, { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createUiTestRoot, makeRobot as baseMakeRobot, makeSnapshot as baseMakeSnapshot, mockHudCanvas } from '@/test';
import { DEFAULT_LOBBY_RULES, MatchStage, type MatchRobotSnapshot, type MatchSnapshot } from '@/contracts';
import { I18nProvider } from '@/i18n';
import { useAppStore } from '@/store';
import { GlobalTopChromeView } from '@/ui/arena/GlobalTopChromeView';
import { AudioVolumeControls } from '@/ui/settings/AudioVolumeControls';
import { RoomFairnessSection } from '@/ui/arena/room/RoomFairnessSection';
import { RefereeActionGrid } from '@/ui/arena/console/RefereeActionGrid';
import { ArenaHudRoot } from '../ArenaHudRoot';

const makeRobot = (overrides: Partial<MatchRobotSnapshot> = {}): MatchRobotSnapshot =>
  baseMakeRobot({
    ammoRemaining: 50,
    chassisPowerWatts: 40,
    chassisPowerLimitWatts: 45,
    ...overrides,
  });

const makeSnapshot = (overrides: Partial<MatchSnapshot> = {}): MatchSnapshot =>
  baseMakeSnapshot({
    phaseRemainingSeconds: 360,
    elapsedSeconds: 60,
    robots: [makeRobot({ robotId: 3, team: 'red' }), makeRobot({ robotId: 103, team: 'blue' })],
    ...overrides,
  });

const { mount, unmount } = createUiTestRoot();

beforeEach(() => {
  useAppStore.getState().resetStore();
});

afterEach(async () => {
  await unmount();
  vi.restoreAllMocks();
});

describe('ArenaHudRoot Right-Edge Collapse/Expand Tab & Referee Verdict Parity', () => {
  it('renders native right-edge collapse/expand tab (« / ») and toggles right console + minimap column', async () => {
    mockHudCanvas();
    const host = await mount(
      <ArenaHudRoot
        snapshot={makeSnapshot()}
        viewerTeam="red"
        localRobotId={3}
        cameraMode={2}
        assistInfoEnhanced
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
      />,
    );

    const tab = host.querySelector('[data-right-edge-collapse-tab]') as HTMLButtonElement | null;
    expect(tab).not.toBeNull();
    expect(tab!.textContent?.trim()).toBe('»');
    expect(tab!.getAttribute('aria-expanded')).toBe('true');
    expect(tab!.getAttribute('title')).toBe('展开 / 收起右侧赛事与小地图面板');
    expect(host.querySelector('[data-official-minimap-dock]')).not.toBeNull();
    expect(host.querySelector('[data-test-console-slot]')).not.toBeNull();

    // Collapse right column (MinimapOverlay stays mounted with hidden attr to preserve image cache)
    act(() => {
      tab!.click();
    });
    expect(tab!.textContent?.trim()).toBe('«');
    expect(tab!.getAttribute('aria-expanded')).toBe('false');
    const collapsedDock = host.querySelector<HTMLElement>('[data-official-minimap-dock]');
    expect(collapsedDock).not.toBeNull();
    expect(collapsedDock!.hidden).toBe(true);
    expect(collapsedDock!.getAttribute('data-minimap-dock-hidden')).toBe('true');

    // Re-expand right column
    act(() => {
      tab!.click();
    });
    expect(tab!.textContent?.trim()).toBe('»');
    expect(tab!.getAttribute('aria-expanded')).toBe('true');
    const expandedDock = host.querySelector<HTMLElement>('[data-official-minimap-dock]');
    expect(expandedDock).not.toBeNull();
    expect(expandedDock!.hidden).toBe(false);
    expect(host.querySelector('[data-test-console-slot]')).not.toBeNull();
  });

  it('aligns RefereeActionGrid verdict wording with native HudConsole.axaml and maps Red Loses -> blue-win, Blue Loses -> red-win, Abort -> draw', async () => {
    const onVerdict = vi.fn();
    const host = await mount(
      <RefereeActionGrid
        matchStage={MatchStage.InProgress}
        verdictMenuOpen
        onDispatch={() => {}}
        onVerdictChoice={onVerdict}
      />,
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
  it('translates GlobalTopChromeView, AudioVolumeControls, RoomFairnessSection, RefereeActionGrid and ArenaHudRoot cleanly to en-US', () => {
    const renderEn = (node: React.ReactElement) =>
      renderToStaticMarkup(<I18nProvider language="en-US">{node}</I18nProvider>);

    const chromeEn = renderEn(
      React.createElement(GlobalTopChromeView, { showRobotPill: true, inline: true }),
    );
    expect(chromeEn).toContain('Robot');
    expect(chromeEn).toContain('Graphics');
    expect(chromeEn).toContain('Audio');
    expect(chromeEn).not.toContain('战车与操控');
    expect(chromeEn).not.toContain('画质');
    expect(chromeEn).not.toContain('音频');

    const audioEn = renderEn(React.createElement(AudioVolumeControls));
    expect(audioEn).toContain('Sound effects');
    expect(audioEn).toContain('BGM Volume');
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
    expect(fairnessEn).toContain('Control Rules');
    expect(fairnessEn).toContain('Allow Direct Control');
    expect(fairnessEn).toContain('Visibility &amp; Info');
    expect(fairnessEn).toContain('Assist Info Enhancement');
    expect(fairnessEn).not.toContain('允许游戏直控');
    expect(fairnessEn).not.toContain('辅助信息增强');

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
        assistInfoEnhanced: true,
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
