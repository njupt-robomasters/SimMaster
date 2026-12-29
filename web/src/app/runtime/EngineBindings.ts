import { DEFAULT_WEB_CAPABILITIES, type EngineCapabilities, type RenderBackendId } from '@/contracts';
import { resolveLanguagePreference } from '@/i18n';
import { localizeRuntimeError } from '@/i18n/localizeRuntimeError';
import { offlineLogger } from '@/logging';
import type { LocalEngineClient } from '@/net';
import { setDefaultRenderEngineTransport } from '@/render/RenderShmBackend';
import { selectSessionMcuBackend, useAppStore } from '@/store';
import type { ExtendedDesktopBridge } from './EngineContext';
import type { EngineContext } from './EngineContext';
import type { McuHilClient } from './McuHilClient';
import type { SensorsClient } from './SensorsClient';
import type { EngineConnection } from './EngineConnection';
import type { ShellBridge } from './ShellBridge';
import type { GpuSelection } from './GpuSelection';
import type { RenderSwitch } from './RenderSwitch';
import type { EngineDiagnostics } from './EngineDiagnostics';

export class EngineBindings {
  constructor(
    private readonly context: EngineContext,
    private readonly desktop: ShellBridge,
    private readonly gpu: GpuSelection,
    private readonly connection: EngineConnection,
    private readonly sensors: SensorsClient,
    private readonly render: RenderSwitch,
    private readonly diagnostics: EngineDiagnostics,
    private readonly hil: McuHilClient,
  ) {}

  private cleanupFns: Array<() => void> = [];
  private wasEngineConnected = false;
  private wslListFetchedForConnection = false;
  private bound = false;

  bind(): void {
    if (this.bound) return;
    this.bound = true;
    this.context.disposed = false;
    if (typeof this.context.localEngine.sendRequest === 'function') {
      setDefaultRenderEngineTransport(this.context.localEngine);
    }

    const store = useAppStore.getState();
    store.registerCommands({
      launchLocalEngine: () => this.desktop.launchLocalEngine(),
      switchToDesktop: () => this.desktop.switchToDesktop(),
      wakeupLocalEngine: () => this.desktop.wakeupLocalEngine(),
      reclaimFromDesktop: () => this.desktop.reclaimFromDesktop(),
      cancelDesktopHandoff: () => this.desktop.cancelDesktopHandoff(),
      checkDesktopUpdates: () => this.desktop.checkDesktopUpdates(),
      downloadAndInstallDesktopUpdate: () => this.desktop.downloadAndInstallDesktopUpdate(),
      openDesktopManualDownload: (url) => this.desktop.openManualDownload(url),
      restartDesktopForGpuChange: () => this.gpu.restartDesktopForGpuChange(),
    });

    // 1. Desktop shell capability detection, GPU list enumeration, updater & deep links
    if (this.context.shell.isElectron()) {
      store.setCapabilities({
        ...DEFAULT_WEB_CAPABILITIES,
        ...store.capabilities,
        isElectronShell: true,
        hasWebGpu: this.context.shell.hasWebGpu(),
        isSecureContext: this.context.shell.isSecureContext(),
      });

      const unsubDeepLink = this.context.shell.subscribeDeepLinks((dl) => {
        offlineLogger.info('DESKTOP', 'Deep link received');
        const rawCode = dl.params?.code ?? (dl as unknown as { code?: string | null }).code ?? '';
        const normalizedCode = rawCode.trim().toUpperCase();
        if (dl.action === 'join' && normalizedCode) {
          useAppStore.getState().requestMultiplayerEntry();
          this.context.onDeepLinkJoinCode?.(normalizedCode);
        }
      });
      if (unsubDeepLink) this.cleanupFns.push(unsubDeepLink);

      const rawBridge = this.context.shell.getBridge() as ExtendedDesktopBridge | undefined;
      if (rawBridge?.onUpdateState) {
        const unsubUpdate = rawBridge.onUpdateState((nextState) => {
          if (this.context.disposed || !nextState) return;
          this.desktop.applyDesktopUpdateStateFromShell(nextState);
        });
        this.cleanupFns.push(unsubUpdate);
      }
      if (rawBridge?.getUpdateState) {
        void rawBridge
          .getUpdateState()
          .then((initialState) => {
            if (this.context.disposed || !initialState) return;
            this.desktop.applyDesktopUpdateStateFromShell(initialState);
          })
          .catch(() => {});
      }
      if (rawBridge?.onEngineEndpoint) {
        const unsubEndpoint = rawBridge.onEngineEndpoint((ep) => {
          if (this.context.disposed) return;
          if (typeof ep?.port === 'number' && ep.port > 0 && ep.ready) {
            this.context.localEngine.setToken?.(ep.token);
            this.connection.knownReadyEnginePort = ep.port;
            if (this.context.localEngine.isConnected()) return;
            if (this.connection.isEngineConnectedOrConnecting()) {
              // Preserve ready notification while an in-flight probe/connect settles.
              this.connection.pendingReadyEndpointPort = ep.port;
              return;
            }
            this.connection.pendingReadyEndpointPort = null;
            this.connection.clearRetryTimer();
            void this.connection.connectToReadyEnginePort(ep.port);
          }
        });
        this.cleanupFns.push(unsubEndpoint);
      }
      // Flush any cold-start deep links, handoffs, and update state only AFTER listeners are registered.
      rawBridge?.notifyRendererReady?.();
    }

    void this.context.shell.queryGpuInfo().then((gpuInfo) => {
      if (this.context.disposed) return;
      const s = useAppStore.getState();
      s.setAvailableGpus(gpuInfo.adapters);
      const syncedPref = gpuInfo.currentPreference ?? s.renderQuality.gpuPreference;
      const syncedAdapter =
        gpuInfo.selectedAdapterId !== undefined
          ? gpuInfo.selectedAdapterId
          : s.renderQuality.selectedAdapterId;
      // Record persisted Electron GPU settings BEFORE patching store so hydration never triggers a restart notice.
      this.gpu.bootElectronGpuPref = syncedPref;
      this.gpu.bootElectronAdapterId = syncedAdapter;
      this.gpu.appliedElectronGpuPref = syncedPref;
      this.gpu.appliedElectronAdapterId = syncedAdapter;
      this.gpu.gpuInfoSynced = true;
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
    const unsubEngine = this.context.localEngine.subscribe((snap) => {
      const s = useAppStore.getState();
      if (snap.lastError === 'ENGINE_UPGRADE_REQUIRED') {
        if (s.desktopHandoffState.status === 'requesting' || s.desktopHandoffState.status === 'not-installed-fallback') this.desktop.reclaimFromDesktop();
        this.connection.clearRetryTimer();
        s.pushToast('warning', resolveLanguagePreference(s.language) === 'en-US' ? 'Update the local engine' : '请升级本地引擎', 4500, 'engine:api');
      }
      if (snap.status === 'connected') {
        this.connection.clearRetryTimer();
        this.connection.pendingReadyEndpointPort = null;
        if (typeof snap.connectedPort === 'number' && snap.connectedPort > 0) {
          this.connection.knownReadyEnginePort = snap.connectedPort;
        }
        if (!this.wasEngineConnected) {
          this.wasEngineConnected = true;
          this.context.engineConnectionSeq += 1;
          this.sensors.wslListResolvedForConnection = false;
          this.sensors.autoMountedVisionLidarKey = null;
          this.sensors.autoMountedSerialKey = null;
          const mergedCaps: EngineCapabilities = {
            ...snap.capabilities,
            isElectronShell: this.context.shell.isElectron() || snap.capabilities.isElectronShell,
            hasWebGpu: this.context.shell.hasWebGpu(),
            isSecureContext: this.context.shell.isSecureContext(),
          };
          s.applyEngineWelcome({
            protocolVersion: 1,
            engineVersion: snap.engineVersion ?? '',
            engineApiVersion: snap.engineApiVersion ?? 0,
            hostMode: snap.hostMode ?? 'standalone',
            enginePid: snap.enginePid ?? 0,
            osPlatform: snap.osPlatform ?? 'windows',
            ...(snap.systemUserName ? { systemUserName: snap.systemUserName } : {}),
            capabilities: mergedCaps,
            lease: snap.lease,
            gpus: snap.gpus.length > 0 ? snap.gpus : s.availableGpus,
            render: snap.render ?? {
              available: false,
              running: false,
              shmName: '',
              width: 0,
              height: 0,
              backendName: 'Render',
              activeGpu: '',
            },
            sensors: snap.sensors ?? s.sensorsStatus,
            mcuBoards: snap.mcuBoards,
          });
          if (snap.sensors) {
            this.sensors.syncCameraLiveSettingsFromEngine(snap.sensors);
          }
          if (mergedCaps.canUseNativeRender && snap.lease.isSelfActiveController && this.context.shell.hasRenderShmBridge()) {
            void this.render.restoreNativeRender(snap.render);
          }
          offlineLogger.updateEnvironment({ sessionMode: 'local-engine' });
          this.diagnostics.syncLogPolicyToEngine();
          if (snap.hostMode === 'standalone') {
            if (s.desktopHandoffState.status === 'requesting' || s.desktopHandoffState.status === 'not-installed-fallback') this.desktop.reclaimFromDesktop();
          }
          if (!this.wslListFetchedForConnection) {
            this.wslListFetchedForConnection = true;
            void this.sensors.refreshWslDistros();
          }
          this.hil.reconcileMcuHilLifecycle();
          this.sensors.reconcileSavedPeripheralsAutoMount();
        } else if (
          snap.lease.leaseEpoch !== s.lease.leaseEpoch ||
          snap.lease.activeControllerClientId !== s.lease.activeControllerClientId ||
          snap.lease.isSelfActiveController !== s.lease.isSelfActiveController ||
          snap.lease.connectedClientsCount !== s.lease.connectedClientsCount
        ) {
          s.setLease(snap.lease);
        }
      } else if (snap.status === 'disconnected') {
        const wasPreviouslyConnected = this.wasEngineConnected;
        this.wasEngineConnected = false;
        this.hil.scopeSubscribed = false;
        this.wslListFetchedForConnection = false;
        this.sensors.wslListResolvedForConnection = false;
        this.sensors.autoMountedVisionLidarKey = null;
        this.sensors.autoMountedSerialKey = null;
        this.hil.hilSyncSeq++;
        this.hil.hilStartPending = false;
        this.hil.activeHilKey = null;
        this.hil.clearMcuConfigDebounceTimer();
        this.hil.lastPropSyncMs = 0;
        this.hil.lastRefereeSyncMs = 0;
        this.hil.lastSyncedRefereeStage = null;
        this.hil.lastSyncedRefereeResetSeq = null;
        this.render.openedShmKey = null;
        this.sensors.lastAppliedCameraLiveRevision = 0;
        this.sensors.lastAppliedCameraLiveSignature = '';
        if (s.capabilities.localEngineConnected) {
          s.clearLocalEngineConnection();
          offlineLogger.updateEnvironment({ sessionMode: 'web-local' });
        }
        if (!this.context.disposed && this.context.shell.isElectron()) {
          if (this.connection.pendingReadyEndpointPort !== null) {
            this.connection.schedulePendingReadyEndpointDrain();
          } else if (wasPreviouslyConnected) {
            this.connection.scheduleElectronReconnectAfterDisconnect();
          }
        }
      }
    });
    this.cleanupFns.push(unsubEngine);

    // 3. Engine state pushes (MCU telemetry, sensors, Electron SHM surface)
    const unsubPush = this.context.localEngine.onStatePush((push) => {
      const s = useAppStore.getState();
      if (push.systemUserName) s.setDesktopSystemUsername(push.systemUserName);
      if (push.mcuBoards) s.setMcuBoards(push.mcuBoards);
      if (push.sensors) {
        s.setSensorsStatus(push.sensors);
        this.sensors.syncCameraLiveSettingsFromEngine(push.sensors);
      }
      if (push.render) {
        s.setRenderStatus(push.render);
        if (
          !this.render.renderSwitchInFlight &&
          s.activeRenderBackendId === 'render-shm' &&
          push.render.running &&
          push.render.shmName &&
          this.context.shell.hasRenderShmBridge()
        ) {
          const w = push.render.width || 1280;
          const h = push.render.height || 720;
          const nextKey = `${push.render.shmName}|${w}|${h}`;
          if (nextKey !== this.render.openedShmKey) {
            this.render.openedShmKey = nextKey;
            void this.context.shell
              .openRenderShm(push.render.shmName, w, h)
              .then((res) => {
                if (res && !res.ok && this.render.openedShmKey === nextKey) {
                  this.render.openedShmKey = null;
                }
              })
              .catch(() => {
                if (this.render.openedShmKey === nextKey) this.render.openedShmKey = null;
              });
          }
        } else if (!push.render.running) {
          this.render.openedShmKey = null;
          if (
            !this.render.intentionalRenderStop &&
            !this.render.renderSwitchInFlight &&
            s.activeRenderBackendId === 'render-shm'
          ) {
            if (this.context.shell.isElectron()) {
              void this.context.shell.closeRenderShm();
            }
            const fallbackBackend: RenderBackendId =
              this.render.lastNonNativeRenderBackendId ??
              (s.capabilities.hasWebGpu ? 'three-webgpu' : 'three-webgl2');
            s.setActiveRenderBackendId(fallbackBackend);
            s.pushToast('error', '光追渲染器异常退出，已切回浏览器 GPU 渲染', 4800, 'render:native-status');
          }
        }
      }
    });
    this.cleanupFns.push(unsubPush);

    // 4. Live MCU HIL status notifications
    const unsubHilStatus = this.context.localEngine.onMcuHilStatus((status) => {
      // An earlier stop may arrive while the same seat is starting again. Only the
      // matching start request can settle that transition.
      if (this.hil.hilStartPending && status.phase !== 'starting') return;
      this.hil.applyMcuHilStatusToRuntime(status);
    });
    this.cleanupFns.push(unsubHilStatus);

    // 5. Subscribe to store controlSource / robot / profile / arena / connection / referee state
    const unsubStore = useAppStore.subscribe((state, prevState) => {
      if (this.context.disposed) return;
      const hilInputsChanged =
        state.controlSource !== prevState.controlSource ||
        state.screen !== prevState.screen ||
        state.selectedTeam !== prevState.selectedTeam ||
        state.selectedRobotId !== prevState.selectedRobotId ||
        state.selectedProfileId !== prevState.selectedProfileId ||
        state.arenaId !== prevState.arenaId ||
        state.capabilities.localEngineConnected !== prevState.capabilities.localEngineConnected ||
        state.mcuBackend !== prevState.mcuBackend ||
        (state.mcuRuntime.phase === 'starting' && !state.mcuRuntime.backend &&
          selectSessionMcuBackend(state) !== selectSessionMcuBackend(prevState)) ||
        state.capabilities.availableMcuBackends.length !== prevState.capabilities.availableMcuBackends.length ||
        state.lease.isSelfActiveController !== prevState.lease.isSelfActiveController;

      if (hilInputsChanged) {
        this.hil.reconcileMcuHilLifecycle();
      }

      if (!hilInputsChanged && state.openOverlays.oscilloscope !== prevState.openOverlays.oscilloscope) {
        this.hil.syncScopeSubscription();
      }

      const sensorsAutoMountInputsChanged =
        hilInputsChanged ||
        state.capabilities.canBridgeWslSensors !== prevState.capabilities.canBridgeWslSensors ||
        state.mcuRuntime.phase !== prevState.mcuRuntime.phase;
      if (sensorsAutoMountInputsChanged) {
        this.sensors.reconcileSavedPeripheralsAutoMount();
      }

      if (
        this.hil.isMcuHilActive() &&
        state.matchSnapshot &&
        state.matchSnapshot !== prevState.matchSnapshot
      ) {
        const forceSync =
          state.matchSnapshot.stage !== this.hil.lastSyncedRefereeStage ||
          state.matchSnapshot.resetSequence !== this.hil.lastSyncedRefereeResetSeq;
        this.hil.syncRefereeSnapshot(state.matchSnapshot, forceSync);
      }
    });
    this.cleanupFns.push(unsubStore);
  }

  async requestControlTakeover(): Promise<void> {
    try {
      await this.context.localEngine.requestTakeover('User requested seamless takeover');
      useAppStore
        .getState()
        .pushToast('success', '已无缝接管桌面端会话', 3200, 'engine:takeover');
    } catch (err) {
      useAppStore
        .getState()
        .pushToast('error', `接管失败：${localizeRuntimeError(err, '请稍后重试')}`, 4200, 'engine:takeover');
    }
  }

  sendPlayerAction(action: string, amount?: number, robotId?: number): boolean {
    if (!this.context.localEngine.isConnected()) return false;
    const resolvedRobotId = robotId ?? useAppStore.getState().selectedRobotId;
    const spawnPose =
      action === 'return-to-spawn' && resolvedRobotId > 0
        ? this.context.resolveSpawnPoseFn?.(resolvedRobotId) ?? null
        : null;
    return this.context.localEngine.sendPlayerAction(action, amount, robotId, spawnPose);
  }

  sendRefereeCommand(action: string, targetId?: number, value?: number): boolean {
    if (!this.context.localEngine.isConnected()) return false;
    const normalized = action.trim().toLowerCase();
    const isSpawnReset =
      normalized === 'reset' ||
      normalized === 'reset_match' ||
      normalized === 'reset-match' ||
      normalized === 'reset_robot' ||
      normalized === 'reset-robot' ||
      normalized === 'teleport_spawn' ||
      normalized === 'teleport-spawn';
    const localRobotId = useAppStore.getState().selectedRobotId;
    const spawnRobotId =
      normalized === 'reset' || normalized === 'reset_match' || normalized === 'reset-match'
        ? localRobotId
        : (targetId ?? localRobotId);
    const spawnPose =
      isSpawnReset && spawnRobotId > 0
        ? this.context.resolveSpawnPoseFn?.(spawnRobotId) ?? null
        : null;
    return this.context.localEngine.sendRefereeCommand(action, targetId, value, spawnPose);
  }

  dispose(): void {
    this.context.disposed = true;
    this.hil.syncScopeSubscription();
    this.hil.scopeSubscribed = false;
    this.wasEngineConnected = false;
    this.connection.knownReadyEnginePort = null;
    this.connection.pendingReadyEndpointPort = null;
    this.connection.pendingReadyDrainScheduled = false;
    this.connection.reconnectAfterDisconnectScheduled = false;
    this.gpu.gpuInfoSynced = false;
    this.gpu.bootElectronGpuPref = null;
    this.gpu.bootElectronAdapterId = null;
    this.gpu.appliedElectronGpuPref = null;
    this.gpu.appliedElectronAdapterId = null;
    this.hil.activeHilKey = null;
    this.wslListFetchedForConnection = false;
    this.sensors.wslListResolvedForConnection = false;
    this.sensors.autoMountedVisionLidarKey = null;
    this.sensors.autoMountedSerialKey = null;
    this.desktop.parkedAudioByHandoff = false;
    this.render.openedShmKey = null;
    this.render.renderSwitchEpoch += 1;
    this.render.renderAbortController?.abort();
    this.render.renderAbortController = null;
    this.render.renderSwitchInFlight = false;
    this.render.intentionalRenderStop = false;
    this.render.pendingRenderStopPromise = null;
    this.desktop.manualUpdateCheckInFlight = false;
    this.sensors.lastAppliedCameraLiveRevision = 0;
    this.sensors.lastAppliedCameraLiveSignature = '';
    this.sensors.sensorConfigSeq = { serial: 0, camera: 0, mid360: 0 };
    useAppStore.getState().clearSensorsPending();
    useAppStore.getState().setRenderStarting(false);
    setDefaultRenderEngineTransport(null);
    this.connection.clearRetryTimer();
    this.desktop.clearHandoffTimeoutTimer();
    this.hil.clearMcuConfigDebounceTimer();
    for (const cancel of Array.from(this.connection.activeEnsureCancels)) {
      cancel();
    }
    this.connection.activeEnsureCancels.clear();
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
