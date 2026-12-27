import { ASSET_CACHE_DB_NAME } from '@/assets/assetDb';
import {
  PROTECTED_IDENTITY_DB_NAMES,
  PROTECTED_IDENTITY_STORAGE_KEYS,
} from './identityVault';

/** Known non-identity IndexedDB databases (current & legacy) created by SimMaster. */
export const KNOWN_CACHE_INDEXED_DB_NAMES: readonly string[] = [
  ASSET_CACHE_DB_NAME,
  'simmaster-logs',
  'simmaster-assets-v1',
  'simmaster-logs-v1',
];

export interface EnumerableStorageLike {
  readonly length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface CacheStorageLike {
  keys(): Promise<string[]>;
  delete(cacheName: string): Promise<boolean>;
}

export interface IndexedDbFactoryLike {
  databases?: () => Promise<Array<{ name?: string | null }>>;
  deleteDatabase(name: string): IDBOpenDBRequest;
}

export interface ServiceWorkerContainerLike {
  getRegistrations?: () => Promise<ReadonlyArray<{ unregister(): Promise<boolean> }>>;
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

export interface ClearWebCachesOptions {
  /** Startup verified the active asset manifest and pruned obsolete records. */
  preserveVerifiedAssets?: boolean;
  /** Optional hook to flush/clear open asset/log caches before deleting IndexedDBs. */
  beforeClear?: () => Promise<void> | void;
  /** Whether to reload the page after clearing all non-identity caches (default: false). */
  reload?: boolean;
  /** Custom reload callback (defaults to `window.location.reload()`). */
  onReload?: () => void;
  /** Dependency injection overrides for deterministic unit tests. */
  localStorage?: EnumerableStorageLike | null;
  sessionStorage?: EnumerableStorageLike | null;
  caches?: CacheStorageLike | null;
  indexedDB?: IndexedDbFactoryLike | null;
  serviceWorker?: ServiceWorkerContainerLike | null;
  /** Optional Desktop IPC cache-clear override (defaults to `window.simmasterDesktop?.clearCache`). */
  desktopClearCache?: (() => Promise<DesktopClearCacheResult | null | undefined>) | null;
  extraIndexedDbNames?: readonly string[];
  /** Maximum wait per `deleteDatabase` request when blocked by open connections (ms). */
  idbDeleteTimeoutMs?: number;
}

export interface ClearWebCachesResult {
  clearedCacheNames: string[];
  deletedIndexedDbNames: string[];
  preservedIndexedDbNames: string[];
  removedLocalStorageKeys: string[];
  preservedLocalStorageKeys: string[];
  removedSessionStorageKeys: string[];
  unregisteredServiceWorkers: number;
  desktopResult: DesktopClearCacheResult | null;
  identityPreserved: boolean;
  reloaded: boolean;
}

export function formatFreedCacheBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  const mb = bytes / (1024 * 1024);
  return `${mb >= 100 ? mb.toFixed(0) : mb.toFixed(mb >= 10 ? 1 : 2)} MB`;
}

export function formatClearCacheFeedback(
  result: ClearWebCachesResult,
  t: (key: string, ...args: Array<string | number>) => string,
): { kind: 'success' | 'warning' | 'info'; message: string } {
  const desktop = result.desktopResult;
  if (desktop) {
    if (desktop.lockedFilesCount > 0) {
      return {
        kind: 'warning',
        message: t('web.cache.clearedDesktopLockedToast', desktop.lockedFilesCount),
      };
    }
    if (desktop.shaderCacheCleared) {
      if (desktop.clearedBytes > 0) {
        return {
          kind: 'success',
          message: t('web.cache.clearedDesktopWithBytesToast', formatFreedCacheBytes(desktop.clearedBytes)),
        };
      }
      return {
        kind: 'success',
        message: t('web.cache.clearedDesktopToast'),
      };
    }
    return {
      kind: 'info',
      message: t('web.cache.clearedWebToast'),
    };
  }
  return {
    kind: 'success',
    message: t('web.cache.clearedWebToast'),
  };
}

function collectStorageKeys(storage: EnumerableStorageLike): string[] {
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i += 1) {
    const k = storage.key(i);
    if (k !== null) keys.push(k);
  }
  return keys;
}

function deleteIndexedDbSafe(
  idb: IndexedDbFactoryLike,
  dbName: string,
  timeoutMs: number
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const timer = setTimeout(() => finish(true), timeoutMs);
    try {
      const req = idb.deleteDatabase(dbName);
      req.onsuccess = () => finish(true);
      req.onerror = () => finish(false);
      req.onblocked = () => {
        // Queued deletion will complete automatically once the page reloads.
        setTimeout(() => finish(true), Math.min(120, timeoutMs));
      };
    } catch {
      finish(false);
    }
  });
}

/**
 * Thoroughly clears ALL web caches (residual browser CacheStorage, non-identity IndexedDB
 * databases including `simmaster-assets`, `simmaster-logs`, legacy `simmaster-assets-v1` /
 * `simmaster-logs-v1`, temporary localStorage/sessionStorage entries, and Service Workers)
 * while HARD-EXEMPTING the user's local identity private key (`simmaster-identity`, legacy
 * `simmaster-identity-vault`, `simmaster.identity`, and legacy `simmaster.identity.v1`).
 */
export async function clearAllWebCachesPreservingIdentity(
  options: ClearWebCachesOptions = {}
): Promise<ClearWebCachesResult> {
  const localStore: EnumerableStorageLike | null =
    options.localStorage !== undefined
      ? options.localStorage
      : typeof globalThis !== 'undefined' && 'localStorage' in globalThis
        ? globalThis.localStorage
        : null;

  const sessionStore: EnumerableStorageLike | null =
    options.sessionStorage !== undefined
      ? options.sessionStorage
      : typeof globalThis !== 'undefined' && 'sessionStorage' in globalThis
        ? globalThis.sessionStorage
        : null;

  const cacheApi: CacheStorageLike | null =
    options.caches !== undefined
      ? options.caches
      : typeof globalThis !== 'undefined' && 'caches' in globalThis && globalThis.caches
        ? globalThis.caches
        : null;

  const idb: IndexedDbFactoryLike | null =
    options.indexedDB !== undefined
      ? options.indexedDB
      : typeof globalThis !== 'undefined' && 'indexedDB' in globalThis && globalThis.indexedDB
        ? (globalThis.indexedDB as IndexedDbFactoryLike)
        : null;

  const sw: ServiceWorkerContainerLike | null =
    options.serviceWorker !== undefined
      ? options.serviceWorker
      : typeof navigator !== 'undefined' && 'serviceWorker' in navigator
        ? navigator.serviceWorker
        : null;

  const idbDeleteTimeoutMs = Math.max(50, options.idbDeleteTimeoutMs ?? 600);

  // 0. Snapshot protected localStorage identity keys as a hard belt-and-suspenders guard
  const identitySnapshot = new Map<string, string>();
  if (localStore) {
    for (const protectedKey of PROTECTED_IDENTITY_STORAGE_KEYS) {
      try {
        const val = localStore.getItem(protectedKey);
        if (val !== null) {
          identitySnapshot.set(protectedKey, val);
        }
      } catch {
        // ignore storage read error
      }
    }
  }

  // Optional pre-clear hook (e.g. closing/clearing AssetManager in-memory/IDB state)
  if (options.beforeClear) {
    try {
      await options.beforeClear();
    } catch {
      // Continue clearing remaining caches even if hook fails
    }
  }

  // 1. Clear ALL CacheStorage buckets
  const clearedCacheNames: string[] = [];
  if (cacheApi && typeof cacheApi.keys === 'function' && typeof cacheApi.delete === 'function') {
    try {
      const names = await cacheApi.keys();
      for (const name of names) {
        const deleted = await cacheApi.delete(name).catch(() => false);
        if (deleted) clearedCacheNames.push(name);
      }
    } catch {
      // Ignore CacheStorage restriction errors
    }
  }

  // 2. Delete ALL non-identity IndexedDB databases (HARD-EXEMPTING simmaster-identity & legacy vault!)
  const deletedIndexedDbNames: string[] = [];
  const preservedIndexedDbNames: string[] = [];
  if (idb && typeof idb.deleteDatabase === 'function') {
    const candidateNames = new Set<string>([
      ...KNOWN_CACHE_INDEXED_DB_NAMES,
      ...(options.extraIndexedDbNames ?? []),
    ]);

    if (typeof idb.databases === 'function') {
      try {
        const listed = await idb.databases();
        for (const info of listed) {
          if (info?.name) {
            candidateNames.add(info.name);
          }
        }
      } catch {
        // Fallback to known DB list when indexedDB.databases() is unsupported
      }
    }

    for (const dbName of candidateNames) {
      if (PROTECTED_IDENTITY_DB_NAMES.has(dbName) || (options.preserveVerifiedAssets && dbName === ASSET_CACHE_DB_NAME)) {
        preservedIndexedDbNames.push(dbName);
        continue;
      }
      const deleted = await deleteIndexedDbSafe(idb, dbName, idbDeleteTimeoutMs);
      if (deleted) {
        deletedIndexedDbNames.push(dbName);
      }
    }
  }

  // 3. Clear ALL non-protected localStorage entries (HARD-EXEMPTING identity private key!)
  const removedLocalStorageKeys: string[] = [];
  const preservedLocalStorageKeys: string[] = [];
  if (localStore) {
    try {
      const allKeys = collectStorageKeys(localStore);
      for (const key of allKeys) {
        if (PROTECTED_IDENTITY_STORAGE_KEYS.has(key)) {
          preservedLocalStorageKeys.push(key);
          continue;
        }
        localStore.removeItem(key);
        removedLocalStorageKeys.push(key);
      }
      // Verify snapshot integrity (belt-and-suspenders restoration if anything cleared it)
      for (const [protectedKey, rawValue] of identitySnapshot) {
        if (localStore.getItem(protectedKey) !== rawValue) {
          localStore.setItem(protectedKey, rawValue);
          if (!preservedLocalStorageKeys.includes(protectedKey)) {
            preservedLocalStorageKeys.push(protectedKey);
          }
        }
      }
    } catch {
      // Ignore storage write errors
    }
  }

  // 4. Clear temporary sessionStorage entries (still respecting protected key whitelist)
  const removedSessionStorageKeys: string[] = [];
  if (sessionStore) {
    try {
      const allSessionKeys = collectStorageKeys(sessionStore);
      for (const key of allSessionKeys) {
        if (PROTECTED_IDENTITY_STORAGE_KEYS.has(key)) continue;
        sessionStore.removeItem(key);
        removedSessionStorageKeys.push(key);
      }
    } catch {
      // Ignore sessionStorage errors
    }
  }

  // 5. Unregister any Service Workers
  let unregisteredServiceWorkers = 0;
  if (sw && typeof sw.getRegistrations === 'function') {
    try {
      const regs = await sw.getRegistrations();
      for (const reg of regs) {
        const ok = await reg.unregister().catch(() => false);
        if (ok) unregisteredServiceWorkers += 1;
      }
    } catch {
      // Ignore ServiceWorker errors
    }
  }

  // 5b. Clear Desktop shell & native render/physics disk caches via Electron IPC when running on Desktop
  const desktopBridgeClear =
    typeof window !== 'undefined' &&
    typeof (window as Window & {
      simmasterDesktop?: { clearCache?: () => Promise<DesktopClearCacheResult | null | undefined> };
    }).simmasterDesktop?.clearCache === 'function'
      ? () =>
          (window as Window & {
            simmasterDesktop?: { clearCache?: () => Promise<DesktopClearCacheResult | null | undefined> };
          }).simmasterDesktop!.clearCache!()
      : null;

  const desktopClearFn =
    options.desktopClearCache !== undefined ? options.desktopClearCache : desktopBridgeClear;

  let desktopResult: DesktopClearCacheResult | null = null;
  if (desktopClearFn) {
    try {
      const raw = await desktopClearFn();
      if (raw && typeof raw === 'object') {
        desktopResult = {
          ok: Boolean(raw.ok),
          clearedBytes: Number.isFinite(raw.clearedBytes) ? Math.max(0, raw.clearedBytes) : 0,
          deletedFiles: Number.isFinite(raw.deletedFiles)
            ? Math.max(0, Math.trunc(raw.deletedFiles))
            : 0,
          shaderCacheCleared: Boolean(raw.shaderCacheCleared),
          shaderCachePath: typeof raw.shaderCachePath === 'string' ? raw.shaderCachePath : null,
          ...(raw.physicsCacheCleared !== undefined
            ? { physicsCacheCleared: Boolean(raw.physicsCacheCleared) }
            : {}),
          ...(raw.browserCacheCleared !== undefined
            ? { browserCacheCleared: Boolean(raw.browserCacheCleared) }
            : {}),
          ...(raw.renderStopped !== undefined
            ? { renderStopped: Boolean(raw.renderStopped) }
            : {}),
          lockedFilesCount: Number.isFinite(raw.lockedFilesCount)
            ? Math.max(0, Math.trunc(raw.lockedFilesCount))
            : 0,
          ...(raw.restartRequired !== undefined
            ? { restartRequired: Boolean(raw.restartRequired) }
            : {}),
          ...(typeof raw.error === 'string' && raw.error ? { error: raw.error } : {}),
        };
      }
    } catch (err) {
      desktopResult = {
        ok: false,
        clearedBytes: 0,
        deletedFiles: 0,
        shaderCacheCleared: false,
        shaderCachePath: null,
        lockedFilesCount: 0,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  // 6. Verify identity preservation status across all protected identity keys (after both Web & Desktop cleanup)
  if (localStore) {
    try {
      for (const [protectedKey, rawValue] of identitySnapshot) {
        if (localStore.getItem(protectedKey) !== rawValue) {
          localStore.setItem(protectedKey, rawValue);
          if (!preservedLocalStorageKeys.includes(protectedKey)) {
            preservedLocalStorageKeys.push(protectedKey);
          }
        }
      }
    } catch {
      // Ignore storage write errors
    }
  }
  let identityPreserved = true;
  for (const [protectedKey, rawValue] of identitySnapshot) {
    if (localStore?.getItem(protectedKey) !== rawValue) {
      identityPreserved = false;
      break;
    }
  }

  // 7. Optional safe page reload
  let reloaded = false;
  if (options.reload) {
    if (options.onReload) {
      options.onReload();
      reloaded = true;
    } else if (typeof window !== 'undefined' && typeof window.location?.reload === 'function') {
      window.location.reload();
      reloaded = true;
    }
  }

  return {
    clearedCacheNames,
    deletedIndexedDbNames,
    preservedIndexedDbNames,
    removedLocalStorageKeys,
    preservedLocalStorageKeys,
    removedSessionStorageKeys,
    unregisteredServiceWorkers,
    desktopResult,
    identityPreserved,
    reloaded,
  };
}
