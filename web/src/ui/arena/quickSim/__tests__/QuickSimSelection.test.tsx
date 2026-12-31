// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import { clearUserPreferences } from '@/app/UserPreferencesStore';
import { I18nProvider } from '@/i18n';
import { useAppStore } from '@/store';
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
    const loadFirmware = vi.spyOn(simMasterRuntime.engineBridge, 'loadMcuFirmware').mockResolvedValue(null);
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
    const file = Object.assign(new File([], 'control.elf'), { path });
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
  });
});
