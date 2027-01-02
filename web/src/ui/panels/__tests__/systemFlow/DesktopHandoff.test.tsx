// @vitest-environment jsdom
import { act } from 'react';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { click, mount, pressEscape } from './panelHarness';
import { audioManager } from '@/audio';
import { APP_VERSION } from '@/net/ProtoCodec';
import { useAppStore } from '@/store';
import { DEFAULT_DESKTOP_RELEASES_URL } from '@/app/desktopHandoff';
import { LocalEngineBridge, type LocalEngineBridgeOptions } from '@/app/runtime/LocalEngineBridge';
import { registerRuntimeCommands } from '@/app/runtime/RuntimeCommandRegistrar';
import { App } from '@/App';

function disconnectedEngine() {
  return {
    subscribe: vi.fn(() => () => {}),
    onStatePush: vi.fn(() => () => {}),
    onMcuHilStatus: vi.fn(() => () => {}),
    probeAndConnect: vi.fn().mockResolvedValue(null),
    sensorsWslList: vi.fn().mockResolvedValue({ distros: [], selectedDistro: '' }),
    disconnect: vi.fn(),
    cancelProbe: vi.fn(),
    isConnected: vi.fn().mockReturnValue(false),
  };
}

function electronShell(bridge: object) {
  return {
    isElectron: () => true,
    hasWebGpu: () => true,
    isSecureContext: () => true,
    getPlatformLabel: () => 'electron-win32',
    subscribeDeepLinks: () => () => {},
    getBridge: () => ({ isElectron: true, notifyRendererReady: vi.fn(), ...bridge }),
  };
}

function createBridge(options: LocalEngineBridgeOptions) {
  const bridge = new LocalEngineBridge(options);
  onTestFinished(() => bridge.dispose());
  return bridge;
}

describe('Browser engine and desktop handoff', () => {
  it('keeps standalone discovery in the browser and enters a new room as a spectator', async () => {
    const fakeEngine = {
      ...disconnectedEngine(),
      probeAndConnect: vi.fn().mockResolvedValue({ engineVersion: '1.0.0', hostMode: 'standalone' }),
      configureRender: vi.fn(),
    };
    const triggerProtocolUri = vi.fn();
    const bridge = createBridge({ localEngine: fakeEngine as never, triggerProtocolUri });
    await bridge.wakeupLocalEngine();
    expect(triggerProtocolUri).not.toHaveBeenCalled();
    useAppStore.getState().setLanguage('zh-CN');
    await bridge.switchRenderBackend('render-shm');

    const toasts = useAppStore.getState().toastNotifications.map((t) => t.message);
    // Standalone engine discovery keeps the active web page alive.
    expect(useAppStore.getState().desktopHandoffState.status).toBe('idle');
    expect(toasts).toContain('光追渲染器不可用');
    expect(fakeEngine.configureRender).not.toHaveBeenCalled();
    expect(toasts.some((m) => m.includes('render.exe') || m.includes('SimMaster.Engine'))).toBe(false);

    const startSoloSpy = vi.fn().mockImplementation(async () => {
      useAppStore.getState().setScreen('arena');
    });
    registerRuntimeCommands({
      session: {} as never,
      assets: {} as never,
      multiplayer: {
        getSnapshot: () => ({ roomCode: '888666' }),
        hostRoom: vi.fn().mockResolvedValue({
          roomCode: '888666', roomName: '华南测试房', members: [], rules: useAppStore.getState().lobbyRules,
          format: '7V7', hasPassword: false, arenaId: 'rmuc2027_7v7',
        }),
      } as never,
      engineBridge: bridge,
      registerCustomPackage: vi.fn(),
      switchArenaPreview: vi.fn().mockResolvedValue(undefined),
      startSoloSession: startSoloSpy,
      joinRoomByCode: vi.fn().mockResolvedValue(undefined),
    });

    await useAppStore.getState().commands.createRoom?.({
      roomName: '华南测试房',
      arenaId: 'rmuc2027_7v7',
      venueId: 'shenzhen_bay_sports_center_gymnasium',
      rules: useAppStore.getState().lobbyRules,
    });

    expect(startSoloSpy).toHaveBeenCalledTimes(1);
    expect(startSoloSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        arenaId: 'rmuc2027_7v7',
        team: 'spectator',
        robotId: 0,
        initialCameraMode: 3,
      }),
    );
    expect(useAppStore.getState().screen).toBe('arena');
    expect(
      useAppStore.getState().toastNotifications.some((t) => t.message.includes('房间已开启 [888666]')),
    ).toBe(true);
  });

  it('parks the browser only after an explicit desktop switch and resumes via the return button', async () => {
    const triggeredUris: string[] = [];
    const leaveRoomSpy = vi.fn().mockResolvedValue(undefined);
    const parkSessionSpy = vi.fn();
    useAppStore.getState().registerCommands({ leaveRoom: leaveRoomSpy });
    useAppStore.getState().setArenaId('rmul2027_3v3');
    useAppStore.getState().setVenueId('none');
    useAppStore.getState().setSelectedTeam('red');
    useAppStore.getState().setSelectedRobotId(3);
    useAppStore.getState().setSelectedProfileId('wheel_leg');
    useAppStore.getState().setScreen('arena');
    useAppStore.getState().setCurrentRoom({
      protocolVersion: APP_VERSION,
      roomCode: '112233',
      roomName: 'Test Room',
      format: '3V3',
      memberCount: 2,
      hasPassword: false,
    });
    const bridge = createBridge({
      localEngine: disconnectedEngine() as never,
      appVersion: 'v0.14.0',
      handoffTimeoutMs: 6000,
      triggerProtocolUri: (uri) => triggeredUris.push(uri),
      onParkWebSession: parkSessionSpy,
    });
    bridge.bind();

    const container = await mount(<App />);
    await act(async () => {
      await bridge.wakeupLocalEngine();
      await vi.dynamicImportSettled();
    });
    expect(triggeredUris).toEqual([]);
    expect(useAppStore.getState().desktopHandoffState.status).toBe('not-installed-fallback');
    expect(parkSessionSpy).not.toHaveBeenCalled();
    expect(leaveRoomSpy).not.toHaveBeenCalled();
    expect(container.querySelector('[data-handoff-action="download-engine"]')?.getAttribute('href'))
      .toBe(DEFAULT_DESKTOP_RELEASES_URL + '#:~:text=SimMaster-Engine-');
    const openRelease = vi.spyOn(window, 'open').mockReturnValue(null);
    await click(container.querySelector('[data-handoff-action="download-desktop"]'));
    expect(openRelease).toHaveBeenCalledWith(
      DEFAULT_DESKTOP_RELEASES_URL + '#:~:text=SimMaster-Desktop-', '_blank', 'noopener,noreferrer',
    );
    await click(container.querySelector('[data-handoff-action="switch-desktop"]'));
    expect(triggeredUris).toEqual(['simmaster://launch']);
    expect(useAppStore.getState().desktopHandoffState.status).toBe('parked-in-desktop');
    expect(parkSessionSpy).toHaveBeenCalledTimes(1);
    expect(leaveRoomSpy).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().currentRoom).toBeNull();
    expect(useAppStore.getState().selectedTeam).toBe('spectator');
    expect(useAppStore.getState().selectedRobotId).toBe(0);
    expect(useAppStore.getState().screen).toBe('menu');
    expect(audioManager.getState().muted).toBe(true);
    const parkedOverlay = container.querySelector('[data-desktop-handoff-overlay="parked-in-desktop"]') as HTMLElement | null;
    expect(parkedOverlay).not.toBeNull();

    expect(useAppStore.getState().desktopUpdateState).toBeNull();

    // Only the explicit return action can leave the parked state.
    await pressEscape();
    expect(useAppStore.getState().desktopHandoffState.status).toBe('parked-in-desktop');
    expect(container.querySelector('[data-desktop-handoff-overlay="parked-in-desktop"]')).not.toBeNull();
    await click(parkedOverlay);
    expect(useAppStore.getState().desktopHandoffState.status).toBe('parked-in-desktop');

    const returnBtn = container.querySelector('[data-handoff-action="return-menu"]');
    expect(returnBtn?.textContent).toContain('返回首页');
    await click(returnBtn);
    expect(useAppStore.getState().desktopHandoffState.status).toBe('idle');
    expect(useAppStore.getState().screen).toBe('menu');
    expect(audioManager.getState().muted).toBe(false);
    expect(container.querySelector('[data-desktop-handoff-overlay]')).toBeNull();

    // Banner state is supplied by the updater independently from engine API versions.
    act(() => useAppStore.getState().setDesktopUpdateState({
      mode: 'desktop-release', status: 'update-available', stage: 'idle', dismissed: false,
      currentVersion: '0.1.0', latestVersion: 'v0.14.0',
    }));
    const banner = container.querySelector('[data-desktop-update-banner]');
    expect(banner).not.toBeNull();
    expect(banner!.textContent).toContain('发现新版本 v0.14.0');
    expect(banner!.textContent).toContain('当前 v0.1.0');
    await click(container.querySelector('[data-update-action="dismiss"]'));
    expect(container.querySelector('[data-desktop-update-banner]')).toBeNull();
    expect(useAppStore.getState().desktopUpdateState?.dismissed).toBe(true);
  });

  it('offers both downloads on failed probes and retries without switching the browser', async () => {
    vi.useFakeTimers();
    const triggeredUris: string[] = [];
    const fakeEngine = disconnectedEngine();
    const bridge = createBridge({
      localEngine: fakeEngine as never,
      handoffTimeoutMs: 6000,
      triggerProtocolUri: (uri) => triggeredUris.push(uri),
    });
    bridge.bind();
    const container = await mount(<App />);
    await act(async () => {
      await bridge.wakeupLocalEngine();
      await vi.dynamicImportSettled();
    });
    expect(triggeredUris).toEqual([]);
    expect(useAppStore.getState().desktopHandoffState.status).toBe('not-installed-fallback');
    const retryBtn = container.querySelector('[data-handoff-action="retry-wakeup"]');
    expect(retryBtn).not.toBeNull();
    expect(retryBtn!.textContent).toContain('重新检测引擎');

    await click(retryBtn);
    expect(useAppStore.getState().desktopHandoffState.status).toBe('not-installed-fallback');
    expect(fakeEngine.probeAndConnect).toHaveBeenCalledTimes(2);
    expect(triggeredUris).toEqual([]);
    act(() => bridge.reclaimFromDesktop());
    expect(useAppStore.getState().desktopHandoffState.status).toBe('idle');
  });
});

describe('Electron bridge', () => {
  it('offers automatic installation when Electron announces a release', async () => {
    let updateStateCb: ((state: unknown) => void) | null = null;
    const downloadAndInstallUpdate = vi.fn().mockResolvedValue({ ok: true, restarting: true });
    const fakeDesktopShell = electronShell({
      onUpdateState: (cb: (state: unknown) => void) => {
        updateStateCb = cb;
        return () => { updateStateCb = null; };
      },
      getUpdateState: () => Promise.resolve(null),
      downloadAndInstallUpdate,
      openManualDownload: vi.fn().mockResolvedValue({ ok: true }),
    });
    const bridge = createBridge({
      localEngine: disconnectedEngine() as never,
      shell: fakeDesktopShell as never,
    });
    bridge.bind();
    const container = await mount(<App />);
    act(() => {
      updateStateCb?.({
        mode: 'desktop-release',
        status: 'update-available',
        currentVersion: '0.1.0',
        latestVersion: '0.14.0',
        tagName: 'v0.14.0',
        releaseUrl: 'https://github.com/njupt-robomasters/SimMaster/releases/tag/v0.14.0',
        assetName: 'SimMaster-Desktop-v0.14.0-windows-x64.zip',
        assetUrl: 'https://example.invalid/SimMaster-Desktop-v0.14.0-windows-x64.zip',
        stage: 'idle',
      });
    });

    const autoBtn = container.querySelector('[data-update-action="auto-update"]');
    expect(autoBtn).not.toBeNull();
    await click(autoBtn);
    expect(downloadAndInstallUpdate).toHaveBeenCalledTimes(1);
  });

  it('deduplicates IPC endpoint announcements during the boot handshake', async () => {
    type Endpoint = { port?: number; ready?: boolean };
    let endpointCb: ((ep: Endpoint) => void) | null = null;
    let finishHandshake!: () => void;
    const handshake = new Promise<void>((resolve) => { finishHandshake = resolve; });
    const connectToPort = vi.fn(() => handshake);
    const fakeEngine = {
      ...disconnectedEngine(),
      isConnecting: () => connectToPort.mock.calls.length > 0,
      getSnapshot: () => ({ status: connectToPort.mock.calls.length > 0 ? 'handshaking' : 'disconnected' }),
      connectToPort,
    };
    const fakeShell = electronShell({
      getEngineEndpoint: async () => ({ port: 18740, ready: true }),
      onEngineEndpoint: (cb: (ep: Endpoint) => void) => {
        endpointCb = cb;
        return () => { endpointCb = null; };
      },
    });
    const bridge = createBridge({
      localEngine: fakeEngine as never,
      shell: fakeShell as never,
    });
    bridge.bind();
    try {
      bridge.probeSilently();
      await vi.waitFor(() => expect(connectToPort).toHaveBeenCalledTimes(1));
      const emitEndpoint = endpointCb as ((ep: Endpoint) => void) | null;
      expect(emitEndpoint).not.toBeNull();
      emitEndpoint!({ port: 18740, ready: true });
      emitEndpoint!({ port: 18740, ready: true });
      expect(connectToPort).toHaveBeenCalledTimes(1);
    } finally {
      finishHandshake();
      await handshake;
    }
  });
});
