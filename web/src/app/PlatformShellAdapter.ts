import type { GpuPreference } from '@/contracts';
import type { SimMasterDesktopBridge } from '@/contracts/DesktopBridge';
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
 * desktop GPU power preferences and deep-link subscriptions.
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

  toggleFullscreen(): void {
    const bridge = this.bridgeResolver();
    if (bridge?.isElectron && bridge.toggleFullscreen) {
      void bridge.toggleFullscreen();
      return;
    }
    togglePlatformFullscreen();
  }

  async queryGpuInfo() {
    const bridge = this.bridgeResolver();
    return bridge?.isElectron ? bridge.getGpuPreference?.() ?? null : null;
  }

  async saveGpuPreference(preference: GpuPreference) {
    const bridge = this.bridgeResolver();
    return bridge?.isElectron ? bridge.saveGpuPreference?.(preference) ?? null : null;
  }

  async setGpuPreferenceAndRestart(preference: GpuPreference) {
    const bridge = this.bridgeResolver();
    return bridge?.isElectron ? bridge.setGpuPreferenceAndRestart?.(preference) ?? null : null;
  }

  subscribeDeepLinks(cb: (payload: DesktopDeepLinkPayload) => void): (() => void) | null {
    const bridge = this.bridgeResolver();
    if (!bridge?.isElectron || !bridge.onDeepLink) return null;
    return bridge.onDeepLink(cb);
  }
}

export const platformShellAdapter = new PlatformShellAdapter();
