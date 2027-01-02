import { describe, expect, it, vi } from 'vitest';
import {
  clearAllWebCachesPreservingIdentity,
  formatClearCacheFeedback,
  IDENTITY_STORAGE_KEY,
  IDENTITY_VAULT_DB_NAME,
  IdentityService,
  parseIdentityBackup,
  loadIdentityFromVault,
  type CacheStorageLike,
  type DesktopClearCacheResult,
  type EnumerableStorageLike,
  type IndexedDbFactoryLike,
} from '../index';

const LEGACY_IDENTITY_DB = 'simmaster-identity-vault';
const FOREIGN_IDENTITY_DB = 'simmaster-identity-protected';

class InMemoryEnumerableStorage implements EnumerableStorageLike {
  readonly map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  key(index: number): string | null {
    return Array.from(this.map.keys())[index] ?? null;
  }
  getItem(key: string): string | null {
    return this.map.has(key) ? (this.map.get(key) ?? null) : null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
}

class InMemoryCacheStorage implements CacheStorageLike {
  readonly buckets = new Map<string, Set<string>>();
  async keys(): Promise<string[]> {
    return Array.from(this.buckets.keys());
  }
  async delete(cacheName: string): Promise<boolean> {
    return this.buckets.delete(cacheName);
  }
}

/**
 * Minimal in-memory IDBFactory supporting `open`, `databases`, `deleteDatabase`,
 * and single-store `put`/`get`/`delete` for isolated vault & cache-cleaner tests.
 */
class InMemoryIndexedDbFactory implements IndexedDbFactoryLike {
  abortDelete = false;
  readonly dbs = new Map<string, Map<string, Map<string, unknown>>>();
  readonly deletedCalls: string[] = [];

  seedDatabase(dbName: string, storeName = 'default', key = 'k1', value: unknown = { ok: true }) {
    let stores = this.dbs.get(dbName);
    if (!stores) {
      stores = new Map();
      this.dbs.set(dbName, stores);
    }
    let store = stores.get(storeName);
    if (!store) {
      store = new Map();
      stores.set(storeName, store);
    }
    store.set(key, value);
  }

  async databases(): Promise<Array<{ name?: string | null }>> {
    return Array.from(this.dbs.keys()).map((name) => ({ name }));
  }

  deleteDatabase(name: string): IDBOpenDBRequest {
    this.deletedCalls.push(name);
    this.dbs.delete(name);
    const req: { onsuccess?: ((ev: Event) => void) | null } = {};
    queueMicrotask(() => {
      req.onsuccess?.(new Event('success'));
    });
    return req as unknown as IDBOpenDBRequest;
  }

  open(name: string): IDBOpenDBRequest {
    const isNew = !this.dbs.has(name);
    let stores = this.dbs.get(name);
    if (!stores) {
      stores = new Map();
      this.dbs.set(name, stores);
    }

    const db = {
      objectStoreNames: {
        contains: (storeName: string) => stores!.has(storeName),
      },
      createObjectStore: (storeName: string) => {
        if (!stores!.has(storeName)) stores!.set(storeName, new Map());
        return {};
      },
      transaction: (storeName: string) => {
        if (!stores!.has(storeName)) stores!.set(storeName, new Map());
        const backing = stores!.get(storeName)!;
        const tx: {
          oncomplete: (() => void) | null;
          onerror: (() => void) | null;
          onabort: (() => void) | null;
          objectStore: () => {
            put: (entry: { id: string }) => void;
            get: (key: string) => { onsuccess: (() => void) | null; onerror: (() => void) | null; result?: unknown };
            delete: (key: string) => void;
          };
        } = {
          oncomplete: null,
          onerror: null,
          onabort: null,
          objectStore: () => ({
            put: (entry: { id: string }) => {
              backing.set(entry.id, entry);
              queueMicrotask(() => tx.oncomplete?.());
            },
            get: (key: string) => {
              const getReq: { onsuccess: (() => void) | null; onerror: (() => void) | null; result?: unknown } = {
                onsuccess: null,
                onerror: null,
                result: backing.get(key),
              };
              queueMicrotask(() => getReq.onsuccess?.());
              return getReq;
            },
            delete: (key: string) => {
              if (this.abortDelete) {
                queueMicrotask(() => tx.onabort?.());
                return;
              }
              backing.delete(key);
              queueMicrotask(() => tx.oncomplete?.());
            },
          }),
        };
        return tx;
      },
      close: () => {},
    } as unknown as IDBDatabase;

    const req = {
      result: db,
      onupgradeneeded: null as ((ev?: { oldVersion: number }) => void) | null,
      onsuccess: null as (() => void) | null,
      onerror: null as (() => void) | null,
    };

    queueMicrotask(() => {
      if (isNew) {
        req.onupgradeneeded?.({ oldVersion: 0 });
      }
      req.onsuccess?.();
    });

    return req as unknown as IDBOpenDBRequest;
  }
}

describe('One-Click Clear All Web Caches (Hard-Exempting Identity Private Key)', () => {
  it('retains the reconciled assets on upgrade, then deletes them on manual clear', async () => {
    const indexedDB = new InMemoryIndexedDbFactory();
    indexedDB.seedDatabase('simmaster-assets');
    indexedDB.seedDatabase('simmaster-assets-v1');
    indexedDB.seedDatabase('simmaster-logs');
    const upgrade = await clearAllWebCachesPreservingIdentity({ indexedDB, preserveVerifiedAssets: true });
    expect(upgrade.preservedIndexedDbNames).toContain('simmaster-assets');
    expect([...indexedDB.dbs.keys()]).toEqual(['simmaster-assets']);
    await clearAllWebCachesPreservingIdentity({ indexedDB });
    expect(indexedDB.dbs.size).toBe(0);
  });

  it('wipes all CacheStorage, asset/log IndexedDBs, non-identity localStorage/sessionStorage & SWs while preserving identity private key & publicPlayerId 100% intact', async () => {
    const local = new InMemoryEnumerableStorage();
    const session = new InMemoryEnumerableStorage();
    const caches = new InMemoryCacheStorage();
    const idb = new InMemoryIndexedDbFactory();

    // 1. Create a real user identity backed by both active localStorage key & simmaster-identity IDB.
    // createIdentity() must await Vault persistence before resolving (no setTimeout delay needed).
    expect(IDENTITY_VAULT_DB_NAME).toBe('simmaster-identity');
    const serviceA = new IdentityService({
      storage: local,
      indexedDB: idb as unknown as IDBFactory,
    });
    const created = await serviceA.createIdentity('Protected Pilot');

    // Legacy or unknown identity DB/key names are NOT exempted under zero-backward-compat rules.
    idb.seedDatabase(LEGACY_IDENTITY_DB, 'identities', 'primary', {
      id: 'primary',
      record: created,
      updatedAtMs: Date.now(),
    });
    idb.seedDatabase(FOREIGN_IDENTITY_DB, 'identities', 'primary', {
      id: 'primary',
      record: created,
      updatedAtMs: Date.now(),
    });
    local.setItem('simmaster.identity.v1', '{"legacy":true}');

    // 2. Populate non-identity caches, logs, session state, relays, language, etc.
    local.setItem('SIMMASTER_SESSION_V2', JSON.stringify({ screen: 'arena' }));
    local.setItem('SIMMASTER_RESUME_V1', JSON.stringify({ roomCode: '123456' }));
    local.setItem('simmaster.log.level.v1', 'Debug');
    local.setItem('simmaster.relays.v1', '[]');
    local.setItem('simmaster.prefs.v1', '{}');
    local.setItem('simmaster.touchLayout', '{}');
    local.setItem('simmaster.language', 'en-US');
    session.setItem('SIMMASTER_SESSION_V2', JSON.stringify({ screen: 'arena' }));

    caches.buckets.set('simmaster-assets-v1', new Set(['field.glb', 'robot.glb']));
    caches.buckets.set('simmaster-static-v1', new Set(['index.html']));

    idb.seedDatabase('simmaster-assets', 'assets', 'field.glb', { sha256: 'abc' });
    idb.seedDatabase('simmaster-logs', 'records', '1', { msg: 'hello' });
    idb.seedDatabase('simmaster-assets-v1', 'entries', 'field.glb', { sha256: 'legacy' });
    idb.seedDatabase('simmaster-logs-v1', 'records', '1', { msg: 'legacy' });
    idb.seedDatabase('custom-stale-cache-db', 'meta', 'v', { old: true });

    const unregisterSpy = vi.fn().mockResolvedValue(true);
    const reloadSpy = vi.fn();

    // Verify vault indeed holds the identity BEFORE clearing
    const vaultBefore = await loadIdentityFromVault({ indexedDB: idb as unknown as IDBFactory });
    expect(vaultBefore?.publicPlayerId).toBe(created.publicPlayerId);

    // 3. Execute full web cache cleanup + reload
    const result = await clearAllWebCachesPreservingIdentity({
      localStorage: local,
      sessionStorage: session,
      caches,
      indexedDB: idb,
      serviceWorker: {
        getRegistrations: async () => [{ unregister: unregisterSpy }],
      },
      reload: true,
      onReload: reloadSpy,
    });

    // 4. Assert ALL non-identity caches/logs/temp keys are completely wiped
    expect(result.clearedCacheNames.sort()).toEqual(['simmaster-assets-v1', 'simmaster-static-v1']);
    expect(caches.buckets.size).toBe(0);

    expect(result.deletedIndexedDbNames).toContain('simmaster-assets');
    expect(result.deletedIndexedDbNames).toContain('simmaster-logs');
    expect(result.deletedIndexedDbNames).toContain('simmaster-assets-v1');
    expect(result.deletedIndexedDbNames).toContain('simmaster-logs-v1');
    expect(result.deletedIndexedDbNames).toContain('custom-stale-cache-db');
    expect(idb.dbs.has('simmaster-assets')).toBe(false);
    expect(idb.dbs.has('simmaster-logs')).toBe(false);
    expect(idb.dbs.has('simmaster-assets-v1')).toBe(false);
    expect(idb.dbs.has('simmaster-logs-v1')).toBe(false);
    expect(idb.dbs.has('custom-stale-cache-db')).toBe(false);

    expect(local.getItem('SIMMASTER_SESSION_V2')).toBeNull();
    expect(local.getItem('SIMMASTER_RESUME_V1')).toBeNull();
    expect(local.getItem('simmaster.log.level.v1')).toBeNull();
    expect(local.getItem('simmaster.relays.v1')).toBeNull();
    expect(local.getItem('simmaster.prefs.v1')).toBeNull();
    expect(local.getItem('simmaster.language')).toBeNull();
    expect(local.getItem('simmaster.identity.v1')).toBeNull();
    expect(session.getItem('SIMMASTER_SESSION_V2')).toBeNull();
    expect(result.removedLocalStorageKeys.length).toBe(8);

    expect(unregisterSpy).toHaveBeenCalledTimes(1);
    expect(result.unregisteredServiceWorkers).toBe(1);
    expect(reloadSpy).toHaveBeenCalledTimes(1);
    expect(result.reloaded).toBe(true);

    // 5. HARD EXEMPTION ASSERTIONS: ONLY the active Ed25519 identity DB & key are preserved; legacy DBs are deleted!
    expect(result.identityPreserved).toBe(true);
    expect(result.preservedLocalStorageKeys).toEqual([IDENTITY_STORAGE_KEY]);
    expect(result.preservedIndexedDbNames).toEqual([IDENTITY_VAULT_DB_NAME]);
    expect(idb.deletedCalls).not.toContain(IDENTITY_VAULT_DB_NAME);
    expect(idb.deletedCalls).toContain(LEGACY_IDENTITY_DB);
    expect(idb.deletedCalls).toContain(FOREIGN_IDENTITY_DB);
    expect(idb.dbs.has(IDENTITY_VAULT_DB_NAME)).toBe(true);
    expect(idb.dbs.has(LEGACY_IDENTITY_DB)).toBe(false);
    expect(idb.dbs.has(FOREIGN_IDENTITY_DB)).toBe(false);

    const vaultAfter = await loadIdentityFromVault({ indexedDB: idb as unknown as IDBFactory });
    expect(vaultAfter?.publicPlayerId).toBe(created.publicPlayerId);
    expect(vaultAfter?.privateKeyB64).toBe(created.privateKeyB64);

    // Re-import the reloaded backup to exercise key-pair and UID checks after cache clearing.
    const reloadedService = new IdentityService({
      storage: local,
      indexedDB: idb as unknown as IDBFactory,
    });
    const afterReload = reloadedService.getIdentity();
    expect(afterReload).not.toBeNull();
    expect(afterReload!.publicPlayerId).toBe(created.publicPlayerId);
    expect(afterReload!.publicKeyB64).toBe(created.publicKeyB64);
    expect(afterReload!.privateKeyB64).toBe(created.privateKeyB64);
    expect(parseIdentityBackup(afterReload!.identityCode).headerUid).toBe(created.publicPlayerId);

    const restored = await new IdentityService({ storage: new InMemoryEnumerableStorage(), subtle: null })
      .importIdentityPem(reloadedService.exportIdentityPem()!);
    expect(restored.publicPlayerId).toBe(created.publicPlayerId);
    expect(restored.privateKeyB64).toBe(created.privateKeyB64);
  });

  it('recovers identity from isolated simmaster-identity vault if localStorage was wiped externally, and only deletes vault on explicit clearIdentityAsync()', async () => {
    const local = new InMemoryEnumerableStorage();
    const idb = new InMemoryIndexedDbFactory();

    const serviceA = new IdentityService({
      storage: local,
      indexedDB: idb as unknown as IDBFactory,
    });
    const created = await serviceA.createIdentity('Vault Pilot');

    // Simulate external localStorage wipe (e.g. browser privacy cleaner) while IDB vault survives
    local.removeItem(IDENTITY_STORAGE_KEY);
    const serviceB = new IdentityService({
      storage: local,
      indexedDB: idb as unknown as IDBFactory,
    });
    expect(serviceB.getIdentity()).toBeNull();

    const recovered = await serviceB.restoreFromVault();
    expect(recovered).not.toBeNull();
    expect(recovered!.publicPlayerId).toBe(created.publicPlayerId);
    expect(recovered!.privateKeyB64).toBe(created.privateKeyB64);
    expect(local.getItem(IDENTITY_STORAGE_KEY)).toBeTruthy();

    // Explicit deletion (IdentityModal two-step delete) clears BOTH localStorage and vault
    await serviceB.clearIdentityAsync();
    expect(serviceB.getIdentity()).toBeNull();
    expect(local.getItem(IDENTITY_STORAGE_KEY)).toBeNull();
    const vaultAfterDelete = await loadIdentityFromVault({ indexedDB: idb as unknown as IDBFactory });
    expect(vaultAfterDelete).toBeNull();
  });

  it('retains the identity on a vault delete abort and notifies subscribers only after retry succeeds', async () => {
    const local = new InMemoryEnumerableStorage();
    const idb = new InMemoryIndexedDbFactory();
    const indexedDB = idb as unknown as IDBFactory;
    const service = new IdentityService({ storage: local, indexedDB });
    const created = await service.createIdentity('重试');
    const onChange = vi.fn();
    service.subscribe(onChange);
    idb.abortDelete = true;
    await expect(service.clearIdentityAsync()).rejects.toThrow('无法删除本机身份备份');
    expect(onChange).not.toHaveBeenCalled();
    expect(service.getIdentity()?.publicPlayerId).toBe(created.publicPlayerId);
    expect(new IdentityService({ storage: local }).getIdentity()?.publicPlayerId).toBe(created.publicPlayerId);
    expect((await loadIdentityFromVault({ indexedDB }))?.publicPlayerId).toBe(created.publicPlayerId);
    idb.abortDelete = false;
    await service.clearIdentityAsync();
    expect(onChange).toHaveBeenCalledExactlyOnceWith(null);
    expect(local.getItem(IDENTITY_STORAGE_KEY)).toBeNull();
    expect(await service.restoreFromVault()).toBeNull();
  });

  it('does not read identities from other databases', async () => {
    const idb = new InMemoryIndexedDbFactory();
    const created = await new IdentityService({ storage: new InMemoryEnumerableStorage() }).createIdentity('Private Pilot');
    idb.seedDatabase(FOREIGN_IDENTITY_DB, 'identities', 'primary', { id: 'primary', record: created, updatedAtMs: Date.now() });
    expect(await loadIdentityFromVault({ indexedDB: idb as unknown as IDBFactory })).toBeNull();
    expect(idb.dbs.has(FOREIGN_IDENTITY_DB)).toBe(true);
  });

  it('invokes Desktop IPC clearCache() (deleting render shader cache), preserves Ed25519 identity, and formats user-facing feedback', async () => {
    const local = new InMemoryEnumerableStorage();
    const idb = new InMemoryIndexedDbFactory();
    const service = new IdentityService({
      storage: local,
      indexedDB: idb as unknown as IDBFactory,
    });
    const created = await service.createIdentity('Desktop Shader Pilot');
    local.setItem('simmaster.prefs.v1', JSON.stringify({ activeRenderBackendId: 'render-shm' }));

    const desktopClearResult: DesktopClearCacheResult = {
      ok: true,
      clearedBytes: 12 * 1024 * 1024,
      deletedFiles: 18,
      shaderCacheCleared: true,
      shaderCachePath: 'C:/Users/Test/AppData/Roaming/SimMaster/cache/shaders',
      physicsCacheCleared: true,
      browserCacheCleared: true,
      renderStopped: true,
      lockedFilesCount: 0,
      restartRequired: false,
    };
    const desktopClearSpy = vi.fn().mockResolvedValue(desktopClearResult);

    const prevWindow = (globalThis as { window?: unknown }).window;
    const stubWindow = {
      simmasterDesktop: {
        isElectron: true,
        clearCache: desktopClearSpy,
      },
    };
    (globalThis as { window?: unknown }).window = stubWindow;

    try {
      const result = await clearAllWebCachesPreservingIdentity({
        localStorage: local,
        sessionStorage: new InMemoryEnumerableStorage(),
        caches: new InMemoryCacheStorage(),
        indexedDB: idb,
        serviceWorker: null,
        reload: false,
      });

      expect(desktopClearSpy).toHaveBeenCalledTimes(1);
      expect(result.desktopResult).toEqual(desktopClearResult);
      expect(result.identityPreserved).toBe(true);
      expect(result.removedLocalStorageKeys).toContain('simmaster.prefs.v1');
      expect(local.getItem(IDENTITY_STORAGE_KEY)).toBeTruthy();
      expect(idb.dbs.has(IDENTITY_VAULT_DB_NAME)).toBe(true);

      const vaultAfter = await loadIdentityFromVault({ indexedDB: idb as unknown as IDBFactory });
      expect(vaultAfter?.publicPlayerId).toBe(created.publicPlayerId);
      expect(vaultAfter?.privateKeyB64).toBe(created.privateKeyB64);

      const feedback = formatClearCacheFeedback(result, (key, ...args) =>
        key === 'web.cache.clearedDesktopWithBytesToast'
          ? `已清空缓存与光追着色器缓存（释放 ${args[0]}）`
          : key,
      );
      expect(feedback.kind).toBe('success');
      expect(feedback.message).toContain('光追着色器缓存');
      expect(feedback.message).toContain('12.0 MB');
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
    }
  });

  it('handles Desktop clearCache() IPC failure gracefully without breaking identity preservation', async () => {
    const local = new InMemoryEnumerableStorage();
    const idb = new InMemoryIndexedDbFactory();
    const service = new IdentityService({
      storage: local,
      indexedDB: idb as unknown as IDBFactory,
    });
    const created = await service.createIdentity('Resilient Pilot');

    const result = await clearAllWebCachesPreservingIdentity({
      localStorage: local,
      sessionStorage: new InMemoryEnumerableStorage(),
      caches: null,
      indexedDB: idb,
      serviceWorker: null,
      desktopClearCache: async () => {
        throw new Error('IPC channel closed');
      },
      reload: false,
    });

    expect(result.identityPreserved).toBe(true);
    expect(result.desktopResult?.ok).toBe(false);
    expect(result.desktopResult?.shaderCacheCleared).toBe(false);
    expect(result.desktopResult?.error).toContain('IPC channel closed');
    const vaultAfter = await loadIdentityFromVault({ indexedDB: idb as unknown as IDBFactory });
    expect(vaultAfter?.publicPlayerId).toBe(created.publicPlayerId);
  });
});
