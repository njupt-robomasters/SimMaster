// @vitest-environment jsdom
import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { click, mount, unmount } from './panelHarness';
import { useAppStore } from '@/store';
import { GlobalTopChromeView } from '@/ui/arena/GlobalTopChromeView';
import { QuickGraphicsPopover } from '@/ui/arena/QuickGraphicsPopover';
import { DEFAULT_DESKTOP_RELEASES_URL } from '@/app/desktopHandoff';
import { computeAnchoredPos, DesktopClientHoverTip } from '@/ui/common/DesktopClientHoverTip';
import { DESKTOP_CLIENT_DOWNLOAD_TOAST } from '@/ui/settings/graphicsPresetUtils';

describe('Desktop capability tips', () => {
  it('keeps graphics open through pointer down and click on both portaled desktop actions', async () => {
    const wakeupSpy = vi.fn();
    const download = vi.spyOn(window, 'open').mockReturnValue(null);
    useAppStore.getState().registerCommands({ wakeupLocalEngine: wakeupSpy });

    const container = await mount(
      <GlobalTopChromeView showRobotPill inline />,
    );

    const graphicsBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('画质'),
    ) ?? null;
    await click(graphicsBtn);
    const gfxPopover = container.querySelector<HTMLElement>('[data-quick-graphics-popover]');
    expect(gfxPopover).not.toBeNull();

    vi.spyOn(gfxPopover!, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(956, 36, 312, 420),
    );
    const hoverTipTrigger = gfxPopover!.querySelector<HTMLElement>('[data-desktop-hover-tip]');
    expect(hoverTipTrigger).not.toBeNull();
    vi.spyOn(hoverTipTrigger!, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(1159, 100, 98, 25),
    );

    act(() => {
      hoverTipTrigger!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    const portaledTip = document.body.querySelector<HTMLElement>('[data-desktop-hover-popover]');
    expect(portaledTip).not.toBeNull();
    expect(container.contains(portaledTip)).toBe(false);

    // Commit pointerdown first so a premature outside-click dismissal detaches the target.
    const wakeupBtn = portaledTip!.querySelector<HTMLButtonElement>('[data-desktop-action="wakeup"]');
    expect(wakeupBtn).not.toBeNull();
    act(() => {
      wakeupBtn!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }));
    });
    expect(wakeupBtn!.isConnected).toBe(true);
    await click(wakeupBtn);
    expect(container.querySelector('[data-quick-graphics-popover]')).not.toBeNull();
    expect(document.body.querySelector('[data-desktop-hover-popover]')).not.toBeNull();
    expect(wakeupSpy).toHaveBeenCalledTimes(1);

    expect(portaledTip!.textContent).toContain('需要本地引擎');
    const downloadBtn = document.body.querySelector<HTMLButtonElement>('[data-desktop-action="download"]');
    expect(downloadBtn).not.toBeNull();
    act(() => {
      downloadBtn!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }));
    });
    expect(downloadBtn!.isConnected).toBe(true);
    await click(downloadBtn);
    expect(download).toHaveBeenCalledOnce();
    expect(container.querySelector('[data-quick-graphics-popover]')).not.toBeNull();
    expect(download).toHaveBeenCalledWith(DEFAULT_DESKTOP_RELEASES_URL, '_blank', 'noopener,noreferrer');
    expect(
      useAppStore.getState().toastNotifications.some((t) => t.message === DESKTOP_CLIENT_DOWNLOAD_TOAST),
    ).toBe(true);
    await unmount();
    expect(document.body.querySelector('[data-desktop-hover-popover]')).toBeNull();
  });

  it('anchors the warning tip six pixels below the trigger within the viewport', async () => {
    const vw = window.innerWidth;
    const pos = computeAnchoredPos(new DOMRect(vw - 155, 120, 125, 28), 'bottom', 236, 82);
    expect(pos.top).toBe(120 + 28 + 6); // 154px -> directly 6px below trigger
    expect(pos.left).toBe(vw - 236 - 10); // stays right next to the button without overflowing viewport

    const container = await mount(
      <div data-quick-sim-popover>
        <DesktopClientHoverTip disabled placement="left">
          <button type="button" aria-disabled="true">单片机仿真</button>
        </DesktopClientHoverTip>
      </div>,
    );
    const triggerEl = container.querySelector<HTMLElement>('[data-desktop-hover-tip]')!;
    vi.spyOn(triggerEl, 'getBoundingClientRect').mockReturnValue(new DOMRect(vw - 155, 120, 125, 28));

    act(() => {
      triggerEl.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    const tipEl = document.body.querySelector<HTMLElement>('[data-desktop-hover-popover]');
    expect(tipEl).not.toBeNull();
    expect(tipEl!.dataset.desktopHoverTone).toBe('warning');
    expect(tipEl!.style.top).toBe(`${120 + 28 + 6}px`);
    expect(tipEl!.style.left).toBe(`${vw - 236 - 10}px`);
  });

  it('keeps flex slots in Electron and distributes disconnected graphics tabs evenly', async () => {
    useAppStore.getState().patchCapabilities({
      isElectronShell: true,
      localEngineConnected: false,
      canUseNativeRender: false,
      availableRenderBackends: ['three-webgpu', 'three-webgl2'],
    });

    const tipContainer = await mount(
      <div className="flex w-full">
        <DesktopClientHoverTip disabled className="flex-1 min-w-0 flex">
          <button type="button" className="w-full">光追渲染器</button>
        </DesktopClientHoverTip>
      </div>,
    );
    const flexChild = tipContainer.firstElementChild?.firstElementChild as HTMLElement | null;
    expect(flexChild?.tagName).toBe('DIV');
    expect(flexChild?.className).toContain('flex-1');
    expect(flexChild?.className).toContain('min-w-0');
    await unmount();
    expect(tipContainer.isConnected).toBe(false);

    // Both renderer and ray-tracing choices use the tooltip wrapper as the flex slot.
    const gfxContainer = await mount(
      <QuickGraphicsPopover onClose={() => {}} />,
    );
    const tablists = Array.from(gfxContainer.querySelectorAll<HTMLElement>('[role="tablist"]'));
    expect(tablists.length).toBeGreaterThanOrEqual(2);
    let capabilityBarsChecked = 0;
    for (const tablist of tablists) {
      const tabs = Array.from(tablist.querySelectorAll<HTMLButtonElement>('button[role="tab"]'));
      expect(tabs.length).toBeGreaterThanOrEqual(2);
      const isCapabilityBar = tabs.some(
        (t) => t.textContent?.includes('光追渲染器') || t.textContent?.includes('硬件光追'),
      );
      for (const tab of tabs) {
        if (isCapabilityBar) {
          const directSlot = tab.closest<HTMLElement>('.flex-1.min-w-0.flex');
          expect(directSlot).not.toBeNull();
          expect(directSlot?.parentElement).toBe(tablist);
        } else {
          // NativeSegmentedSelector puts flex-1 directly on the tab button itself
          expect(tab.className).toContain('flex-1');
          expect(tab.parentElement).toBe(tablist);
        }
      }
      if (isCapabilityBar) capabilityBarsChecked += 1;
    }
    expect(capabilityBarsChecked).toBe(2);
  });
});

describe('Graphics adapters', () => {
  it('only exposes the GPU selector for native rendering', async () => {
    useAppStore.getState().patchCapabilities({ canUseNativeRender: false, localEngineConnected: false });
    useAppStore.getState().setActiveRenderBackendId('three-webgpu');

    const container = await mount(
      <QuickGraphicsPopover onClose={() => {}} />,
    );

    expect(container.querySelector<HTMLSelectElement>('select[aria-label="渲染显卡"]')).toBeNull();
    expect(container.textContent).toContain('当前显卡');
    const detailsBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('画质细节'),
    ) ?? null;
    await click(detailsBtn);
    expect(container.textContent).not.toContain('显卡电源偏好');
    expect(container.textContent).not.toContain('识别来源');
    expect(container.querySelector('[data-gpu-rebuild]')).toBeNull();

    // Only an actual, stable hardware ID can be passed to the native renderer.
    act(() => {
      useAppStore.getState().patchCapabilities({ canUseNativeRender: true, localEngineConnected: true });
      useAppStore.getState().setActiveRenderBackendId('render-shm');
      useAppStore.getState().setAvailableGpus([
        { id: 'dxgi:10987654', name: 'NVIDIA GeForce RTX 4090', vendor: 'NVIDIA', kind: 'discrete', hwRtCapable: true },
      ]);
    });
    const unlockedSelect = container.querySelector<HTMLSelectElement>('select[aria-label="渲染显卡"]');
    expect(unlockedSelect).not.toBeNull();
    expect(unlockedSelect!.disabled).toBe(false);
    expect(unlockedSelect!.value).toBe('');
    expect(unlockedSelect!.options[1].value).toBe('dxgi:10987654');
    expect(unlockedSelect!.closest('[data-desktop-hover-tip]')).toBeNull();
    expect(unlockedSelect!.textContent).toContain('NVIDIA GeForce RTX 4090 (支持硬件光追)');
    expect(unlockedSelect!.textContent).not.toContain('高性能 GPU');
  });

  it('switches hardware adapters without exposing a power preference or restart prompt', async () => {
    const state = useAppStore.getState;
    state().patchCapabilities({ isElectronShell: true, localEngineConnected: true, canUseNativeRender: true });
    state().setActiveRenderBackendId('three-webgpu');
    const container = await mount(<QuickGraphicsPopover onClose={() => {}} defaultQualityDetailsOpen />);
    expect(container.querySelector('[data-gpu-rebuild]')).toBeNull();
    expect(container.querySelector('[data-gpu-restart-notice]')).toBeNull();
    const revision = state().renderContextRevision;
    act(() => {
      state().setActiveRenderBackendId('render-shm');
      state().setRenderStatus({
        available: true, running: true, shmName: 'sm-live-1', width: 1920, height: 1080,
        backendName: 'Render · D3D12', activeGpu: 'NVIDIA GeForce RTX 4090', activeAdapterId: 'dxgi:88',
        adapterDetails: [
          { id: 'dxgi:88', vendorId: 0x10de, deviceId: 0x2684, index: 0, name: 'NVIDIA GeForce RTX 4090', type: 'discrete', vramMb: 24576, hwRtCapable: true },
          { id: 'dxgi:42', vendorId: 0x8086, deviceId: 0x4680, index: 1, name: 'Intel(R) UHD Graphics', type: 'integrated', vramMb: 128, hwRtCapable: false },
        ],
      });
    });
    const select = container.querySelector<HTMLSelectElement>('select[aria-label="渲染显卡"]')!;
    act(() => {
      select.value = 'dxgi:42';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(state().renderQuality.selectedAdapterId).toBe('dxgi:42');
    expect(state().renderContextRevision).toBe(revision + 1);
    expect(container.querySelector('[data-gpu-restart-notice]')).toBeNull();
  });
});
