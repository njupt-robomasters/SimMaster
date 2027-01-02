// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearUserPreferences } from '@/app/UserPreferencesStore';
import { useAppStore } from '@/store';
import { click, createUiTestRoot, setRangeValue } from '@/ui/__tests__/uiTestRoot';
import * as presets from '@/ui/settings/graphicsPresetUtils';
import { QuickGraphicsPopover } from '../../QuickGraphicsPopover';

const { mount, unmount } = createUiTestRoot();
const store = useAppStore.getState;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  clearUserPreferences();
  store().resetStore();
});

afterEach(async () => {
  await unmount();
  vi.restoreAllMocks();
  clearUserPreferences();
  store().resetStore();
  vi.unstubAllGlobals();
});

function button(host: HTMLElement, label: string) {
  return Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === label)!;
}

describe('Quick graphics controls', () => {
  it('uses the active venue catalog in both languages and applies each selection immediately', async () => {
    const panel = <QuickGraphicsPopover onClose={vi.fn()} />;
    const host = await mount(panel);
    expect(button(host, '春茧体育馆').getAttribute('aria-selected')).toBe('true');
    await click(button(host, '简易演播厅'));
    expect(store().venueId).toBe('basic_studio');
    await mount(panel, 'en-US');
    expect(button(host, 'Basic Studio').getAttribute('aria-selected')).toBe('true');
    await click(button(host, 'No Venue'));
    expect(store().venueId).toBe('none');
    await click(button(host, 'Spring Cocoon Gymnasium'));
    expect(store().venueId).toBe('shenzhen_bay_sports_center_gymnasium');
    act(() => store().setVenueCatalog(store().venueCatalog.filter(venue => venue.id !== 'basic_studio')));
    expect(button(host, 'Basic Studio')).toBeUndefined();
  });

  it('updates live load without rebuilding backend options or closing preset details', async () => {
    const options = vi.spyOn(presets, 'getRenderBackendOptions');
    const host = await mount(<QuickGraphicsPopover onClose={vi.fn()} />);
    expect(options).toHaveBeenCalled();
    await click(button(host, '▸ 画质细节'));
    await click(host.querySelector('[data-imaging-details-toggle]'));
    const panel = host.querySelector('[data-quality-details-panel]');
    expect(panel).not.toBeNull();
    options.mockClear();
    act(() => store().setRenderStats({ ...store().renderStats, fps: 86.7, gpuUtilizationPct: 52.4 }));
    expect(host.querySelector('[data-quick-graphics-fps]')?.textContent).toBe('87 FPS');
    expect(host.querySelector('[data-quick-graphics-load]')?.textContent).toBe('GPU 52%');
    expect(options).not.toHaveBeenCalled();
    await click(host.querySelector('[data-imaging-details-toggle]'));
    expect(host.querySelector('[data-imaging-details-panel]')).toBeNull();
    expect(host.querySelector('[data-quality-details-panel]')).toBe(panel);
  });

  it('synchronizes manual industrial exposure and leaves preview on FOV adjustment', async () => {
    const host = await mount(<QuickGraphicsPopover onClose={vi.fn()} defaultImagingDetailsOpen />);
    const range = (label: string) => host.querySelector<HTMLInputElement>(`input[type=range][aria-label="${label}"]`);
    await click(button(host, '海康'));
    expect(store().renderQuality.previewAimbotCamera).toBe(true);
    expect(range('曝光补偿')).toBeNull();
    setRangeValue(range('曝光时间'), '3.5');
    setRangeValue(range('增益'), '4.2');
    const manual = { exposureMs: 3.5, gainDb: 4.2, autoExposure: false };
    expect(store().renderQuality).toMatchObject({ mainImaging: manual, aimbotImaging: manual, aimbotExposureMs: 3.5 });
    setRangeValue(range('色温微调'), '0.125');
    setRangeValue(range('色调偏移'), '-0.055');
    expect(store().renderQuality.mainImaging).toMatchObject({ temperature: 0.125, tint: -0.055 });
    setRangeValue(range('视场角 (FOV)'), '78');
    expect(store().renderQuality).toMatchObject({ cameraFovDeg: 78, previewAimbotCamera: false });
  });

  it('requests the native backend only when hardware ray tracing needs a switch', async () => {
    const switchRenderBackend = vi.fn();
    store().registerCommands({ switchRenderBackend });
    const capabilitiesOverride = { canUseNativeRender: true, isElectronShell: true, localEngineConnected: true };
    const host = await mount(<QuickGraphicsPopover onClose={vi.fn()} capabilitiesOverride={capabilitiesOverride}
      activeRenderBackendIdOverride="three-webgl2" />);
    await click(button(host, '平面反射'));
    expect(switchRenderBackend).not.toHaveBeenCalled();
    await click(button(host, '硬件光追'));
    expect(switchRenderBackend).toHaveBeenCalledExactlyOnceWith('render-shm');
    expect(store().renderQuality.rayTracing).toBe(true);
  });
});
