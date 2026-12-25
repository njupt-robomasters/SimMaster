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
  appVersion: string;
  sessionId: string;
  userAgent: string;
  platform: string;
  isSecureContext: boolean;
  renderBackend: string;
  gpuName: string;
  sessionMode: string;
  webrtcPath: string;
  cachedBundlesCount: number;
}
