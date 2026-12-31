// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bindMultiplayerStoreSync } from '@/app/runtime/RuntimeCommandRegistrar';
import { getDefaultLobbyRulesForMode } from '@/contracts';
import { I18nProvider } from '@/i18n';
import { LocalEngineClient, UnifiedMultiplayerManager } from '@/net';
import { useAppStore } from '@/store';
import {
  NativeSegmentedSelector,
  TacticalActionBtn,
  TacticalToggleSwitch,
} from '@/ui/arena/arenaTheme';
import { SegmentedControl } from '@/ui/common/SegmentedControl';
import { TacticalToggleRow } from '@/ui/common/TacticalToggleRow';
import { SoloSetupPanel } from '@/ui/panels/SoloSetupPanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let hostEl: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(node: React.ReactElement): HTMLDivElement {
  hostEl = document.createElement('div');
  document.body.appendChild(hostEl);
  root = createRoot(hostEl);
  act(() => {
    root!.render(<I18nProvider language="zh-CN">{node}</I18nProvider>);
  });
  return hostEl;
}

function click(el: Element | null): void {
  expect(el).not.toBeNull();
  act(() => {
    el!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
}

function collectClipPaths(container: ParentNode): string[] {
  const results: string[] = [];
  const all = [container instanceof HTMLElement ? container : null, ...Array.from(container.querySelectorAll('*'))];
  for (const node of all) {
    if (node instanceof HTMLElement && node.style.clipPath) {
      results.push(node.style.clipPath);
    }
  }
  return results;
}

beforeEach(() => {
  useAppStore.getState().resetStore();
  useAppStore.getState().setLanguage('zh-CN');
});

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  if (hostEl) {
    hostEl.remove();
    hostEl = null;
  }
  useAppStore.getState().resetStore();
});

describe('SoloSetupPanel (开始比赛) Native Parity & Clean Aesthetics', () => {
  it('omits redundant copy (28m × 16m, 最多 14 人, 允许调试模式, 点击切换预览) in both solo and open multiplayer modes', () => {
    const container = mount(<SoloSetupPanel />);
    const initialText = container.textContent ?? '';

    expect(initialText).not.toContain('28m × 16m');
    expect(initialText).not.toContain('12m × 8m');
    expect(initialText).not.toContain('最多 14 人');
    expect(initialText).not.toContain('允许调试模式');
    expect(initialText).not.toContain('点击切换预览');

    // Switch to 开放联机 and verify zero player-count / network fluff appears
    const openMatchTab = Array.from(container.querySelectorAll('button[role="tab"]')).find(
      (b) => b.textContent?.trim() === '开放联机',
    ) ?? null;
    click(openMatchTab);

    const mpText = container.textContent ?? '';
    expect(mpText).toContain('房间名称（可选）');
    expect(mpText).toContain('房间密码（可选）');
    expect(mpText).not.toContain('最多 14 人');
    expect(mpText).not.toContain('自动生成 6 位房间号');
    expect(mpText).not.toContain('允许调试模式');
  });

  it('places 默认观众入场，按 P 登录战车 cleanly in bottom-left footer and outside the right options card', () => {
    const container = mount(<SoloSetupPanel />);

    const footerHint = container.querySelector('[data-solo-spectator-hint]');
    expect(footerHint).not.toBeNull();
    expect(footerHint!.textContent?.trim()).toBe('默认观众入场，按 P 登录战车');

    // Top-left header also exposes a prominent mouse-clickable 返回 button
    const headerBackBtn = container.querySelector('header button');
    expect(headerBackBtn).not.toBeNull();
    expect(headerBackBtn!.textContent).toContain('返回');
    useAppStore.getState().setScreen('solo-setup');
    click(headerBackBtn);
    expect(useAppStore.getState().screen).toBe('menu');

    // Must not appear inside the right-side options card
    const minimap = container.querySelector('[data-start-match-minimap-preview]');
    expect(minimap).not.toBeNull();
    const rightCard = minimap!.closest('div.relative.backdrop-blur-md');
    expect(rightCard).not.toBeNull();
    expect(rightCard!.textContent).not.toContain('默认观众入场');
  });

  it('frames each minimap without switching the live arena until launch', async () => {
    const previewArena = vi.fn();
    const startSoloSession = vi.fn();
    useAppStore.getState().registerCommands({ getMinimapUrl: async id => 'blob:' + id, previewArena, startSoloSession });
    const container = mount(<SoloSetupPanel />);

    const assertPreview = (arenaId: string, expectedAspectClass: string) => {
      const box = container.querySelector<HTMLElement>(`[data-start-match-minimap-preview="${arenaId}"]`);
      expect(box).not.toBeNull();
      expect(box!.className).toContain(expectedAspectClass);

      const img = box!.querySelector('img');
      expect(img).not.toBeNull();
      expect(img!.src).toBe('blob:' + arenaId);
      expect(img!.className).toContain('object-cover');
      expect(img!.className).not.toContain('object-contain');
    };

    // Default: RMUC 2027 7V7 (784x448 -> 7/4)
    await act(async () => {});
    assertPreview('rmuc2027_7v7', 'aspect-[7/4]');

    // Switch through 3V3, 1V1, and Flat Lab -> matching aspect ratios & zero dimension tags
    const clickArenaByLabel = (label: string) => {
      const btn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes(label),
      ) ?? null;
      click(btn);
    };

    clickArenaByLabel('RMUL 2027 3V3 赛场');
    await act(async () => {});
    assertPreview('rmul2027_3v3', 'aspect-[3/2]');
    expect(container.textContent).not.toContain('12m × 8m');

    clickArenaByLabel('RMUL 2027 1V1 赛场');
    await act(async () => {});
    assertPreview('rmul2027_1v1', 'aspect-square');
    expect(container.textContent).not.toContain('5m × 5m');

    clickArenaByLabel('实验平地');
    await act(async () => {});
    assertPreview('lab_flat', 'aspect-square');
    expect(container.textContent).not.toContain('32m × 32m');
    expect(previewArena).not.toHaveBeenCalled();
    expect(useAppStore.getState().arenaId).toBe('rmuc2027_7v7');
    expect(startSoloSession).not.toHaveBeenCalled();
    await act(async () => clickArenaByLabel('开始进入'));
    expect(startSoloSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ arenaId: 'lab_flat' }));
  });

  it('renders 公平性设置 heading outside a single unified dark container with no shield icon', () => {
    const container = mount(<SoloSetupPanel />);

    const heading = container.querySelector('[data-fairness-heading]');
    const fairnessBoxes = container.querySelectorAll('[data-fairness-container]');

    expect(heading).not.toBeNull();
    expect(heading!.textContent?.trim()).toBe('公平性设置');
    expect(heading!.querySelector('svg')).toBeNull();

    // Single unified fairness container housing both rule groups
    expect(fairnessBoxes).toHaveLength(1);
    const box = fairnessBoxes[0];
    expect(box.contains(heading)).toBe(false);
    expect(box.textContent).toContain('控制规则');
    expect(box.textContent).not.toContain('对战与控制规则');
    expect(box.textContent).toContain('视野增强');
    expect(box.textContent).toContain('小地图');
    expect(box.textContent).toContain('头顶血条');
    expect(box.textContent).toContain('显示敌方信息');
  });

  it('resets ALL modified fairness rules to exact target defaults on arena or mode switches and resists idle multiplayer directory ticks', async () => {
    const idleMp = new UnifiedMultiplayerManager({
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: async () => null,
      enableBroadcastChannel: false,
      hostMigrationConfig: { enableTimers: false },
    });
    bindMultiplayerStoreSync(idleMp);

    try {
      const container = mount(<SoloSetupPanel />);
      const fairnessBox = container.querySelector('[data-fairness-container]')!;

      // Customize fairness toggles + minimap away from Solo 7V7 defaults
      for (const sw of Array.from(fairnessBox.querySelectorAll('button[role="switch"]'))) {
        click(sw);
      }
      const mapOff = Array.from(fairnessBox.querySelectorAll('button[role="tab"]')).find(
        (b) => b.textContent?.trim() === '关闭',
      )!;
      click(mapOff);
      expect(useAppStore.getState().lobbyRules.minimapVisibility).toBe(0);
      expect(useAppStore.getState().lobbyRules.followHostRobotParams).toBe(true);

      // Switching arena in Solo mode resets EVERY rule to Solo 3V3 defaults (minimap = 2)
      const clickArena = (label: string) => {
        const btn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes(label)) ?? null;
        click(btn);
      };
      clickArena('RMUL 2027 3V3 赛场');
      expect(useAppStore.getState().lobbyRules).toEqual(getDefaultLobbyRulesForMode('rmul2027_3v3', false));

      // Customize again, then toggle 开放联机 -> resets EVERY rule to Online 3V3 defaults (minimap = 0)
      for (const sw of Array.from(fairnessBox.querySelectorAll('button[role="switch"]'))) {
        click(sw);
      }
      const openMatchTab = Array.from(container.querySelectorAll('button[role="tab"]')).find(
        (b) => b.textContent?.trim() === '开放联机',
      )!;
      click(openMatchTab);
      expect(useAppStore.getState().lobbyRules).toEqual(getDefaultLobbyRulesForMode('rmul2027_3v3', true));
      expect(useAppStore.getState().lobbyRules.minimapVisibility).toBe(0);

      // Simulate an idle multiplayer directory refresh -> MUST NOT overwrite SoloSetupPanel's online rules back to Solo defaults!
      await idleMp.refreshDiscovery();
      expect(useAppStore.getState().lobbyRules).toEqual(getDefaultLobbyRulesForMode('rmul2027_3v3', true));

      // Switching 3V3 -> 7V7 in 开放联机 resets to Online 7V7 defaults (minimap = 1)
      clickArena('RMUC 2027 7V7 赛场');
      expect(useAppStore.getState().lobbyRules).toEqual(getDefaultLobbyRulesForMode('rmuc2027_7v7', true));
      expect(useAppStore.getState().lobbyRules.minimapVisibility).toBe(1);
    } finally {
      await idleMp.dispose();
    }
  });
});

describe('Full-Corner Toggle Switches & Segmented Controls (Zero Chamfer Clips)', () => {
  it('renders TacticalToggleRow and TacticalToggleSwitch with zero polygon clipPath', () => {
    const container = mount(
      <div>
        <TacticalToggleRow title="允许游戏直控" checked onChange={() => {}} />
        <TacticalToggleRow title="显示敌方信息" checked={false} onChange={() => {}} />
        <TacticalToggleSwitch title="头顶血条" checked onChange={() => {}} />
        <TacticalToggleSwitch title="静音" checked={false} onChange={() => {}} compact />
      </div>,
    );

    const clipPaths = collectClipPaths(container);
    expect(clipPaths).toEqual([]);
    expect(container.innerHTML).not.toContain('polygon(');
    expect(container.querySelectorAll('button[role="switch"]')).toHaveLength(4);
  });

  it('renders SegmentedControl, NativeSegmentedSelector, and TacticalActionBtn with zero polygon clipPath', () => {
    const container = mount(
      <div>
        <SegmentedControl
          value="solo"
          options={[
            { value: 'solo', label: '关闭联机' },
            { value: 'multiplayer', label: '开放联机' },
          ]}
          onChange={() => {}}
        />
        <NativeSegmentedSelector
          value={2}
          options={[
            { value: 0, label: '关闭' },
            { value: 1, label: '仅己方' },
            { value: 2, label: '全部可见' },
          ]}
          onChange={() => {}}
        />
        <TacticalActionBtn variant="primary">一键扶正</TacticalActionBtn>
      </div>,
    );

    const clipPaths = collectClipPaths(container);
    expect(clipPaths).toEqual([]);
    expect(container.innerHTML).not.toContain('polygon(');
  });

  it('ensures all switches and segmented tabs inside SoloSetupPanel have zero chamfer clipPath', () => {
    const container = mount(<SoloSetupPanel />);

    const switches = Array.from(container.querySelectorAll('button[role="switch"]'));
    expect(switches.length).toBeGreaterThanOrEqual(7);
    for (const sw of switches) {
      expect(collectClipPaths(sw)).toEqual([]);
    }

    const tablists = Array.from(container.querySelectorAll('[role="tablist"]'));
    expect(tablists.length).toBeGreaterThanOrEqual(2);
    for (const tl of tablists) {
      expect(collectClipPaths(tl)).toEqual([]);
    }
  });
});
