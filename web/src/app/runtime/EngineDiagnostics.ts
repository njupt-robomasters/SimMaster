import type { EngineLogsBundleResp, LogLevel } from '@/contracts';
import { resolveLanguagePreference } from '@/i18n';
import { type ExportDiagnosticOptions, logUserAction, offlineLogger } from '@/logging';
import { useAppStore } from '@/store';
import type { EngineContext, EngineServiceLifecycle } from './EngineContext';

export class EngineDiagnostics implements EngineServiceLifecycle {
  constructor(
    private readonly context: EngineContext,
  ) {}

  onConnected(): void {
    offlineLogger.updateEnvironment({ sessionMode: 'local-engine' });
    this.syncLogPolicyToEngine();
  }

  onDisconnected(wasPreviouslyConnected: boolean): void {
    if (wasPreviouslyConnected) {
      offlineLogger.updateEnvironment({ sessionMode: 'web-local' });
    }
  }

  onControlGained(): void {
    this.syncLogPolicyToEngine();
  }

  async initLoggerEnvironment(protocolVersion: string): Promise<void> {
    const store = useAppStore.getState();
    await offlineLogger.init().catch(() => {});
    const persistedLevel = offlineLogger.getLevel();
    if (store.logLevel !== persistedLevel) {
      useAppStore.setState({ logLevel: persistedLevel });
    }
    offlineLogger.updateEnvironment({
      protocolVersion,
      userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : 'unknown',
      platform: this.context.shell.getPlatformLabel(),
      isSecureContext: this.context.shell.isSecureContext(),
      renderBackend: store.activeRenderBackendId,
      gpuName: 'Detecting...',
      sessionMode: 'web-local',
      connectionPath: 'n/a',
      cachedBundlesCount: 0,
    });
    const MATCH_STAGE_NAMES: Readonly<Record<number, string>> = {
      0: 'NotStarted',
      1: 'Preparation',
      2: 'SelfCheck',
      3: 'Countdown5s',
      4: 'InProgress',
      5: 'Settlement',
      6: 'Paused',
    };
    offlineLogger.setRuntimeStateProvider(() => {
      const s = useAppStore.getState();
      const snap = s.matchSnapshot;
      const stats = s.renderStats;
      return {
        screen: s.screen,
        arenaId: s.arenaId,
        venueId: s.venueId,
        selectedProfileId: s.selectedProfileId,
        selectedTeam: s.selectedTeam,
        selectedRobotId: s.selectedRobotId,
        controlSource: s.controlSource,
        cameraMode: s.cameraMode,
        activeRenderBackendId: s.activeRenderBackendId,
        render: {
          backendId: stats.backendId,
          backendBadge: stats.backendBadge,
          gpuName: stats.gpuName,
          contextRevision: s.renderContextRevision,
          fps: stats.fps,
          frameTimeMs: stats.frameTimeMs,
          gpuUtilizationPct: stats.gpuUtilizationPct,
          renderWorkMs: stats.renderWorkMs,
          ...(s.renderStatus.running && {
            adapterFallback: s.renderStatus.adapterFallback,
            rayFallback: s.renderStatus.rayFallback,
          }),
        },
        renderPreset: s.renderQuality.preset,
        matchStage: snap ? (MATCH_STAGE_NAMES[snap.stage] ?? String(snap.stage)) : null,
        matchTimeRemainingSec: snap ? snap.phaseRemainingSeconds : null,
        room: s.currentRoom
          ? {
              roomCode: s.currentRoom.roomCode,
              roomName: s.currentRoom.roomName,
              format: s.currentRoom.format,
              memberCount: s.currentRoom.memberCount,
              hasPassword: s.currentRoom.hasPassword,
            }
          : null,
        localEngineConnected: s.capabilities.localEngineConnected,
        isElectronShell: s.capabilities.isElectronShell,
        mcuPhase: s.mcuRuntime.phase,
        sensorsEnabled: s.sensorsStatus.enabled,
        physicsError: s.physicsError,
      };
    });
    offlineLogger.installGlobalErrorHooks();
    offlineLogger.info('BOOT', 'SimMaster runtime starting');
  }

  syncLogPolicyToEngine(override?: {
    level?: LogLevel;
    maxBytes?: number;
    retentionDays?: number;
  }): boolean {
    if (!this.context.localEngine.isConnected() || this.context.localEngine.isPaired?.()
        || !useAppStore.getState().lease.isSelfActiveController) return false;
    return this.context.localEngine.setLogsPolicy({
      level: override?.level ?? offlineLogger.getLevel(),
      maxTotalBytes: override?.maxBytes ?? offlineLogger.getMaxBytes(),
      retentionDays: override?.retentionDays ?? offlineLogger.getRetentionDays(),
    });
  }

  async refreshLogStats(): Promise<void> {
    try {
      const stats = await offlineLogger.getStats();
      useAppStore.getState().setLogStats(stats);
    } catch (err) {
      offlineLogger.debug('logs.stats', 'Failed to refresh offline log storage stats', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async exportDiagnosticLogs(options?: {
    autoDownload?: boolean;
    notifyToast?: boolean;
  }): Promise<{ sizeBytes: number; files: string[]; fileName: string } | null> {
    const autoDownload = options?.autoDownload ?? true;
    const notifyToast = options?.notifyToast ?? true;
    const isEn = resolveLanguagePreference(useAppStore.getState().language) === 'en-US';
    try {
      if (autoDownload) {
        logUserAction('logs.export', { localEngine: this.context.localEngine.isConnected() });
      }
      const engine = this.context.localEngine;
      let engineLogs: EngineLogsBundleResp | undefined;
      let engineStatus: ExportDiagnosticOptions['engineStatus'];
      if (!engine.isConnected()) engineStatus = 'disconnected';
      else if (engine.isPaired?.()) engineStatus = 'paired';
      else {
        try {
          engineLogs = await engine.requestLogsBundle();
        } catch (error) {
          engineStatus = error instanceof Error && /timed?\s*out/i.test(error.message) ? 'timeout' : 'failed';
        }
      }
      const res = await offlineLogger.exportDiagnosticBundle(engineLogs, { autoDownload, engineStatus });
      await this.refreshLogStats();
      if (notifyToast) {
        const partial = engineStatus === 'failed' || engineStatus === 'timeout';
        const message = partial
          ? (isEn ? 'Diagnostics exported without engine logs' : '已导出诊断包，未能读取引擎日志')
          : (isEn ? 'Diagnostics exported' : '诊断包已导出');
        useAppStore.getState().pushToast(partial ? 'warning' : 'success', message, 3600, 'logs:export');
      }
      return {
        sizeBytes: res.zipBytes.byteLength,
        files: res.includedFiles,
        fileName: res.fileName,
      };
    } catch (err) {
      offlineLogger.error('LOGS', 'Diagnostic export failed', err);
      if (notifyToast) {
        useAppStore
          .getState()
          .pushToast('error', isEn ? 'Diagnostic export failed' : '诊断包导出失败', 4200, 'logs:export');
      }
      return null;
    }
  }
}
