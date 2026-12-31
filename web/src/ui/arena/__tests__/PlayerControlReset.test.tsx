// @vitest-environment jsdom
import React, { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import { clearUserPreferences, patchUserPreferences, readUserPreferences } from '@/app/UserPreferencesStore';
import { MatchStage } from '@/contracts';
import { I18nProvider } from '@/i18n';
import { useAppStore } from '@/store';
import { PlayerSettingsPanelView, type OfficialHudUiPrefs } from '../PlayerSettingsPanelView';
import { QuickSimPopover } from '../QuickSimPopover';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  clearUserPreferences();
  useAppStore.getState().resetStore();
  useAppStore.setState({ selectedRobotId: 3, selectedTeam: 'red', controlSource: 'direct', screen: 'arena' });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  clearUserPreferences();
  useAppStore.getState().resetStore();
});

async function render(node: React.ReactNode) {
  await act(async () => root.render(<I18nProvider language="zh-CN" loadDictionary={async () => ({})}>{node}</I18nProvider>));
}

function clickButton(text: string) {
  const button = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.trim() === text);
  expect(button).toBeDefined();
  act(() => button!.click());
}

const select = (label: string) => host.querySelector<HTMLSelectElement>('select[aria-label="' + label + '"]')!;
function changeSelect(label: string, value: string) {
  act(() => {
    select(label).value = value;
    select(label).dispatchEvent(new Event('change', { bubbles: true }));
  });
}

it('preserves a pending seat across controlled HUD updates and resets only player-owned preferences', async () => {
  const store = useAppStore.getState();
  store.patchAudioConfig({ enabled: false, sfxVolume: 0.91, bgmVolume: 0.07 });
  store.patchRenderQuality({ preset: 'ultra', cameraFovDeg: 88, maxFps: 120, rayTracing: true, aimbotExposureMs: 6.4 });
  store.patchMainImaging({ exposureEv: -1 });
  const before = useAppStore.getState().renderQuality;
  patchUserPreferences({ playerPrefs: { autoAimMode: 'both' }, directControlParams: { autoAimMode: 'off' } });
  const sensitivityChanged = vi.fn();
  const performanceChanged = vi.fn();
  const clearUi = vi.fn();
  function ControlledPanel() {
    const [ui, setUi] = useState<OfficialHudUiPrefs>({
      showCrosshair: false, showMinimap: true, showCustomUi: true,
      keyboardControlSource: 'official', videoOrientation: 'normal',
    });
    return <PlayerSettingsPanelView isOpen onClose={vi.fn()} uiPrefs={ui}
      onUiPrefsChange={patch => setUi(current => ({ ...current, ...patch }))}
      onSensitivityChange={sensitivityChanged} onPerformanceChange={performanceChanged} onClearCustomUi={clearUi} />;
  }
  await render(<ControlledPanel />);
  const sensitivity = () => host.querySelector<HTMLInputElement>('input[aria-label="控制灵敏度"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(sensitivity(), '71');
    sensitivity().dispatchEvent(new Event('input', { bubbles: true }));
  });
  changeSelect('选择战车席位', '4');
  changeSelect('图传方向', 'reversed');
  expect(select('选择战车席位').value).toBe('4');
  expect(readUserPreferences().playerPrefs?.sensitivity).toBe(71);
  clickButton('一键重置');
  expect(select('图传方向').value).toBe('normal');
  expect(sensitivity().value).toBe('36');
  expect(sensitivityChanged).toHaveBeenLastCalledWith(36);
  expect(performanceChanged).toHaveBeenCalledWith(3, 'health', 'cooling');
  expect(clearUi).not.toHaveBeenCalled();
  expect(readUserPreferences()).toMatchObject({
    playerPrefs: { autoAimMode: 'both', sensitivity: 36, uiPrefs: { showCrosshair: true } },
    directControlParams: { autoAimMode: 'off' },
  });
  expect(useAppStore.getState().audioConfig).toMatchObject({ enabled: false, sfxVolume: 0.5, bgmVolume: 0.5 });
  expect(useAppStore.getState().renderQuality).toEqual({ ...before, maxFps: 60 });
  await render(null);
  await render(<ControlledPanel />);
  expect(sensitivity().value).toBe('36');
});

it.each([MatchStage.InProgress, MatchStage.Paused, MatchStage.Settlement])(
  'retains locked live and saved performance in stage %s', async (stage) => {
    const performanceChanged = vi.fn();
    patchUserPreferences({ playerPrefs: { chassisPriority: 'power', weaponPriority: 'burst' } });
    useAppStore.setState({
      matchSnapshot: { ...simMasterRuntime.session.getLatestMatchSnapshot(), stage, pausedFromStage: MatchStage.InProgress },
    });
    await render(<PlayerSettingsPanelView isOpen onClose={vi.fn()} onPerformanceChange={performanceChanged} />);
    const value = select('底盘类型').value;
    expect(select('底盘类型').disabled).toBe(true);
    clickButton('一键重置');
    expect(select('底盘类型').value).toBe(value);
    expect(performanceChanged).not.toHaveBeenCalled();
    expect(readUserPreferences().playerPrefs).toMatchObject({ chassisPriority: 'power', weaponPriority: 'burst' });
  },
);

it('releases keyboard capture before restoring defaults', async () => {
  useAppStore.getState().setKeyBinding('moveForward', 'KeyJ');
  await render(<QuickSimPopover onClose={vi.fn()} />);
  act(() => host.querySelector<HTMLButtonElement>('[data-keybind-cap="moveForward"]')!.click());
  expect(host.querySelector('[data-keybind-capturing="true"]')).toBeTruthy();
  clickButton('恢复默认');
  expect(host.querySelector('[data-keybind-capturing]')).toBeNull();
  const next = new KeyboardEvent('keydown', { code: 'KeyG', cancelable: true });
  act(() => { window.dispatchEvent(next); });
  expect(next.defaultPrevented).toBe(false);
  expect(useAppStore.getState().keyBindings.moveForward).toBe('KeyW');
});

it('blocks MCU energy reset for a client following the host and restores it for independent control', async () => {
  useAppStore.getState().patchLobbyRules({ followHostRobotParams: true });
  useAppStore.setState({ roomRobotParameters: { wheelFriction: 0.5 } });
  const electrical = vi.spyOn(simMasterRuntime.engineBridge, 'setMcuElectricalConfig').mockImplementation(() => {});
  await render(<QuickSimPopover onClose={vi.fn()} controlSourceOverride="mcu" />);
  const energy = host.querySelector<HTMLFieldSetElement>('fieldset[data-sim-card="mcu-energy"]')!;
  const button = energy.querySelector('button')!;
  expect(energy.disabled).toBe(true);
  expect(energy.querySelector(':enabled')).toBeNull();
  expect(host.querySelector('[data-hint-chip="firmware"]')).toBeNull();
  act(() => button.click());
  expect(electrical).not.toHaveBeenCalled();
  act(() => { useAppStore.setState({ roomRobotParameters: null }); });
  expect(energy.disabled).toBe(false);
  act(() => button.click());
  expect(electrical).toHaveBeenCalledWith(expect.objectContaining({
    supplyVoltageV: expect.any(Number), batteryResistanceMilliOhm: expect.any(Number),
  }));
  expect(electrical).toHaveBeenCalledWith(expect.objectContaining({ wheelFriction: expect.any(Number) }));
});
