import type { ComponentType } from 'react';
import type { SettingsOverlayProps } from './SettingsOverlay';

type LazyModule<T extends ComponentType<any>> = { default: T };

function createCachedChunkLoader<T extends ComponentType<any>>(
  loader: () => Promise<LazyModule<T>>,
): {
  load: () => Promise<LazyModule<T>>;
  preload: () => Promise<void>;
} {
  let cached: Promise<LazyModule<T>> | null = null;

  const load = () => {
    if (!cached) {
      cached = loader().catch((err) => {
        cached = null;
        throw err;
      });
    }
    return cached;
  };

  const preload = () =>
    load().then(
      () => undefined,
      () => undefined,
    );

  return { load, preload };
}

const soloSetupChunk = createCachedChunkLoader(() =>
  import('@/ui/panels/SoloSetupPanel').then((m) => ({ default: m.SoloSetupPanel })),
);

const unifiedMultiplayerLobbyChunk = createCachedChunkLoader(() =>
  import('@/ui/panels/UnifiedMultiplayerLobby').then((m) => ({
    default: m.UnifiedMultiplayerLobby,
  })),
);

const settingsOverlayChunk = createCachedChunkLoader<ComponentType<SettingsOverlayProps>>(() =>
  import('@/ui/panels/SettingsOverlay').then((m) => ({ default: m.SettingsOverlay })),
);

const identityModalChunk = createCachedChunkLoader(() =>
  import('@/ui/panels/IdentityModal').then((m) => ({ default: m.IdentityModal })),
);

export const loadSoloSetupPanel = soloSetupChunk.load;
export const loadUnifiedMultiplayerLobby = unifiedMultiplayerLobbyChunk.load;
export const loadSettingsOverlay = settingsOverlayChunk.load;
export const loadIdentityModal = identityModalChunk.load;

/**
 * Shared preload dispatch table using the exact cached dynamic import loaders consumed by `React.lazy`.
 */
export const menuSubpagePreloader = {
  soloSetup: (): Promise<void> => soloSetupChunk.preload(),
  unifiedMultiplayerLobby: (): Promise<void> => unifiedMultiplayerLobbyChunk.preload(),
  settingsOverlay: (): Promise<void> => settingsOverlayChunk.preload(),
  identityModal: (): Promise<void> => identityModalChunk.preload(),
};

export function preloadSoloSetupPanel(): Promise<void> {
  return menuSubpagePreloader.soloSetup();
}

export function preloadUnifiedMultiplayerLobby(): Promise<void> {
  return menuSubpagePreloader.unifiedMultiplayerLobby();
}

export function preloadSettingsOverlay(): Promise<void> {
  return menuSubpagePreloader.settingsOverlay();
}

export function preloadIdentityModal(): Promise<void> {
  return menuSubpagePreloader.identityModal();
}

/**
 * Warms all Main Menu sub-page chunks (`开始比赛` / `加入比赛` / `系统设置` / `IdentityModal`)
 * once the menu has painted so clicking any navigation entry opens immediately.
 */
export function preloadMenuSubpages(): Promise<void> {
  return Promise.all([
    preloadSoloSetupPanel(),
    preloadUnifiedMultiplayerLobby(),
    preloadSettingsOverlay(),
    preloadIdentityModal(),
  ]).then(() => undefined);
}

/**
 * Schedules `preloadMenuSubpages()` on idle without competing with initial first paint
 * (`requestIdleCallback` with `timeout: 300`, fallback `setTimeout(..., 80)`).
 */
export function scheduleMenuSubpagePreload(
  run: () => void = () => {
    void preloadMenuSubpages();
  },
): () => void {
  if (typeof window === 'undefined') return () => {};

  const win = window as Window & {
    requestIdleCallback?: (cb: () => void, options?: { timeout?: number }) => number;
    cancelIdleCallback?: (handle: number) => void;
  };

  if (typeof win.requestIdleCallback === 'function') {
    const idleId = win.requestIdleCallback(() => run(), { timeout: 300 });
    return () => {
      win.cancelIdleCallback?.(idleId);
    };
  }

  const timerId = window.setTimeout(() => run(), 80);
  return () => {
    window.clearTimeout(timerId);
  };
}
