// @vitest-environment jsdom
import { useEffect, act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { canUseOperatorRune } from '@/app/runtime/PlayerEligibility';
import { MatchStage, NATIVE_KEY_BINDINGS, type MatchSnapshot } from '@/contracts';
import type { InputAdapter } from '@/input';
import { isHeavyId } from '@/sim/launcherSettings';
import { RefereeEngine2027 } from '@/sim/referee/RefereeEngine2027';
import { useAppStore } from '@/store';
import { click, createUiTestRoot } from '@/ui/__tests__/uiTestRoot';
import { PlayerSettingsPanelView } from '@/ui/arena/PlayerSettingsPanelView';
import { useHudSupply } from '@/ui/hud/arena/useHudSupply';
import { SupplyExchangeModals } from '@/ui/hud/overlays/SupplyExchangeModals';
import { derivePlayerView } from '../playerView';
import { useArenaInput } from '../useArenaInput';
import { useArenaPanels } from '../useArenaPanels';
import { useApplyPlayerConfig } from '../usePlayerSettings';
import { useSpectatorCamera } from '../useSpectatorCamera';

const { mount, unmount } = createUiTestRoot();
const state = useAppStore.getState;
const snapshot = new RefereeEngine2027('rmuc2027_7v7', () => 0.5).getSnapshot();
const send = vi.fn();
const members = new Map<number, { isOnline: boolean }>();
let adapter: InputAdapter;

function PlayerControls() {
  const current = useAppStore((s) => s.matchSnapshot)!;
  const team = useAppStore((s) => s.selectedTeam);
  const id = useAppStore((s) => s.selectedRobotId);
  const player = derivePlayerView(current, true, team, id);
  const panels = useArenaPanels(current, player, false);
  const camera = useSpectatorCamera(current, player.isSpectator, members);
  const { inputAdapter } = useArenaInput({
    player, camera, shortcuts: panels.shortcuts, anyModalOpen: panels.anyModalOpen,
    keepCanvasOpaque: true, keyboardControlSource: 'official',
    canActivatePowerRune: !panels.anyModalOpen && canUseOperatorRune(current, player.localMatchRobot),
  });
  useEffect(() => {
    adapter = inputAdapter;
    inputAdapter.attach();
    return () => inputAdapter.dispose();
  }, [inputAdapter]);
  const { activeSupplyModal, setSupplyModal } = useHudSupply(
    current, player.localMatchRobot, isHeavyId(id), player.competitionBlocked,
    { activeSupplyModal: panels.supplyModal, onSupplyModalChange: panels.setSupplyModal },
  );
  return (
    <SupplyExchangeModals snapshot={current} robot={player.localMatchRobot} viewerTeam={team}
      activeModal={activeSupplyModal} onModalChange={setSupplyModal} onPlayerAction={send} />
  );
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  state().resetStore();
  useAppStore.setState({
    screen: 'arena', selectedTeam: 'red', selectedRobotId: 3, arenaId: 'rmuc2027_7v7',
    keyBindings: { ...NATIVE_KEY_BINDINGS }, matchSnapshot: snapshot,
  });
  state().registerCommands({ sendPlayerAction: send });
});

afterEach(async () => {
  await unmount();
  state().resetStore();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

function key(code: string, init: KeyboardEventInit = {}, target: EventTarget = window) {
  act(() => {
    target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, code, ...init }));
    target.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, code }));
  });
}

function setSnapshot(patch: Partial<MatchSnapshot>) {
  act(() => state().setMatchSnapshot({ ...snapshot, ...patch }));
}

describe('real arena panels + DOM input + seat controls', () => {
  it('routes P, O, I and H without simultaneous panels, key repeats or modifier leakage', async () => {
    const host = await mount(<PlayerControls />);
    const modal = () => host.querySelector('[data-supply-backdrop]')?.getAttribute('data-supply-backdrop');
    key('KeyP', { ctrlKey: true });
    expect(state().openOverlays.playerSettings).toBe(false);
    key('KeyH', { altKey: true });
    key('KeyO', { repeat: true });
    key('KeyI');
    expect(modal()).toBeUndefined();
    key('KeyP');
    expect(state().openOverlays.playerSettings).toBe(true);
    key('KeyO');
    expect(state().openOverlays.playerSettings).toBe(false);
    expect(modal()).toBe('ammo');
    key('KeyH');
    expect(modal()).toBe('hp');
    key('KeyH');
    expect(modal()).toBeUndefined();
    act(() => useAppStore.setState({ selectedRobotId: 1 }));
    key('KeyO');
    expect(modal()).toBeUndefined();
    key('KeyP');
    key('KeyI');
    expect(state().openOverlays.playerSettings).toBe(false);
    expect(modal()).toBe('ammo');
    expect(host.textContent).toContain('42mm');
    key('KeyI');
    expect(modal()).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });

  it('does not turn typing, binding capture or selection in a form into an order', async () => {
    useAppStore.setState({ selectedRobotId: 1 });
    const host = await mount(<PlayerControls />);
    for (const tag of ['input', 'textarea', 'select']) {
      const field = host.appendChild(document.createElement(tag));
      key('KeyI', {}, field);
      key('KeyH', {}, field);
      key('KeyP', {}, field);
      expect(host.querySelector('[data-supply-backdrop]')).toBeNull();
      expect(state().openOverlays.playerSettings).toBe(false);
      field.remove();
    }
    host.setAttribute('data-keybind-capturing', 'true');
    key('KeyI');
    key('KeyH');
    expect(host.querySelector('[data-supply-backdrop]')).toBeNull();
    host.removeAttribute('data-keybind-capturing');
    key('KeyH');
    expect(host.querySelector('[data-supply-backdrop="hp"]')).not.toBeNull();
  });

  it('opens touch confirmations for both calibers and clears the old order on seat changes', async () => {
    const host = await mount(<PlayerControls />);
    act(() => adapter.triggerTouchAction('buy-ammo'));
    expect(host.textContent).toContain('17mm');
    key('Enter');
    expect(host.querySelector('[data-supply-step2]')).not.toBeNull();
    act(() => useAppStore.setState({ selectedRobotId: 1 }));
    expect(host.querySelector('[data-supply-step2]')).toBeNull();
    act(() => adapter.triggerTouchAction('buy-ammo'));
    expect(host.textContent).toContain('42mm');
    key('KeyI');
    act(() => adapter.triggerTouchAction('buy-hp'));
    expect(host.querySelector('[data-supply-backdrop="hp"]')).not.toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  it('flushes keyboard, touch and MCU state from countdown entry through a paused countdown', async () => {
    useAppStore.setState({ controlSource: 'mcu', cameraMode: 1 });
    const host = await mount(<PlayerControls />);
    act(() => {
      adapter.injectKeyDown('KeyW', 0);
      adapter.injectKeyDown('KeyF', 0);
      adapter.setTouchState({ firePrimary: true, moveRight: 1 });
      state().patchVt13State({ leftX: 0.9, trigger: true });
    });
    expect(state().vt13State.pressedKeys.KeyF).toBe(true);
    for (const stage of [MatchStage.Countdown5s, MatchStage.Paused]) {
      setSnapshot({ stage, pausedFromStage: MatchStage.Countdown5s });
      expect(adapter.isSuspended()).toBe(true);
      expect(state().openOverlays.vt13).toBe(false);
      expect(state().vt13State).toMatchObject({ leftX: 0, trigger: false });
      expect(state().vt13State.pressedKeys).toEqual({});
      for (const code of ['KeyP', 'KeyH', 'KeyI', 'KeyO', 'KeyR', 'KeyF', 'F1']) key(code);
      expect(state().openOverlays.playerSettings).toBe(false);
      expect(host.querySelector('[data-supply-backdrop]')).toBeNull();
      act(() => {
        adapter.setTouchState({ moveForward: 1, firePrimary: true });
        adapter.triggerTouchAction('buy-hp');
      });
      expect(adapter.poll(0.01, 1500)).toMatchObject({ moveForward: 0, firePrimary: false });
    }
    setSnapshot({ stage: MatchStage.InProgress });
    expect(adapter.isSuspended()).toBe(false);
    expect(adapter.poll(0.01, 2100)).toMatchObject({ moveForward: 0, firePrimary: false });
    expect(send).not.toHaveBeenCalled();
    key('KeyO');
    expect(host.querySelector('[data-supply-backdrop="ammo"]')).not.toBeNull();
  });

  it('blocks the ejected seat and keeps spectators independent of a followed robot', async () => {
    const host = await mount(<PlayerControls />);
    const robots = snapshot.robots.map((r) => r.robotId === 3 ? { ...r, isRedCardEjected: true } : r);
    setSnapshot({ robots, stage: MatchStage.InProgress });
    expect(adapter.isSuspended()).toBe(true);
    key('KeyP');
    expect(state().openOverlays.playerSettings).toBe(false);
    act(() => useAppStore.setState({ selectedTeam: 'spectator', selectedRobotId: 0 }));
    expect(adapter.isSuspended()).toBe(false);
    key('KeyO');
    key('KeyH');
    key('KeyI');
    expect(host.querySelector('[data-supply-backdrop]')).toBeNull();
    key('KeyP');
    expect(state().openOverlays.playerSettings).toBe(true);
  });
});

it('leaves P open after a declined seat and closes it only after the requested seat is active', async () => {
  useAppStore.setState({ selectedTeam: 'spectator', selectedRobotId: 0 });
  state().openOverlay('playerSettings');
  const announce = vi.fn();
  const apply = vi.fn(async () => {});
  const controller = { current: { applyPlayerVehicleConfig: apply } };
  function Login() {
    const open = useAppStore((s) => s.openOverlays.playerSettings);
    const camera = useSpectatorCamera(snapshot, true, members);
    const onApply = useApplyPlayerConfig(controller, camera, announce);
    return <PlayerSettingsPanelView isOpen={open} onClose={() => state().closeOverlay('playerSettings')} onApply={onApply} />;
  }

  const host = await mount(<Login />);
  const selector = host.querySelector<HTMLSelectElement>('[data-login-seat-select]')!;
  act(() => {
    selector.value = '3';
    selector.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const loginButton = () => host.querySelector<HTMLButtonElement>('[data-login-logout-btn]')!;
  await click(loginButton());
  expect(apply).toHaveBeenCalledTimes(1);
  expect(state().openOverlays.playerSettings).toBe(true);
  expect(announce).not.toHaveBeenCalled();
  apply.mockImplementationOnce(async () => {
    useAppStore.setState({ selectedRobotId: 3, selectedTeam: 'red' });
  });
  await click(loginButton());
  expect(state().openOverlays.playerSettings).toBe(false);
  expect(announce).toHaveBeenCalledTimes(1);
});
