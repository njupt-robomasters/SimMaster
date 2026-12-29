// @vitest-environment jsdom
import { createHash } from 'node:crypto';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_WEB_CAPABILITIES,
  LOCAL_ENGINE_PROTOCOL_VERSION,
  type AssetManifest,
  type EngineWelcomePayload,
  type McuHilStatusPayload,
} from '@/contracts';
import { AssetManager } from '@/assets';
import { I18nProvider } from '@/i18n';
import {
  LocalEngineClient,
  MCU_LONG_REQUEST_TIMEOUT_MS,
  type EngineWebSocketLike,
} from '@/net';
import { patchUserPreferences, readUserPreferences } from '@/app/UserPreferencesStore';
import { createInitialDataState, selectSessionMcuBackend, useAppStore } from '@/store';
import { AlgorithmPeripheralsSection } from '@/ui/arena/AlgorithmPeripheralsSection';
import { McuBoardCard, sortMcuBoardsUpperFirst } from '@/ui/arena/McuBoardCard';
import { QuickGraphicsPopover } from '@/ui/arena/QuickGraphicsPopover';
import { QuickSimPopover } from '@/ui/arena/QuickSimPopover';
import { getRenderBackendOptions } from '@/ui/settings/graphicsPresetUtils';
import { PlatformShellAdapter } from '../../PlatformShellAdapter';
import {
  clearPersistedSession,
  saveBuildStamp,
} from '../../SessionPersistence';
import { SimMasterRuntime } from '../../SimMasterRuntime';
import { LocalEngineBridge } from '../LocalEngineBridge';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeWelcomePayload(overrides: Partial<EngineWelcomePayload> = {}): EngineWelcomePayload {
  return {
    protocolVersion: LOCAL_ENGINE_PROTOCOL_VERSION,
    engineApiVersion: 2,
    hostMode: 'desktop-embedded' as const,
    engineVersion: '0.13.0',
    enginePid: 4242,
    osPlatform: 'windows',
    capabilities: {
      ...DEFAULT_WEB_CAPABILITIES,
      isElectronShell: true,
      localEngineConnected: true,
      availableMcuBackends: ['renode'], canUseOpenOcd: true,
      canBridgeWslSensors: true,
      canUseNativeRender: true,
      availableRenderBackends: ['three-webgpu', 'three-webgl2', 'render-shm'],
    },
    lease: {
      activeControllerClientId: 'electron-test',
      activeControllerKind: 'electron',
      activeControllerLabel: 'SimMaster Desktop',
      isSelfActiveController: true,
      connectedClientsCount: 1,
      leaseEpoch: 1,
    },
    gpus: [
      {
        id: 'win-gpu-0000',
        name: 'NVIDIA GeForce RTX 4070',
        vendor: 'NVIDIA',
        kind: 'discrete',
        isActive: true,
      },
    ],
    render: {
      available: true,
      running: false,
      shmName: '',
      width: 0,
      height: 0,
      backendName: 'Render · D3D12',
      activeGpu: 'NVIDIA GeForce RTX 4070',
    },
    sensors: {
      enabled: false,
      usbipPort: 3240,
      usbipListening: false,
      cameraMode: 'uvc-mjpeg',
      cameraWidth: 1280,
      cameraHeight: 720,
      cameraFps: 60,
      cameraSource: 'threejs-stream',
      cameraBandwidthMbps: 0,
      cdcSerialAttached: false,
      mid360UdpEnabled: false,
      mid360TargetHost: '127.0.0.1',
      mid360TargetPort: 56301,
      mid360PointsPerSec: 0,
      selectedWslDistro: '',
      availableWslDistros: [],
      lastError: null,
    },
    mcuBoards: [],
    ...overrides,
  };
}

interface FakeServerController {
  initialRender?: EngineWelcomePayload['render'];
  openPorts: Set<number>;
  refuseDelayMs: number;
  attemptedPorts: number[];
  activeSockets: FakeEngineWs[];
  onRenderConfigure?: (payload: Record<string, unknown>) => Record<string, unknown>;
  WsCtor: new (url: string) => EngineWebSocketLike;
}

class FakeEngineWs implements EngineWebSocketLike {
  readyState = 0;
  binaryType = 'arraybuffer';
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  readonly port: number;
  private readonly ctrl: FakeServerController;
  private openTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(url: string, ctrl: FakeServerController) {
    this.ctrl = ctrl;
    const match = url.match(/:(\d+)\//);
    this.port = match ? Number(match[1]) : 18740;
    ctrl.attemptedPorts.push(this.port);

    if (ctrl.openPorts.has(this.port)) {
      queueMicrotask(() => {
        if (this.readyState === 3) return;
        this.readyState = 1;
        ctrl.activeSockets.push(this);
        this.onopen?.({});
      });
    } else if (ctrl.refuseDelayMs > 0) {
      this.openTimer = setTimeout(() => {
        this.openTimer = null;
        if (this.readyState === 3) return;
        this.readyState = 3;
        this.onerror?.({});
      }, ctrl.refuseDelayMs);
    } else {
      queueMicrotask(() => {
        if (this.readyState === 3) return;
        this.readyState = 3;
        this.onerror?.({});
      });
    }
  }

  send(data: string | Uint8Array | ArrayBuffer): void {
    if (typeof data !== 'string' || this.readyState !== 1) return;
    const req = JSON.parse(data) as {
      id?: string;
      type: string;
      payload: Record<string, unknown>;
    };
    if (req.type === 'engine.hello') {
      queueMicrotask(() => {
        if (this.readyState !== 1) return;
        this.onmessage?.({
          data: JSON.stringify({
            id: req.id,
            type: 'engine.welcome',
            payload: makeWelcomePayload(this.ctrl.initialRender ? { render: this.ctrl.initialRender } : {}),
          }),
        });
      });
    } else if (req.type === 'sensors.wslList') {
      queueMicrotask(() => {
        if (this.readyState !== 1) return;
        this.onmessage?.({
          data: JSON.stringify({
            id: req.id,
            type: 'sensors.wslList',
            payload: { distros: [], selectedDistro: '' },
          }),
        });
      });
    } else if (req.type === 'render.configure') {
      queueMicrotask(() => {
        if (this.readyState !== 1) return;
        const payload = this.ctrl.onRenderConfigure
          ? this.ctrl.onRenderConfigure(req.payload)
          : {
              available: true,
              running: Boolean(req.payload.enabled),
              shmName: req.payload.enabled ? 'Local\\RenderShmTest' : '',
              width: Number(req.payload.width) || 1280,
              height: Number(req.payload.height) || 720,
              backendName: 'Render · D3D12',
              activeGpu: 'NVIDIA GeForce RTX 4070',
            };
        this.onmessage?.({
          data: JSON.stringify({
            id: req.id,
            type: 'render.status',
            payload,
          }),
        });
      });
    }
  }

  dropFromServer(): void {
    this.readyState = 3;
    this.onclose?.({});
  }

  close(): void {
    if (this.openTimer !== null) {
      clearTimeout(this.openTimer);
      this.openTimer = null;
    }
    this.readyState = 3;
  }
}

function createFakeServer(options?: {
  openPorts?: number[];
  refuseDelayMs?: number;
}): FakeServerController {
  const ctrl: FakeServerController = {
    openPorts: new Set(options?.openPorts ?? []),
    refuseDelayMs: options?.refuseDelayMs ?? 0,
    attemptedPorts: [],
    activeSockets: [],
    WsCtor: null as unknown as new (url: string) => EngineWebSocketLike,
  };
  ctrl.WsCtor = class BoundFakeEngineWs extends FakeEngineWs {
    constructor(url: string) {
      super(url, ctrl);
    }
  };
  return ctrl;
}

function makeMinimalManifest(): AssetManifest {
  return {
    schemaVersion: 1,
    appVersion: '0.13.1',
    generatedAtIso: '2026-12-26T15:50:00.000Z',
    maxSingleFileBytes: 26_214_400,
    totalBytes: 2,
    bundles: {
      core: {
        id: 'core',
        labelKey: 'assetBundle.core',
        stage: 0,
        kind: 'core',
        totalBytes: 2,
        fileCount: 1,
        dependencies: [],
      },
    },
    files: [
      {
        path: 'i18n/zh-CN.json',
        sizeBytes: 2,
        sha256: createHash('sha256').update('{}').digest('hex'),
        contentType: 'application/json',
        bundleId: 'core',
        stage: 0,
      },
    ],
  };
}

describe('Desktop first-boot native render cold-boot fixes', () => {
  let hostEl: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    clearPersistedSession();
    useAppStore.getState().resetStore();
    useAppStore.getState().setLanguage('zh-CN');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    if (hostEl) {
      hostEl.remove();
      hostEl = null;
    }
    useAppStore.getState().resetStore();
  });

  it('1) LocalEngineClient.connectToPort resets status from handshaking back to disconnected when TCP connect fails', async () => {
    const server = createFakeServer({ openPorts: [], refuseDelayMs: 0 });
    const client = new LocalEngineClient({
      clientKind: 'electron',
      WebSocketImpl: server.WsCtor,
      probeTimeoutMs: 250,
    });

    await expect(client.connectToPort(18740, 250)).rejects.toThrow(/Failed to connect/);
    expect(client.getSnapshot().status).toBe('disconnected');
    expect(client.isConnecting()).toBe(false);
    expect(client.isConnected()).toBe(false);
  });

  it('2) onEngineEndpoint({ port: 18740, ready: true }) arriving WHILE localEngine is in status === probing is NOT dropped and connects immediately once probing settles', async () => {
    const server = createFakeServer({ openPorts: [], refuseDelayMs: 30 });
    const client = new LocalEngineClient({
      clientKind: 'electron',
      WebSocketImpl: server.WsCtor,
      probeTimeoutMs: 120,
    });

    const endpointBus: {
      cb?: (ep: { port?: number; ready?: boolean; running?: boolean }) => void;
    } = {};
    const shell = new PlatformShellAdapter(
      () =>
        ({
          isElectron: true,
          platform: 'win32',
          getEngineEndpoint: vi.fn(async () => ({ port: 18740, running: false, ready: false })),
          onEngineEndpoint: (cb: (ep: { port?: number; ready?: boolean; running?: boolean }) => void) => {
            endpointBus.cb = cb;
            return () => {
              endpointBus.cb = undefined;
            };
          },
          notifyRendererReady: vi.fn(),
        }) as never,
    );

    const bridge = new LocalEngineBridge({ localEngine: client, shell });
    bridge.bind();

    // Start a multi-port probe scan that scans closed ports 18740..18744 (`status === 'probing'`)
    const probePromise = client.probeAndConnect({ mode: 'manual-full' });

    // Wait until port 18740 has already failed and scan is mid-flight on later ports
    await vi.waitFor(() => {
      expect(server.attemptedPorts.includes(18741)).toBe(true);
    });
    expect(client.isConnecting()).toBe(true);
    expect(client.isConnected()).toBe(false);

    // Engine finishes cold-booting on 18740 while probeAndConnect is STILL scanning 18741..18744!
    server.openPorts.add(18740);
    endpointBus.cb?.({ port: 18740, running: true, ready: true });

    // Wait for the stale probe scan to settle
    await probePromise;

    // Immediately after probing settles, pendingReadyEndpointPort MUST drain & connect straight to 18740!
    await vi.waitFor(() => {
      expect(client.isConnected()).toBe(true);
    });
    expect(client.getSnapshot().connectedPort).toBe(18740);
    expect(useAppStore.getState().capabilities.localEngineConnected).toBe(true);
    expect(useAppStore.getState().capabilities.canUseNativeRender).toBe(true);

    bridge.dispose();
    client.disconnect();
  });

  it('3) Slow cold-booting embedded Engine (ready after 12s, past the initial 6 retries) uses fast single-port checks and connects cleanly on launch #1 without restart', async () => {
    vi.useFakeTimers();

    const server = createFakeServer({ openPorts: [], refuseDelayMs: 10 });
    const client = new LocalEngineClient({
      clientKind: 'electron',
      WebSocketImpl: server.WsCtor,
      probeTimeoutMs: 250,
    });

    let engineReady = false;
    const shell = new PlatformShellAdapter(
      () =>
        ({
          isElectron: true,
          platform: 'win32',
          getEngineEndpoint: vi.fn(async () => ({
            port: 18740,
            running: true,
            ready: engineReady,
          })),
          onEngineEndpoint: vi.fn(() => () => {}),
          notifyRendererReady: vi.fn(),
        }) as never,
    );

    const bridge = new LocalEngineBridge({ localEngine: client, shell });
    bridge.bind();
    bridge.probeSilently();

    // Advance 5.5s while Engine is still cold-booting:
    // Early attempts MUST only check ep.port (18740), NOT waste budget scanning 18741..18744!
    await vi.advanceTimersByTimeAsync(5500);
    expect(client.isConnected()).toBe(false);
    expect(server.attemptedPorts.length).toBeGreaterThanOrEqual(3);
    expect(server.attemptedPorts.every((p) => p === 18740)).toBe(true);

    // Advance past the initial 6 backoff entries (~8s total) -> still NOT connected yet
    await vi.advanceTimersByTimeAsync(6500);
    expect(client.isConnected()).toBe(false);

    // At t = 12.5s (well past the original 6 finite retries!), Engine finally binds port 18740
    // even WITHOUT an onEngineEndpoint push -> gentle 2000ms polling connects cleanly!
    engineReady = true;
    server.openPorts.add(18740);
    await vi.advanceTimersByTimeAsync(2500);

    expect(client.isConnected()).toBe(true);
    expect(client.getSnapshot().connectedPort).toBe(18740);
    expect(useAppStore.getState().capabilities.canUseNativeRender).toBe(true);

    // Transient disconnect while Engine is still running triggers automatic reconnect
    const liveSock = server.activeSockets[server.activeSockets.length - 1];
    liveSock.dropFromServer();
    expect(client.isConnected()).toBe(false);

    await vi.advanceTimersByTimeAsync(500);
    expect(client.isConnected()).toBe(true);
    expect(useAppStore.getState().capabilities.canUseNativeRender).toBe(true);

    bridge.dispose();
    client.disconnect();
  });

  it.each(['cold', 'reload'])('waits for a native frame before restoring the saved backend on %s', async (boot) => {
    patchUserPreferences({ activeRenderBackendId: 'render-shm' });
    useAppStore.setState(createInitialDataState(true));
    const server = createFakeServer({ openPorts: [18740] });
    if (boot === 'reload') {
      server.initialRender = { ...makeWelcomePayload().render, running: true, shmName: 'live', width: 1280, height: 720 };
    }
    const client = new LocalEngineClient({ clientKind: 'electron', WebSocketImpl: server.WsCtor });
    const configure = vi.spyOn(client, 'configureRender');
    const openRenderShm = vi.fn(async () => ({ ok: true }));
    let frameReady = false;
    const primeRenderFrame = vi.fn(() => frameReady);
    const pollRenderFrame = vi.fn(() => frameReady ? { width: 1, height: 1, pixels: new Uint8Array(4) } : null);
    const shell = new PlatformShellAdapter(() => ({
      isElectron: true,
      openRenderShm,
      primeRenderFrame: boot === 'cold' ? primeRenderFrame : undefined,
      pollRenderFrame,
    }) as never);
    let showScene!: () => void;
    const scene = new Promise<void>(resolve => { showScene = resolve; });
    const waitForInitialViewport = vi.fn(() => scene);
    const bridge = new LocalEngineBridge({ localEngine: client, shell, waitForInitialViewport });
    bridge.bind();
    try {
      expect(useAppStore.getState().activeRenderBackendId).toBe('three-webgpu');
      await client.connectToPort(18740, 250);
      expect(waitForInitialViewport).toHaveBeenCalledTimes(boot === 'cold' ? 1 : 0);
      expect(configure).not.toHaveBeenCalled();
      showScene();
      await vi.waitFor(() => expect(openRenderShm).toHaveBeenCalledOnce());
      expect(configure).toHaveBeenCalledTimes(boot === 'cold' ? 1 : 0);
      expect(useAppStore.getState().renderStarting).toBe(true);
      expect(useAppStore.getState().activeRenderBackendId).toBe('three-webgpu');
      expect(readUserPreferences().activeRenderBackendId).toBe('render-shm');
      frameReady = true;
      await vi.waitFor(() => expect(useAppStore.getState().activeRenderBackendId).toBe('render-shm'));
      if (boot === 'cold') {
        expect(primeRenderFrame).toHaveBeenCalled();
        expect(pollRenderFrame).not.toHaveBeenCalled();
      } else {
        expect(pollRenderFrame).toHaveBeenCalled();
      }
      expect(useAppStore.getState().toastNotifications.some(t => t.kind === 'error')).toBe(false);
    } finally {
      bridge.dispose();
      client.disconnect();
    }
  });

  it('4) Clicking switchRenderBackend(render-shm) in Electron while WS is still cold-connecting awaits on-demand engine connect and succeeds', async () => {
    const server = createFakeServer({ openPorts: [], refuseDelayMs: 0 });
    const client = new LocalEngineClient({
      clientKind: 'electron',
      WebSocketImpl: server.WsCtor,
      probeTimeoutMs: 250,
    });

    let engineReady = false;
    const eventBus: {
      endpointCb?: (ep: { port?: number; ready?: boolean; running?: boolean }) => void;
      frameCb?: (frame: Record<string, unknown>) => void;
    } = {};

    const openRenderShm = vi.fn(async () => ({ ok: true }));
    const closeRenderShm = vi.fn(async () => ({ ok: true }));
    const ackRenderFrame = vi.fn();

    const shell = new PlatformShellAdapter(
      () =>
        ({
          isElectron: true,
          platform: 'win32',
          getEngineEndpoint: vi.fn(async () => ({
            port: 18740,
            running: true,
            ready: engineReady,
          })),
          onEngineEndpoint: (cb: (ep: { port?: number; ready?: boolean; running?: boolean }) => void) => {
            eventBus.endpointCb = cb;
            return () => {
              eventBus.endpointCb = undefined;
            };
          },
          notifyRendererReady: vi.fn(),
          openRenderShm,
          closeRenderShm,
          onRenderFrame: (cb: (frame: Record<string, unknown>) => void) => {
            eventBus.frameCb = cb;
            return () => {
              eventBus.frameCb = undefined;
            };
          },
          ackRenderFrame,
          requestRenderFrameReplay: () => {
            // Deliver Frame 1 immediately when requested
            queueMicrotask(() => {
              eventBus.frameCb?.({
                width: 1280,
                height: 720,
                pixels: new Uint8Array(16),
              });
            });
          },
        }) as never,
    );

    const bridge = new LocalEngineBridge({ localEngine: client, shell });
    bridge.bind();

    // Before Engine connects: Electron shell is active, WS not yet connected, canUseNativeRender is false
    expect(useAppStore.getState().capabilities.isElectronShell).toBe(true);
    expect(useAppStore.getState().capabilities.localEngineConnected).toBe(false);
    expect(useAppStore.getState().capabilities.canUseNativeRender).toBe(false);
    useAppStore.getState().setActiveRenderBackendId('three-webgpu');

    // Engine becomes ready 80ms AFTER user clicks "本地渲染器"
    setTimeout(() => {
      engineReady = true;
      server.openPorts.add(18740);
      eventBus.endpointCb?.({ port: 18740, running: true, ready: true });
    }, 80);

    await bridge.switchRenderBackend('render-shm');

    // Did NOT reject with "本地渲染器需使用桌面端" — connected on-demand, opened SHM, received Frame 1, switched!
    const st = useAppStore.getState();
    expect(client.isConnected()).toBe(true);
    expect(st.capabilities.canUseNativeRender).toBe(true);
    expect(openRenderShm).toHaveBeenCalledTimes(1);
    expect(ackRenderFrame).toHaveBeenCalledTimes(1);
    expect(st.activeRenderBackendId).toBe('render-shm');
    expect(st.toastNotifications.some((t) => t.message.includes('光追渲染器需使用桌面端'))).toBe(false);

    bridge.dispose();
    client.disconnect();
  });

  it('5) QuickGraphicsPopover & getRenderBackendOptions keep 本地渲染器 clickable with connecting hint during Electron cold boot (never misleads with 需下载桌面端)', () => {
    const coldElectronCaps = {
      ...DEFAULT_WEB_CAPABILITIES,
      isElectronShell: true,
      localEngineConnected: false,
      canUseNativeRender: false,
    };
    const opts = getRenderBackendOptions(coldElectronCaps);
    const renderOpt = opts.find((o) => o.value === 'render-shm');
    expect(renderOpt).toBeDefined();
    expect(renderOpt?.disabled).toBe(false);
    expect(renderOpt?.requiresDesktopClient).toBe(false);
    expect(renderOpt?.title).toContain('桌面端引擎连接中');

    const switchBackendSpy = vi.fn();
    useAppStore.getState().patchCapabilities(coldElectronCaps);
    useAppStore.getState().registerCommands({ switchRenderBackend: switchBackendSpy });

    hostEl = document.createElement('div');
    document.body.appendChild(hostEl);
    root = createRoot(hostEl);
    act(() => {
      root!.render(
        <I18nProvider language="zh-CN">
          <QuickGraphicsPopover onClose={() => {}} />
        </I18nProvider>,
      );
    });

    expect(hostEl.querySelector('[data-electron-engine-connecting]')?.textContent).toContain(
      '桌面端引擎连接中',
    );
    const renderBtn = Array.from(hostEl.querySelectorAll('button[role="tab"]')).find(
      (b) => b.textContent?.trim() === '光追渲染器',
    ) as HTMLButtonElement | undefined;
    expect(renderBtn).toBeDefined();
    expect(renderBtn!.disabled).toBe(false);
    expect(hostEl.textContent).not.toContain('需安装本地桌面客户端');

    act(() => {
      renderBtn!.click();
    });
    expect(switchBackendSpy).toHaveBeenCalledWith('render-shm');
  });

  it('6) SimMasterRuntime starts probeSilently right after bind() (in parallel with startup asset orchestration) and full-reload-updated in Electron preserves GPU preference/adapter without triggering saveGpuPreference or pendingGpuRestart', async () => {
    // Seed an older desktop build stamp so SimMasterRuntime enters `full-reload-updated`
    saveBuildStamp({
      schemaVersion: 1,
      buildVersion: 'desktop-v0.13.0-old',
      appVersion: '0.13.0',
      manifestHash: 'mf-old',
      savedAtMs: Date.now() - 60_000,
    });

    const manifest = makeMinimalManifest();
    let releaseManifest!: () => void;
    const manifestGate = new Promise<void>((resolve) => {
      releaseManifest = resolve;
    });

    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === './assets/manifest.json') {
        await manifestGate;
        return new Response(JSON.stringify(manifest), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', { status: 200 });
    });

    const manager = new AssetManager({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      forceMemory: true,
    });

    const saveGpuPreference = vi.fn(async () => ({ ok: true, relaunching: false }));
    const getEngineEndpoint = vi.fn(async () => ({
      port: 18740,
      running: true,
      ready: true,
    }));

    const server = createFakeServer({ openPorts: [18740], refuseDelayMs: 0 });
    const client = new LocalEngineClient({
      clientKind: 'electron',
      WebSocketImpl: server.WsCtor,
      probeTimeoutMs: 250,
    });

    const electronShell = new PlatformShellAdapter(
      () =>
        ({
          isElectron: true,
          platform: 'win32',
          getGpuList: vi.fn(async () => ({
            currentPreference: 'high-performance',
            selectedAdapterId: 'win-gpu-0000',
            adapters: [
              {
                id: 'win-gpu-0000',
                name: 'NVIDIA GeForce RTX 4070',
                vendor: 'NVIDIA',
                kind: 'discrete',
                isActive: true,
              },
            ],
          })),
          saveGpuPreference,
          getEngineEndpoint,
          onEngineEndpoint: vi.fn(() => () => {}),
          notifyRendererReady: vi.fn(),
        }) as never,
    );

    const runtime = new SimMasterRuntime({
      assetManager: manager,
      localEngine: client,
      platformShell: electronShell,
      enableWasmWorker: false,
      visualReadyTimeoutMs: 200,
      registerGlobalDiag: false,
      buildVersion: 'desktop-v0.13.1-new',
    });

    const unsubReady = runtime.subscribeArenaAssetsReady((a, v) => {
      runtime.notifyArenaVisualReady(a, v);
    });

    const bootPromise = runtime.bootstrap();

    // BEFORE loadManifest even resolves, engineBridge.probeSilently() has ALREADY started
    // in parallel right after bind() and connected to the embedded Engine!
    await vi.waitFor(() => {
      expect(getEngineEndpoint).toHaveBeenCalled();
      expect(client.isConnected()).toBe(true);
    });
    expect(useAppStore.getState().capabilities.canUseNativeRender).toBe(true);

    // Now let runStartupAssetOrchestration() run the full-reload-updated clean-slate branch
    releaseManifest();
    await bootPromise;
    unsubReady();

    const st = useAppStore.getState();
    expect(st.bootDecision?.mode).toBe('full-reload-updated');
    // Electron GPU config MUST be preserved — NEVER overwritten with adapter=auto or bogus restart banner!
    expect(st.renderQuality.gpuPreference).toBe('high-performance');
    expect(st.renderQuality.selectedAdapterId).toBe('win-gpu-0000');
    expect(saveGpuPreference).not.toHaveBeenCalled();
    expect(st.pendingGpuRestart).toBeNull();
    expect(
      st.toastNotifications.some((t) => t.message.includes('立即重启生效') || t.message.includes('已保存显卡偏好')),
    ).toBe(false);

    runtime.engineBridge.dispose();
    runtime.session.dispose();
    client.disconnect();
    manager.dispose();
  });

  it('switches within one seat, ignores delayed old status and streams scope only on demand', async () => {
    patchUserPreferences({ mcuBackend: 'renode' });
    const server = createFakeServer({ openPorts: [18740] });
    const client = new LocalEngineClient({
      clientKind: 'electron', WebSocketImpl: server.WsCtor, probeTimeoutMs: 250,
    });
    const ready: McuHilStatusPayload = {
      running: true, phase: 'running', backend: 'renode',
      arenaId: 'lab_flat', profileId: 'wheel_leg', robotId: 3,
      localRobotTimeScale: 0.55, publishHz: 60, propJointCount: 0, activeRemoteCount: 0, boards: [],
    };
    const start = vi.spyOn(client, 'mcuStartHil')
      .mockResolvedValueOnce(ready)
      .mockResolvedValueOnce({ ...ready, backend: 'qemu', localRobotTimeScale: 1 });
    const subscription = vi.spyOn(client, 'sendMcuScopeSubscription');
    const bridge = new LocalEngineBridge({ localEngine: client, shell: new PlatformShellAdapter(() => undefined) });
    bridge.bind();
    try {
      await client.connectToPort(18740, 500);
      useAppStore.setState({
        screen: 'arena', arenaId: 'lab_flat', selectedTeam: 'red',
        selectedRobotId: 3, selectedProfileId: 'wheel_leg',
      });
      const store = useAppStore.getState();
      store.patchCapabilities({ availableMcuBackends: ['qemu', 'renode'], canBridgeWslSensors: false });
      store.setControlSource('mcu');
      await vi.waitFor(() => expect(useAppStore.getState().mcuRuntime.rtf).toBe(0.55));
      expect(start).toHaveBeenLastCalledWith(expect.objectContaining({ backend: 'renode' }));
      store.openOverlay('oscilloscope');
      expect(subscription).toHaveBeenLastCalledWith(true);
      store.pushOscilloscopeSample({ timestampS: 1, values: {} });
      hostEl = document.createElement('div');
      document.body.appendChild(hostEl);
      root = createRoot(hostEl);
      await act(async () => {
        root!.render(<I18nProvider language="zh-CN"><QuickSimPopover onClose={() => {}} /></I18nProvider>);
      });
      const choices = Array.from(hostEl.querySelectorAll<HTMLButtonElement>('[data-mcu-backends] button'));
      expect(choices.map(b => b.textContent?.trim())).toEqual(['QEMU', 'Renode 1.17.1']);
      await act(async () => { choices[0].click(); });
      expect(start).toHaveBeenCalledTimes(2);
      expect(start).toHaveBeenLastCalledWith(expect.objectContaining({
        backend: 'qemu', profileId: 'wheel_leg', robotId: 3, arenaId: 'lab_flat',
      }));
      expect(useAppStore.getState().oscilloscopeSamples).toEqual([]);
      expect(subscription.mock.calls).toEqual([[true]]);
      act(() => {
        const emit = (type: string, payload: unknown) =>
          server.activeSockets[0].onmessage?.({ data: JSON.stringify({ type, payload }) });
        emit('mcu.hilStatus', { ...ready, backend: 'qemu', localRobotTimeScale: 1 });
        emit('mcu.hilStatus', { ...ready, running: false, phase: 'idle' });
        emit('mcu.hilPose', { ...ready, backend: 'qemu', mcuTimeUs: 10000 });
      });
      expect(client.getLatestMcuHilPose()?.backend).toBe('qemu');
      expect(bridge.isMcuHilActive()).toBe(true);
      expect(useAppStore.getState().mcuRuntime).toMatchObject({ phase: 'running', rtf: 1 });
      act(() => { store.closeOverlay('oscilloscope'); });
      expect(subscription.mock.calls).toEqual([[true], [false]]);
      act(() => { store.patchCapabilities({ availableMcuBackends: ['qemu'] }); });
      expect(hostEl.querySelector('[data-mcu-backends]')).toBeNull();
      expect(start).toHaveBeenCalledTimes(2);
    } finally {
      bridge.dispose();
      client.disconnect();
    }
  });

  it('follows the same seat with a private scope subscription and preserves the local backend preference', async () => {
    patchUserPreferences({ mcuBackend: 'renode' });
    const server = createFakeServer({ openPorts: [18740] });
    const client = new LocalEngineClient({
      clientKind: 'electron', WebSocketImpl: server.WsCtor, probeTimeoutMs: 250,
    });
    const start = vi.spyOn(client, 'mcuStartHil');
    const config = vi.spyOn(client, 'sendMcuUpdateConfig');
    const subscription = vi.spyOn(client, 'sendMcuScopeSubscription');
    const bridge = new LocalEngineBridge({ localEngine: client, shell: new PlatformShellAdapter(() => undefined) });
    bridge.bind();
    try {
      await client.connectToPort(18740, 500);
      const emit = (type: string, payload: unknown) =>
        server.activeSockets[0].onmessage?.({ data: JSON.stringify({ type, payload }) });
      emit('control.leaseChanged', { ...makeWelcomePayload().lease, isSelfActiveController: false,
        connectedClientsCount: 2, leaseEpoch: 2 });
      useAppStore.setState({
        screen: 'arena', arenaId: 'lab_flat', selectedTeam: 'red',
        selectedRobotId: 3, selectedProfileId: 'wheel_leg',
      });
      const store = useAppStore.getState();
      store.patchCapabilities({ availableMcuBackends: ['qemu', 'renode'], canBridgeWslSensors: false });
      store.setControlSource('mcu');
      store.openOverlay('oscilloscope');
      const active = {
        running: true, phase: 'running', backend: 'qemu', arenaId: 'lab_flat',
        profileId: 'wheel_leg', robotId: 3, localRobotTimeScale: 1, boards: [],
      };
      store.pushOscilloscopeSample({ timestampS: 5, values: {} });
      emit('mcu.hilStatus', { ...active, robotId: 4 });
      expect(selectSessionMcuBackend(useAppStore.getState())).toBe('renode');
      emit('mcu.hilStatus', { ...active, running: false, phase: 'starting' });
      expect(useAppStore.getState().oscilloscopeSamples).toEqual([]);
      emit('mcu.hilStatus', active);
      expect(selectSessionMcuBackend(useAppStore.getState())).toBe('qemu');
      expect(useAppStore.getState().mcuBackend).toBe('renode');
      hostEl = document.createElement('div');
      document.body.appendChild(hostEl);
      root = createRoot(hostEl);
      await act(async () => {
        root!.render(<I18nProvider language="zh-CN"><QuickSimPopover onClose={() => {}} /></I18nProvider>);
      });
      const selected = hostEl.querySelector<HTMLButtonElement>('[data-mcu-backends] [aria-selected="true"]');
      expect(selected?.textContent?.trim()).toBe('QEMU');
      expect(selected?.disabled).toBe(true);
      expect(subscription.mock.calls).toEqual([[true]]);
      expect(config).not.toHaveBeenCalled();
      const control = makeWelcomePayload().lease;
      act(() => emit('control.leaseChanged', { ...control, connectedClientsCount: 2, leaseEpoch: 3 }));
      expect(bridge.isMcuHilActive()).toBe(true);
      expect(selectSessionMcuBackend(useAppStore.getState())).toBe('qemu');
      expect(useAppStore.getState().mcuBackend).toBe('renode');
      expect(start).not.toHaveBeenCalled();
      // Switching back to the saved preference is an explicit change even though it matches storage.
      start.mockResolvedValue({ ...active, backend: 'renode', phase: 'running', publishHz: 60,
        propJointCount: 0, activeRemoteCount: 0 });
      await act(async () => store.setMcuBackend('renode'));
      expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ backend: 'renode' }));
      expect(selectSessionMcuBackend(useAppStore.getState())).toBe('renode');
      act(() => bridge.dispose());
      expect(subscription.mock.calls).toEqual([[true], [false]]);
    } finally {
      bridge.dispose();
      client.disconnect();
    }
  });

  it('7) MCU HIL timeout is 35s, activeHilKey clears when mcuStartHil returns running=false so retry succeeds, upper board renders before lower board with C板 formatting, MCU button uses cyan-blue style, and dialout hint is removed', async () => {
    expect(MCU_LONG_REQUEST_TIMEOUT_MS).toBe(35_000);

    // Verify reconcileMcuHilLifecycle clears activeHilKey on running=false and starts cleanly on retry
    const server = createFakeServer({ openPorts: [18740], refuseDelayMs: 0 });
    const client = new LocalEngineClient({
      clientKind: 'electron',
      WebSocketImpl: server.WsCtor,
      probeTimeoutMs: 250,
    });
    const mcuStartHilSpy = vi
      .spyOn(client, 'mcuStartHil')
      .mockResolvedValueOnce({
        running: false,
        arenaId: 'rmuc2027_7v7',
        profileId: 'wheel_leg',
        robotId: 3,
        localRobotTimeScale: 0,
        publishHz: 60,
        backend: 'renode',
        propJointCount: 0,
        activeRemoteCount: 0,
        boards: [],
        error: 'transient boot',
      })
      .mockResolvedValueOnce({
        running: true,
        arenaId: 'rmuc2027_7v7',
        profileId: 'wheel_leg',
        robotId: 3,
        localRobotTimeScale: 1.0,
        publishHz: 60,
        backend: 'renode',
        propJointCount: 0,
        activeRemoteCount: 0,
        boards: [],
        error: null,
      });

    const shell = new PlatformShellAdapter(
      () =>
        ({
          isElectron: true,
          platform: 'win32',
          getEngineEndpoint: vi.fn(async () => ({ port: 18740, running: true, ready: true })),
          onEngineEndpoint: vi.fn(() => () => {}),
          notifyRendererReady: vi.fn(),
        }) as never,
    );
    const bridge = new LocalEngineBridge({ localEngine: client, shell });
    bridge.bind();

    await client.connectToPort(18740, 500);
    useAppStore.setState({
      screen: 'arena',
      arenaId: 'rmuc2027_7v7',
      selectedTeam: 'red',
      selectedRobotId: 3,
      selectedProfileId: 'wheel_leg',
    });
    useAppStore.getState().setControlSource('mcu');

    await vi.waitFor(() => {
      expect(mcuStartHilSpy).toHaveBeenCalledTimes(1);
    });
    // Because status.running was false, activeHilKey MUST be cleared so reconcileMcuHilLifecycle can retry cleanly!
    expect(bridge.isMcuHilActive()).toBe(false);

    bridge.reconcileMcuHilLifecycle();
    await vi.waitFor(() => {
      expect(mcuStartHilSpy).toHaveBeenCalledTimes(2);
      expect(useAppStore.getState().mcuRuntime.phase).toBe('running');
    });
    expect(bridge.isMcuHilActive()).toBe(true);

    // Verify board ordering (上板 before 下板), C_BOARD -> C板, cyan-blue MCU button, and removed dialout hint
    const unsortedBoards = [
      {
        boardId: 'down',
        boardName: 'Chassis Board',
        role: 'c_board',
        firmwarePath: 'down.elf',
        running: true,
        simSpeedRatio: 1,
        mips: 45,
        gdbPort: 0,
        gdbConnected: false,
        canTxRateHz: 0,
        canRxRateHz: 0,
        uartTxBytes: 0,
        uartRxBytes: 0,
        faultText: null,
      },
      {
        boardId: 'up',
        boardName: 'Gimbal Board',
        role: 'C_BOARD',
        firmwarePath: 'up.elf',
        running: true,
        simSpeedRatio: 1,
        mips: 45,
        gdbPort: 0,
        gdbConnected: false,
        canTxRateHz: 0,
        canRxRateHz: 0,
        uartTxBytes: 0,
        uartRxBytes: 0,
        faultText: null,
      },
    ];
    expect(sortMcuBoardsUpperFirst(unsortedBoards).map((b) => b.boardId)).toEqual(['up', 'down']);

    useAppStore.getState().patchSensorsStatus({ cdcSerialEnabled: true, cdcSerialAttached: true });
    hostEl = document.createElement('div');
    document.body.appendChild(hostEl);
    root = createRoot(hostEl);
    act(() => {
      root!.render(
        <I18nProvider language="zh-CN">
          <>
            <QuickSimPopover
              onClose={() => {}}
              controlSourceOverride="mcu"
              mcuBoardsOverride={unsortedBoards}
              capabilitiesOverride={{
                isElectronShell: true,
                localEngineConnected: true,
                availableMcuBackends: ['renode'], canUseOpenOcd: true,
                canBridgeWslSensors: true,
              }}
            />
            <AlgorithmPeripheralsSection
              sensorsStatus={{
                ...useAppStore.getState().sensorsStatus,
                cdcSerialEnabled: true,
                serialNodes: [
                  {
                    boardName: 'up',
                    peripheralName: 'CDC1',
                    devicePath: '/dev/ttyACM0',
                    opened: true,
                    txBytesPerSec: 128,
                    rxBytesPerSec: 64,
                  },
                  {
                    boardName: 'down',
                    peripheralName: 'CDC1',
                    devicePath: '/dev/ttyACM1',
                    opened: false,
                    txBytesPerSec: 0,
                    rxBytesPerSec: 0,
                  },
                ],
              }}
              unlocked
              onConfigure={() => {}}
            />
            <McuBoardCard
              board={unsortedBoards[1]}
              activeFlashBoardId={null}
              elfPathDraft=""
              onElfPathChange={() => {}}
              onToggleFlashDrawer={() => {}}
              onPickElfFile={() => {}}
              onSubmitFlashElf={() => {}}
              onResetBoard={() => {}}
              onRestoreFirmware={() => {}}
              onClearStorage={() => {}}
              onToggleGdb={() => {}}
            />
          </>
        </I18nProvider>,
      );
    });

    const cards = Array.from(hostEl.querySelectorAll('[data-mcu-board-card]'));
    expect(cards[0]?.getAttribute('data-mcu-board-card')).toBe('up');
    expect(cards[1]?.getAttribute('data-mcu-board-card')).toBe('down');
    expect(cards[0]?.textContent).toContain('上板 · C板');
    expect(cards[1]?.textContent).toContain('下板 · C板');
    expect(hostEl.textContent).not.toMatch(/C_BOARD|c_board/);

    const mcuBtn = Array.from(hostEl.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '单片机仿真',
    );
    expect(mcuBtn?.className).toContain('border-[#00B4D8]');
    expect(mcuBtn?.className).not.toMatch(/2ECC71|36D97C/);

    expect(hostEl.querySelector('[data-serial-dialout-row]')).toBeNull();
    expect(hostEl.querySelector('[data-copy-dialout-btn]')).toBeNull();
    expect(hostEl.textContent).not.toContain('复制加组命令');
    expect(hostEl.textContent).not.toContain('dialout');
    expect(hostEl.textContent).toContain('上板 CDC1');
    expect(hostEl.textContent).toContain('下板 CDC1');
    expect(hostEl.textContent).not.toMatch(/\bup\s+CDC1\b|\bdown\s+CDC1\b/);

    bridge.dispose();
    client.disconnect();
  });
});
