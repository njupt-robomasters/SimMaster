import type { McuPoseBridge } from './LocalEngineProtocol';

export type WebGpuRecoveryReason = 'gpu-crash' | 'renderer-crash' | 'interrupted';

export type DesktopUpdateStage =
  | 'idle'
  | 'downloading'
  | 'verifying'
  | 'extracting'
  | 'restarting'
  | 'readonly-fallback'
  | 'error';

export type DesktopUpdateStatus =
  | 'idle'
  | 'checking'
  | 'update-available'
  | 'up-to-date'
  | 'offline'
  | 'no-stable-release'
  | 'missing-platform'
  | 'rate-limited';

export interface DesktopBridgeUpdateState {
  mode: 'desktop-release';
  status?: DesktopUpdateStatus;
  currentVersion: string;
  latestVersion?: string;
  tagName?: string;
  releaseUrl?: string;
  releaseNotes?: string;
  assetName?: string | null;
  assetUrl?: string | null;
  assetSizeBytes?: number | null;
  sha256Url?: string | null;
  stage?: DesktopUpdateStage;
  downloadedBytes?: number;
  totalBytes?: number | null;
  percent?: number | null;
  bytesPerSec?: number | null;
  errorMessage?: string | null;
  fallbackManualPath?: string | null;
  updatedFromVersion?: string | null;
}

export interface DesktopUpdateInstallResult {
  ok: boolean;
  writable?: boolean;
  cancelled?: boolean;
  restarting?: boolean;
  swapPid?: number | null;
  sha256Verified?: boolean;
  fallbackManualPath?: string | null;
  fallbackManualUrl?: string | null;
  error?: string;
  state?: DesktopBridgeUpdateState;
}

export interface DesktopManualDownloadResult {
  ok: boolean;
  url: string;
  error?: string;
}

export interface DesktopDeepLinkPayload {
  url: string;
  raw?: string;
  action: string;
  code?: string | null;
  arena?: string | null;
  host?: string | null;
  params: Record<string, string>;
}

export interface DesktopProtocolStatus {
  scheme: string;
  registered: boolean;
  platform?: string;
  supported?: boolean;
  error?: string | null;
}

export interface DesktopEngineEndpoint {
  token?: string;
  host: string;
  port: number;
  wsUrl: string;
  healthUrl: string;
  pid?: number | null;
  running?: boolean;
  ready?: boolean;
  executable?: string | null;
}

export interface DesktopClearCacheResult {
  ok: boolean;
  clearedBytes: number;
  deletedFiles: number;
  shaderCacheCleared: boolean;
  shaderCachePath: string | null;
  physicsCacheCleared?: boolean;
  browserCacheCleared?: boolean;
  renderStopped?: boolean;
  lockedFilesCount: number;
  restartRequired?: boolean;
  error?: string | null;
}

/** SMFB v2 stores the epoch and camera sequence in the two 32-bit halves of the stamp. */
export interface RenderShmFrame {
  seq?: string;
  width: number;
  height: number;
  stride?: number;
  timestampNs: string;
  format: 'bgra8' | 'rgba8';
  textureUploaded?: boolean;
  pixels?: Uint8Array;
}

export interface RenderShmPollOptions {
  switchEpoch: number;
  minCameraSeq: number;
  maxCameraSeq: number;
  replayIfNoNew?: boolean;
  textureWidth?: number;
  textureHeight?: number;
}

export interface DesktopRoomExitRequest {
  id: number;
  reason: 'close' | 'quit' | 'restart' | 'update';
}

export interface DesktopRoomExitBridge {
  readonly isElectron?: boolean;
  setRoomActive?: (active: boolean) => void;
  onRoomExitRequest?: (cb: (request: DesktopRoomExitRequest) => void) => () => void;
  replyRoomExit?: (id: number, stage: 'cancel' | 'leaving' | 'left' | 'failed') => void;
}

/**
 * Single TypeScript source of truth for `window.simmasterDesktop` exposed by `desktop/src/preload.cjs`.
 */
export interface SimMasterDesktopBridge extends McuPoseBridge, DesktopRoomExitBridge {
  readonly platform?: string;
  readonly systemUsername?: string;
  getSystemUsername?: () => Promise<string>;
  getPathForFile?: (file: File) => string;
  readonly webGpuRecovery?: WebGpuRecoveryReason | null;
  getWebGpuRecovery?: () => WebGpuRecoveryReason | null;
  webGpuAttempt?: (event: 'begin' | 'ready' | 'dispose' | 'retry', id: number) => boolean;
  readonly hasDirectRenderShm?: boolean;
  openDirectRenderShm?: (
    name: string,
    width: number,
    height: number,
    slotBytes: number,
  ) => { ok: boolean; error?: string | null };
  closeDirectRenderShm?: (name: string) => void;
  pollRenderFrame?: (
    name: string,
    options: RenderShmPollOptions,
    canvas?: HTMLCanvasElement,
  ) => RenderShmFrame | null;
  toggleFullscreen?: () => Promise<{ fullscreen: boolean }>;
  registerProtocolStatus?: () => Promise<DesktopProtocolStatus>;
  onDeepLink?: (cb: (payload: DesktopDeepLinkPayload) => void) => () => void;
  getEngineEndpoint?: () => Promise<DesktopEngineEndpoint>;
  onEngineEndpoint?: (cb: (endpoint: DesktopEngineEndpoint) => void) => () => void;
  clearCache?: () => Promise<DesktopClearCacheResult>;
  getUpdateState?: () => Promise<DesktopBridgeUpdateState>;
  checkForUpdates?: () => Promise<DesktopBridgeUpdateState>;
  downloadAndInstallUpdate?: () => Promise<DesktopUpdateInstallResult>;
  openManualDownload?: (url?: string) => Promise<DesktopManualDownloadResult>;
  onUpdateState?: (cb: (state: DesktopBridgeUpdateState) => void) => () => void;
  notifyRendererReady?: () => void;
}

declare global {
  interface Window {
    simmasterDesktop?: SimMasterDesktopBridge;
  }
}
