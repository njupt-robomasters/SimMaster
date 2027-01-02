import { ASSET_CACHE_DB_NAME } from '@/contracts';
import { openVersionedIdb, resolveIndexedDb } from '@/platform/idb';
import type { AssetStorageBackend, AssetStorageOptions, CachedAssetRecord } from './assetDb';

export { ASSET_CACHE_DB_NAME };
export const ASSET_CACHE_SCHEMA_VERSION = 3;

const STORE_ASSETS = 'assets';

/** The IndexedDB connection and its transactions. The caller owns metadata and write ordering. */
export class IndexedAssetStore {
  private readonly dbName: string;
  private readonly forceMemory: boolean;
  private readonly indexedDbOverride?: IDBFactory | null;

  private initPromise: Promise<void> | null = null;
  private db: IDBDatabase | null = null;
  private backend: AssetStorageBackend = 'memory';
  private closed = false;

  constructor(options: AssetStorageOptions, private readonly onVersionChange: () => void) {
    this.dbName = options.dbName ?? ASSET_CACHE_DB_NAME;
    this.forceMemory = options.forceMemory ?? false;
    this.indexedDbOverride = options.indexedDB;
  }

  getDbName(): string {
    return this.dbName;
  }

  getBackend(): AssetStorageBackend {
    return this.backend;
  }

  get available(): boolean {
    return this.db !== null;
  }

  get disposed(): boolean {
    return this.closed;
  }

  /** Diagnostics may wait for an existing open but must never start or rebuild the database. */
  get pendingOpen(): Promise<void> | null {
    return this.initPromise;
  }

  get diagnosticsAvailable(): boolean {
    return !this.closed && (this.available || this.forceMemory || !resolveIndexedDb(this.indexedDbOverride));
  }

  async init(): Promise<void> {
    if (this.disposed) return;
    if (!this.initPromise) {
      this.initPromise = this.doInit();
    }
    return this.initPromise;
  }

  private async doInit(): Promise<void> {
    if (this.forceMemory) {
      this.backend = 'memory';
      return;
    }

    const idb = resolveIndexedDb(this.indexedDbOverride);
    if (!idb) {
      this.backend = 'memory';
      return;
    }

    const db = await openVersionedIdb({
      idb,
      dbName: this.dbName,
      schemaVersion: ASSET_CACHE_SCHEMA_VERSION,
      requiredStore: STORE_ASSETS,
      isDisposed: () => this.disposed,
      onUpgrade: (upgradeDb, oldVersion) => {
        const existingNames = Array.from(upgradeDb.objectStoreNames ?? []);
        const shouldResetStores =
          (oldVersion > 0 && oldVersion !== ASSET_CACHE_SCHEMA_VERSION) ||
          existingNames.some((name) => name !== STORE_ASSETS);
        if (shouldResetStores) {
          for (const storeName of existingNames) {
            if (typeof upgradeDb.deleteObjectStore === 'function') {
              upgradeDb.deleteObjectStore(storeName);
            }
          }
        }
        if (!upgradeDb.objectStoreNames.contains(STORE_ASSETS)) {
          const store = upgradeDb.createObjectStore(STORE_ASSETS, { keyPath: 'path' });
          if (typeof store.createIndex === 'function') {
            store.createIndex('bundleId', 'bundleId', { unique: false });
          }
        }
      },
      onVersionChange: (changedDb) => {
        if (this.db === changedDb) {
          this.db = null;
          this.initPromise = null;
          this.onVersionChange();
        }
      },
    });

    if (db) {
      this.db = db;
      this.backend = 'indexeddb';
      return;
    }

    this.db = null;
    this.backend = 'memory';
  }

  readAllRecords(waitForCommit = false): Promise<CachedAssetRecord[]> {
    return new Promise((resolve, reject) => {
      const tx = this.db!.transaction(STORE_ASSETS, 'readonly');
      const store = tx.objectStore(STORE_ASSETS);
      tx.onabort = () => reject(tx.error ?? new Error('IDB meta scan transaction aborted'));
      // A successful request can still be followed by an aborted transaction.
      const finish = (records: CachedAssetRecord[]) => {
        if (waitForCommit) tx.oncomplete = () => resolve(records);
        else resolve(records);
      };
      tx.onerror = () => reject(tx.error ?? new Error('IDB meta scan failed'));
      if (typeof store.getAll === 'function') {
        const req = store.getAll();
        req.onsuccess = () => finish(req.result);
        req.onerror = () => reject(req.error);
        return;
      }
      const records: CachedAssetRecord[] = [];
      const req = store.openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return finish(records);
        records.push(cursor.value);
        cursor.continue();
      };
      req.onerror = () => reject(req.error);
    });
  }

  readRecord(path: string): Promise<CachedAssetRecord | null> {
    return new Promise((resolve, reject) => {
      const tx = this.db!.transaction(STORE_ASSETS, 'readonly');
      const req = tx.objectStore(STORE_ASSETS).get(path);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => reject(req.error);
      tx.onabort = () => reject(tx.error ?? new Error('IDB read transaction aborted'));
    });
  }

  writeRecords(records: CachedAssetRecord[], victims: string[] = []): Promise<void> {
    return new Promise((resolve, reject) => {
      const tx = this.db!.transaction(STORE_ASSETS, 'readwrite');
      const store = tx.objectStore(STORE_ASSETS);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error('IDB transaction aborted'));
      tx.onerror = (e) => reject((e?.target as IDBRequest)?.error ?? tx.error);
      try {
        for (const path of victims) store.delete(path);
        for (const record of records) store.put(record);
      } catch (error) {
        tx.abort?.();
        reject(error);
      }
    });
  }

  clear(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const tx = this.db!.transaction(STORE_ASSETS, 'readwrite');
      tx.objectStore(STORE_ASSETS).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('IDB clear transaction aborted'));
    });
  }

  removeRecords(paths: readonly string[]): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const tx = this.db!.transaction(STORE_ASSETS, 'readwrite');
      const store = tx.objectStore(STORE_ASSETS);
      for (const p of paths) {
        store.delete(p);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('IDB delete transaction aborted'));
    });
  }

  countRecords(memoryPaths: Iterable<string>): Promise<number> {
    return new Promise<number>((resolve, reject) => {
      const tx = this.db!.transaction(STORE_ASSETS, 'readonly');
      const store = tx.objectStore(STORE_ASSETS);
      if (typeof store.count === 'function') {
        const req = store.count();
        req.onsuccess = () => resolve(typeof req.result === 'number' ? req.result : 0);
        req.onerror = () => reject(req.error);
      } else {
        const req = store.getAll();
        req.onsuccess = () => {
          const dbRecords = (req.result as CachedAssetRecord[]) ?? [];
          const uniquePaths = new Set<string>(memoryPaths);
          for (const rec of dbRecords) {
            if (rec?.path) uniquePaths.add(rec.path);
          }
          resolve(uniquePaths.size);
        };
        req.onerror = () => reject(req.error);
      }
    });
  }

  dispose(): void {
    this.closed = true;
    if (this.db) {
      try {
        this.db.close();
      } catch { /* intentionally ignored: IDB handle may already be closed */ }
      this.db = null;
    }
    this.initPromise = null;
  }
}
