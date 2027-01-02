import { type MatchSnapshot, type McuBackend, type RemoteRobotPosePayload, type RenderPropState, type SimPropSyncPayload } from '@/contracts';
import { createLanguageTranslator } from '@/i18n';
import { localizeRuntimeError } from '@/i18n/localizeRuntimeError';
import { logUserAction, offlineLogger } from '@/logging';
import type { McuHilStatusPayload } from '@/net';
import { DEFAULT_ROBOT_PARAMETERS } from '@/sim/types';
import { LAUNCHER_FIELDS, resolveWeaponAmmoType } from '@/sim/launcherSettings';
import { supportsRobotMcu, useAppStore } from '@/store';
import { sanitizeMatchSnapshotForRefereeSync } from './RefereeSnapshotForSync';
import type { EngineContext, EngineServiceLifecycle, McuStartPose } from './EngineContext';
import { EngineAssetSyncError } from './EngineAssetBinding';
import { renderPropStateToSimPropSync } from './EngineInput';

const PROP_SYNC_MIN_INTERVAL_MS = 50; // 20 Hz max
const REFEREE_SYNC_MIN_INTERVAL_MS = 100; // 10 Hz max
const DEFAULT_MCU_SUPPLY_VOLTAGE_V = 25.2;
const DEFAULT_MCU_BATTERY_RESISTANCE_MOHM = 40;

export class McuHilClient implements EngineServiceLifecycle {
  constructor(
    private readonly context: EngineContext,
  ) {}

  private activeHilKey: string | null = null;
  private hilSyncSeq = 0;
  private hilStartPending = false;
  private scopeSubscribed = false;
  private updatingPackage = false;
  private mcuSupplyVoltageV = DEFAULT_MCU_SUPPLY_VOLTAGE_V;
  private mcuBatteryResistanceMilliOhm = DEFAULT_MCU_BATTERY_RESISTANCE_MOHM;
  private mcuWheelFriction: number | null = null;
  private mcuSuperCapEnabled = DEFAULT_ROBOT_PARAMETERS.superCapEnabled;
  private mcuMuzzleSpeedRangeMps = DEFAULT_ROBOT_PARAMETERS.projectileSpeedRangeMps;
  private mcuBallisticDispersionDistM = DEFAULT_ROBOT_PARAMETERS.dispersionDistanceM;
  private mcuConfigDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private lastPropSyncMs = 0;
  private lastRemotePosesSyncMs = -Infinity;
  private sentEmptyRemotePoses = false;
  private lastRefereeSyncMs = 0;
  private lastSyncedRefereeStage: number | null = null;
  private lastSyncedRefereeResetSeq: number | null = null;

  onConnected(): void {
    this.reconcileMcuHilLifecycle();
  }

  onDisconnected(): void {
    this.resetOnDisconnect();
  }

  handleMcuHilStatus(status: McuHilStatusPayload | null | undefined): void {
    // An earlier stop may arrive while the same seat is starting again. Only the
    // matching start request can settle that transition.
    if (this.hilStartPending && status?.phase !== 'starting') return;
    this.applyMcuHilStatusToRuntime(status);
  }

  syncRefereeSnapshotIfNeeded(snapshot: MatchSnapshot): boolean {
    if (!this.isMcuHilActive()) return false;
    const forceSync =
      snapshot.stage !== this.lastSyncedRefereeStage ||
      snapshot.resetSequence !== this.lastSyncedRefereeResetSeq;
    return this.syncRefereeSnapshot(snapshot, forceSync);
  }

  resetOnDisconnect(): void {
    this.scopeSubscribed = false;
    this.hilSyncSeq += 1;
    this.hilStartPending = false;
    this.activeHilKey = null;
    this.clearMcuConfigDebounceTimer();
    this.lastPropSyncMs = 0;
    this.lastRefereeSyncMs = 0;
    this.lastSyncedRefereeStage = null;
    this.lastSyncedRefereeResetSeq = null;
    this.resetRemotePoseSync();
  }

  dispose(): void {
    this.syncScopeSubscription();
    this.resetOnDisconnect();
  }

  isMcuHilActive(): boolean {
    return this.activeHilKey !== null && this.context.localEngine.isConnected();
  }

  getMcuSupplyVoltage(): number {
    return this.mcuSupplyVoltageV;
  }

  getMcuBatteryResistanceMilliOhm(): number {
    return this.mcuBatteryResistanceMilliOhm;
  }

  setMcuSupplyVoltage(voltageV: number, options?: { debounceMs?: number }): void {
    this.setMcuElectricalConfig({ supplyVoltageV: voltageV }, options);
  }

  setMcuElectricalConfig(
    patch: {
      supplyVoltageV?: number;
      batteryResistanceMilliOhm?: number;
      wheelFriction?: number;
      superCapEnabled?: boolean;
      muzzleSpeedRangeMps?: number;
      ballisticDispersionDistM?: number;
    },
    options?: { debounceMs?: number },
  ): void {
    let changed = false;
    if (patch.supplyVoltageV !== undefined && Number.isFinite(patch.supplyVoltageV)) {
      const clamped = Math.max(18, Math.min(26, Math.round(patch.supplyVoltageV * 10) / 10));
      if (clamped !== this.mcuSupplyVoltageV) {
        this.mcuSupplyVoltageV = clamped;
        changed = true;
      }
    }
    if (
      patch.batteryResistanceMilliOhm !== undefined &&
      Number.isFinite(patch.batteryResistanceMilliOhm)
    ) {
      const clamped = Math.max(0, Math.min(100, Math.round(patch.batteryResistanceMilliOhm)));
      if (clamped !== this.mcuBatteryResistanceMilliOhm) {
        this.mcuBatteryResistanceMilliOhm = clamped;
        changed = true;
      }
    }
    if (patch.wheelFriction !== undefined && Number.isFinite(patch.wheelFriction)) {
      const clamped = Math.max(0.01, Math.min(3.0, Math.round(patch.wheelFriction * 100) / 100));
      if (clamped !== this.mcuWheelFriction) {
        this.mcuWheelFriction = clamped;
        changed = true;
      }
    }
    if (
      patch.superCapEnabled !== undefined &&
      patch.superCapEnabled !== this.mcuSuperCapEnabled
    ) {
      this.mcuSuperCapEnabled = Boolean(patch.superCapEnabled);
      changed = true;
    }
    if (
      patch.muzzleSpeedRangeMps !== undefined &&
      Number.isFinite(patch.muzzleSpeedRangeMps)
    ) {
      const clamped = Math.max(0, Math.min(5, Math.round(patch.muzzleSpeedRangeMps * 10) / 10));
      if (clamped !== this.mcuMuzzleSpeedRangeMps) {
        this.mcuMuzzleSpeedRangeMps = clamped;
        changed = true;
      }
    }
    if (
      patch.ballisticDispersionDistM !== undefined &&
      Number.isFinite(patch.ballisticDispersionDistM)
    ) {
      const clamped = Math.max(0, Math.min(20, Math.round(patch.ballisticDispersionDistM)));
      if (clamped !== this.mcuBallisticDispersionDistM) {
        this.mcuBallisticDispersionDistM = clamped;
        changed = true;
      }
    }
    if (!changed || this.context.disposed || !this.isMcuHilActive()) return;
    if (!useAppStore.getState().lease.isSelfActiveController) return;

    const delayMs = options?.debounceMs ?? 0;
    this.clearMcuConfigDebounceTimer();
    const applyNow = () => {
      this.mcuConfigDebounceTimer = null;
      if (this.context.disposed || !this.isMcuHilActive()) return;
      if (!useAppStore.getState().lease.isSelfActiveController) return;
      this.context.localEngine.sendMcuUpdateConfig({
        supplyVoltage: this.mcuSupplyVoltageV,
        batteryResistanceMilliOhm: this.mcuBatteryResistanceMilliOhm,
        ...(this.mcuWheelFriction !== null ? { wheelFriction: this.mcuWheelFriction } : {}),
        superCapEnabled: this.mcuSuperCapEnabled,
        muzzleSpeedRangeMps: this.mcuMuzzleSpeedRangeMps,
        ballisticDispersionDistM: this.mcuBallisticDispersionDistM,
      });
    };
    if (delayMs <= 0) {
      applyNow();
    } else {
      this.mcuConfigDebounceTimer = setTimeout(applyNow, delayMs);
    }
  }

  clearMcuConfigDebounceTimer(): void {
    if (this.mcuConfigDebounceTimer !== null) {
      clearTimeout(this.mcuConfigDebounceTimer);
      this.mcuConfigDebounceTimer = null;
    }
  }

  private clearCachedMcuHilPose(): void {
    (this.context.localEngine as { clearLatestMcuHilPose?: () => void }).clearLatestMcuHilPose?.();
  }

  applyMcuHilStatusToRuntime(status: McuHilStatusPayload | null | undefined): void {
    if (!status || this.context.disposed) return;
    const st = useAppStore.getState();
    if (this.activeHilKey && this.activeHilKey !== `${status.arenaId}|${status.profileId}|${status.robotId}|${status.backend}`) return;
    if (!st.lease.isSelfActiveController &&
        (st.controlSource !== 'mcu' || st.screen !== 'arena' || status.robotId !== st.selectedRobotId ||
          status.profileId !== st.selectedProfileId || status.arenaId !== st.arenaId)) return;
    if (Array.isArray(status.boards)) {
      st.setMcuBoards(status.boards);
    }
    // A cold start and a firmware restart both broadcast running=false before the first pose.
    if (status.phase === 'starting') {
      this.resetRemotePoseSync();
      st.setMcuRuntime({
        backend: status.backend ?? undefined, phase: 'starting', rtf: 0, loadPct: -1, systemCpuPct: -1, error: null,
      });
      st.clearOscilloscopeSamples();
      return;
    }
    const rawLoad =
      typeof status.cpuLoadPct === 'number' && Number.isFinite(status.cpuLoadPct)
        ? status.cpuLoadPct
        : typeof status.loadPct === 'number' && Number.isFinite(status.loadPct)
          ? status.loadPct
          : undefined;
    const rawSystemCpu =
      typeof status.systemCpuPct === 'number' && Number.isFinite(status.systemCpuPct)
        ? status.systemCpuPct
        : undefined;

    if (status.running) {
      if (st.controlSource !== 'mcu' || st.screen !== 'arena') return;
      const rtf = Number.isFinite(status.localRobotTimeScale)
        ? Math.max(0, status.localRobotTimeScale)
        : 0;
      st.setMcuRuntime({
        backend: status.backend ?? undefined,
        phase: 'running',
        rtf,
        loadPct: rawLoad ?? st.mcuRuntime.loadPct,
        systemCpuPct: rawSystemCpu ?? st.mcuRuntime.systemCpuPct,
        error: null,
      });
      return;
    }

    this.activeHilKey = null;
    this.clearCachedMcuHilPose();
    if (status.error && status.error.trim().length > 0) {
      st.setMcuRuntime({
        phase: 'error',
        rtf: 0,
        loadPct: -1,
        ...(rawSystemCpu !== undefined ? { systemCpuPct: rawSystemCpu } : {}),
        error: status.error,
      });
    } else {
      st.resetMcuRuntime('idle');
    }
  }

  private dispatchMcuStartHil(desiredKey: string, backend: McuBackend, livePose?: McuStartPose): void {
    const s = useAppStore.getState();
    const seq = ++this.hilSyncSeq;
    this.hilStartPending = true;
    this.lastPropSyncMs = 0;
    this.lastRefereeSyncMs = 0;
    this.lastSyncedRefereeStage = null;
    this.lastSyncedRefereeResetSeq = null;

    this.clearCachedMcuHilPose();
    s.setMcuRuntime({
      phase: 'starting',
      rtf: 0,
      loadPct: -1,
      systemCpuPct: -1,
      error: null,
    });

    logUserAction('mcu.hil.start', {
      arenaId: s.arenaId,
      profileId: s.selectedProfileId,
      robotId: s.selectedRobotId,
    });
    offlineLogger.info(
      'MCU',
      `Starting MCU HIL: backend=${backend} arena=${s.arenaId} profile=${s.selectedProfileId} robotId=${s.selectedRobotId} voltage=${this.mcuSupplyVoltageV}V`,
    );
    const spawnPose = livePose ?? this.context.resolveSpawnPoseFn?.(s.selectedRobotId);
    const spread = this.context.resolveLauncherSpread?.(s.selectedRobotId, s.selectedProfileId);
    const profile = s.robotCatalog.find((r) => r.profileId === s.selectedProfileId);
    const launcher = LAUNCHER_FIELDS[resolveWeaponAmmoType(s.selectedRobotId, profile)];
    this.mcuMuzzleSpeedRangeMps = spread?.projectileSpeedRangeMps ?? DEFAULT_ROBOT_PARAMETERS[launcher.range];
    this.mcuBallisticDispersionDistM = spread?.dispersionDistanceM ?? DEFAULT_ROBOT_PARAMETERS.dispersionDistanceM;
    const poseBridge = this.context.shell.getBridge();
    void this.context.localEngine
      .mcuStartHil({
        ...(poseBridge?.openMcuPoseShm && poseBridge.pollMcuPoseShm && poseBridge.closeMcuPoseShm
          ? { poseShmVersion: 1 } : {}),
        backend,
        arenaId: s.arenaId,
        profileId: s.selectedProfileId,
        robotId: s.selectedRobotId,
        supplyVoltage: this.mcuSupplyVoltageV,
        batteryResistanceMilliOhm: this.mcuBatteryResistanceMilliOhm,
        ...(this.mcuWheelFriction !== null ? { wheelFriction: this.mcuWheelFriction } : {}),
        superCapEnabled: this.mcuSuperCapEnabled,
        muzzleSpeedRangeMps: this.mcuMuzzleSpeedRangeMps,
        ballisticDispersionDistM: this.mcuBallisticDispersionDistM,
        ...(spawnPose ? { spawnPosition: spawnPose.position, spawnYawRad: spawnPose.yawRad } : {}),
        publishHz: 60,
      })
      .then((status) => {
        if (this.context.disposed || seq !== this.hilSyncSeq) return;
        this.hilStartPending = false;
        this.applyMcuHilStatusToRuntime(status);
        if (status?.running && useAppStore.getState().matchSnapshot) {
          this.syncRefereeSnapshot(useAppStore.getState().matchSnapshot!, true);
        } else if (status?.error) {
          offlineLogger.warn('MCU', `MCU HIL start reported error: ${status.error}`);
          const stNow = useAppStore.getState();
          const t = createLanguageTranslator(stNow.language);
          stNow.pushToast(
            'warning',
            t('web.mcuToast.hilStartWarning', localizeRuntimeError(status.error, '请检查固件与桌面端状态', stNow.language)),
            4500,
            'mcu:hil-status',
          );
        }
      })
      .catch((err) => {
        if (this.context.disposed || seq !== this.hilSyncSeq) return;
        this.hilStartPending = false;
        const msg = err instanceof Error ? err.message : String(err);
        offlineLogger.warn('MCU', `mcu.startHil failed: ${msg}`);
        if (this.activeHilKey === desiredKey) {
          this.activeHilKey = null;
        }
        const stNow = useAppStore.getState();
        stNow.setMcuRuntime({
          phase: 'error',
          rtf: 0,
          loadPct: -1,
          error: msg,
        });
        if (err instanceof EngineAssetSyncError) return; // The asset binding already reported this failure.
        const t = createLanguageTranslator(stNow.language);
        stNow.pushToast(
          'error',
          t('web.mcuToast.hilStartFailed', localizeRuntimeError(err, '请确认桌面端运行正常', stNow.language)),
          4800,
          'mcu:hil-status',
        );
      });
  }

  /** Stop only the local seat whose package is being replaced. Resume against the published
   * view, or the restored view if publication failed. A follower must never restart a host. */
  async updateMcuPackage(profile: string, publish: () => Promise<void>): Promise<void> {
    const engine = this.context.localEngine;
    const state = useAppStore.getState();
    if (!this.activeHilKey || state.selectedProfileId !== profile) return publish();
    const lease = engine.getControlLease();
    const connection = engine.getHttpClient();
    const ownsSeat = () => !this.context.disposed && engine.isConnected() && engine.getHttpClient() === connection &&
      engine.getControlLease().isSelfActiveController && engine.getControlLease().leaseEpoch === lease.leaseEpoch;
    if (!ownsSeat()) throw EngineAssetSyncError.lostControl();
    const key = this.activeHilKey;
    const pose = state.mcuRuntime.phase === 'running' ? this.context.resolveLivePoseFn?.(state.selectedRobotId) : null;
    this.updatingPackage = true;
    this.clearMcuConfigDebounceTimer();
    const starting = this.hilStartPending;
    this.hilStartPending = false;
    ++this.hilSyncSeq;
    let stopped = false;
    try {
      const status = await engine.mcuStopHil('robot-package-change');
      if (!ownsSeat()) throw EngineAssetSyncError.lostControl();
      if (status.running || status.phase === 'starting') {
        throw EngineAssetSyncError.notify('单片机仿真仍在运行', 'MCU simulation is still running.');
      }
      stopped = true;
      this.activeHilKey = null;
      this.clearCachedMcuHilPose();
      state.resetMcuRuntime('idle');
      await publish();
    } finally {
      this.updatingPackage = false;
      // Only reset & reconcile when stop succeeded (or control was lost); if `mcuStopHil` failed
      // while the previous HIL process may still be alive, never spawn a duplicate `mcuStartHil`.
      if (stopped) {
        this.reconcileMcuHilLifecycle(pose && ownsSeat() ? { key, pose } : undefined);
      } else if (!ownsSeat()) {
        if (starting && this.activeHilKey) {
          this.activeHilKey = null;
          state.resetMcuRuntime('idle');
        }
        this.reconcileMcuHilLifecycle();
      }
    }
  }

  syncScopeSubscription(): void {
    const s = useAppStore.getState();
    const subscribe = !this.context.disposed && s.screen === 'arena' && s.controlSource === 'mcu' &&
      s.selectedTeam !== 'spectator' && s.selectedRobotId > 0 && s.openOverlays.oscilloscope;
    if (subscribe === this.scopeSubscribed || !this.context.localEngine.isConnected()) return;
    if (this.context.localEngine.sendMcuScopeSubscription(subscribe)) this.scopeSubscribed = subscribe;
  }
  /**
   * Reconciles `mcu.startHil` / `mcu.stopHil` against the live store selection
   * (`screen`, `controlSource`, `arenaId`, `selectedProfileId`, `selectedRobotId`, `localEngineConnected`).
   */

  reconcileMcuHilLifecycle(resume?: { key: string; pose: McuStartPose }): void {
    if (this.context.disposed) return;
    this.syncScopeSubscription();
    if (this.updatingPackage) return;
    const s = useAppStore.getState();
    const [backend] = s.capabilities.availableMcuBackends;
    const canRunHil =
      s.screen === 'arena' &&
      s.controlSource === 'mcu' &&
      s.selectedTeam !== 'spectator' &&
      s.selectedRobotId > 0 &&
      supportsRobotMcu(s.robotCatalog.find(robot => robot.profileId === s.selectedProfileId)) &&
      s.capabilities.localEngineConnected &&
      backend !== undefined &&
      s.lease.isSelfActiveController &&
      this.context.localEngine.isConnected();

    if (canRunHil) {
      const desiredKey = `${s.arenaId}|${s.selectedProfileId}|${s.selectedRobotId}|${backend}`;
      if (this.activeHilKey === desiredKey) return;

      // A viewer taking over the very same seat already has a live session.
      // Keep the running boards and scope timeline until an explicit new selection.
      const adopt = !this.activeHilKey && s.mcuRuntime.backend === backend &&
        (s.mcuRuntime.phase === 'running' || s.mcuRuntime.phase === 'starting');
      this.clearMcuConfigDebounceTimer();
      this.activeHilKey = desiredKey;
      this.resetRemotePoseSync();
      if (!adopt) this.dispatchMcuStartHil(desiredKey, backend, resume?.key === desiredKey ? resume.pose : undefined);
      return;
    }

    if (this.activeHilKey !== null) {
      this.clearMcuConfigDebounceTimer();
      this.activeHilKey = null;
      this.hilStartPending = false;
      const stopSeq = ++this.hilSyncSeq;
      this.lastPropSyncMs = 0;
      this.lastRefereeSyncMs = 0;
      this.lastSyncedRefereeStage = null;
      this.lastSyncedRefereeResetSeq = null;
      if (!s.lease.isSelfActiveController && s.capabilities.localEngineConnected &&
          s.screen === 'arena' && s.controlSource === 'mcu' && s.selectedRobotId > 0) return;
      this.clearCachedMcuHilPose();
      if (s.mcuRuntime.phase !== 'idle') {
        s.resetMcuRuntime('idle');
      }

      if (this.context.localEngine.isConnected() && s.lease.isSelfActiveController) {
        const reason =
          s.screen !== 'arena'
            ? 'left-arena'
            : s.controlSource !== 'mcu'
              ? 'switched-to-direct'
              : 'robot-unassigned';
        logUserAction('mcu.hil.stop', { reason });
        offlineLogger.info('MCU', `Stopping MCU HIL (${reason})`);
        void this.context.localEngine
          .mcuStopHil(reason)
          .then((status) => {
            if (!this.context.disposed && stopSeq === this.hilSyncSeq && status) {
              this.applyMcuHilStatusToRuntime(status);
            }
          })
          .catch(() => {});
      }
    }
  }
  /** Throttled fire-and-forget `sim.propSync` while MCU HIL is active. */

  syncPropState(props: RenderPropState | SimPropSyncPayload, force = false): boolean {
    if (!this.isMcuHilActive()) return false;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (!force && now - this.lastPropSyncMs < PROP_SYNC_MIN_INTERVAL_MS) return false;
    this.lastPropSyncMs = now;
    const payload: SimPropSyncPayload =
      'redBaseHp' in props ? renderPropStateToSimPropSync(props) : props;
    return this.context.localEngine.sendPropSync(payload);
  }
  /** Throttled fire-and-forget `sim.refereeSync` while MCU HIL is active. */

  syncRefereeSnapshot(snapshot: MatchSnapshot, force = false): boolean {
    if (!this.isMcuHilActive()) return false;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (!force && now - this.lastRefereeSyncMs < REFEREE_SYNC_MIN_INTERVAL_MS) return false;
    this.lastRefereeSyncMs = now;
    this.lastSyncedRefereeStage = snapshot.stage;
    this.lastSyncedRefereeResetSeq = snapshot.resetSequence;
    return this.context.localEngine.sendRefereeSync(sanitizeMatchSnapshotForRefereeSync(snapshot));
  }

  private resetRemotePoseSync(): void {
    // Even an empty field must clear stale obstacles on startup, restart or lease handover.
    this.lastRemotePosesSyncMs = -Infinity;
    this.sentEmptyRemotePoses = false;
  }
  /** Throttled fire-and-forget `sim.remotePoses` while MCU HIL is active (remote obstacles + 0x020B sentry ally positions). */

  syncRemotePoses(robots: readonly RemoteRobotPosePayload[], force = false): boolean {
    if (!this.isMcuHilActive()) return false;
    if (!force && !robots.length && this.sentEmptyRemotePoses) return false;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (!force && now - this.lastRemotePosesSyncMs < PROP_SYNC_MIN_INTERVAL_MS) return false;
    if (!this.context.localEngine.sendRemotePoses({ robots: [...robots] })) return false;
    this.lastRemotePosesSyncMs = now;
    this.sentEmptyRemotePoses = !robots.length;
    return true;
  }
}
