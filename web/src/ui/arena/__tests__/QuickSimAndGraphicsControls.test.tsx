// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MatchStage } from '@/contracts';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import { McuHilClient } from '@/app/runtime/McuHilClient';
import { useAppStore } from '@/store';
import { DEFAULT_SENSORS_STATUS } from '@/store/catalog';
import { AlgorithmPeripheralsSection } from '@/ui/arena/AlgorithmPeripheralsSection';
import { QuickGraphicsPopover } from '@/ui/arena/QuickGraphicsPopover';
import { QuickSimPopover } from '@/ui/arena/QuickSimPopover';
import {
  click,
  createUiTestRoot,
  makeSnapshot,
  mockNavigatorLanguage,
  renderWithI18n,
  resetAppStore,
  setRangeValue,
} from '@/test';

const { mount, unmount } = createUiTestRoot();
let restoreLanguage: (() => void) | null = null;

beforeEach(() => {
  window.localStorage.clear();
  restoreLanguage = mockNavigatorLanguage('zh-CN');
  resetAppStore('zh-CN');
});

afterEach(async () => {
  await unmount();
  restoreLanguage?.();
  restoreLanguage = null;
  vi.restoreAllMocks();
  window.localStorage.clear();
  resetAppStore();
});

describe('QuickGraphicsPopover, QuickSimPopover, and AlgorithmPeripheralsSection', () => {
  it('switches to render-shm on 硬件光追 click and marks hardware RT active only when selected', async () => {
    const switchBackendSpy = vi.fn((id) => {
      useAppStore.getState().setActiveRenderBackendId(id);
    });
    useAppStore.getState().patchCapabilities({ canUseNativeRender: true, localEngineConnected: true });
    useAppStore.getState().setActiveRenderBackendId('three-webgpu');
    useAppStore.getState().registerCommands({ switchRenderBackend: switchBackendSpy });

    const container = await mount(<QuickGraphicsPopover onClose={() => {}} />);
    act(() => {
      useAppStore.getState().patchRenderQuality({ rayTracing: true, planarReflections: false });
    });
    const hardware = () =>
      Array.from(container.querySelectorAll('button[role="tab"]')).find(
        (b) => b.textContent?.trim() === '硬件光追',
      )!;
    expect(container.querySelector('[data-rt-details-panel]')).toBeNull();
    expect(hardware().getAttribute('aria-selected')).toBe('false');
    await click(hardware());
    expect(switchBackendSpy).toHaveBeenCalledWith('render-shm');
    expect(useAppStore.getState().activeRenderBackendId).toBe('render-shm');
    expect(hardware().getAttribute('aria-selected')).toBe('true');
  });

  it('locks vehicle selector on Paused and InProgress and updates MCU sliders in-place without rebooting HIL', async () => {
    const store = useAppStore.getState();
    store.setMatchSnapshot(makeSnapshot({ stage: MatchStage.Paused }));
    store.patchCapabilities({
      localEngineConnected: true,
      availableMcuBackends: ['qemu'],
      canUseOpenOcd: true,
      canBridgeWslSensors: true,
    });
    store.setControlSource('mcu');
    store.setLease({
      activeControllerClientId: 'self',
      activeControllerKind: 'browser',
      activeControllerLabel: 'Self',
      isSelfActiveController: true,
      connectedClientsCount: 1,
      leaseEpoch: 1,
    });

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

    const container = await mount(<QuickSimPopover onClose={() => {}} />);

    const vehicleSelect = container.querySelector<HTMLSelectElement>('select[aria-label="当前战车"]');
    expect(vehicleSelect?.disabled).toBe(true);

    const energyCard = container.querySelector('[data-sim-card="mcu-energy"]')!;
    setRangeValue(energyCard.querySelector<HTMLInputElement>('input[type="range"][min="18"][max="26"]'), '23.4');
    setRangeValue(energyCard.querySelector<HTMLInputElement>('input[type="range"][min="0"][max="100"]'), '55');
    setRangeValue(energyCard.querySelector<HTMLInputElement>('input[type="range"][min="0.01"][max="3"]'), '1.35');

    const unlimitedBtn =
      Array.from(energyCard.querySelectorAll('button[role="switch"]')).find((b) =>
        b.parentElement?.textContent?.includes('无限功率'),
      ) ?? null;
    const superCapBtn =
      Array.from(energyCard.querySelectorAll('button[role="switch"]')).find((b) =>
        b.parentElement?.textContent?.includes('超级电容'),
      ) ?? null;
    expect(unlimitedBtn).toBeNull();
    expect(superCapBtn).toBeNull();

    const spreadCard = container.querySelector('[data-sim-card="mcu-spread"]')!;
    setRangeValue(spreadCard.querySelector<HTMLInputElement>('input[type="range"][min="0"][max="5"]'), '1.5');
    setRangeValue(spreadCard.querySelector<HTMLInputElement>('input[type="range"][min="0"][max="20"]'), '14');

    expect(startHilSpy).not.toHaveBeenCalled();
    expect(updateConfigSpy).toHaveBeenCalled();
    const lastCall = updateConfigSpy.mock.calls[updateConfigSpy.mock.calls.length - 1][0];
    expect(lastCall).toMatchObject({
      supplyVoltage: 23.4,
      batteryResistanceMilliOhm: 55,
      wheelFriction: 1.35,
      superCapEnabled: true,
      muzzleSpeedRangeMps: 1.5,
      ballisticDispersionDistM: 14,
    });

    act(() => useAppStore.getState().setMatchSnapshot(makeSnapshot({ stage: MatchStage.InProgress })));
    expect(container.querySelector<HTMLSelectElement>('select[aria-label="当前战车"]')?.disabled).toBe(true);
    expect(startHilSpy).not.toHaveBeenCalled();
  });

  it('formats ballistic spread as 10 m - 小装甲板 and 无散布 at 0 in both Direct Control and MCU modes', async () => {
    useAppStore.getState().setControlSource('direct');
    const directEl = await mount(<QuickSimPopover onClose={() => {}} />);
    const directDispInput = directEl.querySelector<HTMLInputElement>('input[aria-label="弹道散布 数值"]')!;
    expect(directDispInput.value).toBe('10 m - 小装甲板');
    expect(directEl.textContent).toContain('弹速极差');

    const directDispRange = directEl.querySelector<HTMLInputElement>('input[type="range"][aria-label="弹道散布"]')!;
    setRangeValue(directDispRange, '0');
    expect(directDispInput.value).toBe('无散布');

    await click(directEl.querySelector('[data-sim-card="launcher"] button'));
    expect(directDispInput.value).toBe('10 m - 小装甲板');
    await unmount();

    useAppStore.getState().patchCapabilities({ availableMcuBackends: ['qemu'], canUseOpenOcd: true });
    useAppStore.getState().setControlSource('mcu');
    const mcuEl = await mount(<QuickSimPopover onClose={() => {}} />);
    const mcuDispInput = mcuEl.querySelector<HTMLInputElement>('input[aria-label="弹道散布 数值"]')!;
    expect(mcuDispInput.value).toBe('10 m - 小装甲板');
    expect(mcuEl.textContent).toContain('弹速极差');
  });

  it('omits locate buttons for industrial camera and MID-360 radar in AlgorithmPeripheralsSection', () => {
    const html = renderWithI18n(
      <AlgorithmPeripheralsSection
        sensorsStatus={{
          ...DEFAULT_SENSORS_STATUS,
          enabled: true,
          mid360UdpEnabled: true,
        }}
        unlocked
        profileId="wheel_leg"
        onConfigure={() => {}}
      />,
    );
    expect(html).toContain('工业相机');
    expect(html).toContain('MID-360 雷达');
    expect(html).not.toContain('data-sensor-locate-btn');
    expect(html).not.toContain('>定位<');
  });
});
