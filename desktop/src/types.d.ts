export interface DesktopGpuAdapterInfo {
  id: string;
  name: string;
  vendor: string;
  kind: 'discrete' | 'integrated' | 'software' | 'unknown';
  isActive?: boolean;
}

export interface DesktopGpuListResponse {
  preference: 'auto' | 'high-performance' | 'low-power';
  currentPreference: 'auto' | 'high-performance' | 'low-power';
  selectedAdapterId: string | null;
  adapters: DesktopGpuAdapterInfo[];
}

export interface DesktopShmFramePayload {
  seq: string;
  width: number;
  height: number;
  stride: number;
  format: 'rgba8' | 'bgra8';
  timestampNs: string;
  pixels: Uint8Array;
}

export interface DesktopShmStatus {
  isOpen: boolean;
  platform: string;
  name: string;
  width: number;
  height: number;
  stride: number;
  slotBytes: number;
  lastFrameSeq: string;
  framesRead: number;
  tearRetries: number;
  lastError: string | null;
}

export interface DesktopDeepLinkPayload {
  url: string;
  raw: string;
  action: string;
  code: string | null;
  arena: string | null;
  host: string | null;
  params: Record<string, string>;
}

export interface DesktopProtocolStatus {
  scheme: string;
  registered: boolean;
  platform: string;
  supported: boolean;
  error: string | null;
}

export interface DesktopEngineEndpoint {
  token?: string;
  host: string;
  port: number;
  wsUrl: string;
  healthUrl: string;
  pid: number | null;
  running: boolean;
  ready: boolean;
  executable: string | null;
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

export interface SimMasterDesktopBridge {
  readonly isElectron: true;
  readonly platform: string;
  readonly systemUsername: string;
  getSystemUsername(): Promise<string>;
  getGpuList(): Promise<DesktopGpuListResponse>;
  setGpuPreferenceAndRestart(
    pref: 'auto' | 'high-performance' | 'low-power',
    adapterId?: string | null,
  ): Promise<{ ok: boolean; relaunching: boolean }>;
  openRenderShm(
    shmName: string,
    width: number,
    height: number,
    slotBytes: number,
    options?: { convertToRgba?: boolean; targetFps?: number },
  ): Promise<{ ok: boolean; error: string | null; status: DesktopShmStatus; targetFps?: number }>;
  closeRenderShm(): Promise<{ ok: boolean }>;
  getRenderShmStatus(): Promise<DesktopShmStatus>;
  primeRenderFrame(): boolean;
  pollRenderFrame(
    options?: { replayIfNoNew?: boolean; textureWidth?: number; textureHeight?: number },
    canvas?: HTMLCanvasElement,
  ): DesktopShmFramePayload | (Pick<DesktopShmFramePayload, 'width' | 'height' | 'format'> & { textureUploaded: true }) | null;
  onRenderFrame(cb: (frame: DesktopShmFramePayload) => void): () => void;
  toggleFullscreen(): Promise<{ fullscreen: boolean }>;
  registerProtocolStatus(): Promise<DesktopProtocolStatus>;
  onDeepLink(cb: (payload: DesktopDeepLinkPayload) => void): () => void;
  onKeyIntercept(cb: (payload: { key: string; fullscreen?: boolean; blocked?: boolean }) => void): () => void;
  setRoomActive(active: boolean): void;
  onRoomExitRequest(cb: (request: { id: number; reason: 'close' | 'quit' | 'restart' | 'update' }) => void): () => void;
  replyRoomExit(id: number, stage: 'cancel' | 'leaving' | 'left' | 'failed'): void;
  getEngineEndpoint(): Promise<DesktopEngineEndpoint>;
  clearCache(): Promise<DesktopClearCacheResult>;
  onEngineEndpoint(cb: (endpoint: DesktopEngineEndpoint) => void): () => void;
  notifyRendererReady(): void;
}

declare global {
  interface Window {
    simmasterDesktop?: SimMasterDesktopBridge;
  }
}
