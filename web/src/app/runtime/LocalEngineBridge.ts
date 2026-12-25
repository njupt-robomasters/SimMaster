import {
  DEFAULT_WEB_CAPABILITIES,
  type EngineCapabilities,
  type RenderBackendId,
  type RenderQualityConfig,
  type SensorsBridgeStatus,
} from '@/contracts';
import { offlineLogger } from '@/logging';
import type { LocalEngineClient } from '@/net';
import { defaultRenderBackendRegistry } from '@/render';
import { useAppStore } from '@/store';
import type { Vt13ControlState } from '@/store/types';
import { platformShellAdapter, type PlatformShellAdapter } from '../PlatformShellAdapter';

export interface LocalEngineBridgeOptions {
  localEngine: LocalEngineClient;
  shell?: PlatformShellAdapter;
  onDeepLinkJoinCode?: (roomCode: string) => void;
}

/**
 * Coordinates LocalEngineClient lifecycle, Electron desktop shell GPU/deep-link/SHM bindings,
 * native SimRender toggle, MCU/sensor commands, and diagnostic log bundling.
 */
export class LocalEngineBridge {
  private readonly localEngine: LocalEngineClient;
  private readonly shell: PlatformShellAdapter;
  private readonly onDeepLinkJoinCode?: (roomCode: string) => void;
  private cleanupFns: Array<() => void> = [];
  private bound = false;

  constructor(options: LocalEngineBridgeOptions) {
    this.localEngine = options.localEngine;
    this.shell = options.shell ?? platformShellAdapter;
    this.onDeepLinkJoinCode = options.onDeepLinkJoinCode;
  }

  async initLoggerEnvironment(appVersion: string): Promise<void> {
    const store = useAppStore.getState();
    await offlineLogger.init().catch(() => {});
    offlineLogger.setLevel(store.logLevel);
    offlineLogger.updateEnvironment({
      appVersion,
      userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : 'unknown',
      platform: this.shell.getPlatformLabel(),
      isSecureContext: this.shell.isSecureContext(),
      renderBackend: store.activeRenderBackendId,
      gpuName: 'Detecting...',
      sessionMode: 'web-local',
      webrtcPath: 'idle',
      cachedBundlesCount: 0,
    });
    offlineLogger.installGlobalErrorHooks();
    offlineLogger.info('BOOT', 'SimMaster-Web runtime starting');
  }

  bind(): void {
    if (this.bound) return;
    this.bound = true;

    const store = useAppStore.getState();

    // 1. Desktop shell capability detection, GPU list enumeration & deep links
    if (this.shell.isElectron()) {
      store.setCapabilities({
        ...DEFAULT_WEB_CAPABILITIES,
        ...store.capabilities,
        isElectronShell: true,
        hasWebGpu: this.shell.hasWebGpu(),
        isSecureContext: this.shell.isSecureContext(),
      });

      const unsubDeepLink = this.shell.subscribeDeepLinks((dl) => {
        offlineLogger.info('DESKTOP', `Deep link received: ${dl.url}`);
        if (dl.action === 'join' && dl.params.code) {
          useAppStore.getState().requestMultiplayerEntry();
          this.onDeepLinkJoinCode?.(dl.params.code);
        }
      });
      if (unsubDeepLink) this.cleanupFns.push(unsubDeepLink);
    }

    void this.shell.queryGpuInfo().then((gpuInfo) => {
      const s = useAppStore.getState();
      s.setAvailableGpus(gpuInfo.adapters);
      if (gpuInfo.currentPreference || gpuInfo.selectedAdapterId !== undefined) {
        s.patchRenderQuality({
          ...(gpuInfo.currentPreference ? { gpuPreference: gpuInfo.currentPreference } : {}),
          ...(gpuInfo.selectedAdapterId !== undefined
            ? { selectedAdapterId: gpuInfo.selectedAdapterId }
            : {}),
        });
      }
    });

    // 2. LocalEngineClient welcome & disconnect lifecycle
    const unsubEngine = this.localEngine.subscribe((snap) => {
      const s = useAppStore.getState();
      if (snap.status === 'connected') {
        const mergedCaps: EngineCapabilities = {
          ...snap.capabilities,
          isElectronShell: this.shell.isElectron() || snap.capabilities.isElectronShell,
          hasWebGpu: this.shell.hasWebGpu(),
          isSecureContext: this.shell.isSecureContext(),
        };
        s.applyEngineWelcome({
          protocolVersion: 1,
          engineVersion: snap.engineVersion ?? '0.13.0',
          enginePid: snap.enginePid ?? 0,
          osPlatform: snap.osPlatform ?? 'windows',
          ...(snap.systemUserName ? { systemUserName: snap.systemUserName } : {}),
          capabilities: mergedCaps,
          lease: snap.lease,
          gpus: snap.gpus.length > 0 ? snap.gpus : s.availableGpus,
          lanWebServer: snap.lanWebServer ?? {
            enabled: false,
            port: 18088,
            urls: [],
            connectedClients: 0,
          },
          simRender: snap.simRender ?? {
            available: false,
            running: false,
            shmName: '',
            width: 0,
            height: 0,
            backendName: 'SimRender',
            activeGpu: '',
          },
          sensors: snap.sensors ?? s.sensorsStatus,
          mcuBoards: snap.mcuBoards,
        });
        offlineLogger.updateEnvironment({ sessionMode: 'local-engine' });
      } else if (snap.status === 'disconnected' && s.capabilities.localEngineConnected) {
        s.clearLocalEngineConnection();
        offlineLogger.updateEnvironment({ sessionMode: 'web-local' });
      }
    });
    this.cleanupFns.push(unsubEngine);

    // 3. Engine state pushes (MCU telemetry, sensors, LAN server, Electron SHM surface)
    const unsubPush = this.localEngine.onStatePush((push) => {
      const s = useAppStore.getState();
      if (push.systemUserName) s.setDesktopSystemUsername(push.systemUserName);
      if (push.mcuBoards) s.setMcuBoards(push.mcuBoards);
      if (push.sensors) s.setSensorsStatus(push.sensors);
      if (push.lanWebServer) s.setLanWebServerStatus(push.lanWebServer);
      if (push.simRender) {
        s.setSimRenderStatus(push.simRender);
        if (push.simRender.running && push.simRender.shmName && this.shell.hasSimRenderShmBridge()) {
          void this.shell.openSimRenderShm(
            push.simRender.shmName,
            push.simRender.width || 1280,
            push.simRender.height || 720,
          );
        }
      }
    });
    this.cleanupFns.push(unsubPush);
  }

  probeSilently(): void {
    void this.localEngine.probeAndConnect({ mode: 'auto-silent' }).catch(() => {});
  }

  async wakeupLocalEngine(): Promise<void> {
    offlineLogger.info('ENGINE', 'Attempting local engine probe / desktop client wakeup');
    const welcome = await this.localEngine.probeAndConnect({ mode: 'manual-full' });
    if (welcome) {
      useAppStore
        .getState()
        .pushToast('success', `已连接本地引擎 SimMaster.Engine v${welcome.engineVersion}`);
      return;
    }
    this.localEngine.launchDesktopEngine(window.location.href);
    useAppStore
      .getState()
      .pushToast('info', '正在尝试启动本地桌面客户端；若尚未安装，请下载并运行 SimMaster 桌面版。');
  }

  openDesktopDownload(): void {
    useAppStore
      .getState()
      .pushToast(
        'info',
        '请启动或下载安装 SimMaster 桌面版（本地桌面客户端），以启用本地硬件加速与真机固件仿真。',
      );
  }

  async requestControlTakeover(): Promise<void> {
    try {
      await this.localEngine.requestTakeover('User requested seamless takeover');
      useAppStore
        .getState()
        .pushToast('success', '已无缝接管本地引擎操作权（单片机/WSL/联机不断开）');
    } catch (err) {
      useAppStore
        .getState()
        .pushToast('error', `接管失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  applyGpuPreference(quality: RenderQualityConfig): void {
    if (this.shell.isElectron() && quality.gpuPreference !== 'auto') {
      offlineLogger.info('GPU', `GPU preference updated to ${quality.gpuPreference}`);
    }
  }

  async switchRenderBackend(backendId: RenderBackendId): Promise<void> {
    const store = useAppStore.getState();
    const prevBackendId = store.activeRenderBackendId;
    const resolved = defaultRenderBackendRegistry.selectBestBackend(backendId, store.capabilities);

    if (
      resolved === prevBackendId &&
      (resolved !== 'simrender-shm' || store.simRenderStatus.running)
    ) {
      return;
    }

    if (backendId === 'simrender-shm') {
      if (!store.capabilities.canUseNativeSimRender) {
        store.pushToast('warning', 'SimRender 本地热切需要本地桌面客户端并连接本地引擎');
        return;
      }
      try {
        const res = await this.localEngine.configureSimRender({
          enabled: true,
          width: Math.max(640, window.innerWidth),
          height: Math.max(360, window.innerHeight),
          adapterId: store.renderQuality.selectedAdapterId,
          quality: store.renderQuality,
        });
        store.setSimRenderStatus(res);
        if (res.shmName && this.shell.hasSimRenderShmBridge()) {
          await this.shell.openSimRenderShm(res.shmName, res.width, res.height);
        }
      } catch (err) {
        store.pushToast(
          'error',
          `SimRender 启动失败: ${err instanceof Error ? err.message : String(err)}`,
        );
        return;
      }
    } else if (prevBackendId === 'simrender-shm') {
      if (this.shell.isElectron()) {
        await this.shell.closeSimRenderShm();
      }
      if (this.localEngine.isConnected()) {
        await this.localEngine
          .configureSimRender({ enabled: false, width: 1280, height: 720 })
          .catch(() => {});
      }
    }

    const latestStore = useAppStore.getState();
    if (latestStore.activeRenderBackendId !== resolved) {
      latestStore.setActiveRenderBackendId(resolved);
    }
    offlineLogger.info('RENDER', `Render backend switched -> ${resolved}`);
  }

  async toggleLanWebServer(enabled: boolean): Promise<void> {
    try {
      const status = await this.localEngine.toggleLanWebServer(enabled);
      useAppStore.getState().setLanWebServerStatus(status);
      useAppStore
        .getState()
        .pushToast(
          'success',
          enabled ? `局域网网页共享已开启（端口 ${status.port}）` : '局域网网页共享已关闭',
        );
    } catch (err) {
      useAppStore
        .getState()
        .pushToast(
          'error',
          `局域网服务切换失败: ${err instanceof Error ? err.message : String(err)}`,
        );
    }
  }

  async toggleMcuGdb(boardId: string, enabled: boolean): Promise<void> {
    await this.localEngine.sendRequest('mcu.openOcdToggle', { boardId, enabled }).catch(() => {});
  }

  async restartMcuBoard(boardId: string): Promise<void> {
    await this.localEngine.sendRequest('mcu.resetBoard', { boardId }).catch(() => {});
  }

  async updateSensorsConfig(patch: Partial<SensorsBridgeStatus>): Promise<void> {
    if (this.localEngine.isConnected()) {
      await this.localEngine.sendRequest('sensors.configure', patch).catch(() => {});
    }
  }

  sendVt13Input(vt: Vt13ControlState): void {
    if (this.localEngine.isConnected()) {
      void this.localEngine.sendRequest('mcu.vt13', vt).catch(() => {});
    }
  }

  async refreshLogStats(): Promise<void> {
    try {
      const stats = await offlineLogger.getStats();
      useAppStore.getState().setLogStats(stats);
    } catch {
      // ignore storage stats errors
    }
  }

  async exportDiagnosticLogs(options?: {
    autoDownload?: boolean;
    notifyToast?: boolean;
  }): Promise<{ sizeBytes: number; files: string[]; fileName: string } | null> {
    const autoDownload = options?.autoDownload ?? true;
    const notifyToast = options?.notifyToast ?? true;
    try {
      const engineLogs = this.localEngine.isConnected()
        ? await this.localEngine.requestLogsBundle().catch(() => undefined)
        : undefined;
      const res = await offlineLogger.exportDiagnosticBundle(engineLogs, { autoDownload });
      await this.refreshLogStats();
      if (notifyToast) {
        useAppStore
          .getState()
          .pushToast(
            'success',
            `已导出诊断包 ${res.fileName}（含 ${res.includedFiles.join(', ')}）`,
          );
      }
      return {
        sizeBytes: res.zipBytes.byteLength,
        files: res.includedFiles,
        fileName: res.fileName,
      };
    } catch (err) {
      if (notifyToast) {
        useAppStore
          .getState()
          .pushToast('error', `日志导出失败: ${err instanceof Error ? err.message : String(err)}`);
      }
      return null;
    }
  }

  dispose(): void {
    const fns = this.cleanupFns.splice(0);
    for (const fn of fns) {
      try {
        fn();
      } catch {
        // ignore listener cleanup errors
      }
    }
    this.bound = false;
  }
}
