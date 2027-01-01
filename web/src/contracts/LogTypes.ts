export type LogLevel = 'Error' | 'Warn' | 'Info' | 'Debug';

export const LOG_LEVEL_WEIGHT: Record<LogLevel, number> = {
  Error: 0,
  Warn: 1,
  Info: 2,
  Debug: 3,
};

export interface LogRecord {
  id?: number;
  timestampMs: number;
  level: LogLevel;
  fatal?: boolean;
  category: string;
  message: string;
  contextJson?: string;
  sessionId: string;
}

export interface LogStorageStats {
  totalRecords: number;
  estimatedBytes: number;
  maxBytes: number;
  retentionDays: number;
  oldestTimestampMs: number | null;
  newestTimestampMs: number | null;
  currentLevel: LogLevel;
}

export interface DiagnosticEnvironmentInfo {
  buildVersion: string;
  gitSha: string;
  protocolVersion: string;
  manifestVersion: string;
  bootId: string;
  sampledAtIso: string;
  sessionId: string;
  userAgent: string;
  platform: string;
  isSecureContext: boolean;
  renderBackend: string;
  gpuName: string;
  sessionMode: string;
  connectionPath: string;
  cachedBundlesCount: number | null;
}

export interface DiagnosticRuntimeRoomSummary {
  roomCode?: string;
  roomName?: string;
  format?: string;
  memberCount?: number;
  hasPassword?: boolean;
}

export interface DiagnosticRuntimeState {
  screen?: string;
  arenaId?: string;
  venueId?: string;
  selectedProfileId?: string;
  selectedTeam?: string;
  selectedRobotId?: number;
  controlSource?: string;
  cameraMode?: number;
  activeRenderBackendId?: string;
  /** Last reported frame metrics, separate from the requested renderer. */
  render?: {
    backendId: string;
    backendBadge: string;
    gpuName: string;
    contextRevision: number;
    fps: number;
    frameTimeMs: number;
    gpuUtilizationPct?: number | null;
    renderWorkMs?: number | null;
    adapterFallback?: boolean;
    rayFallback?: 'off';
  };
  renderPreset?: string;
  matchStage?: string | number | null;
  matchTimeRemainingSec?: number | null;
  room?: DiagnosticRuntimeRoomSummary | null;
  localEngineConnected?: boolean;
  isElectronShell?: boolean;
  mcuPhase?: string;
  sensorsEnabled?: boolean;
  physicsError?: string | null;
  [key: string]: unknown;
}
