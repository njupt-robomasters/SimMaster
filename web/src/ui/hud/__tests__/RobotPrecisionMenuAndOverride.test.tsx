// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RenderStats, RoomMemberView, SimPerformanceStats } from '@/contracts';
import { buildHudMembersByRobotId } from '@/ui/arena/room/roomMemberLinks';
import { RefereeEngine2027 } from '@/sim';
import { BottomLeftStatusPanel } from '../BottomLeftStatusPanel';
import { TabMatchStatsModal } from '../overlays/TabMatchStatsModal';
import { TopScoreboardBar } from '../TopScoreboardBar';
import { RobotPrecisionRefereeMenu } from '../scoreboard/RobotPrecisionRefereeMenu';
import { ScoreboardPopovers } from '../scoreboard/ScoreboardPopovers';
import { getRosterForArena } from '../hudUtils';

beforeEach(() => {
  const language = vi.spyOn(navigator, 'language', 'get').mockReturnValue('zh-CN');
  return () => language.mockRestore();
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const TEST_RENDER_STATS: RenderStats = {
  backendId: 'three-webgpu',
  backendBadge: 'WebGPU',
  gpuName: 'Test GPU',
  fps: 60,
  frameTimeMs: 16.6,
  drawCalls: 12,
  triangles: 5000,
  activeArenaId: 'rmuc2027_7v7',
};

const TEST_PERF: SimPerformanceStats = {
  worldTimeScale: 1,
  localRobotTimeScale: 1,
  physicsStepMs: 2,
  physicsHz: 200,
  isLocalSlowdownActive: false,
  engineBackend: 'mujoco-wasm',
};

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

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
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

describe('RobotPrecisionRefereeMenu & Custom Performance Override HUD Hiding', () => {
  it('only exposes practice settings on a regular player’s own seat and dismisses them on start', () => {
    const ref = new RefereeEngine2027('rmuc2027_7v7');
    const action = vi.fn();
    const bar = () => <TopScoreboardBar snapshot={ref.getSnapshot()} viewerTeam="red" localRobotId={3}
      renderStats={TEST_RENDER_STATS} perf={TEST_PERF} collapsed={false} onToggleCollapse={() => {}}
      canManageRoom={false} onRefereeAction={action} />;
    const el = mount(bar());
    const open = (id: number) => act(() => {
      el.querySelector(`[data-roster-card="${id}"]`)!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    });
    open(103);
    expect(el.querySelector('[data-robot-context-menu]')).toBeNull();
    open(3);
    expect(el.querySelectorAll('[data-param-input]')).toHaveLength(5);
    expect(el.querySelectorAll('[data-level-btn]')).toHaveLength(10);
    expect(el.querySelector('[data-member-action], [data-action="yellow-card"], [data-action="teleport-spawn"]')).toBeNull();
    act(() => el.querySelector<HTMLButtonElement>('[data-action="upright-robot"]')!.click());
    expect(action).toHaveBeenCalledExactlyOnceWith('upright-robot', 3);
    ref.startMatch();
    act(() => root!.render(bar()));
    open(3);
    expect(el.querySelector('[data-robot-context-menu]')).toBeNull();
  });

  it('offers a peer-bound transfer only for an online verified player when an owner or temporary host is viewing', () => {
    const meta = getRosterForArena('rmuc2027_7v7', 'red').find((m) => m.robotId === 3)!;
    const ref = new RefereeEngine2027('rmuc2027_7v7');
    const unit = { ...ref.getSnapshot().robots.find((r) => r.robotId === 3)!, isOnline: true };
    const target: RoomMemberView = {
      uid: 'guest', joinSeq: 2, displayName: 'Guest', role: 0, robotId: 3,
      profileId: 'wheel_leg', isReady: true, isAdmin: true, isOnline: true,
      isVerifiedIdentity: true, connectionPath: 'lan', rttMs: 12, hasLocalEngine: false,
    };
    const local = { ...target, uid: 'local', joinSeq: 1, role: 1, robotId: 0 };
    const action = vi.fn();
    const close = vi.fn();
    const render = (hostUid: string, ownerUid: string, player = target) => {
      const members = buildHudMembersByRobotId({
        members: [local, player], selfUid: local.uid, hostUid, ownerUid,
      });
      return <RobotPrecisionRefereeMenu ctxMenu={{ meta, pos: { left: 0, top: 0 } }} unit={unit}
        member={members.get(3)} onClose={close} onMemberAction={action} />;
    };
    const el = mount(render(local.uid, local.uid));
    const button = () => el.querySelector<HTMLButtonElement>('[data-member-action="transfer-host"]');
    const kick = () => el.querySelector('[data-member-action="kick"]');
    const toggle = () => el.querySelector('[data-member-action="toggle-admin"]');
    expect(button()?.textContent).toBe('移交房主');
    expect(kick()).not.toBeNull();
    expect(toggle()?.textContent).toBe('撤销管理员');
    act(() => button()!.click());
    expect(action).toHaveBeenCalledWith('transfer-host', 3, 'guest');
    expect(close).toHaveBeenCalledOnce();
    act(() => root!.render(render(local.uid, target.uid)));
    expect(button()?.textContent).toBe('归还房主');
    expect(kick()).toBeNull();
    act(() => root!.render(render(local.uid, 'original-owner')));
    expect(button()?.textContent).toBe('转交代理房主');
    act(() => root!.render(render(target.uid, local.uid)));
    expect(button()).toBeNull();
    expect(kick()).toBeNull();
    act(() => root!.render(render('other', local.uid)));
    expect(toggle()).toBeNull();
    expect(kick()).toBeNull();
    act(() => root!.render(render('other', local.uid, { ...target, isAdmin: false })));
    expect(kick()).not.toBeNull();
    expect(toggle()).toBeNull();
    for (const change of [{ isOnline: false }, { isVerifiedIdentity: false }, { role: 1 }]) {
      act(() => root!.render(render(local.uid, local.uid, { ...target, ...change })));
      expect(button()).toBeNull();
    }
  });

  it('issues a yellow card on either button and confirms a red card for the selected robot only', () => {
    const snapshot = new RefereeEngine2027('rmuc2027_7v7').getSnapshot();
    const action = vi.fn();
    const bubble = vi.fn();
    const bar = (canManageRoom: boolean) => (
      <div onContextMenu={bubble}>
        <TopScoreboardBar snapshot={snapshot} viewerTeam="red" localRobotId={3} controlsOnly
          renderStats={TEST_RENDER_STATS} perf={TEST_PERF} collapsed={false}
          onToggleCollapse={() => {}} canManageRoom={canManageRoom} onRefereeAction={action} />
      </div>
    );
    const host = mount(bar(true));
    const button = (name: string) => host.querySelector<HTMLButtonElement>(`[data-action="${name}"]`)!;
    const open = (id: number) => act(() => {
      host.querySelector<HTMLButtonElement>(`[data-referee-robot="${id}"]`)!.click();
    });
    open(107);
    expect(button('yellow-card').title).toBe('底盘断电 2s');
    expect(button('yellow-card').textContent).not.toContain('5s');
    // Yellow card responds ONLY to left-click (right-click ignored to prevent misclicks)
    const right = new MouseEvent('contextmenu', { button: 2, bubbles: true, cancelable: true });
    act(() => { button('yellow-card').dispatchEvent(right); });
    expect(action).not.toHaveBeenCalled();
    act(() => { button('yellow-card').click(); });
    expect(action).toHaveBeenCalledExactlyOnceWith('yellow-card', 107);
    action.mockClear();
    open(3);
    expect(button('yellow-card').title).toBe('界面遮挡 5s');
    act(() => button('yellow-card').click());
    expect(action).toHaveBeenCalledExactlyOnceWith('yellow-card', 3);
    action.mockClear();
    act(() => button('red-card').click());
    act(() => button('cancel-red-card').click());
    expect(action).not.toHaveBeenCalled();
    act(() => button('red-card').click());
    open(4);
    expect(button('confirm-red-card')).toBeNull();
    act(() => button('red-card').click());
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
    open(4);
    expect(button('confirm-red-card')).toBeNull();
    act(() => button('red-card').click());
    const confirm = button('confirm-red-card');
    expect(action).not.toHaveBeenCalled();
    act(() => confirm.click());
    act(() => confirm.click());
    expect(action).toHaveBeenCalledExactlyOnceWith('red-card', 4);
    expect(host.querySelector('[data-robot-context-menu]')).toBeNull();
    open(4);
    act(() => button('red-card').click());
    act(() => root!.render(bar(false)));
    expect(host.querySelector('[data-robot-context-menu], [data-referee-robot]')).toBeNull();
    expect(action).toHaveBeenCalledTimes(1);
  });

  it('selects unlimited power next to the wattage input and commits the existing referee command once', () => {
    const meta = getRosterForArena('rmuc2027_7v7', 'red').find(m => m.robotId === 3)!;
    const action = vi.fn();
    const menu = mount(<RobotPrecisionRefereeMenu ctxMenu={{ meta, pos: { left: 0, top: 0 } }}
      onClose={() => {}} onRefereeAction={action} />);
    const field = menu.querySelector<HTMLInputElement>('[data-param-input=ref-power-limit]')!;
    const unlimited = menu.querySelector<HTMLButtonElement>('[data-unlimited-power]')!;
    expect(unlimited.textContent).toMatch(/^(最高|Max)$/);
    act(() => unlimited.click());
    expect(field.value).toBe('65535');
    expect(action).toHaveBeenCalledExactlyOnceWith('set-power-limit', 3, 65535);
  });

  it('renders 5 direct numeric inputs with ZERO ± buttons, commits exact values via Enter / apply button without duplicate calls, and syncs live values', () => {
    const ref = new RefereeEngine2027('rmuc2027_7v7');
    const red3Meta = getRosterForArena('rmuc2027_7v7', 'red').find((m) => m.robotId === 3)!;
    const onRefereeAction = vi.fn((action: string, targetId?: number, value?: number) => {
      ref.applyCommand(action, targetId, value);
    });

    const renderMenu = () => {
      const unit = ref.getSnapshot().robots.find((r) => r.robotId === 3)!;
      return React.createElement(RobotPrecisionRefereeMenu, {
        ctxMenu: { meta: red3Meta, pos: { left: 100, top: 100 } },
        unit,
        localRobotId: 3,
        onClose: () => {},
        onRefereeAction,
      });
    };

    const container = mount(renderMenu());

    // Zero ±20 / ±5 / + / - stepper buttons anywhere
    const allBtnTexts = Array.from(container.querySelectorAll('button')).map((b) =>
      b.textContent?.trim(),
    );
    expect(allBtnTexts).not.toContain('-20');
    expect(allBtnTexts).not.toContain('+20');
    expect(allBtnTexts).not.toContain('-5');
    expect(allBtnTexts).not.toContain('+5');
    expect(allBtnTexts).not.toContain('−');
    expect(allBtnTexts).not.toContain('+');

    // All 5 inputs show current official Lv.1 values
    const maxHpInput = container.querySelector<HTMLInputElement>('[data-param-input="ref-max-hp"]')!;
    const hpInput = container.querySelector<HTMLInputElement>('[data-param-input="ref-hp"]')!;
    const powerInput = container.querySelector<HTMLInputElement>('[data-param-input="ref-power-limit"]')!;
    const heatInput = container.querySelector<HTMLInputElement>('[data-param-input="ref-heat-limit"]')!;
    const coolInput = container.querySelector<HTMLInputElement>('[data-param-input="ref-cooling-rate"]')!;

    expect(maxHpInput.value).toBe('200');
    expect(hpInput.value).toBe('200');
    expect(powerInput.value).toBe('45');
    expect(heatInput.value).toBe('40');
    expect(coolInput.value).toBe('12');

    // Before custom override: Lv.1 badge visible and level buttons enabled
    expect(container.querySelector('[data-menu-level-badge]')?.textContent).toBe('Lv.1');
    expect(container.querySelector('[data-custom-override-badge]')).toBeNull();
    const lv5Btn = container.querySelector<HTMLButtonElement>('[data-level-btn="5"]')!;
    expect(lv5Btn.disabled).toBe(false);

    // Direct input into 热量上限 + Enter -> commits ONCE with exact typed value
    act(() => {
      heatInput.focus();
      setInputValue(heatInput, '360');
    });
    act(() => {
      heatInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onRefereeAction).toHaveBeenCalledTimes(1);
    expect(onRefereeAction).toHaveBeenLastCalledWith('set-heat-limit', 3, 360);

    // Re-render menu with updated snapshot -> Lv.X badge hidden, 自定义参数 shown, all 10 level buttons enabled
    act(() => {
      root!.render(renderMenu());
    });
    expect(container.querySelector('[data-menu-level-badge]')).toBeNull();
    expect(container.querySelector('[data-level-current]')).toBeNull();
    expect(container.querySelector('[data-custom-override-badge]')?.textContent).toBe('自定义参数');
    const levelBtns = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[data-level-btn]'),
    );
    expect(levelBtns).toHaveLength(10);
    expect(levelBtns.every((b) => !b.disabled)).toBe(true);

    // Direct input into 每秒冷却 + clicking apply button (✓) commits ONCE
    const coolApplyBtn = container.querySelector<HTMLButtonElement>('[data-apply-btn="ref-cooling-rate"]')!;
    act(() => {
      coolInput.focus();
      setInputValue(coolInput, '75');
    });
    act(() => {
      coolApplyBtn.click();
    });
    expect(onRefereeAction).toHaveBeenCalledTimes(2);
    expect(onRefereeAction).toHaveBeenLastCalledWith('set-cooling-rate', 3, 75);

    // Direct input into 血量上限, 当前血量, 底盘功率
    act(() => {
      maxHpInput.focus();
      setInputValue(maxHpInput, '600');
      maxHpInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    act(() => {
      root!.render(renderMenu());
    });
    act(() => {
      hpInput.focus();
      setInputValue(hpInput, '450');
      hpInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    act(() => {
      powerInput.focus();
      setInputValue(powerInput, '150');
      powerInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    act(() => {
      root!.render(renderMenu());
    });

    expect(onRefereeAction).toHaveBeenCalledWith('set-max-hp', 3, 600);
    expect(onRefereeAction).toHaveBeenCalledWith('set-hp', 3, 450);
    expect(onRefereeAction).toHaveBeenCalledWith('set-power-limit', 3, 150);
    expect(maxHpInput.value).toBe('600');
    expect(hpInput.value).toBe('450');
    expect(powerInput.value).toBe('150');
    expect(heatInput.value).toBe('360');
    expect(coolInput.value).toBe('75');

    expect(container.querySelector('[data-action="reset-robot"]')).toBeNull();
    act(() => levelBtns[0].click());
    act(() => {
      root!.render(renderMenu());
    });

    expect(container.querySelector('[data-menu-level-badge]')?.textContent).toBe('Lv.1');
    expect(container.querySelector('[data-custom-override-badge]')).toBeNull();
    expect(
      Array.from(container.querySelectorAll<HTMLButtonElement>('[data-level-btn]')).every(
        (b) => !b.disabled,
      ),
    ).toBe(true);
    expect(maxHpInput.value).toBe('200');
    expect(powerInput.value).toBe('45');
    expect(heatInput.value).toBe('40');
    expect(coolInput.value).toBe('12');
  });

  it('hides robot level across TopScoreboardBar, RobotHoverPopup, BottomLeftStatusPanel, and TabMatchStatsModal when custom override is active and restores it on reset_robot', () => {
    const ref = new RefereeEngine2027('rmuc2027_7v7');
    ref.applyCommand('set-level', 3, 4);
    const red3Meta = getRosterForArena('rmuc2027_7v7', 'red').find((m) => m.robotId === 3)!;

    const renderHud = () => {
      const snapshot = ref.getSnapshot();
      const red3 = snapshot.robots.find((r) => r.robotId === 3)!;
      return React.createElement(
        'div',
        null,
        React.createElement(TopScoreboardBar, {
          snapshot,
          viewerTeam: 'red',
          localRobotId: 3,
          attachedRobotId: 3,
          renderStats: TEST_RENDER_STATS,
          perf: TEST_PERF,
          collapsed: false,
          onToggleCollapse: () => {},
        }),
        React.createElement(ScoreboardPopovers, {
          snapshot,
          canManageRoom: true,
          canInspectTelemetry: true,
          localRobotId: 3,
          hoverInfo: { meta: red3Meta, pos: { left: 100, top: 100 } },
          ctxMenu: null,
          valEditor: null,
          roundEditor: null,
          onCloseCtxMenu: () => {},
          onCloseValEditor: () => {},
          onCloseRoundEditor: () => {},
          onValDraftChange: () => {},
          onCommitValEditor: () => {},
          onRoundEditorChange: () => {},
          onCommitRoundEditor: () => {},
        }),
        React.createElement(BottomLeftStatusPanel, {
          robot: red3,
          snapshot,
          isSpectator: false,
        }),
        React.createElement(TabMatchStatsModal, {
          snapshot,
          localRobotId: 3,
        }),
      );
    };

    const container = mount(renderHud());

    // Initially Lv.4 is shown on roster card, hover popup, bottom-left panel, and Tab overview
    expect(container.querySelector('[data-roster-level-badge="3"]')?.textContent).toBe('L4');
    expect(container.querySelector('[data-robot-hover-popup]')?.textContent).toContain('Lv.4');
    expect(container.querySelector('[data-portrait-level-badge]')).not.toBeNull();
    expect(container.querySelector('[data-bottom-left-status-panel]')?.textContent).toContain('Lv.4');
    expect(container.querySelector('[data-tab-robot-row="3"]')?.textContent).toContain('L4');

    // Partial single-field override (set_power_limit) keeps L4 / Lv.4 active while showing custom badge on Tab
    ref.applyCommand('set_power_limit', 3, 140);
    act(() => {
      root!.render(renderHud());
    });
    expect(container.querySelector('[data-roster-level-badge="3"]')?.textContent).toBe('L4');
    expect(container.querySelector('[data-tab-custom-override="3"]')?.textContent).toBe('自定义');

    // Full 4-field custom override hides level across TopScoreboardBar, RobotHoverPopup, BottomLeftStatusPanel & Tab
    ref.applyCommand('set_max_hp', 3, 500);
    ref.applyCommand('set_heat_limit', 3, 200);
    ref.applyCommand('set_cooling_rate', 3, 50);
    act(() => {
      root!.render(renderHud());
    });

    expect(container.querySelector('[data-roster-level-badge="3"]')).toBeNull();
    expect(container.querySelector('[data-robot-hover-popup]')?.textContent).not.toContain('Lv.4');
    expect(container.querySelector('[data-portrait-level-badge]')).toBeNull();
    expect(container.querySelector('[data-bottom-left-status-panel]')?.textContent).not.toContain('Lv.4');
    expect(container.querySelector('[data-tab-robot-row="3"]')?.textContent).not.toContain('L4');
    expect(container.querySelector('[data-tab-custom-override="3"]')?.textContent).toBe('自定义');

    // Reset Red 3 -> L1 / Lv.1 reappears everywhere!
    ref.applyCommand('reset_robot', 3);
    act(() => {
      root!.render(renderHud());
    });

    expect(container.querySelector('[data-roster-level-badge="3"]')?.textContent).toBe('L1');
    expect(container.querySelector('[data-robot-hover-popup]')?.textContent).toContain('Lv.1');
    expect(container.querySelector('[data-portrait-level-badge]')).not.toBeNull();
    expect(container.querySelector('[data-bottom-left-status-panel]')?.textContent).toContain('Lv.1');
    expect(container.querySelector('[data-tab-robot-row="3"]')?.textContent).toContain('L1');
    expect(container.querySelector('[data-tab-custom-override="3"]')).toBeNull();
  });
});
