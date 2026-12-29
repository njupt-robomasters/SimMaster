// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MinimapVisibilityMode as Mode } from '@/contracts';
import { WebLocalSession } from '@/sim/WebLocalSession';
import { useAppStore } from '@/store';
import { ControlHintStrip } from '@/ui/common/ControlHintStrip';
import { ArenaHudRoot, type ExtendedArenaHudRootProps } from '../ArenaHudRoot';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let session: WebLocalSession;
const find = (selector: string) => document.querySelector<HTMLElement>(selector);
const mapButton = '[data-hint-chip="bigmap"]';
const map = '[data-bigmap-surface]';
const mini = '[data-official-minimap-frameless]';
const expand = '[data-minimap-expand-btn]';

beforeEach(async () => {
  useAppStore.getState().resetStore();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  session = new WebLocalSession({ enableWasmWorker: false });
  await session.startArena('rmuc2027_7v7', 'default_studio', 'wheel_leg', 3);
  root = createRoot(document.body.appendChild(document.createElement('div')));
});

afterEach(() => {
  act(() => root.unmount());
  session.dispose();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  useAppStore.getState().resetStore();
});

function key(code: string, repeat = false) {
  const e = new KeyboardEvent('keydown', { code, bubbles: true, cancelable: true, repeat });
  act(() => { window.dispatchEvent(e); });
  return e;
}

function renderHud(overrides: Partial<ExtendedArenaHudRootProps> = {}) {
  const state = useAppStore.getState();
  const props: ExtendedArenaHudRootProps = {
    snapshot: session.getLatestMatchSnapshot(), viewerTeam: 'red', localRobotId: 3, cameraMode: 1,
    renderStats: state.renderStats, perf: state.perfStats, minimapVisibility: Mode.Off, isMultiplayer: true,
    minimapRobots: [
      { robotId: 3, team: 'red', x: 3, y: 2, yawRad: 0, isAlive: true },
      { robotId: 103, team: 'blue', x: -2, y: -1, yawRad: Math.PI, isAlive: true },
    ],
    rightDockSlot: <button data-console />, rightDockBottomSlot: <div data-input />,
    ...overrides,
  };
  act(() => {
    root.render(<>
      <ArenaHudRoot {...props} />
      <ControlHintStrip context="arena" cameraMode={props.cameraMode} isSpectator={props.isSpectator}
        allowBigMap={props.minimapVisibility !== Mode.Off} />
    </>);
  });
}

it.each([true, false])('removes every map entry while keeping the dock and personal preference (manager=%s)', (canManageRoom) => {
  const onShowMinimapChange = vi.fn();
  const onBigMapOpenChange = vi.fn();
  const show = (mode: Mode, showMinimap = true) => renderHud({
    canManageRoom, minimapVisibility: mode, showMinimap, onShowMinimapChange, onBigMapOpenChange,
  });

  show(Mode.Both);
  act(() => find(mapButton)!.click());
  expect(find('[data-bigmap-robot="103"]')).not.toBeNull();
  expect(onBigMapOpenChange).toHaveBeenLastCalledWith(true);
  show(Mode.Off);
  expect(onBigMapOpenChange).toHaveBeenLastCalledWith(false);
  expect(find(`${map},${mini},${expand},${mapButton},[data-minimap-bigmap-btn]`)).toBeNull();
  expect(find('[data-input]')).not.toBeNull();
  expect(find('[data-console]')).not.toBeNull();
  expect(find('[data-hint-chip="player-settings"]')).not.toBeNull();
  expect(key('KeyM').defaultPrevented).toBe(false);
  key('KeyM', true);
  expect(find(map)).toBeNull();
  key('Tab');
  expect(find('[data-official-aux-panel="tab"]')).not.toBeNull();
  act(() => { window.dispatchEvent(new KeyboardEvent('keyup', { code: 'Tab' })); });

  show(Mode.TeamOnly);
  expect(find(map)).toBeNull();
  expect(find(mini)).not.toBeNull();
  act(() => find('[data-minimap-bigmap-btn]')!.click());
  expect(find('[data-bigmap-robot="3"]')).not.toBeNull();
  expect(find('[data-bigmap-robot="103"]')).toBeNull();
  show(Mode.Off, false);
  expect(find(`${map},${mini},${expand},${mapButton}`)).toBeNull();
  show(Mode.Both, false);
  expect(find(expand)).not.toBeNull();
  expect(find(mini)).toBeNull();
  expect(onShowMinimapChange).not.toHaveBeenCalled();
  key('KeyM');
  expect(find('[data-bigmap-robot="103"]')).not.toBeNull();
});

it('allows a spectator following a robot to see both teams until taking a seat', () => {
  renderHud({ viewerTeam: 'spectator', localRobotId: null, attachedRobotId: 3, isSpectator: true, canManageRoom: false });
  expect(find(mini)).not.toBeNull();
  expect(find(mapButton)).not.toBeNull();
  key('KeyM');
  expect(find('[data-bigmap-robot="3"]')).not.toBeNull();
  expect(find('[data-bigmap-robot="103"]')).not.toBeNull();
  renderHud({ canManageRoom: false });
  expect(find(`${map},${mini},${expand},${mapButton}`)).toBeNull();
});

it('keeps enemy HUD details independent of map access', () => {
  renderHud({ canManageRoom: false, showEnemyInfo: false, minimapVisibility: Mode.Both });
  expect(find('[data-hidden-gold-eye="blue"]')).not.toBeNull();
  renderHud({ canManageRoom: false, showEnemyInfo: true, minimapVisibility: Mode.Off });
  expect(find('[data-hidden-gold-eye="blue"]')).toBeNull();
  expect(find(mini)).toBeNull();
});
