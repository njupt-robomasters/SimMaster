import type { RenderBackendId } from './IRenderBackend';

export type SessionMode = 'web-local' | 'web-multiplayer' | 'local-engine';

export const MCU_BACKEND_LABELS = { renode: 'Renode 1.17.1', qemu: 'QEMU' } as const;
export type McuBackend = keyof typeof MCU_BACKEND_LABELS;

export type ClientKind = 'browser' | 'electron';

export interface EngineCapabilities {
  /** True when connected to local .NET SimMaster.Engine */
  localEngineConnected: boolean;
  /** True when running inside Electron desktop shell */
  isElectronShell: boolean;
  /** Host order sets the fallback when the preferred backend is unavailable. */
  availableMcuBackends: McuBackend[];
  canUseOpenOcd: boolean;
  /** WSL/Linux USB/IP UVC/Hikvision U3V + CDC + MID-360 UDP bridge */
  canBridgeWslSensors: boolean;
  /** Native rendering through a local WS stream or SMFB shared memory */
  canUseNativeRender: boolean;
  /** True if direct control is permitted in current room rules */
  allowDirectControlInRoom: boolean;
  /** Available render backends in current host environment */
  availableRenderBackends: RenderBackendId[];
  /** True when WebGPU API is available in current browser context */
  hasWebGpu: boolean;
  /** True when page is in SecureContext (HTTPS or localhost) */
  isSecureContext: boolean;
}

export interface ControlLeaseState {
  activeControllerClientId: string | null;
  activeControllerKind: ClientKind | null;
  activeControllerLabel: string | null;
  isSelfActiveController: boolean;
  connectedClientsCount: number;
  leaseEpoch: number;
}

export const DEFAULT_WEB_CAPABILITIES: EngineCapabilities = {
  localEngineConnected: false,
  isElectronShell: false,
  availableMcuBackends: [],
  canUseOpenOcd: false,
  canBridgeWslSensors: false,
  canUseNativeRender: false,
  allowDirectControlInRoom: true,
  availableRenderBackends: ['three-webgpu', 'three-webgl2'],
  hasWebGpu: typeof navigator !== 'undefined' && 'gpu' in navigator,
  isSecureContext: typeof window !== 'undefined' ? window.isSecureContext : true,
};
