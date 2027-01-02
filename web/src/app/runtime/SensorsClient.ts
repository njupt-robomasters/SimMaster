import { type SensorsBridgeStatus, type SensorsWslListResponse } from '@/contracts';
import { createLanguageTranslator } from '@/i18n';
import { logUserAction, offlineLogger } from '@/logging';
import { useAppStore } from '@/store';
import type { SensorPendingAction, SensorPeripheralKey } from '@/store/types';
import { patchUserPreferences, readUserPreferences, type PersistedAlgorithmPeripheralsPrefs } from '../UserPreferencesStore';
import { buildSensorToggleToast } from '../sensorToggleFeedback';
import type { EngineContext, EngineServiceLifecycle, EngineWelcomeContext } from './EngineContext';
import { normalizeCameraLiveSettings } from './CameraSettings';

export class SensorsClient implements EngineServiceLifecycle {
  constructor(
    private readonly context: EngineContext,
  ) {}

  private wslListFetchedForConnection = false;
  private wslListResolvedForConnection = false;
  private autoMountedVisionLidarKey: string | null = null;
  private autoMountedSerialKey: string | null = null;
  private lastAppliedCameraLiveRevision = 0;
  private lastAppliedCameraLiveSignature = '';
  private readonly sensorConfigSeq: Record<SensorPeripheralKey, number> = {
    serial: 0,
    camera: 0,
    mid360: 0,
  };

  onConnected(welcome: EngineWelcomeContext): void {
    this.wslListResolvedForConnection = false;
    this.autoMountedVisionLidarKey = null;
    this.autoMountedSerialKey = null;
    if (welcome.sensors) {
      this.syncCameraLiveSettingsFromEngine(welcome.sensors);
    }
    if (!this.wslListFetchedForConnection) {
      this.wslListFetchedForConnection = true;
      void this.refreshWslDistros();
    }
    this.reconcileSavedPeripheralsAutoMount();
  }

  onDisconnected(): void {
    this.resetOnDisconnect();
  }

  resetOnDisconnect(): void {
    this.wslListFetchedForConnection = false;
    this.wslListResolvedForConnection = false;
    this.autoMountedVisionLidarKey = null;
    this.autoMountedSerialKey = null;
    this.lastAppliedCameraLiveRevision = 0;
    this.lastAppliedCameraLiveSignature = '';
    // Bump sequence numbers so any in-flight `sensors.configure` from the dropped connection
    // cannot emit stale toasts or clobber pending state on a subsequent connection.
    this.sensorConfigSeq.serial += 1;
    this.sensorConfigSeq.camera += 1;
    this.sensorConfigSeq.mid360 += 1;
  }

  dispose(): void {
    this.resetOnDisconnect();
    useAppStore.getState().clearSensorsPending();
  }

  /** Fetches available WSL2 distros from local engine and populates `sensorsStatus`. */

  async refreshWslDistros(): Promise<SensorsWslListResponse | null> {
    if (!this.context.localEngine.isConnected()) return null;
    try {
      const res = await this.context.localEngine.sensorsWslList();
      if (this.context.disposed) return res;
      const distros = Array.isArray(res?.distros) ? res.distros : [];
      const st = useAppStore.getState();
      const savedDistro = readUserPreferences().algorithmPeripherals?.selectedWslDistro?.trim() || '';
      const selected =
        (savedDistro && distros.includes(savedDistro) ? savedDistro : '') ||
        (typeof res?.selectedDistro === 'string' && res.selectedDistro.trim().length > 0
          ? res.selectedDistro.trim()
          : '') ||
        st.sensorsStatus.selectedWslDistro ||
        distros[0] ||
        '';
      st.patchSensorsStatus({
        availableWslDistros: distros,
        ...(selected ? { selectedWslDistro: selected } : {}),
      });
      return res;
    } catch {
      return null;
    } finally {
      if (!this.context.disposed && this.context.localEngine.isConnected()) {
        this.wslListResolvedForConnection = true;
        this.reconcileSavedPeripheralsAutoMount();
      }
    }
  }
  /**
   * One-way back-propagation from external GenICam / UVC device register updates (`sensors.status`)
   * into the live industrial camera `aimbotImaging` parameters without ever bouncing back `sensors.configure`.
   */

  syncCameraLiveSettingsFromEngine(sensors: SensorsBridgeStatus): void {
    const live = sensors.cameraLiveSettings;
    if (!live) return;
    const norm = normalizeCameraLiveSettings(live);
    if (norm.revision <= 0) return;

    const sig = `${norm.width}x${norm.height}@${norm.frameRate}|${norm.exposureMs}|${norm.gainDb}|${norm.autoExposure ? 1 : 0}|${norm.streaming ? 1 : 0}`;
    if (
      norm.revision <= this.lastAppliedCameraLiveRevision &&
      sig === this.lastAppliedCameraLiveSignature
    ) {
      return;
    }

    this.lastAppliedCameraLiveRevision = Math.max(this.lastAppliedCameraLiveRevision, norm.revision);
    this.lastAppliedCameraLiveSignature = sig;

    useAppStore.getState().applyCameraLiveImaging({
      exposureMs: norm.exposureMs,
      gainDb: norm.gainDb,
      autoExposure: norm.autoExposure,
      exposureEv: norm.exposureEv,
    });
  }

  private persistAlgorithmPeripheralsPatch(patch: Partial<SensorsBridgeStatus>): void {
    const prefPatch: PersistedAlgorithmPeripheralsPrefs = {};
    if (patch.cdcSerialEnabled !== undefined) prefPatch.cdcSerialEnabled = patch.cdcSerialEnabled;
    if (patch.enabled !== undefined) prefPatch.cameraEnabled = patch.enabled;
    if (patch.mid360UdpEnabled !== undefined) prefPatch.mid360UdpEnabled = patch.mid360UdpEnabled;
    if (patch.cameraMode !== undefined) prefPatch.cameraMode = patch.cameraMode;
    if (patch.cameraWidth !== undefined) prefPatch.cameraWidth = patch.cameraWidth;
    if (patch.cameraHeight !== undefined) prefPatch.cameraHeight = patch.cameraHeight;
    if (patch.cameraFps !== undefined) prefPatch.cameraFps = Math.round(patch.cameraFps);
    if (patch.selectedWslDistro !== undefined && patch.selectedWslDistro.trim().length > 0) {
      prefPatch.selectedWslDistro = patch.selectedWslDistro.trim();
    }
    if (Object.keys(prefPatch).length > 0) {
      patchUserPreferences({ algorithmPeripherals: prefPatch });
    }
  }
  /**
   * Automatically attempts to mount peripherals whose last saved user preference is ON once their
   * runtime dependencies are available (arena + MCU mode + engine + WSL distro; MCU running for serial).
   * Fresh/default users have all 3 OFF and never trigger auto-mount.
   */

  reconcileSavedPeripheralsAutoMount(): void {
    if (this.context.disposed || !this.context.localEngine.isConnected()) return;
    const s = useAppStore.getState();
    const inMcuArena =
      s.screen === 'arena' &&
      s.controlSource === 'mcu' &&
      s.selectedTeam !== 'spectator' &&
      s.selectedRobotId > 0;

    if (!inMcuArena) {
      this.autoMountedVisionLidarKey = null;
      this.autoMountedSerialKey = null;
      return;
    }

    if (
      !s.capabilities.localEngineConnected ||
      !s.capabilities.canBridgeWslSensors ||
      !s.lease.isSelfActiveController
    ) {
      return;
    }

    const osPlatform =
      typeof this.context.localEngine.getSnapshot === 'function'
        ? this.context.localEngine.getSnapshot()?.osPlatform
        : null;
    if (osPlatform === 'windows') {
      if (!this.wslListResolvedForConnection) return;
      if (s.sensorsStatus.availableWslDistros.length === 0) return;
    }

    const saved = readUserPreferences().algorithmPeripherals;
    const wantSerial =
      saved?.cdcSerialEnabled !== undefined
        ? saved.cdcSerialEnabled
        : Boolean(s.sensorsStatus.savedCdcSerialEnabled);
    const wantCamera =
      saved?.cameraEnabled !== undefined
        ? saved.cameraEnabled
        : Boolean(s.sensorsStatus.savedCameraEnabled);
    const wantLidar =
      saved?.mid360UdpEnabled !== undefined
        ? saved.mid360UdpEnabled
        : Boolean(s.sensorsStatus.savedMid360UdpEnabled);

    if (!wantSerial && !wantCamera && !wantLidar) {
      return;
    }

    const savedDistro = saved?.selectedWslDistro?.trim() || '';
    const validSavedDistro =
      savedDistro && s.sensorsStatus.availableWslDistros.includes(savedDistro)
        ? savedDistro
        : undefined;
    const sessionKey = `${this.context.engineConnectionSeq}|${s.arenaId}|${s.selectedProfileId}|${s.selectedRobotId}`;

    if (this.autoMountedVisionLidarKey !== sessionKey) {
      this.autoMountedVisionLidarKey = sessionKey;
      const patch: Partial<SensorsBridgeStatus> = {};
      if (wantCamera && !s.sensorsStatus.enabled && !s.sensorsPending.camera) {
        patch.enabled = true;
        if (saved?.cameraMode) patch.cameraMode = saved.cameraMode;
        if (saved?.cameraWidth) patch.cameraWidth = saved.cameraWidth;
        if (saved?.cameraHeight) patch.cameraHeight = saved.cameraHeight;
        if (saved?.cameraFps) patch.cameraFps = saved.cameraFps;
      }
      if (wantLidar && !s.sensorsStatus.mid360UdpEnabled && !s.sensorsPending.mid360) {
        patch.mid360UdpEnabled = true;
      }
      if (Object.keys(patch).length > 0) {
        if (validSavedDistro) patch.selectedWslDistro = validSavedDistro;
        void this.updateSensorsConfig(patch, { persist: false, emitToasts: true }).catch(() => {});
      }
    }

    if (s.mcuRuntime.phase === 'running' && this.autoMountedSerialKey !== sessionKey) {
      this.autoMountedSerialKey = sessionKey;
      if (
        wantSerial &&
        !s.sensorsStatus.cdcSerialEnabled &&
        !s.sensorsStatus.cdcSerialAttached &&
        !s.sensorsPending.serial
      ) {
        const patch: Partial<SensorsBridgeStatus> = {
          cdcSerialEnabled: true,
          ...(validSavedDistro ? { selectedWslDistro: validSavedDistro } : {}),
        };
        void this.updateSensorsConfig(patch, { persist: false, emitToasts: true }).catch(() => {});
      }
    }
  }

  async updateSensorsConfig(
    patch: Partial<SensorsBridgeStatus>,
    options?: { persist?: boolean; emitToasts?: boolean },
  ): Promise<SensorsBridgeStatus | null> {
    const detail: Record<string, unknown> = {};
    if (patch.enabled !== undefined) detail.enabled = patch.enabled;
    if (patch.mid360UdpEnabled !== undefined) detail.mid360UdpEnabled = patch.mid360UdpEnabled;
    if (patch.cdcSerialEnabled !== undefined) detail.cdcSerialEnabled = patch.cdcSerialEnabled;
    if (patch.cameraMode !== undefined) detail.cameraMode = patch.cameraMode;
    if (Object.keys(detail).length > 0) {
      logUserAction('sensors.configure', detail);
    }

    if (options?.persist !== false) {
      this.persistAlgorithmPeripheralsPatch(patch);
    }

    const tracked: Array<{ key: SensorPeripheralKey; target: boolean; seq: number }> = [];
    const trackToggle = (key: SensorPeripheralKey, target: boolean | undefined) => {
      if (target === undefined) return;
      const action: SensorPendingAction = target ? 'mounting' : 'unmounting';
      const seq = ++this.sensorConfigSeq[key];
      tracked.push({ key, target, seq });
      useAppStore.getState().setSensorPending(key, action);
    };
    trackToggle('serial', patch.cdcSerialEnabled);
    trackToggle('camera', patch.enabled);
    trackToggle('mid360', patch.mid360UdpEnabled);

    if (!this.context.localEngine.isConnected()) {
      for (const item of tracked) {
        if (this.sensorConfigSeq[item.key] === item.seq) {
          useAppStore.getState().setSensorPending(item.key, null);
        }
      }
      return null;
    }

    let settledStatus: SensorsBridgeStatus | null = null;
    let failure: unknown = null;
    try {
      // WSL2 auto-mount / reverse USB-IP attach may take up to 25s on cold boot; use 30s timeout.
      settledStatus = await this.context.localEngine.sendRequest<
        Partial<SensorsBridgeStatus>,
        SensorsBridgeStatus
      >('sensors.configure', patch, 30_000);
      return settledStatus;
    } catch (err) {
      failure = err;
      offlineLogger.warn(
        'SENSORS',
        `sensors.configure failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw err;
    } finally {
      const freshItems: Array<{ key: SensorPeripheralKey; target: boolean; seq: number }> = [];
      for (const item of tracked) {
        if (this.sensorConfigSeq[item.key] === item.seq) {
          useAppStore.getState().setSensorPending(item.key, null);
          if (!this.context.disposed) {
            freshItems.push(item);
          }
        }
      }
      if (options?.emitToasts && freshItems.length > 0 && !this.context.disposed) {
        const st = useAppStore.getState();
        const t = createLanguageTranslator(st.language);
        const latestStatus = settledStatus ?? st.sensorsStatus;
        for (const item of freshItems) {
          const toast = buildSensorToggleToast(item.key, item.target, latestStatus, failure, t, st.language);
          st.pushToast(toast.kind, toast.message, toast.durationMs, toast.dedupeKey);
        }
      }
    }
  }

}
