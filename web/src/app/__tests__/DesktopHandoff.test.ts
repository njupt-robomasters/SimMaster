// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { audioManager, AUDIO_STORAGE_KEY } from '@/audio';
import { LocalEngineClient } from '@/net';
import { BUILTIN_FALLBACK_ZH, formatTemplate, I18nProvider } from '@/i18n';
import {
  beginDesktopHandoff,
  cancelOrResumeWebHandoff,
  compareProtocolOrAppVersion,
  createInitialDesktopHandoffState,
  DEFAULT_DESKTOP_RELEASES_URL,
  DESKTOP_LAUNCH_URI,
  formatDesktopOutdatedNotice,
  formatVersionMismatchMessageZh,
  markDesktopHandoffNotInstalled,
  markDesktopHandoffParked,
  transitionDesktopHandoffState,
} from '../desktopHandoff';
import { ArenaViewportController } from '../ArenaViewportController';
import { LocalEngineBridge } from '../runtime/LocalEngineBridge';
import { SimMasterRuntime } from '../SimMasterRuntime';
import { WebLocalSession } from '@/sim';
import { useAppStore } from '@/store';
import { DesktopHandoffOverlay } from '@/ui/common/DesktopHandoffOverlay';
import {
  DesktopUpdateBanner,
  formatBytesMb,
  formatTransferSpeed,
  formatVersionTag,
  summarizeReleaseNotes,
} from '@/ui/common/DesktopUpdateBanner';

let mountedRoot: Root | null = null;
let mountedContainer: HTMLDivElement | null = null;

function mountElement(node: React.ReactElement): HTMLDivElement {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  if (mountedRoot) {
    act(() => {
      mountedRoot!.unmount();
    });
    mountedRoot = null;
  }
  if (mountedContainer) {
    mountedContainer.remove();
    mountedContainer = null;
  }
  const container = document.createElement('div');
  document.body.appendChild(container);
  mountedContainer = container;
  mountedRoot = createRoot(container);
  act(() => {
    mountedRoot!.render(node);
  });
  return container;
}

function unmountElement(): void {
  if (mountedRoot) {
    act(() => {
      mountedRoot!.unmount();
    });
    mountedRoot = null;
  }
  if (mountedContainer) {
    mountedContainer.remove();
    mountedContainer = null;
  }
}

beforeEach(() => {
  window.localStorage.clear();
  useAppStore.getState().resetStore();
  audioManager.setMuted(false, { persist: false });
});

afterEach(() => {
  unmountElement();
  useAppStore.getState().resetStore();
  audioManager.setMuted(false, { persist: false });
  vi.restoreAllMocks();
});

describe('desktopHandoff zero-parameter launch URI & SemVer comparison', () => {
  it('uses plain zero-parameter simmaster://launch URI and universal GitHub Releases page URL', () => {
    expect(DESKTOP_LAUNCH_URI).toBe('simmaster://launch');
    expect(DESKTOP_LAUNCH_URI.includes('?')).toBe(false);
    expect(DEFAULT_DESKTOP_RELEASES_URL).toBe(
      'https://github.com/njupt-robomasters/SimMaster/releases',
    );
  });

  it('compares versions cleanly across v-prefix, build metadata, and prereleases', () => {
    expect(compareProtocolOrAppVersion('0.1.0', '0.1.0')).toBe('match');
    expect(compareProtocolOrAppVersion('v0.1.0+sha.111', '0.1.0+sha.222')).toBe('match');
    expect(compareProtocolOrAppVersion('0.1.0', '0.14.0')).toBe('local-outdated');
    expect(compareProtocolOrAppVersion('0.14.0-rc.1', '0.14.0')).toBe('local-outdated');
    expect(compareProtocolOrAppVersion('0.14.0', '0.13.9')).toBe('remote-outdated');
    expect(compareProtocolOrAppVersion('1.0.0', '0.99.99')).toBe('remote-outdated');
  });

  it('formats objective Chinese version messages', () => {
    expect(formatVersionMismatchMessageZh('0.1.0', '0.1.0')).toContain('版本一致');
    const localOld = formatVersionMismatchMessageZh('0.1.0', '0.14.0', {
      localLabel: '本地桌面端',
      remoteLabel: '房主端',
    });
    expect(localOld).toContain('本地桌面端');
    expect(localOld).toContain('v0.1.0');
    expect(localOld).toContain('v0.14.0');

    const remoteOld = formatVersionMismatchMessageZh('0.14.0', '0.1.0', {
      localLabel: '当前客户端',
      remoteLabel: '本地引擎',
    });
    expect(remoteOld).toContain('高于');
    expect(remoteOld).toContain('本地引擎');

    const outdatedNotice = formatDesktopOutdatedNotice('0.1.0', '0.14.0',
      (key, ...args) => formatTemplate(BUILTIN_FALLBACK_ZH[key], args));
    expect(outdatedNotice).toContain('v0.1.0');
    expect(outdatedNotice).toContain('v0.14.0');
    expect(outdatedNotice).toContain('更新桌面端');
  });
});

describe('DesktopHandoffState transitions', () => {
  it('opens engine status without launching a client or interrupting an active handoff', () => {
    const idle = createInitialDesktopHandoffState();
    const status = transitionDesktopHandoffState(idle, { type: 'engine-status' });
    expect(status).toEqual({ ...idle, status: 'engine-status' });
    const probe = beginDesktopHandoff(idle);
    const parked = markDesktopHandoffParked(probe);
    expect(transitionDesktopHandoffState(probe, { type: 'engine-status' })).toBe(probe);
    expect(transitionDesktopHandoffState(parked, { type: 'engine-status' })).toBe(parked);
    useAppStore.getState().setDesktopHandoffState(status);
    const client = new LocalEngineClient({ clientKind: 'browser' });
    const disconnect = vi.spyOn(client, 'disconnect');
    const bridge = new LocalEngineBridge({ localEngine: client });
    bridge.cancelDesktopHandoff();
    expect(useAppStore.getState().desktopHandoffState).toEqual(idle);
    expect(disconnect).not.toHaveBeenCalled();
    bridge.dispose();
  });

  it('transitions idle -> requesting -> parked-in-desktop -> idle cleanly with plain simmaster://launch', () => {
    const s0 = createInitialDesktopHandoffState();
    expect(s0.status).toBe('idle');
    expect(s0.launchUrl).toBeNull();

    // Guard: parked or not-installed while idle is a no-op
    expect(markDesktopHandoffParked(s0)).toBe(s0);
    expect(markDesktopHandoffNotInstalled(s0)).toBe(s0);

    const s1 = beginDesktopHandoff(s0, 1000);
    expect(s1.status).toBe('requesting');
    expect(s1.launchUrl).toBe('simmaster://launch');
    expect(s1.startedAtMs).toBe(1000);

    const s2 = markDesktopHandoffParked(s1, 2500);
    expect(s2.status).toBe('parked-in-desktop');
    expect(s2.parkedAtMs).toBe(2500);
    expect(s2.launchUrl).toBe('simmaster://launch');

    const s3 = cancelOrResumeWebHandoff(s2);
    expect(s3.status).toBe('idle');
    expect(s3.launchUrl).toBeNull();
  });

  it('transitions idle -> requesting -> not-installed-fallback -> idle via unified reducer', () => {
    let state = createInitialDesktopHandoffState();

    state = transitionDesktopHandoffState(state, { type: 'request', nowMs: 5000 });
    expect(state.status).toBe('requesting');
    expect(state.launchUrl).toBe('simmaster://launch');

    state = transitionDesktopHandoffState(state, {
      type: 'not-installed',
      reason: 'protocol-timeout',
    });
    expect(state.status).toBe('not-installed-fallback');
    expect(state.reason).toBe('protocol-timeout');

    state = transitionDesktopHandoffState(state, { type: 'reset' });
    expect(state.status).toBe('idle');
  });

  it('formats update banner helpers cleanly', () => {
    expect(formatVersionTag('0.14.0')).toBe('v0.14.0');
    expect(formatVersionTag('v0.14.0')).toBe('v0.14.0');
    expect(formatBytesMb(10 * 1024 * 1024)).toBe('10.0 MB');
    expect(formatTransferSpeed(5.5 * 1024 * 1024)).toBe('5.5 MB/s');
    expect(formatTransferSpeed(512 * 1024)).toBe('512 KB/s');
    expect(summarizeReleaseNotes('## 更新\n- 优化渲染\n- 修复同步')).toBe('更新 · 优化渲染 · 修复同步');
  });
});

describe('DesktopHandoffOverlay & DesktopUpdateBanner UI rendering', () => {
  beforeEach(() => {
    vi.spyOn(navigator, 'language', 'get').mockReturnValue('zh-CN');
  });

  it('renders crisp DesktopHandoffOverlay states without summary cards or chamfer clips', () => {
    expect(renderToStaticMarkup(React.createElement(DesktopHandoffOverlay, { status: 'idle' }))).toBe('');

    const requestingHtml = renderToStaticMarkup(
      React.createElement(DesktopHandoffOverlay, { status: 'requesting' }),
    );
    expect(requestingHtml).toContain('正在连接引擎…');
    expect(requestingHtml).not.toContain('桌面端');
    expect(requestingHtml).toContain('取消');
    expect(requestingHtml).not.toContain('clip-path');

    const parkedHtml = renderToStaticMarkup(
      React.createElement(DesktopHandoffOverlay, { status: 'parked-in-desktop' }),
    );
    expect(parkedHtml).toContain('已切换至桌面端');
    expect(parkedHtml).toContain('网页端已停止运行并断开联机，请在桌面端中继续使用。');
    expect(parkedHtml).toContain('返回首页');
    expect(parkedHtml).not.toContain('运行模块');
    expect(parkedHtml).not.toContain('房间号');
    expect(parkedHtml).not.toContain('clip-path');

    const fallbackHtml = renderToStaticMarkup(
      React.createElement(DesktopHandoffOverlay, { status: 'not-installed-fallback' }),
    );
    expect(fallbackHtml).toContain('未检测到本地引擎');
    expect(fallbackHtml).toContain('下载引擎');
    expect(fallbackHtml).toContain('下载客户端');
    expect(fallbackHtml).toContain('重新检测引擎');
    expect(fallbackHtml).toContain('继续在网页版使用');
    expect(fallbackHtml).not.toContain('当前请求模块');
    expect(fallbackHtml).not.toContain('clip-path');
  });

  it('guarantees zero-parameter simmaster://launch, full Web shutdown on parked-in-desktop, and button-only dismissal', async () => {
    // Prepare active Web session: in arena + in multiplayer room + audio enabled + 3D render backend active
    audioManager.setMuted(false, { persist: true });
    expect(JSON.parse(window.localStorage.getItem(AUDIO_STORAGE_KEY) || '{}').muted).toBe(false);

    const session = new WebLocalSession({
      enableWasmWorker: false,
      autoRunLoop: false,
      initialArenaId: 'rmuc2027_7v7',
      initialVenueId: 'shenzhen_bay_sports_center_gymnasium',
      initialProfileId: 'wheel_leg',
      initialRobotId: 3,
    });
    await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3, 1);
    expect(session.getLocalRobotId()).toBe(3);
    expect(session.getPhysicsBridge().getAllRobotStates().length).toBeGreaterThan(0);

    const leaveRoomSpy = vi.fn().mockResolvedValue(undefined);
    const stopDiscoverySpy = vi.fn().mockResolvedValue(undefined);
    const stopArenaSpy = vi.spyOn(session, 'stopArena');
    const stepFrameSpy = vi.spyOn(session, 'stepFrame');
    const disconnectSpy = vi.fn();
    const triggeredUris: string[] = [];

    useAppStore.getState().setScreen('arena');
    useAppStore.getState().setSelectedTeam('red');
    useAppStore.getState().setSelectedRobotId(3);
    useAppStore.getState().openOverlay('settings');
    useAppStore.getState().setCurrentRoom({
      protocolVersion: '0.1.0',
      roomCode: '654321',
      roomName: 'Live Match Room',
      format: '7V7',
      memberCount: 2,
      hasPassword: false,
    });
    useAppStore.getState().registerCommands({
      leaveRoom: leaveRoomSpy,
    });

    const renderSpy = vi.fn();
    const fakeBackend = {
      id: 'three-webgl2' as const,
      init: vi.fn().mockResolvedValue(undefined),
      resize: vi.fn(),
      loadArena: vi.fn().mockResolvedValue(undefined),
      ensureRobotModel: vi.fn().mockResolvedValue(undefined),
      setQuality: vi.fn(),
      render: renderSpy,
      getStats: vi.fn().mockReturnValue({
        fps: 60,
        frameTimeMs: 16.6,
        backendBadge: 'WebGL2',
        gpuName: 'Test GPU',
        drawCalls: 1,
        triangles: 100,
      }),
      getIndustrialCameraSource: vi.fn().mockReturnValue(null),
      dispose: vi.fn(),
    };
    const fakeRuntime = {
      session,
      localEngine: {
        isConnected: () => false,
        onMcuHilPose: () => () => {},
        onMcuHilStatus: () => () => {},
        getLatestMcuHilPose: () => null,
      },
      engineBridge: {
        isMcuHilActive: () => false,
      },
      multiplayer: {
        getSnapshot: () => ({ roomCode: null, status: 'idle' }),
      },
      attachViewportBootDriver: () => () => {},
      subscribeArenaAssetsReady: () => () => {},
      waitForBootAssetsReady: () => Promise.resolve(),
      resolveAssetUrl: (p: string) => Promise.resolve(p),
      reportRestoreProgress: () => {},
      notifyArenaVisualReady: () => {},
      isTestSlowdownEnabled: () => false,
    };

    const canvas = document.createElement('canvas');
    const fakeInput = {
      poll: vi.fn().mockReturnValue(null),
      clearTransientInputs: vi.fn(),
      exitPointerLock: vi.fn(),
      setDriverContext: vi.fn(),
    };
    let nextRafId = 1;
    const rafCallbacks = new Map<number, FrameRequestCallback>();
    const requestRafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((cb: FrameRequestCallback) => {
        const id = nextRafId++;
        rafCallbacks.set(id, cb);
        return id;
      });
    const cancelRafSpy = vi
      .spyOn(window, 'cancelAnimationFrame')
      .mockImplementation((id: number) => {
        rafCallbacks.delete(id);
      });

    const controller = new ArenaViewportController({}, {
      runtime: fakeRuntime as never,
      backendFactory: () => fakeBackend as never,
    });
    controller.mount(canvas, 'three-webgl2', fakeInput as never);
    await new Promise((r) => setTimeout(r, 0));

    // Confirm rendering & stepping work normally before parking (and rAF is actively scheduled)
    expect(requestRafSpy).toHaveBeenCalledTimes(1);
    expect(rafCallbacks.size).toBe(1);
    controller.stepFrameTick(1000);
    expect(renderSpy).toHaveBeenCalledTimes(1);
    expect(stepFrameSpy).toHaveBeenCalledTimes(1);
    renderSpy.mockClear();
    stepFrameSpy.mockClear();
    requestRafSpy.mockClear();

    const fakeEngine = {
      subscribe: vi.fn(() => () => {}),
      onStatePush: vi.fn(() => () => {}),
      onMcuHilStatus: vi.fn(() => () => {}),
      probeAndConnect: vi.fn().mockResolvedValue(null),
      disconnect: disconnectSpy,
      isConnected: vi.fn().mockReturnValue(false),
    };
    const bridge = new LocalEngineBridge({
      localEngine: fakeEngine as never,
      triggerProtocolUri: (uri) => triggeredUris.push(uri),
      onParkWebSession: () => {
        void stopDiscoverySpy();
        session.stopArena();
      },
    });
    bridge.bind();

    // Launch desktop -> must send plain `simmaster://launch` with ZERO query parameters
    await bridge.launchLocalEngine();
    expect(triggeredUris).toEqual([]);
    expect(useAppStore.getState().desktopHandoffState.status).toBe('not-installed-fallback');
    expect(leaveRoomSpy).not.toHaveBeenCalled();
    useAppStore.getState().commands.switchToDesktop?.();
    expect(triggeredUris).toEqual(['simmaster://launch']);
    expect(triggeredUris[0]).not.toContain('?');

    // Verify COMPLETE Web shutdown upon entering parked-in-desktop
    const parked = useAppStore.getState();
    expect(parked.desktopHandoffState.status).toBe('parked-in-desktop');
    expect(leaveRoomSpy).toHaveBeenCalledTimes(1);
    expect(stopDiscoverySpy).toHaveBeenCalledTimes(1);
    expect(stopArenaSpy).toHaveBeenCalledTimes(1);
    expect(disconnectSpy).toHaveBeenCalledTimes(1);
    expect(parked.currentRoom).toBeNull();
    expect(parked.roomMembers).toEqual([]);
    expect(parked.selectedTeam).toBe('spectator');
    expect(parked.selectedRobotId).toBe(0);
    expect(parked.openOverlays.settings).toBe(false);
    expect(parked.screen).toBe('menu');
    expect(session.getLocalRobotId()).toBe(0);
    expect(session.getPhysicsBridge().getAllRobotStates()).toEqual([]);

    // Audio is muted ephemerally without clobbering persisted user mute pref
    expect(audioManager.getState().muted).toBe(true);
    expect(JSON.parse(window.localStorage.getItem(AUDIO_STORAGE_KEY) || '{}').muted).toBe(false);

    // 3D render, rAF loop & physics stepping are completely paused while parked
    expect(cancelRafSpy).toHaveBeenCalled();
    expect(rafCallbacks.size).toBe(0);
    expect(fakeInput.clearTransientInputs).toHaveBeenCalled();
    expect(fakeInput.exitPointerLock).toHaveBeenCalled();
    controller.stepFrameTick(2000);
    expect(renderSpy).not.toHaveBeenCalled();
    expect(stepFrameSpy).not.toHaveBeenCalled();

    // Mount overlay in parked-in-desktop -> Escape key AND backdrop click MUST NOT dismiss
    const onReturnSpy = vi.fn(() => bridge.reclaimFromDesktop());
    const container = mountElement(
      React.createElement(DesktopHandoffOverlay, {
        status: 'parked-in-desktop',
        onReturnToMenu: onReturnSpy,
      }),
    );
    const dialog = container.querySelector('[data-desktop-handoff-overlay="parked-in-desktop"]') as HTMLElement;
    expect(dialog).not.toBeNull();

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
    });
    expect(onReturnSpy).not.toHaveBeenCalled();
    expect(useAppStore.getState().desktopHandoffState.status).toBe('parked-in-desktop');

    act(() => {
      dialog.click();
    });
    expect(onReturnSpy).not.toHaveBeenCalled();
    expect(useAppStore.getState().desktopHandoffState.status).toBe('parked-in-desktop');

    // ONLY clicking `返回首页` exits parked-in-desktop cleanly and restores audio + home rendering
    const returnBtn = container.querySelector('[data-handoff-action="return-menu"]') as HTMLButtonElement;
    expect(returnBtn).not.toBeNull();
    expect(returnBtn.textContent).toContain('返回首页');
    act(() => {
      returnBtn.click();
    });
    expect(onReturnSpy).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().desktopHandoffState.status).toBe('idle');
    expect(useAppStore.getState().screen).toBe('menu');
    expect(audioManager.getState().muted).toBe(false);

    // Menu orbit 3D render & rAF loop resume cleanly after returning home
    expect(requestRafSpy).toHaveBeenCalledTimes(1);
    expect(rafCallbacks.size).toBe(1);
    controller.stepFrameTick(3000);
    expect(renderSpy).toHaveBeenCalledTimes(1);
    expect(stepFrameSpy).not.toHaveBeenCalled(); // Menu screen runs orbit render, not arena physics

    controller.dispose();
    bridge.dispose();
    session.dispose();
  });

  it('clears only the upgrade warning when a compatible engine connects', () => {
    const engine = new LocalEngineClient({ clientKind: 'browser' });
    const subscription = vi.spyOn(engine, 'subscribe');
    const bridge = new LocalEngineBridge({ localEngine: engine });
    bridge.bind();
    try {
      const listener = subscription.mock.calls[0][0];
      const snap = engine.getSnapshot();
      const other = useAppStore.getState().pushToast('info', 'Other', 0, 'other');
      listener({ ...snap, status: 'disconnected', lastError: 'ENGINE_UPGRADE_REQUIRED' });
      expect(useAppStore.getState().toastNotifications.map(t => t.dedupeKey)).toEqual(['other', 'engine:api']);
      listener({ ...snap, status: 'connected', lastError: null });
      expect(useAppStore.getState().toastNotifications.map(t => t.id)).toEqual([other]);
    } finally {
      bridge.dispose();
    }
  });

  it('does not start another discovery or offer downloads while connected', async () => {
    const engine = { isConnected: () => true, probeAndConnect: vi.fn() };
    const bridge = new LocalEngineBridge({ localEngine: engine as never });
    await bridge.launchLocalEngine();
    expect(engine.probeAndConnect).not.toHaveBeenCalled();
    expect(useAppStore.getState().desktopHandoffState.status).toBe('idle');
  });

  it('keeps browser, arena and room alive when standalone Engine connects', async () => {
    const localEngine = new LocalEngineClient({ clientKind: 'browser' });
    vi.spyOn(localEngine, 'probeAndConnect').mockResolvedValue({
      protocolVersion: 1,
      engineApiVersion: 2,
      hostMode: 'standalone' as const,
      engineVersion: '0.1.0',
      enginePid: 1234,
      osPlatform: 'windows',
      capabilities: useAppStore.getState().capabilities,
      lease: useAppStore.getState().lease,
      gpus: [],
      render: useAppStore.getState().renderStatus,
      sensors: useAppStore.getState().sensorsStatus,
      mcuBoards: [],
    });
    const runtime = new SimMasterRuntime({
      localEngine,
      enableWasmWorker: false,
      registerGlobalDiag: false,
    });
    const leaveRoomSpy = vi.spyOn(runtime.multiplayer, 'leaveRoom').mockResolvedValue(undefined);
    const stopDiscoverySpy = vi
      .spyOn(runtime.multiplayer, 'stopLobbyDiscovery')
      .mockResolvedValue(undefined);
    const stopArenaSpy = vi.spyOn(runtime.session, 'stopArena');
    const playBgmSpy = vi.spyOn(audioManager, 'playBgm').mockResolvedValue(false);

    useAppStore.getState().setScreen('arena');
    useAppStore.getState().setSelectedTeam('red');
    useAppStore.getState().setSelectedRobotId(3);

    await runtime.engineBridge.launchLocalEngine();

    expect(useAppStore.getState().desktopHandoffState.status).toBe('idle');
    expect(leaveRoomSpy).not.toHaveBeenCalled();
    expect(stopDiscoverySpy).not.toHaveBeenCalled();
    expect(stopArenaSpy).not.toHaveBeenCalled();
    expect(audioManager.getState().muted).toBe(false);
    expect(playBgmSpy).not.toHaveBeenCalled();
    expect(useAppStore.getState().screen).toBe('arena');

    runtime.engineBridge.dispose();
    runtime.session.dispose();
  });

  it('wires retry-wakeup and Escape/continue dismissal in not-installed-fallback state', () => {
    const onRetry = vi.fn();
    const onContinue = vi.fn();
    const container = mountElement(
      React.createElement(DesktopHandoffOverlay, {
        status: 'not-installed-fallback',
        onRetryWakeup: onRetry,
        onContinueWeb: onContinue,
      }),
    );

    const retryBtn = container.querySelector('[data-handoff-action="retry-wakeup"]') as HTMLButtonElement;
    expect(retryBtn).not.toBeNull();
    expect(retryBtn.textContent).toContain('重新检测引擎');
    act(() => {
      retryBtn.click();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
    });
    expect(onContinue).toHaveBeenCalledTimes(1);
  });

  it('renders DesktopUpdateBanner states (available, downloading, verifying, restarting, web outdated) without chamfer clips', () => {
    const updateInfo = {
      status: 'update-available' as const,
      currentVersion: '0.1.0',
      latestVersion: '0.14.0',
      tagName: 'v0.14.0',
      releaseUrl: 'https://github.com/njupt-robomasters/SimMaster/releases/tag/v0.14.0',
      releaseNotes: '## 本次更新\n- 物理步进加速\n- 桌面端自动更新',
      assetName: 'SimMaster-Desktop-v0.14.0-windows-x64.zip',
      assetUrl: 'https://example.invalid/SimMaster-Desktop-v0.14.0-windows-x64.zip',
      assetSizeBytes: 120 * 1024 * 1024,
      sha256Url: 'https://example.invalid/SHA256SUMS.txt',
    };

    const renderBanner = (children: React.ReactElement, language: 'zh-CN' | 'en-US' = 'zh-CN') =>
      renderToStaticMarkup(React.createElement(I18nProvider, { language, children }));
    const idleHtml = renderBanner(
      React.createElement(DesktopUpdateBanner, {
        updateInfo,
        onAutoUpdate: () => {},
      }),
    );
    expect(idleHtml).toContain('发现新版本 v0.14.0');
    expect(idleHtml).toContain('当前 v0.1.0');
    expect(idleHtml).toContain('自动下载并更新');
    expect(idleHtml).toContain('手动下载');
    expect(idleHtml).toContain('稍后再说');
    expect(idleHtml).not.toContain('clip-path');

    const dlHtml = renderBanner(
      React.createElement(DesktopUpdateBanner, {
        updateInfo,
        progress: {
          stage: 'downloading',
          downloadedBytes: 42 * 1024 * 1024,
          totalBytes: 120 * 1024 * 1024,
          percent: 35,
          bytesPerSec: 8.5 * 1024 * 1024,
        },
      }),
    );
    expect(dlHtml).toContain('42.0 MB / 120.0 MB');
    expect(dlHtml).toContain('35%');
    expect(dlHtml).toContain('8.5 MB/s');

    const verifyHtml = renderBanner(
      React.createElement(DesktopUpdateBanner, {
        updateInfo,
        progress: { stage: 'verifying' },
      }),
    );
    expect(verifyHtml).toContain('校验中');

    const restartHtml = renderBanner(
      React.createElement(DesktopUpdateBanner, {
        updateInfo,
        progress: { stage: 'restarting' },
      }),
    );
    expect(restartHtml).toContain('准备替换重启');

    const webOutdatedHtml = renderBanner(
      React.createElement(DesktopUpdateBanner, {
        desktopOutdated: {
          desktopVersion: '0.1.0',
          latestVersion: '0.14.0',
        },
      }),
    );
    expect(webOutdatedHtml).toContain('发现新版本 v0.14.0');
    expect(webOutdatedHtml).toContain('手动下载');
    expect(webOutdatedHtml).not.toContain('自动下载并更新');
    for (const [stage, label] of [
      ['idle', 'Update now'], ['downloading', 'Downloading'], ['verifying', 'Verifying'],
      ['extracting', 'Extracting'], ['restarting', 'Restarting'],
      ['readonly-fallback', 'read-only'], ['error', 'Retry'],
    ] as const) {
      const en = renderBanner(React.createElement(DesktopUpdateBanner, {
        updateInfo: { ...updateInfo, releaseNotes: '' },
        progress: { stage, errorMessage: '更新失败' },
        onAutoUpdate: () => {},
      }), 'en-US');
      expect(en).toContain('Update available');
      expect(en).toContain('Current v0.1.0');
      expect(en).toContain('Manual download');
      expect(en).toContain(label);
      expect(en).not.toMatch(/[\u3400-\u9fff]/u);
    }
    const outdatedEn = renderBanner(React.createElement(DesktopUpdateBanner, {
      desktopOutdated: { desktopVersion: '0.1.0', latestVersion: '0.14.0' },
    }), 'en-US');
    expect(outdatedEn).toContain('SimMaster Desktop');
    expect(outdatedEn).not.toMatch(/[\u3400-\u9fff]/u);
  });
});
