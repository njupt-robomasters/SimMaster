// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import { I18nProvider, type SupportedLanguage } from '@/i18n';
import { useAppStore } from '@/store';
import { QuickSimPopover } from '../QuickSimPopover';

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
  useAppStore.getState().resetStore();
  root = createRoot(document.body.appendChild(document.createElement('div')));
});

afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.restoreAllMocks();
  store().resetStore();
});

describe('MCU controls', () => {
  it('keeps browser handoff actions on the disabled simulation button', async () => {
    const launchLocalEngine = vi.fn();
    const openDesktopDownload = vi.fn();
    store().registerCommands({ launchLocalEngine, openDesktopDownload });
    await mount('en-US');
    expect(mode()?.getAttribute('aria-disabled')).toBe('true');
    act(() => { mode()!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); });
    expect(document.querySelector('[data-desktop-hover-popover]')?.textContent).toContain('SimMaster desktop app');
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
    expect(mode()?.title).toContain('Connecting');
    expect(document.querySelector('[data-desktop-hover-tip]')).toBeNull();
    await act(async () => mode()!.click());
    expect(connect).toHaveBeenCalledOnce();
    expect(store().controlSource).toBe('mcu');
    expect(store().mcuBackend).toBe('qemu');
    expect(document.querySelector('[data-mcu-backends]')).toBeNull();
    act(() => store().patchCapabilities({ availableMcuBackends: [] }));
    expect(store().controlSource).toBe('direct');
    expect(document.querySelector('[data-quick-sim-mode]')).toBeNull();
    expect(document.querySelector('[data-keybind-cap]')).not.toBeNull();
  });

  it.each([
    ['zh-CN', '单片机仿真', '仿真后端', '切换后将重启单片机', '负载 123%'],
    ['en-US', 'MCU simulation', 'Backend', 'Switching backends restarts the MCU.', 'Load 123%'],
  ] as const)('renders the live selector and load in %s', async (locale, label, heading, warning, load) => {
    store().patchCapabilities({ isElectronShell: true, localEngineConnected: true,
      availableMcuBackends: ['renode', 'qemu'] });
    store().setControlSource('mcu');
    store().setMcuRuntime({ phase: 'running', rtf: 0.81, loadPct: 123.4 });
    await mount(locale);
    expect(mode()?.textContent?.trim()).toBe(label);
    const choices = document.querySelector('[data-mcu-backends]');
    expect(choices?.textContent).toContain(heading);
    expect(choices?.querySelector('[aria-selected="false"]')?.getAttribute('title')).toBe(warning);
    expect(document.querySelector('[data-mcu-header-load]')?.textContent).toBe(load);
  });
});
