import type { GpuPreference } from './IRenderBackend';
import type { McuPoseBridge } from './LocalEngineProtocol';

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
  width: number;
  height: number;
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

type SavePreference = (preference: GpuPreference) => Promise<{ ok: boolean; relaunching?: boolean; cancelled?: boolean }>;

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

export interface SimMasterDesktopBridge extends McuPoseBridge, DesktopRoomExitBridge {
  readonly platform?: string;
  readonly versions?: { electron: string; chrome: string; node: string };
  readonly appliedGpuPreference?: GpuPreference;
  readonly webGpuRecovery?: 'gpu-crash' | 'renderer-crash' | 'interrupted' | null;
  webGpuAttempt?: (event: 'begin' | 'ready' | 'dispose' | 'retry', id: number) => boolean;
  getGpuPreference?: () => Promise<{ currentPreference: GpuPreference; appliedPreference: GpuPreference }>;
  saveGpuPreference?: SavePreference;
  setGpuPreferenceAndRestart?: SavePreference;
  readonly hasDirectRenderShm?: boolean;
  openDirectRenderShm?: (
    name: string, width: number, height: number, slotBytes: number,
  ) => { ok: boolean; error?: string | null };
  closeDirectRenderShm?: (name: string) => void;
  pollRenderFrame?: (
    name: string, options: RenderShmPollOptions, canvas?: HTMLCanvasElement,
  ) => RenderShmFrame | null;
  toggleFullscreen?: () => Promise<{ fullscreen: boolean }>;
  registerProtocolStatus?: () => Promise<{ scheme: string; registered: boolean }>;
  onDeepLink?: (
    cb: (payload: { url: string; action: string; params: Record<string, string> }) => void
  ) => () => void;
  getEngineEndpoint?: () => Promise<{ host: string; port: number; wsUrl: string; healthUrl: string }>;
  clearCache?: () => Promise<DesktopClearCacheResult>;
}

declare global {
  interface Window {
    simmasterDesktop?: SimMasterDesktopBridge;
  }
}
