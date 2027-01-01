// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import { clearUserPreferences } from '@/app/UserPreferencesStore';
import { I18nProvider, type SupportedLanguage } from '@/i18n';
import { useAppStore } from '@/store';
import { QuickSimPopover } from '../QuickSimPopover';
import * as boardControls from '../McuBoardCard';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
const mode = () => document.querySelector<HTMLButtonElement>('[data-quick-sim-mode="mcu"]');
const store = useAppStore.getState;

async function mount(language: SupportedLanguage) {
  store().setLanguage(language);
  const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../assets/i18n', language + '.json');
  const dictionary = JSON.parse(readFileSync(file, 'utf8'));
  await act(async () => {
    root.render(
      <I18nProvider language={language} loadDictionary={async () => dictionary}>
        <QuickSimPopover onClose={vi.fn()} />
      </I18nProvider>,
    );
  });
}

beforeEach(() => {
  clearUserPreferences();
  useAppStore.getState().resetStore();
  root = createRoot(document.body.appendChild(document.createElement('div')));
});

afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.restoreAllMocks();
  clearUserPreferences();
  store().resetStore();
});

describe('MCU controls', () => {
  it('accepts a ZIP from the vehicle panel without implicitly switching the driver', async () => {
    const importRobotZip = vi.fn();
    store().registerCommands({ importRobotZip });
    const current = store().selectedProfileId;
    await mount('en-US');
    const panel = document.querySelector('[data-quick-sim-popover]')!;
    const zip = new File([], '测试 车.ZIP');
    const firmware = new File([], 'board.elf');
    for (const files of [[firmware], [zip, firmware]]) {
      const drop = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(drop, 'dataTransfer', { value: { files, types: ['Files'] } });
      act(() => { panel.dispatchEvent(drop); });
      expect(drop.defaultPrevented).toBe(true);
    }
    expect(importRobotZip).toHaveBeenCalledExactlyOnceWith(zip);
    expect(store().selectedProfileId).toBe(current);
  });

  it('drops a replaced local ECU and hides its controls on a body-only import', async () => {
    store().patchCapabilities({ localEngineConnected: true, availableMcuBackends: ['qemu'], canUseOpenOcd: true });
    const body = store().robotCatalog.find(robot => robot.profileId === store().selectedProfileId)!;
    store().registerCustomRobot({ ...body, local: { boardCount: 1 } });
    store().setControlSource('mcu');
    await mount('en-US');
    expect(mode()).not.toBeNull();
    act(() => {
      store().setMcuRuntime({ phase: 'running' });
      store().registerCustomRobot({ ...body, local: undefined });
      store().setControlSource('mcu');
    });
    expect(store()).toMatchObject({ controlSource: 'direct', mcuRuntime: { phase: 'idle' }, mcuBoards: [] });
    expect(mode()).toBeNull();
    expect(document.querySelector('[data-mcu-firmware-input]')).toBeNull();
    expect(document.querySelector('input[accept=".elf"]')).toBeNull();
    expect(document.querySelector('[data-keybind-cap]')).not.toBeNull();
  });

  it('updates the live MCU readout without rebuilding the board controls', async () => {
    store().patchCapabilities({ isElectronShell: true, localEngineConnected: true, availableMcuBackends: ['qemu'] });
    store().setControlSource('mcu');
    store().setMcuRuntime({ phase: 'running' });
    const sort = vi.spyOn(boardControls, 'sortMcuBoardsUpperFirst');
    await mount('en-US');
    expect(sort).toHaveBeenCalled();
    sort.mockClear();
    act(() => store().setMcuRuntime({ rtf: 0.91, loadPct: 88, systemCpuPct: 73 }));
    expect(document.querySelector('[data-mcu-header-rate]')?.textContent).toBe('0.91×');
    expect(document.querySelector('[data-mcu-header-load]')?.textContent).toContain('88%');
    expect(document.querySelector('[data-mcu-header-cpu]')?.textContent).toBe('CPU 73%');
    expect(sort).not.toHaveBeenCalled();
    act(() => store().setMcuRuntime({ phase: 'error', error: 'test failure' }));
    expect(document.querySelector('[data-mcu-error-banner]')?.textContent).toContain('test failure');
  });

  it('keeps browser handoff actions on the disabled simulation button', async () => {
    const launchLocalEngine = vi.fn();
    const openDesktopDownload = vi.fn();
    store().registerCommands({ launchLocalEngine, openDesktopDownload });
    await mount('en-US');
    expect(mode()?.getAttribute('aria-disabled')).toBe('true');
    act(() => { mode()!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); });
    expect(document.querySelector('[data-desktop-hover-popover]')?.textContent).toContain('Requires local engine');
    for (const action of ['wakeup', 'download']) {
      act(() => document.querySelector<HTMLButtonElement>('[data-desktop-action="' + action + '"]')!.click());
    }
    expect(launchLocalEngine).toHaveBeenCalledOnce();
    expect(openDesktopDownload).toHaveBeenCalledOnce();
    expect(store().controlSource).toBe('direct');
  });

  it('allows reconnect during cold boot, then hides choices the connected engine cannot serve', async () => {
    store().patchCapabilities({ isElectronShell: true, localEngineConnected: false });
    const connect = vi.spyOn(simMasterRuntime.engineBridge, 'ensureElectronEngineConnected')
      .mockImplementation(async () => {
        store().patchCapabilities({ localEngineConnected: true, availableMcuBackends: ['qemu'] });
        return true;
      });
    await mount('en-US');
    expect(mode()?.title).toBe('Local engine connecting…');
    expect(document.querySelector('[data-desktop-hover-tip]')).toBeNull();
    await act(async () => mode()!.click());
    expect(connect).toHaveBeenCalledOnce();
    expect(store().controlSource).toBe('mcu');
    expect(document.querySelector('[data-mcu-backends]')).toBeNull();
    act(() => store().patchCapabilities({ availableMcuBackends: [] }));
    expect(store().controlSource).toBe('direct');
    expect(document.querySelector('[data-quick-sim-mode]')).toBeNull();
    expect(document.querySelector('[data-keybind-cap]')).not.toBeNull();
  });

  it('keeps the board status, SWD, firmware drawer and both parameter groups in English', async () => {
    const panel = () => document.querySelector('[data-quick-sim-popover]')!;
    const click = (selector: string) => {
      act(() => panel().querySelector<HTMLButtonElement>(selector)!.click());
    };
    store().patchCapabilities({ isElectronShell: true, localEngineConnected: true,
      availableMcuBackends: ['qemu'], canUseOpenOcd: true });
    await mount('en-US');
    expect(panel().textContent).toContain('Key bindings');
    expect(panel().textContent).not.toMatch(/\p{Script=Han}/u);
    click('[data-quick-sim-mode="mcu"]');
    act(() => {
      store().setMcuRuntime({ phase: 'running' });
      store().setMcuBoards([{
        boardId: 'controller', boardName: 'Upper Board', role: 'C_BOARD', running: true,
        firmwarePath: 'firmware/control.elf', simSpeedRatio: 1, mips: 45, gdbPort: 0, gdbConnected: false,
        canTxRateHz: 0, canRxRateHz: 0, uartTxBytes: 0, uartRxBytes: 0, faultText: null,
      }]);
    });
    expect(panel().querySelector('[data-mcu-board-status]')?.textContent).toBe('Running');
    expect(panel().querySelector('[data-mcu-board-gdb]')?.getAttribute('title')).toMatch(/SWD/);
    expect(panel().textContent).toContain('Upper Board · Type C');
    expect(panel().textContent).toContain('Chassis & energy');
    expect(panel().textContent).toContain('Oscilloscope');
    click('[data-mcu-restore-btn]');
    expect(panel().querySelector('[data-confirming]')?.textContent).toBe('Restore?');
    click('[data-mcu-flash-btn]');
    expect(panel().querySelector('[data-mcu-firmware-input]')?.getAttribute('aria-label')).toBe('ELF firmware path');
    expect(panel().querySelector('[data-mcu-submit-flash-btn]')?.textContent).toBe('Flash now');
    expect(panel().textContent).not.toMatch(/\p{Script=Han}/u);
  });

  it('tracks live SWD firmware until edited and discards cancelled drafts', async () => {
    store().patchCapabilities({ isElectronShell: true, localEngineConnected: true,
      availableMcuBackends: ['qemu'], canUseOpenOcd: true });
    store().setControlSource('mcu');
    store().setMcuRuntime({ phase: 'running' });
    const factory = {
      boardId: 'controller', boardName: 'Controller', role: 'C_BOARD', running: true,
      firmwarePath: 'factory/control.elf', userFirmware: false, simSpeedRatio: 1, mips: 45,
      gdbPort: 0, gdbConnected: false, canTxRateHz: 0, canRxRateHz: 0,
      uartTxBytes: 0, uartRxBytes: 0, faultText: null,
    };
    const custom = { ...factory, firmwarePath: 'slot/firmware.elf', userFirmware: true };
    store().setMcuBoards([factory]);
    const load = vi.spyOn(simMasterRuntime.engineBridge, 'loadMcuFirmware')
      .mockResolvedValueOnce(null).mockResolvedValueOnce([custom]);
    await mount('en-US');
    const input = () => document.querySelector<HTMLInputElement>('[data-mcu-firmware-input]');
    const click = (suffix: string) => document.querySelector<HTMLButtonElement>('[data-mcu-' + suffix + '-btn]')!.click();
    act(() => click('flash'));
    expect(input()?.value).toBe(factory.firmwarePath);
    act(() => store().setMcuBoards([custom]));
    expect(input()?.value).toBe(custom.firmwarePath);
    expect(document.querySelector('[data-mcu-board-card]')?.textContent).toContain('Custom');
    act(() => {
      const field = input()!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, 'my build.elf');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => store().setMcuBoards([factory]));
    expect(input()?.value).toBe('my build.elf');
    await act(async () => click('submit-flash'));
    expect(load).toHaveBeenLastCalledWith(store().selectedProfileId, factory.boardId, 'my build.elf');
    expect(input()?.value).toBe('my build.elf');
    act(() => click('cancel-flash'));
    act(() => click('flash'));
    expect(input()?.value).toBe(factory.firmwarePath);
    act(() => store().setMcuBoards([custom]));
    await act(async () => click('submit-flash'));
    expect(load).toHaveBeenLastCalledWith(store().selectedProfileId, factory.boardId, custom.firmwarePath);
    expect(input()).toBeNull();
  });

  it.each([
    ['zh-CN', '单片机仿真', '负载 123%'],
    ['en-US', 'MCU simulation', 'Load 123%'],
  ] as const)('renders the live load in %s', async (locale, label, load) => {
    store().patchCapabilities({ isElectronShell: true, localEngineConnected: true,
      availableMcuBackends: ['qemu'] });
    store().setControlSource('mcu');
    store().setMcuRuntime({ phase: 'running', rtf: 0.81, loadPct: 123.4 });
    await mount(locale);
    expect(mode()?.textContent?.trim()).toBe(label);
    expect(document.querySelector('[data-mcu-backends]')).toBeNull();
    expect(document.querySelector('[data-mcu-header-load]')?.textContent).toBe(load);
  });
});
