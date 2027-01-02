// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import {
  clearUserPreferences,
  readUserPreferences,
  resolveHydratedRobotActionKeyBindings,
} from '@/app/UserPreferencesStore';
import { I18nProvider } from '@/i18n';
import { useAppStore } from '@/store';
import { ControlHintStrip } from '@/ui/common/ControlHintStrip';
import { QuickSimPopover, type QuickSimPopoverProps } from '../../QuickSimPopover';

const loadDictionary = async () => ({});
const store = useAppStore.getState;
let host: HTMLDivElement;
let root: Root;

async function render(props: Partial<QuickSimPopoverProps> = {}) {
  await act(async () => {
    root.render(
      <I18nProvider language="zh-CN" loadDictionary={loadDictionary}>
        <QuickSimPopover onClose={vi.fn()} {...props} />
      </I18nProvider>,
    );
  });
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  clearUserPreferences();
  store().resetStore();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  clearUserPreferences();
  store().resetStore();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function click(selector: string) {
  act(() => host.querySelector<HTMLButtonElement>(selector)!.click());
}

describe('QuickSim selection and capture', () => {
  it('swaps conflicting keys once and stops listening after cancellation or exit', async () => {
    const syncKeyBindings = vi.fn();
    store().registerCommands({ syncKeyBindings });
    await render();
    const press = (code: string) => {
      const event = new KeyboardEvent('keydown', { code, cancelable: true });
      act(() => { window.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    const forward = '[data-keybind-cap="moveForward"]';
    click(forward);
    expect(press('KeyS')).toBe(true);
    expect(store().keyBindings).toMatchObject({ moveForward: 'KeyS', moveBackward: 'KeyW' });
    expect(host.querySelector(forward)?.textContent).toBe('S');
    expect(press('KeyF')).toBe(false);
    click(forward);
    expect(press('Escape')).toBe(true);
    expect(host.querySelector('[data-keybind-capturing]')).toBeNull();
    click(forward);
    act(() => root.render(null));
    expect(press('KeyF')).toBe(false);
    expect(syncKeyBindings).toHaveBeenCalledTimes(1);
  });

  it('uses the session seat API when a player switches before command registration', async () => {
    const selectVehicle = vi.spyOn(simMasterRuntime.multiplayer, 'selectVehicle').mockReturnValue(true);
    const setSeat = vi.spyOn(simMasterRuntime.session, 'setLocalPlayerSeat').mockResolvedValue(undefined);
    const [current, next] = store().robotCatalog;
    useAppStore.setState({
      commands: {}, screen: 'arena', selectedRobotId: 3, selectedTeam: 'red', selectedProfileId: current.profileId,
    });
    await render();
    const select = host.querySelector<HTMLSelectElement>('[data-quick-sim-profile]')!;
    await act(async () => {
      select.value = next.profileId;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(store().selectedProfileId).toBe(next.profileId);
    expect(selectVehicle).toHaveBeenCalledExactlyOnceWith(next.profileId, 3);
    expect(setSeat).toHaveBeenCalledExactlyOnceWith(3, next.profileId);
  });

  it('discards an ELF picked for a different profile, even when the board id matches', async () => {
    const loadFirmware = vi.fn().mockResolvedValue(null);
    store().registerCommands({ loadMcuFirmware: loadFirmware });
    store().setMcuRuntime({ phase: 'running' });
    store().setMcuBoards([{
      boardId: 'controller', boardName: 'Controller', role: 'C_BOARD', running: true,
      firmwarePath: 'factory/control.elf', simSpeedRatio: 1, mips: 45, gdbPort: 0, gdbConnected: false,
      canTxRateHz: 0, canRxRateHz: 0, uartTxBytes: 0, uartRxBytes: 0, faultText: null,
    }]);
    const [current, next] = store().robotCatalog;
    await render({ controlSourceOverride: 'mcu', profileIdOverride: current.profileId });
    const picker = host.querySelector<HTMLInputElement>('input[type=file]')!;
    vi.spyOn(picker, 'click').mockImplementation(() => {});
    const path = '/tmp/test build/control.elf';
    const file = new File([], 'control.elf');
    const prevDesktop = window.simmasterDesktop;
    window.simmasterDesktop = { ...prevDesktop, getPathForFile: (picked) => (picked === file ? path : '') };
    try {
      Object.defineProperty(picker, 'files', { value: [file] });
      click('[data-mcu-flash-btn]');
      click('[data-mcu-pick-elf-btn]');
      await render({ controlSourceOverride: 'mcu', profileIdOverride: next.profileId });
      expect(host.querySelector('[data-mcu-flash-panel]')).toBeNull();
      click('[data-mcu-flash-btn]');
      const finishPick = async () => act(async () => {
        picker.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await finishPick();
      expect(loadFirmware).not.toHaveBeenCalled();
      click('[data-mcu-pick-elf-btn]');
      await finishPick();
      expect(loadFirmware).toHaveBeenCalledExactlyOnceWith(next.profileId, 'controller', path);
    } finally {
      window.simmasterDesktop = prevDesktop;
    }
  });

  it('dynamically renders per-robot controllerActions in QuickKeyBindings & ControlHintStrip and persists per-(profileId, actionId) rebinds', async () => {
    await render({ profileIdOverride: 'wheel_leg' });
    // wheel_leg renders jump, leg_low, leg_mid, leg_high from local/controller.js
    expect(host.querySelector('[data-robot-action-keybinds="wheel_leg"]')).not.toBeNull();
    expect(host.querySelector('[data-robot-action-keybind="jump"]')?.textContent).toBe('E');
    expect(host.querySelector('[data-robot-action-keybind="leg_low"]')?.textContent).toBe('Z');
    expect(host.querySelector('[data-robot-action-keybind="leg_mid"]')?.textContent).toBe('X');
    expect(host.querySelector('[data-robot-action-keybind="leg_high"]')?.textContent).toBe('C');
    expect(host.querySelector('[data-robot-action-keybind="fold"]')).toBeNull();

    // Click jump action cap and rebind to Space -> persisted in UserPreferencesStore
    click('[data-robot-action-keybind="jump"]');
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', cancelable: true }));
    });
    expect(host.querySelector('[data-robot-action-keybind="jump"]')?.textContent).toBe('Space');
    expect(store().robotActionKeyBindings.wheel_leg?.jump).toBe('Space');
    expect(resolveHydratedRobotActionKeyBindings(readUserPreferences().robotActionKeyBindings)).toEqual({
      wheel_leg: { jump: 'Space' },
    });

    // Swapping two actions within the same robot swaps cleanly without duplicate keys
    click('[data-robot-action-keybind="leg_low"]');
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyC', cancelable: true }));
    });
    expect(store().robotActionKeyBindings.wheel_leg).toMatchObject({
      jump: 'Space',
      leg_low: 'KeyC',
      leg_high: 'KeyZ',
    });

    // Switching to tunnel_sentry renders fold/unfold dynamically without touching wheel_leg overrides
    await render({ profileIdOverride: 'tunnel_sentry' });
    expect(host.querySelector('[data-robot-action-keybinds="tunnel_sentry"]')).not.toBeNull();
    expect(host.querySelector('[data-robot-action-keybind="fold"]')?.textContent).toBe('E');
    expect(host.querySelector('[data-robot-action-keybind="unfold"]')?.textContent).toBe('Q');
    expect(host.querySelector('[data-robot-action-keybind="jump"]')).toBeNull();

    // ControlHintStrip reflects active robot's dynamic actions + custom key override
    useAppStore.setState({ selectedProfileId: 'wheel_leg' });
    await act(async () => {
      root.render(
        <I18nProvider language="zh-CN" loadDictionary={loadDictionary}>
          <ControlHintStrip context="arena" cameraMode={1} isSpectator={false} />
        </I18nProvider>,
      );
    });
    const jumpHint = host.querySelector('[data-hint-chip="action-jump"]');
    expect(jumpHint?.textContent).toContain('Space');
    expect(jumpHint?.textContent).toContain('跳跃');
    expect(host.querySelector('[data-hint-chip="action-fold"]')).toBeNull();

    // Body-only robot with actions = [] hides action keybinds & action hints
    store().registerCustomRobot({
      ...store().robotCatalog[0],
      profileId: 'bare_body',
      controllerActions: [],
    });
    await render({ profileIdOverride: 'bare_body' });
    expect(host.querySelector('[data-robot-action-keybinds]')).toBeNull();
  });
});
