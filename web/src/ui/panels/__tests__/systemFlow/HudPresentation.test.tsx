// @vitest-environment jsdom
import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { click, mount, rerender, unmount } from './panelHarness';
import { useAppStore } from '@/store';
import { GlobalTopChromeView } from '@/ui/arena/GlobalTopChromeView';
import { HeatReticleCanvas } from '@/ui/hud/HeatReticleCanvas';
import { ControlHintStrip } from '@/ui/common/ControlHintStrip';
import { ToastStack } from '@/ui/common/ToastStack';
import { MainMenuPanel } from '@/ui/panels/MainMenuPanel';
import { APP_BUILD_DATE, APP_BUILD_VERSION, formatCompactBrowserVersion } from '@/version';

describe('Main menu', () => {
  it('displays build and browser information and the concise system subtitle', async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/134.0.6998.89 Safari/537.36',
    );
    const container = await mount(<MainMenuPanel />);
    const stamp = container.querySelector('[data-app-version]');
    expect(stamp).not.toBeNull();
    expect(stamp!.textContent).toContain(APP_BUILD_VERSION);
    expect(stamp!.textContent).toContain('Chrome 134');
    if (APP_BUILD_DATE) {
      expect(stamp!.querySelector('[data-app-build-date]')?.getAttribute('title')).toBe(APP_BUILD_DATE);
    }
    expect(formatCompactBrowserVersion('Mozilla/5.0 Edg/134.0.0.0')).toMatch(/^Edge 134/);
    expect(formatCompactBrowserVersion('Mozilla/5.0 Electron/35.1.0 Chrome/134.0')).toMatch(/^Electron 35/);

    expect(container.textContent).toContain('语言 · 身份 · 缓存 · 日志');
    expect(container.textContent).not.toContain('画质 · 操控 · 音频');
    const versionStamp = container.querySelector<HTMLElement>('[data-app-version]');
    expect(versionStamp).not.toBeNull();
    expect(versionStamp!.className).toContain('whitespace-nowrap');
  });

  it('omits Escape in the menu and includes it in the arena', async () => {
    const menuStrip = await mount(<ControlHintStrip context="menu" />);
    expect(menuStrip.textContent).toContain('F11');
    expect(menuStrip.textContent).not.toContain('ESC');
    expect(menuStrip.textContent).not.toContain('菜单');

    await unmount();

    const arenaStrip = await mount(<ControlHintStrip context="arena" />);
    expect(arenaStrip.textContent).toContain('ESC');
    expect(arenaStrip.textContent).toContain('菜单');
  });
});

describe('Arena HUD', () => {
  it('toggles audio without opening a panel or changing levels', async () => {
    const container = await mount(<GlobalTopChromeView showRobotPill={false} inline />);
    const btn = container.querySelector('[data-top-chrome-audio-btn]');
    const before = useAppStore.getState().audioConfig;
    expect(btn?.getAttribute('aria-pressed')).toBe('false');
    await click(btn);
    expect(btn?.getAttribute('aria-pressed')).toBe('true');
    expect(btn?.querySelector('[data-muted-speaker-icon]')).not.toBeNull();
    expect(useAppStore.getState().audioConfig).toEqual({ ...before, enabled: false });
    expect(container.querySelector('[data-quick-audio-popover]')).toBeNull();
    await click(btn);
    expect(useAppStore.getState().audioConfig).toEqual(before);
  });

  it('scales hints at 1280×720 and separates broadcast, spectator and first-person controls', async () => {
    vi.stubGlobal('innerWidth', 1280);
    vi.stubGlobal('innerHeight', 720);

    const broadcastContainer = await mount(
      <ControlHintStrip context="arena" cameraMode={3} isSpectator={false} />,
    );
    const bText = broadcastContainer.textContent ?? '';
    expect(bText).toContain('选手设置');
    expect(bText).toContain('平移');
    expect(bText).toContain('鼠标拖拽');
    expect(bText).toContain('环绕');
    expect(bText).toContain('缩放');
    expect(bText).not.toContain('切换目标');
    expect(bText).not.toContain('登录战车');

    // At 720p the inverse width compensates for the HUD scale.
    const innerRow = broadcastContainer.querySelector<HTMLElement>('footer > div');
    expect(innerRow).not.toBeNull();
    expect(innerRow!.style.transform).toContain('scale(0.6666');
    expect(parseFloat(innerRow!.style.width)).toBeCloseTo(150, 0);
    await unmount();
    const specContainer = await mount(
      <ControlHintStrip context="arena" cameraMode={3} isSpectator />,
    );
    expect(specContainer.textContent).toContain('切换目标');
    expect(specContainer.textContent).toContain('登录战车');
    await unmount();
    const fpvContainer = await mount(
      <ControlHintStrip context="arena" cameraMode={1} isSpectator={false} canJump hasLegs />,
    );
    const fpvText = fpvContainer.textContent ?? '';
    expect(fpvText).toContain('射击');
    expect(fpvText).toContain('自瞄');
    expect(fpvText).toContain('补给');
    expect(fpvText).toContain('兑换');
    expect(fpvText).toContain('选手设置');
  });

  it('centers arena toast messages and localizes the menu dismiss button', async () => {
    act(() => {
      useAppStore.getState().setScreen('arena');
      useAppStore.getState().pushToast('success', '已登录成功：R3 - 红 3 步兵');
    });
    const toastContainer = await mount(<ToastStack />);
    const arenaHost = toastContainer.querySelector<HTMLElement>('[data-arena-toast-host]');
    expect(arenaHost).not.toBeNull();
    expect(arenaHost!.className).toContain('left-1/2');
    expect(arenaHost!.className).toContain('pointer-events-none');
    expect(arenaHost!.textContent).toContain('已登录成功：R3 - 红 3 步兵');
    expect(arenaHost!.querySelector('[data-toast-kind="success"]')).not.toBeNull();

    await unmount();

    act(() => {
      useAppStore.getState().setScreen('menu');
      useAppStore.getState().pushToast('info', '系统提示');
    });
    const menuToastContainer = await mount(<ToastStack />);
    const closeToastBtn = menuToastContainer.querySelector<HTMLButtonElement>('button[aria-label]');
    expect(closeToastBtn?.getAttribute('aria-label')).toBe('关闭');
  });

  it('keeps the low-exposure and EV labels hidden for both exposure inputs', async () => {
    const drawnTexts: string[] = [];
    const fakeCtx = {
      setTransform: vi.fn(),
      clearRect: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      translate: vi.fn(),
      scale: vi.fn(),
      fillRect: vi.fn(),
      strokeRect: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      stroke: vi.fn(),
      measureText: vi.fn(() => ({ width: 220 })),
      fillText: vi.fn((text: string) => drawnTexts.push(text)),
      font: '',
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      textAlign: 'center',
      textBaseline: 'middle',
    };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(fakeCtx as never);
    const camera = { robot: undefined, muzzleSpeedMps: 24, visible: false, previewAimbotCamera: true };
    await mount(<HeatReticleCanvas {...camera} aimbotExposureMs={1.5} />);
    expect(fakeCtx.strokeRect).toHaveBeenCalled();
    expect(drawnTexts.some((t) => t.includes('海康低曝光'))).toBe(false);
    expect(drawnTexts.some((t) => t.includes('EV'))).toBe(false);
    drawnTexts.length = 0;
    fakeCtx.strokeRect.mockClear();
    await rerender(<HeatReticleCanvas {...camera} aimbotExposureEv={-3.0} />);
    expect(fakeCtx.strokeRect).not.toHaveBeenCalled();
    expect(drawnTexts.some((t) => t.includes('海康低曝光'))).toBe(false);
    expect(drawnTexts.some((t) => t.includes('EV'))).toBe(false);
  });
});
