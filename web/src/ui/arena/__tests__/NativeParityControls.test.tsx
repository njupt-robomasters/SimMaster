// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/i18n';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import { McuHilClient } from '@/app/runtime/McuHilClient';
import { clearUserPreferences, readUserPreferences } from '@/app/UserPreferencesStore';
import { useAppStore } from '@/store';
import { DEFAULT_SENSORS_STATUS } from '@/store/catalog';
import { ToastStack } from '@/ui/common/ToastStack';
import { SoloSetupPanel } from '@/ui/panels/SoloSetupPanel';
import { QuickGraphicsPopover } from '../QuickGraphicsPopover';
import { PlayerSettingsPanelView } from '../PlayerSettingsPanelView';
import { QuickSimPopover } from '../QuickSimPopover';
import { RenderProgressOverlay } from '../RenderProgressOverlay';
import { AlgorithmPeripheralsSection } from '../AlgorithmPeripheralsSection';
import { clearMarkers } from '@/ui/panels/oscilloscope/markerSelectionStore';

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

function setRangeValue(input: HTMLInputElement | null, value: string): void {
  expect(input).not.toBeNull();
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  act(() => {
    setter?.call(input, value);
    input!.dispatchEvent(new Event('input', { bubbles: true }));
    input!.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

beforeEach(() => {
  vi.useRealTimers();
  useAppStore.getState().resetStore();
  useAppStore.getState().setLanguage('zh-CN');
  clearMarkers();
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
  clearMarkers();
  useAppStore.getState().resetStore();
  vi.restoreAllMocks();
});

describe('Native Parity UI & Controls Suite', () => {
  it('switches launcher presets with the seat, edits step 0.1, and displays each spread as a single full width', () => {
    clearUserPreferences();
    const patch = vi.fn();
    useAppStore.setState({ selectedRobotId: 1, selectedTeam: 'red', controlSource: 'direct' });
    const container = mount(<QuickSimPopover onClose={vi.fn()} onDirectParamsChange={patch} />);
    const field = (label: string) => container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
    try {
      expect(field('弹丸初速').step).toBe('0.1');
      expect(field('弹丸初速 数值').value).toBe('16.0');
      expect(field('弹速极差').step).toBe('0.1');
      expect(field('弹速极差 数值').parentElement?.textContent).toBe('m/s');
      expect(field('弹速极差 数值').parentElement?.className).toBe(field('弹丸初速 数值').parentElement?.className);
      setRangeValue(field('弹道散布'), '20');
      expect(field('弹道散布 数值').value).toBe('20 m - 小装甲板');
      expect(field('弹速极差').value).toBe('0.2');
      expect(field('弹速极差 数值').value).toBe('0.2');
      setRangeValue(field('弹丸初速'), '16.7');
      setRangeValue(field('弹速极差'), '0.3');
      expect(field('弹速极差 数值').value).toBe('0.3');
      expect(patch).toHaveBeenCalledWith({ heavyMuzzleSpeedMps: 16.7 });
      expect(patch).toHaveBeenCalledWith({ heavySpeedRangeMps: 0.3 });
      expect(readUserPreferences().directControlParams).toMatchObject({
        heavyMuzzleSpeedMps: 16.7, heavySpeedRangeMps: 0.3,
        projectileMuzzleSpeedMps: 24, projectileSpeedRangeMps: 1,
      });
      act(() => useAppStore.setState({ selectedRobotId: 3 }));
      expect(field('弹丸初速 数值').value).toBe('24.0');
      expect(field('弹速极差 数值').value).toBe('1.0');
      act(() => useAppStore.setState({ selectedRobotId: 101, selectedTeam: 'blue' }));
      expect(field('弹丸初速 数值').value).toBe('16.7');
      click(container.querySelector('[data-sim-card="launcher"] button'));
      expect(field('弹丸初速 数值').value).toBe('16.0');
      expect(field('弹速极差 数值').value).toBe('0.2');
    } finally {
      clearUserPreferences();
    }
  });

  it('shows the followed 42 mm settings and restores local values without saving a room override', () => {
    clearUserPreferences();
    useAppStore.setState({ selectedRobotId: 1, selectedTeam: 'red', controlSource: 'direct' });
    const patch = vi.fn();
    const container = mount(<QuickSimPopover onClose={vi.fn()} onDirectParamsChange={patch} />);
    const input = (label: string) => container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
    try {
      setRangeValue(input('弹丸初速'), '15.7');
      act(() => {
        useAppStore.getState().patchLobbyRules({ followHostRobotParams: true });
        useAppStore.setState({ roomRobotParameters: { heavyMuzzleSpeedMps: 16.3, heavySpeedRangeMps: 0.4 } });
      });
      expect(input('弹丸初速').value).toBe('16.3');
      expect(input('弹速极差 数值').value).toBe('0.4');
      expect(input('弹丸初速').matches(':disabled')).toBe(true);
      act(() => useAppStore.setState({ controlSource: 'mcu' }));
      expect(input('弹速极差').value).toBe('0.4');
      expect(input('弹速极差 数值').value).toBe('0.4');
      expect(input('弹速极差 数值').parentElement?.textContent).toBe('m/s');
      expect(input('弹速极差').matches(':disabled')).toBe(true);
      act(() => useAppStore.setState({ roomRobotParameters: null, controlSource: 'direct' }));
      expect(input('弹丸初速').matches(':disabled')).toBe(false);
      expect(input('弹丸初速').value).toBe('15.7');
      expect(input('弹速极差').value).toBe('0.2');
      expect(readUserPreferences().directControlParams?.heavyMuzzleSpeedMps).toBe(15.7);
      expect(patch).toHaveBeenCalledTimes(1);
    } finally {
      clearUserPreferences();
    }
  });

  it.each(['direct', 'mcu'] as const)('dispatches self-righting once through room commands in %s mode', (source) => {
    const action = vi.fn();
    const bypass = vi.spyOn(simMasterRuntime.engineBridge, 'sendPlayerAction').mockReturnValue(true);
    useAppStore.getState().patchLobbyRules({ allowRobotUpright: true });
    const container = mount(
      <QuickSimPopover onClose={vi.fn()} controlSourceOverride={source} onRobotAction={action} />,
    );
    const button = Array.from(container.querySelectorAll('button')).find((el) => el.textContent?.trim() === '一键扶正')!;
    click(button);
    expect(action).toHaveBeenCalledExactlyOnceWith('upright-robot');
    expect(bypass).not.toHaveBeenCalled();
    act(() => useAppStore.getState().patchLobbyRules({ allowRobotUpright: false }));
    expect(button.disabled).toBe(true);
    click(button);
    expect(action).toHaveBeenCalledTimes(1);
  });

  it('limits MCU controls to dispersion and applies the full 42 mm spread width', () => {
    clearUserPreferences();
    const patch = vi.spyOn(simMasterRuntime.engineBridge, 'setMcuElectricalConfig').mockImplementation(() => {});
    useAppStore.setState({ selectedRobotId: 101, selectedTeam: 'blue' });
    const container = mount(
      <QuickSimPopover onClose={vi.fn()} controlSourceOverride="mcu"
        capabilitiesOverride={{ localEngineConnected: true, availableMcuBackends: ['qemu'] }} />,
    );
    try {
      expect(container.querySelector('input[aria-label="弹丸初速"]')).toBeNull();
      const width = container.querySelector<HTMLInputElement>('input[aria-label="弹速极差"]')!;
      expect(width.value).toBe('0.2');
      setRangeValue(width, '0.4');
      expect(patch).toHaveBeenCalledWith({ muzzleSpeedRangeMps: 0.4 });
      click(container.querySelector('[data-sim-card="mcu-spread"] button'));
      expect(patch).toHaveBeenLastCalledWith({ muzzleSpeedRangeMps: 0.2, ballisticDispersionDistM: 10 });
    } finally {
      clearUserPreferences();
    }
  });

  it('keeps package notifications and progress above menu and setup actions', async () => {
    const store = useAppStore.getState();
    store.setScreen('solo-setup');
    store.pushToast('success', '已导入战车包');
    await act(async () => {
      mount(<><ToastStack /><RenderProgressOverlay progress={{ id: 'three-webgpu', phase: 'compile', percent: 60 }} /></>);
    });
    const host = hostEl!.querySelector('[data-global-toast-host]')!;
    const progress = document.querySelector('[data-asset-switch-overlay]')!;
    expect(host.classList).toContain('mb-12');
    expect(host.classList).toContain('sm:mb-16');
    expect(progress.classList).toContain('mb-12');
    expect(progress.classList).toContain('pointer-events-none');
    act(() => store.setScreen('menu'));
    expect(progress.classList).toContain('sm:max-lg:right-4');
    act(() => store.openOverlay('settings'));
    expect(progress.classList).not.toContain('mb-12');
    expect(host.classList).not.toContain('mb-12');
    act(() => { store.closeOverlay('settings'); store.setScreen('lobby'); });
    expect(host.classList).toContain('bottom-12');
    expect(host.classList).not.toContain('mb-12');
  });

  it('localizes a custom robot again when the user changes language after importing it', async () => {
    const store = useAppStore.getState();
    store.registerCustomRobot({ ...store.robotCatalog[0], profileId: 'lab_demo' });
    await act(async () => { mount(<QuickSimPopover onClose={vi.fn()} />); });
    const label = () => hostEl!.querySelector('option[value="lab_demo"]')?.textContent;
    expect(label()).toBe('lab_demo（自定义）');
    await act(async () => root!.render(<I18nProvider language="en-US"><QuickSimPopover onClose={vi.fn()} /></I18nProvider>));
    expect(label()).toBe('lab_demo (Custom)');
  });

  it.each(['solo', 'quick'])('imports a dropped robot ZIP in %s without changing vehicles', (panel) => {
    const importRobotZip = vi.fn();
    const switchPlayerRobot = vi.fn();
    useAppStore.getState().registerCommands({ importRobotZip, switchPlayerRobot });
    const container = mount(panel === 'solo' ? <SoloSetupPanel /> : <QuickSimPopover onClose={vi.fn()} />);
    const target = container.querySelector('[data-quick-sim-popover]') ?? container.querySelector('[data-fairness-container]')!;
    const zip = new File(['robot'], 'robot.ZIP');
    for (const file of [new File(['skip'], 'notes.txt'), zip]) {
      const drop = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(drop, 'dataTransfer', { value: { files: [file] } });
      act(() => { target.dispatchEvent(drop); });
      expect(drop.defaultPrevented).toBe(true);
    }
    expect(importRobotZip).toHaveBeenCalledExactlyOnceWith(zip);
    expect(switchPlayerRobot).not.toHaveBeenCalled();
  });

  it('1. SoloSetupPanel exposes 允许额外视角 (allowExtraCameras) and wires it into store & multiplayer createRoom', () => {
    const createRoomSpy = vi.fn().mockResolvedValue(undefined);
    useAppStore.getState().setIdentity({
      version: 1,
      algorithm: 'ECDSA-P256',
      publicPlayerId: 'sm1_100020003000',
      displayName: 'Pilot',
      publicKeyB64: 'pub',
      privateKeyB64: 'priv',
      identityCode: 'test-backup',
      createdAtIso: new Date().toISOString(),
    });
    useAppStore.getState().registerCommands({ createRoom: createRoomSpy });

    const container = mount(<SoloSetupPanel />);
    const fairnessBox = container.querySelector('[data-fairness-container]');
    expect(fairnessBox?.textContent).toContain('允许额外视角');

    const extraCamSwitch = Array.from(container.querySelectorAll('button[role="switch"]')).find(
      (btn) => btn.textContent?.includes('允许额外视角'),
    ) ?? null;
    expect(extraCamSwitch).not.toBeNull();
    expect(useAppStore.getState().lobbyRules.allowExtraCameras).toBe(true);

    click(extraCamSwitch);
    expect(useAppStore.getState().lobbyRules.allowExtraCameras).toBe(false);

    // Switch to 开放联机 and submit -> createRoom receives allowExtraCameras: false
    const openMatchTab = Array.from(container.querySelectorAll('button[role="tab"]')).find(
      (b) => b.textContent?.trim() === '开放联机',
    ) ?? null;
    click(openMatchTab);
    const launchBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('创建房间并加入'),
    ) ?? null;
    click(launchBtn);
    expect(createRoomSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        rules: expect.objectContaining({ allowExtraCameras: false }),
      }),
    );
  });

  it('2. QuickGraphicsPopover wires FOV (45°-105°) in 成像细节 and separates appearance into robot controls without cluttering collapsed presets', () => {
    const collapsed = mount(<QuickGraphicsPopover onClose={() => {}} />);
    expect(collapsed.textContent).not.toContain('视场角 (FOV)');
    expect(collapsed.textContent).not.toContain('战车板材');
    expect(collapsed.textContent).not.toContain('战车 CNC 件');
    act(() => root!.unmount());
    hostEl!.remove();
    root = null;
    hostEl = null;

    const expanded = mount(
      <QuickGraphicsPopover
        onClose={() => {}}
        defaultQualityDetailsOpen
        defaultImagingDetailsOpen
      />,
    );
    expect(expanded.querySelector('[data-quality-details-panel]')).not.toBeNull();
    expect(expanded.querySelector('[data-surface-finish-controls]')).toBeNull();
    expect(expanded.querySelector('[data-camera-fov-section]')).not.toBeNull();

    // Adjust FOV slider -> updates renderQuality.cameraFovDeg
    const fovSlider = expanded.querySelector<HTMLInputElement>('input[type="range"][min="45"][max="105"]');
    setRangeValue(fovSlider, '84');
    expect(useAppStore.getState().renderQuality.cameraFovDeg).toBe(84);

    act(() => root!.unmount());
    hostEl!.remove();
    root = null;
    hostEl = null;
    const quality = useAppStore.getState().renderQuality;
    const panel = mount(<QuickSimPopover onClose={vi.fn()} />);
    expect(panel.querySelector('[data-surface-finish-controls]')).not.toBeNull();
    // Switch plateFinish -> green FR-4, cncFinish -> raw brushed aluminum
    const greenBtn = Array.from(panel.querySelectorAll('button[role="tab"]')).find(
      (b) => b.textContent?.trim() === '绿 FR-4',
    ) ?? null;
    const rawBtn = Array.from(panel.querySelectorAll('button[role="tab"]')).find(
      (b) => b.textContent?.trim() === '本色拉丝铝',
    ) ?? null;
    click(greenBtn);
    click(rawBtn);
    expect(useAppStore.getState().renderQuality).toBe(quality);
    expect(useAppStore.getState().robotAppearance.plateFinish).toBe('green');
    expect(useAppStore.getState().robotAppearance.cncFinish).toBe('raw');
  });

  it('keeps all four P panel columns at native size on narrow screens and wraps keyboard focus', async () => {
    await act(async () => { mount(<PlayerSettingsPanelView isOpen onClose={vi.fn()} />); });
    const panel = hostEl!.querySelector<HTMLElement>('[data-player-settings-panel]')!;
    expect(panel.classList).toContain('max-md:overflow-auto');
    expect(panel.firstElementChild?.classList).toContain('md:[transform:scale(var(--player-panel-scale))]');
    Object.defineProperties(panel, { clientWidth: { value: 390, configurable: true }, scrollWidth: { value: 1404 } });
    const first = panel.querySelector('button')!;
    first.parentElement!.scrollIntoView = vi.fn();
    const second = panel.querySelectorAll('button')[1];
    second.parentElement!.scrollIntoView = vi.fn();
    const last = panel.querySelector<HTMLSelectElement>('[data-control-command-source-row] select')!;
    const lastColumn = panel.querySelector<HTMLElement>('[data-player-settings-columns] > :last-child')!;
    lastColumn.scrollIntoView = vi.fn();
    const tab = (shiftKey = false) => {
      const event = new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true });
      act(() => { window.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    expect(tab()).toBe(true);
    expect(document.activeElement).toBe(first);
    expect(tab()).toBe(true);
    expect(document.activeElement).toBe(second);
    expect(tab(true)).toBe(true);
    expect(document.activeElement).toBe(first);
    expect(tab(true)).toBe(true);
    expect(document.activeElement).toBe(last);
    expect(lastColumn.scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' });
    expect(tab()).toBe(true);
    expect(document.activeElement).toBe(first);
    const volume = panel.querySelector<HTMLInputElement>('[aria-label="音量设置"]')!;
    const audioColumn = volume.closest<HTMLElement>('[data-player-settings-columns] > div')!;
    audioColumn.scrollIntoView = vi.fn();
    act(() => { volume.focus(); });
    expect(audioColumn.scrollIntoView).toHaveBeenCalledOnce();
    Object.defineProperty(lastColumn, 'offsetWidth', { value: 395 });
    last.parentElement!.scrollIntoView = vi.fn();
    act(() => { last.focus(); });
    expect(last.parentElement!.scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', inline: 'center' });
    Object.defineProperty(panel, 'clientWidth', { value: 1404 });
    expect(tab()).toBe(false);
  });

  it('3. PlayerSettingsPanelView removes hollow vsync/videoDecode/linkStatus, disables 信道配置 in the operator UI, and wires real 4-card 1380px controls', () => {
    const container = mount(<PlayerSettingsPanelView isOpen onClose={() => {}} />);
    expect(container.innerHTML).toContain('w-[1380px]');
    expect(container.textContent).not.toContain('垂直同步');
    expect(container.textContent).not.toContain('图传解码方式');
    expect(container.textContent).not.toContain('链路状态');

    const channelSelect = container.querySelector<HTMLSelectElement>('select[aria-label="信道配置"]');
    expect(channelSelect).not.toBeNull();
    expect(channelSelect!.disabled).toBe(true);
    expect(channelSelect!.selectedOptions[0]?.textContent).toBe('自动');

    const imagingSelect = container.querySelector<HTMLSelectElement>('select[aria-label="图传成像"]');
    const qualitySelect = container.querySelector<HTMLSelectElement>('select[aria-label="画质预设"]');
    expect(imagingSelect).not.toBeNull();
    expect(qualitySelect).not.toBeNull();

    act(() => {
      imagingSelect!.value = 'fpv-link';
      imagingSelect!.dispatchEvent(new Event('change', { bubbles: true }));
      qualitySelect!.value = 'ultra';
      qualitySelect!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(useAppStore.getState().renderQuality.mainImaging.ispProfile).toBe('fpv-link');
    expect(useAppStore.getState().renderQuality.preset).toBe('ultra');
  });

  it('4. QuickSimPopover exposes 电池内阻 (0-100 mΩ) in MCU mode and dispatches live mcu.updateConfig WITHOUT cold-rebooting mcuStartHil', () => {
    const startHilSpy = vi.fn().mockResolvedValue({ running: true });
    const updateConfigSpy = vi.fn().mockReturnValue(true);
    vi.spyOn(McuHilClient.prototype, 'isMcuHilActive').mockReturnValue(true);
    vi.spyOn(simMasterRuntime.localEngine, 'isConnected').mockReturnValue(true);
    vi.spyOn(simMasterRuntime.localEngine, 'mcuStartHil').mockImplementation(startHilSpy);
    vi.spyOn(simMasterRuntime.localEngine, 'sendMcuUpdateConfig').mockImplementation(updateConfigSpy);
    useAppStore.getState().setLease({
      activeControllerClientId: 'self',
      activeControllerKind: 'browser',
      activeControllerLabel: 'Self',
      isSelfActiveController: true,
      connectedClientsCount: 1,
      leaseEpoch: 1,
    });

    const container = mount(
      <QuickSimPopover
        onClose={() => {}}
        controlSourceOverride="mcu"
        capabilitiesOverride={{
          localEngineConnected: true,
          availableMcuBackends: ['qemu'], canUseOpenOcd: true,
          canBridgeWslSensors: true,
        }}
      />,
    );
    const energyCard = container.querySelector('[data-sim-card="mcu-energy"]');
    expect(energyCard?.textContent).toContain('车轮摩擦');
    expect(energyCard?.textContent).toContain('供电电压');
    expect(energyCard?.textContent).toContain('电池内阻');

    const resSlider = energyCard?.querySelector<HTMLInputElement>('input[type="range"][min="0"][max="100"]') ?? null;
    setRangeValue(resSlider, '65');

    expect(updateConfigSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        batteryResistanceMilliOhm: 65,
      }),
    );
    expect(startHilSpy).not.toHaveBeenCalled();
  });

  it('5. AlgorithmPeripheralsSection omits 定位 buttons (camera & lidar) and renders USB 串口 dialout hint + copy command + mount error', () => {
    const copySpy = vi.fn();
    const writeTextSpy = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: writeTextSpy },
    });

    const container = mount(
      <AlgorithmPeripheralsSection
        sensorsStatus={{
          ...DEFAULT_SENSORS_STATUS,
          enabled: true,
          cdcSerialEnabled: true,
          cdcSerialAttached: false,
          mid360UdpEnabled: true,
          lastError: 'WSL2 usbip attach failed',
        }}
        unlocked
        profileId="wheel_leg"
        onConfigure={() => {}}
        onCopyNotice={copySpy}
      />,
    );

    // 工业相机 & MID-360 雷达 no longer render 定位 buttons (users locate sensors in 3D 位置指示 window)
    expect(container.querySelector('[data-sensor-locate-btn="camera"]')).toBeNull();
    expect(container.querySelector('[data-sensor-locate-btn="lidar"]')).toBeNull();
    expect(container.querySelector('[data-sensor-card="camera"]')?.textContent).not.toContain('定位');
    expect(container.querySelector('[data-sensor-card="lidar"]')?.textContent).not.toContain('定位');

    // USB serial omits redundant dialout hint while keeping mount error + copy command
    expect(container.querySelector('[data-serial-dialout-row]')).toBeNull();
    expect(container.querySelector('[data-copy-dialout-btn]')).toBeNull();

    const serialErrorRow = container.querySelector('[data-serial-error-row]');
    expect(serialErrorRow?.textContent).toContain('WSL2 usbip attach failed');
    click(container.querySelector('[data-copy-serial-mount-btn]'));
    expect(writeTextSpy).toHaveBeenCalledWith(expect.stringContaining('usbip attach'));
  });
});
