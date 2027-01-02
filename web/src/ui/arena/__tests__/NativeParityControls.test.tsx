// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { click, createUiTestRoot, setRangeValue } from '@/ui/__tests__/uiTestRoot';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import { McuHilClient } from '@/app/runtime/McuHilClient';
import { buildRobotCommands } from '@/app/runtime/commands/RobotCommands';
import { clearUserPreferences, readUserPreferences } from '@/app/UserPreferencesStore';
import { WebLocalSession } from '@/sim/WebLocalSession';
import { useAppStore } from '@/store';
import { DEFAULT_SENSORS_STATUS } from '@/store/catalog';
import { ToastStack } from '@/ui/common/ToastStack';
import { SoloSetupPanel } from '@/ui/panels/SoloSetupPanel';
import { QuickGraphicsPopover } from '../QuickGraphicsPopover';
import { PlayerSettingsPanelView } from '../PlayerSettingsPanelView';
import { QuickSimPopover } from '../QuickSimPopover';
import { RenderProgressOverlay } from '../RenderProgressOverlay';
import { AlgorithmPeripheralsSection } from '../AlgorithmPeripheralsSection';
import { APP_VERSION } from '@/net/ProtoCodec';
import { clearMarkers } from '@/ui/panels/oscilloscope/markerSelectionStore';
import { updateDirectParams } from '@/ui/viewport/arenaCommands';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { mount, unmount } = createUiTestRoot();

beforeEach(() => {
  vi.useRealTimers();
  useAppStore.getState().resetStore();
  useAppStore.getState().setLanguage('zh-CN');
  clearMarkers();
});

afterEach(async () => {
  await unmount();
  clearMarkers();
  useAppStore.getState().resetStore();
  vi.restoreAllMocks();
});

describe('Native Parity UI & Controls Suite', () => {
  it('switches launcher presets with the seat, edits step 0.1, and displays each spread as a single full width', async () => {
    clearUserPreferences();
    const patch = vi.fn();
    useAppStore.setState({ selectedRobotId: 1, selectedTeam: 'red', controlSource: 'direct' });
    const container = await mount(<QuickSimPopover onClose={vi.fn()} onDirectParamsChange={patch} />);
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
      await click(container.querySelector('[data-sim-card="launcher"] button'));
      expect(field('弹丸初速 数值').value).toBe('16.0');
      expect(field('弹速极差 数值').value).toBe('0.2');
    } finally {
      clearUserPreferences();
    }
  });

  it('keeps 42 mm settings local and editable for guests across direct and MCU control', async () => {
    clearUserPreferences();
    useAppStore.setState({ selectedRobotId: 1, selectedTeam: 'red', controlSource: 'direct' });
    const patch = vi.fn();
    const container = await mount(<QuickSimPopover onClose={vi.fn()} onDirectParamsChange={patch} />);
    const input = (label: string) => container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
    try {
      setRangeValue(input('弹丸初速'), '15.7');
      act(() => useAppStore.setState({
        currentRoom: {
          protocolVersion: APP_VERSION, roomCode: '123456', roomName: '训练', format: '7V7', memberCount: 2, hasPassword: false,
        },
        hostUid: 'other-player',
      }));
      expect(input('弹丸初速').value).toBe('15.7');
      expect(input('弹丸初速').matches(':disabled')).toBe(false);
      act(() => useAppStore.setState({ controlSource: 'mcu' }));
      expect(input('弹速极差').matches(':disabled')).toBe(false);
      setRangeValue(input('弹速极差'), '0.4');
      expect(input('弹速极差 数值').value).toBe('0.4');
      expect(input('弹速极差 数值').parentElement?.textContent).toBe('m/s');
      act(() => useAppStore.setState({ currentRoom: null, hostUid: null, controlSource: 'direct' }));
      expect(input('弹丸初速').value).toBe('15.7');
      expect(input('弹速极差').value).toBe('0.4');
      expect(readUserPreferences().directControlParams).toMatchObject({ heavyMuzzleSpeedMps: 15.7, heavySpeedRangeMps: 0.4 });
      expect(patch).toHaveBeenLastCalledWith({ heavySpeedRangeMps: 0.4 });
    } finally {
      clearUserPreferences();
    }
  });

  it.each(['direct', 'mcu'] as const)('dispatches self-righting once through room commands in %s mode', async (source) => {
    const action = vi.fn();
    const bypass = vi.spyOn(simMasterRuntime.engineBridge, 'sendPlayerAction').mockReturnValue(true);
    useAppStore.getState().patchLobbyRules({ allowRobotUpright: true });
    const container = await mount(
      <QuickSimPopover onClose={vi.fn()} controlSourceOverride={source} onRobotAction={action} />,
    );
    const button = Array.from(container.querySelectorAll('button')).find((el) => el.textContent?.trim() === '一键扶正')!;
    await click(button);
    expect(action).toHaveBeenCalledExactlyOnceWith('upright-robot');
    expect(bypass).not.toHaveBeenCalled();
    act(() => useAppStore.getState().patchLobbyRules({ allowRobotUpright: false }));
    expect(button.disabled).toBe(true);
    await click(button);
    expect(action).toHaveBeenCalledTimes(1);
  });

  it.each(['standalone', 'command', 'arena'])('applies 42 mm MCU spread once per %s panel edit', async (mode) => {
    clearUserPreferences();
    const { engineBridge } = simMasterRuntime;
    const session = mode === 'standalone' ? null : new WebLocalSession({ enableWasmWorker: false, initialRobotId: 101 });
    const patch = vi.spyOn(engineBridge, 'setMcuElectricalConfig').mockImplementation(() => {});
    const simulation = session && vi.spyOn(session, 'setRobotParameters');
    useAppStore.setState({ selectedRobotId: 101, selectedTeam: 'blue' });
    if (session) {
      onTestFinished(() => session.dispose());
      useAppStore.getState().registerCommands({
        ...buildRobotCommands({ session, engineBridge, registerCustomPackage: vi.fn() }),
        setMcuElectricalConfig: (p) => engineBridge.setMcuElectricalConfig(p),
      });
    } else {
      useAppStore.getState().registerCommands({
        setMcuElectricalConfig: (p) => engineBridge.setMcuElectricalConfig(p),
      });
    }
    const container = await mount(
      <QuickSimPopover onClose={vi.fn()} controlSourceOverride="mcu"
        onDirectParamsChange={mode === 'arena' ? updateDirectParams : undefined}
        capabilitiesOverride={{ localEngineConnected: true, availableMcuBackends: ['qemu'] }} />,
    );
    try {
      expect(container.querySelector('input[aria-label="弹丸初速"]')).toBeNull();
      const width = container.querySelector<HTMLInputElement>('input[aria-label="弹速极差"]')!;
      expect(width.value).toBe('0.2');
      setRangeValue(width, '0.4');
      expect(patch).toHaveBeenCalledExactlyOnceWith({ muzzleSpeedRangeMps: 0.4 });
      if (session) {
        expect(simulation).toHaveBeenCalledExactlyOnceWith({ heavySpeedRangeMps: 0.4 });
        expect(session.getRobotParameters().projectileSpeedRangeMps).toBe(0.4);
        expect(session.getRobotParameters(3).projectileSpeedRangeMps).toBe(1);
      }
      await click(container.querySelector('[data-sim-card="mcu-spread"] button'));
      expect(patch).toHaveBeenCalledTimes(2);
      expect(patch).toHaveBeenLastCalledWith({ muzzleSpeedRangeMps: 0.2, ballisticDispersionDistM: 10 });
      if (session) {
        expect(simulation).toHaveBeenCalledTimes(2);
        expect(simulation).toHaveBeenLastCalledWith({ heavySpeedRangeMps: 0.2, dispersionDistanceM: 10 });
        expect(session.getRobotParameters().projectileSpeedRangeMps).toBe(0.2);
      }
    } finally {
      clearUserPreferences();
    }
  });

  it('keeps package notifications and progress above menu and setup actions', async () => {
    const store = useAppStore.getState();
    store.setScreen('solo-setup');
    store.pushToast('success', '已导入战车包');
    const container = await mount(<><ToastStack /><RenderProgressOverlay progress={{ id: 'three-webgpu', phase: 'compile', percent: 60 }} /></>);
    const host = container.querySelector('[data-global-toast-host]')!;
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
    const container = await mount(<QuickSimPopover onClose={vi.fn()} />);
    const label = () => container.querySelector('option[value="lab_demo"]')?.textContent;
    expect(label()).toBe('lab_demo（自定义）');
    await mount(<QuickSimPopover onClose={vi.fn()} />, 'en-US');
    expect(label()).toBe('lab_demo (Custom)');
  });

  it.each(['solo', 'quick'])('imports a dropped robot ZIP in %s without changing vehicles', async (panel) => {
    const importRobotZip = vi.fn();
    const switchPlayerRobot = vi.fn();
    useAppStore.getState().registerCommands({ importRobotZip, switchPlayerRobot });
    const container = await mount(panel === 'solo' ? <SoloSetupPanel /> : <QuickSimPopover onClose={vi.fn()} />);
    const target = container.querySelector('[data-quick-sim-popover]') ?? container.querySelector('[data-fairness-container]')!;
    const zip = new File(['robot'], 'robot.ZIP');
    for (const file of [new File(['skip'], 'notes.txt'), zip]) {
      const drop = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(drop, 'dataTransfer', { value: { files: [file] } });
      await act(async () => { target.dispatchEvent(drop); });
      expect(drop.defaultPrevented).toBe(true);
    }
    expect(importRobotZip).toHaveBeenCalledExactlyOnceWith(zip);
    expect(switchPlayerRobot).not.toHaveBeenCalled();
  });

  it('1. SoloSetupPanel exposes 辅助信息增强 (assistInfoEnhanced) and wires it into store & multiplayer createRoom', async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const createRoomSpy = vi.fn(() => pending);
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

    const container = await mount(<SoloSetupPanel />);
    const fairnessBox = container.querySelector('[data-fairness-container]');
    expect(fairnessBox?.textContent).toContain('辅助信息增强');

    const assistSwitch = Array.from(container.querySelectorAll('button[role="switch"]')).find(
      (btn) => btn.textContent?.includes('辅助信息增强'),
    ) ?? null;
    expect(assistSwitch).not.toBeNull();
    expect(useAppStore.getState().lobbyRules.assistInfoEnhanced).toBe(true);

    await click(assistSwitch);
    expect(useAppStore.getState().lobbyRules.assistInfoEnhanced).toBe(false);

    // The mode change restores defaults. Customize the online room before submitting.
    const openMatchTab = Array.from(container.querySelectorAll('button[role="tab"]')).find(
      (b) => b.textContent?.trim() === '开放联机',
    ) ?? null;
    await click(openMatchTab);
    expect(useAppStore.getState().lobbyRules.assistInfoEnhanced).toBe(true);
    await click(assistSwitch);
    const launchBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('创建房间并加入'),
    ) ?? null;
    await click(launchBtn);
    expect(createRoomSpy).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        rules: expect.objectContaining({ assistInfoEnhanced: false }),
      }),
    );
    expect(launchBtn!.disabled).toBe(true);
    await act(async () => finish());
    expect(launchBtn!.disabled).toBe(false);
  });

  it('2. QuickGraphicsPopover wires FOV (45°-105°) in 成像细节 and omits robot finish selectors', async () => {
    const collapsed = await mount(<QuickGraphicsPopover onClose={() => {}} />);
    expect(collapsed.textContent).not.toContain('视场角 (FOV)');
    expect(collapsed.textContent).not.toContain('战车板材');
    expect(collapsed.textContent).not.toContain('战车 CNC 件');
    await unmount();

    const expanded = await mount(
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

    await unmount();
    const panel = await mount(<QuickSimPopover onClose={vi.fn()} />);
    expect(panel.querySelector('[data-surface-finish-controls]')).toBeNull();
  });

  it('keeps all four P panel columns at native size on narrow screens and wraps keyboard focus', async () => {
    const container = await mount(<PlayerSettingsPanelView isOpen onClose={vi.fn()} />);
    const panel = container.querySelector<HTMLElement>('[data-player-settings-panel]')!;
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
    // Desktop widescreen also traps Tab strictly inside PlayerSettingsPanelView so Tab never leaks to OfficialAuxPanelsHost.
    expect(tab()).toBe(true);
    expect(document.activeElement).toBe(first);
  });

  it('shows the official read-only decoder, channel and VSync values in the P panel', async () => {
    const container = await mount(<PlayerSettingsPanelView isOpen onClose={() => {}} />);
    expect(container.innerHTML).toContain('w-[1380px]');
    expect(container.textContent).not.toMatch(/图传成像|画质预设|链路状态/);
    for (const [label, expected] of [['图传解码方式', '自动调节'], ['垂直同步', '开启'], ['信道配置', '自动']]) {
      const select = container.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
      expect(select.disabled).toBe(true);
      expect(select.selectedOptions[0].textContent).toBe(expected);
    }
  });

  it('4. QuickSimPopover exposes 电池内阻 (0-100 mΩ) in MCU mode and dispatches live mcu.updateConfig WITHOUT cold-rebooting mcuStartHil', async () => {
    const startHilSpy = vi.fn().mockResolvedValue({ running: true });
    const updateConfigSpy = vi.fn().mockReturnValue(true);
    vi.spyOn(McuHilClient.prototype, 'isMcuHilActive').mockReturnValue(true);
    vi.spyOn(simMasterRuntime.localEngine, 'isConnected').mockReturnValue(true);
    vi.spyOn(simMasterRuntime.localEngine, 'mcuStartHil').mockImplementation(startHilSpy);
    vi.spyOn(simMasterRuntime.localEngine, 'sendMcuUpdateConfig').mockImplementation(updateConfigSpy);
    useAppStore.getState().registerCommands({
      setMcuSupplyVoltage: (v) => simMasterRuntime.engineBridge.setMcuSupplyVoltage(v),
      setMcuElectricalConfig: (p) => simMasterRuntime.engineBridge.setMcuElectricalConfig(p),
    });
    useAppStore.getState().setLease({
      activeControllerClientId: 'self',
      activeControllerKind: 'browser',
      activeControllerLabel: 'Self',
      isSelfActiveController: true,
      connectedClientsCount: 1,
      leaseEpoch: 1,
    });

    const container = await mount(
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

  it('5. hides 定位 and dialout hints, reports USB errors and copies the mount command', async () => {
    const copySpy = vi.fn();
    const writeTextSpy = vi.fn().mockResolvedValue(undefined);
    const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    onTestFinished(() => {
      if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
      else Reflect.deleteProperty(navigator, 'clipboard');
    });
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: writeTextSpy },
    });

    const container = await mount(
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
    expect(serialErrorRow?.textContent).toContain('本地传感器桥接异常');
    await click(container.querySelector('[data-copy-serial-mount-btn]'));
    expect(writeTextSpy).toHaveBeenCalledWith(expect.stringContaining('usbip attach'));
    expect(copySpy).toHaveBeenCalledExactlyOnceWith(writeTextSpy.mock.calls[0][0]);
  });
});
