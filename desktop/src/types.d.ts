export interface DesktopGpuAdapterInfo {
  id: string;
  name: string;
  vendor: string;
  kind: 'discrete' | 'integrated' | 'software' | 'unknown';
  isActive?: boolean;
}

export interface DesktopGpuListResponse {
  preference: 'auto' | 'high-performance' | 'low-power';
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
  raw: string;
  action: string;
  code: string | null;
  arena: string | null;
  host: string | null;
  params: Record<string, string>;
  backgroundEngine: boolean;
}

export interface DesktopProtocolStatus {
  scheme: string;
  registered: boolean;
  platform: string;
  supported: boolean;
  error: string | null;
}

export interface DesktopEngineEndpoint {
  port: number;
  wsUrl: string;
  pid: number | null;
  running: boolean;
  executable: string | null;
}

export interface SimMasterDesktopBridge {
  readonly isElectron: true;
  readonly platform: string;
  getGpuList(): Promise<DesktopGpuListResponse>;
  setGpuPreferenceAndRestart(
    pref: 'auto' | 'high-performance' | 'low-power',
    adapterId?: string | null,
  ): Promise<{ ok: boolean; relaunching: boolean }>;
  openSimRenderShm(
    shmName: string,
    width: number,
    height: number,
    slotBytes: number,
    options?: { convertToRgba?: boolean; targetFps?: number },
  ): Promise<{ ok: boolean; error: string | null; status: DesktopShmStatus; targetFps?: number }>;
  closeSimRenderShm(): Promise<{ ok: boolean }>;
  getSimRenderShmStatus(): Promise<DesktopShmStatus>;
  onSimRenderFrame(cb: (frame: DesktopShmFramePayload) => void): () => void;
  toggleFullscreen(): Promise<{ fullscreen: boolean }>;
  registerProtocolStatus(): Promise<DesktopProtocolStatus>;
  onDeepLink(cb: (payload: DesktopDeepLinkPayload) => void): () => void;
  onKeyIntercept(cb: (payload: { key: string; fullscreen?: boolean; blocked?: boolean }) => void): () => void;
  getEngineEndpoint(): Promise<DesktopEngineEndpoint>;
  notifyRendererReady(): void;
}

declare global {
  interface Window {
    simmasterDesktop?: SimMasterDesktopBridge;
  }
}
