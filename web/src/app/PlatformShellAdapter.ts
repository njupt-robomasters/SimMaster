import type { GpuAdapterInfo, GpuPreference } from '@/contracts';
import type { SimMasterDesktopBridge } from '@/render/SimRenderShmBackend';
import { useAppStore } from '@/store';

type DesktopBridgeWithSystemUsername = SimMasterDesktopBridge & {
  readonly systemUsername?: string;
  readonly systemUserName?: string;
};

function normalizeSystemUsername(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export interface DesktopDeepLinkPayload {
  url: string;
  action: string;
  params: Record<string, string>;
}

export interface PlatformGpuInfo {
  adapters: GpuAdapterInfo[];
  currentPreference?: GpuPreference;
  selectedAdapterId?: string | null;
}

export const DEFAULT_WEB_GPU_ADAPTERS: GpuAdapterInfo[] = [
  {
    id: 'pref:high-performance',
    name: '高性能 GPU（独显优先）',
    vendor: 'Browser',
    kind: 'discrete',
  },
  {
    id: 'pref:low-power',
    name: '节能 GPU（核显优先）',
    vendor: 'Browser',
    kind: 'integrated',
  },
];

export function getDesktopBridge(): SimMasterDesktopBridge | undefined {
  return typeof window !== 'undefined' ? window.simmasterDesktop : undefined;
}

export function isElectronShell(): boolean {
  return Boolean(getDesktopBridge()?.isElectron);
}

/**
 * Resolves the OS username when running inside the Electron desktop shell
 * (`window.simmasterDesktop?.systemUsername`) or when connected to the local
 * `.NET 8 SimMaster.Engine` (`systemUserName` in welcome/state snapshot).
 * Returns `null` on pure Web (no Electron, no local engine).
 */
export function getPlatformSystemUsername(
  engineSystemUserName?: string | null,
): string | null {
  const bridge = getDesktopBridge() as DesktopBridgeWithSystemUsername | undefined;
  const electronUsername = normalizeSystemUsername(
    bridge?.systemUsername ?? bridge?.systemUserName,
  );
  if (electronUsername) {
    return electronUsername;
  }

  const explicitEngineUsername = normalizeSystemUsername(engineSystemUserName);
  if (explicitEngineUsername) {
    return explicitEngineUsername;
  }

  const storeState = useAppStore.getState();
  if (storeState.capabilities.localEngineConnected) {
    const storeEngineUsername = normalizeSystemUsername(storeState.desktopSystemUsername);
    if (storeEngineUsername) {
      return storeEngineUsername;
    }
  }

  return null;
}

export function getEngineClientKind(): 'electron' | 'browser' {
  return isElectronShell() ? 'electron' : 'browser';
}

export function getRuntimePlatformLabel(): string {
  const bridge = getDesktopBridge();
  if (bridge?.isElectron) {
    return `electron-${bridge.platform ?? 'desktop'}`;
  }
  if (typeof navigator !== 'undefined' && navigator.platform) {
    return navigator.platform;
  }
  return 'web';
}

export function hasWebGpuSupport(): boolean {
  return typeof navigator !== 'undefined' && 'gpu' in navigator;
}

export function isSecureContextEnv(): boolean {
  return typeof window !== 'undefined' ? window.isSecureContext : true;
}

export function computeSimRenderSlotBytes(width: number, height: number): number {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  return (w * 4 * h + 63) & ~63;
}

/**
 * Single cross-platform fullscreen toggle used by both the desktop Electron shell
 * and standard browser fullscreen APIs (zero duplicate helpers in UI components).
 */
export function togglePlatformFullscreen(): void {
  if (typeof window === 'undefined') return;
  const bridge = getDesktopBridge();
  if (bridge?.isElectron && bridge.toggleFullscreen) {
    void bridge.toggleFullscreen();
    return;
  }
  if (typeof document === 'undefined') return;
  if (document.fullscreenElement) {
    void document.exitFullscreen().catch(() => {});
  } else {
    void document.documentElement.requestFullscreen?.().catch(() => {});
  }
}

/**
 * Unified adapter encapsulating Electron desktop shell capabilities, fullscreen toggling,
 * GPU preference/adapter enumeration, deep-link subscriptions, and SimRender SHM handles.
 */
export class PlatformShellAdapter {
  private readonly bridgeResolver: () => SimMasterDesktopBridge | undefined;

  constructor(bridgeResolver: () => SimMasterDesktopBridge | undefined = getDesktopBridge) {
    this.bridgeResolver = bridgeResolver;
  }

  getBridge(): SimMasterDesktopBridge | undefined {
    return this.bridgeResolver();
  }

  isElectron(): boolean {
    return Boolean(this.bridgeResolver()?.isElectron);
  }

  getPlatformSystemUsername(engineSystemUserName?: string | null): string | null {
    const bridge = this.bridgeResolver() as DesktopBridgeWithSystemUsername | undefined;
    const electronUsername = normalizeSystemUsername(
      bridge?.systemUsername ?? bridge?.systemUserName,
    );
    if (electronUsername) {
      return electronUsername;
    }

    const explicitEngineUsername = normalizeSystemUsername(engineSystemUserName);
    if (explicitEngineUsername) {
      return explicitEngineUsername;
    }

    const storeState = useAppStore.getState();
    if (storeState.capabilities.localEngineConnected) {
      const storeEngineUsername = normalizeSystemUsername(storeState.desktopSystemUsername);
      if (storeEngineUsername) {
        return storeEngineUsername;
      }
    }

    return null;
  }

  getClientKind(): 'electron' | 'browser' {
    return this.isElectron() ? 'electron' : 'browser';
  }

  getPlatformLabel(): string {
    const bridge = this.bridgeResolver();
    if (bridge?.isElectron) {
      return `electron-${bridge.platform ?? 'desktop'}`;
    }
    return typeof navigator !== 'undefined' && navigator.platform ? navigator.platform : 'web';
  }

  hasWebGpu(): boolean {
    return hasWebGpuSupport();
  }

  isSecureContext(): boolean {
    return isSecureContextEnv();
  }

  hasSimRenderShmBridge(): boolean {
    const bridge = this.bridgeResolver();
    return Boolean(
      bridge?.isElectron &&
        (typeof bridge.openDirectSimRenderShm === 'function' ||
          typeof bridge.openSimRenderShm === 'function'),
    );
  }

  toggleFullscreen(): void {
    const bridge = this.bridgeResolver();
    if (bridge?.isElectron && bridge.toggleFullscreen) {
      void bridge.toggleFullscreen();
      return;
    }
    togglePlatformFullscreen();
  }

  async queryGpuInfo(): Promise<PlatformGpuInfo> {
    const bridge = this.bridgeResolver();
    if (bridge?.isElectron && bridge.getGpuList) {
      try {
        const info = await bridge.getGpuList();
        return {
          adapters: info.adapters,
          currentPreference: info.currentPreference,
          selectedAdapterId: info.selectedAdapterId,
        };
      } catch {
        // Fall through to default browser/shell adapters
      }
    }
    return {
      adapters: DEFAULT_WEB_GPU_ADAPTERS.map((a) => ({ ...a })),
    };
  }

  async saveGpuPreference(
    preference: GpuPreference,
    adapterId?: string | null,
  ): Promise<{ ok: boolean; relaunching?: boolean } | null> {
    const bridge = this.bridgeResolver();
    if (!bridge?.isElectron || !bridge.saveGpuPreference) return null;
    return bridge.saveGpuPreference(preference, adapterId);
  }

  async setGpuPreferenceAndRestart(
    preference: GpuPreference,
    adapterId?: string | null,
  ): Promise<{ ok: boolean; relaunching?: boolean } | null> {
    const bridge = this.bridgeResolver();
    if (!bridge?.isElectron || !bridge.setGpuPreferenceAndRestart) return null;
    return bridge.setGpuPreferenceAndRestart(preference, adapterId);
  }

  async openSimRenderShm(
    shmName: string,
    width: number,
    height: number,
  ): Promise<{ ok: boolean; error?: string | null; direct?: boolean } | null> {
    const bridge = this.bridgeResolver();
    if (!bridge?.isElectron || !shmName) return null;
    const w = width || 1280;
    const h = height || 720;
    const slotBytes = computeSimRenderSlotBytes(w, h);

    if (typeof bridge.openDirectSimRenderShm === 'function' && bridge.hasDirectSimRenderShm !== false) {
      try {
        const directRes = await Promise.resolve(
          bridge.openDirectSimRenderShm(shmName, w, h, slotBytes, { convertToRgba: false }),
        );
        if (directRes?.ok) {
          return directRes;
        }
      } catch {
        // Fall back to main-process IPC SHM reader cleanly
      }
    }

    if (!bridge.openSimRenderShm) return null;
    return bridge.openSimRenderShm(shmName, w, h, slotBytes);
  }

  async closeSimRenderShm(): Promise<void> {
    const bridge = this.bridgeResolver();
    if (!bridge?.isElectron) return;
    if (typeof bridge.closeDirectSimRenderShm === 'function') {
      try {
        await Promise.resolve(bridge.closeDirectSimRenderShm());
      } catch {
        // Ignore direct SHM close errors
      }
    }
    if (bridge.closeSimRenderShm) {
      await bridge.closeSimRenderShm().catch(() => {});
    }
  }

  subscribeDeepLinks(cb: (payload: DesktopDeepLinkPayload) => void): (() => void) | null {
    const bridge = this.bridgeResolver();
    if (!bridge?.isElectron || !bridge.onDeepLink) return null;
    return bridge.onDeepLink(cb);
  }
}

export const platformShellAdapter = new PlatformShellAdapter();
