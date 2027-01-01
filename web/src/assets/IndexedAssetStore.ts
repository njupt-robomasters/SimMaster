import type { AssetStorageBackend, AssetStorageOptions, CachedAssetRecord } from './assetDb';

export const ASSET_CACHE_DB_NAME = 'simmaster-assets';
export const ASSET_CACHE_SCHEMA_VERSION = 2;

const STORE_ASSETS = 'assets';

function resolveIndexedDb(override?: IDBFactory | null): IDBFactory | null {
  if (override !== undefined) return override;
  try {
    if (typeof globalThis !== 'undefined' && typeof globalThis.indexedDB !== 'undefined') {
      return globalThis.indexedDB;
    }
  } catch {
    // Restricted storage environment.
  }
  return null;
}

function deleteDatabaseSafe(idb: IDBFactory, dbName: string, timeoutMs = 400): Promise<void> {
  return new Promise<void>((resolve) => {
    if (typeof idb.deleteDatabase !== 'function') {
      resolve();
      return;
    }
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    try {
      const req = idb.deleteDatabase(dbName);
      req.onsuccess = () => finish();
      req.onerror = () => finish();
      req.onblocked = () => setTimeout(finish, Math.min(100, timeoutMs));
    } catch {
      finish();
    }
  });
}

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

    try {
      const db = await this.openDbOnce(idb);
      if (this.disposed) return db.close();
      if (!db.objectStoreNames.contains(STORE_ASSETS)) {
        try {
          db.close();
        } catch {
          // Ignore close error.
        }
        throw new Error(`IndexedDB "${this.dbName}" missing required object store "${STORE_ASSETS}"`);
      }
      this.db = db;
      this.backend = 'indexeddb';
      return;
    } catch {
      // Schema version mismatch (e.g. VersionError) or corrupted DB open:
      // silently delete and rebuild `simmaster-assets` once.
      if (this.disposed) return;
      await deleteDatabaseSafe(idb, this.dbName);
      if (this.disposed) return;
      try {
        const rebuilt = await this.openDbOnce(idb);
        if (this.disposed) return rebuilt.close();
        if (rebuilt.objectStoreNames.contains(STORE_ASSETS)) {
          this.db = rebuilt;
          this.backend = 'indexeddb';
          return;
        }
        try {
          rebuilt.close();
        } catch {
          // Ignore close error.
        }
      } catch {
        // Fall through to in-memory fallback.
      }
    }

    this.db = null;
    this.backend = 'memory';
  }

  private openDbOnce(idb: IDBFactory): Promise<IDBDatabase> {
    return new Promise<IDBDatabase>((resolve, reject) => {
      let request: IDBOpenDBRequest;
      try {
        request = idb.open(this.dbName, ASSET_CACHE_SCHEMA_VERSION);
      } catch (err) {
        reject(err);
        return;
      }

      request.onupgradeneeded = (event) => {
        const db = request.result;
        const oldVersion =
          typeof (event as IDBVersionChangeEvent | undefined)?.oldVersion === 'number'
            ? (event as IDBVersionChangeEvent).oldVersion
            : 0;
        const existingNames = Array.from(db.objectStoreNames ?? []);
        const shouldResetStores =
          (oldVersion > 0 && oldVersion !== ASSET_CACHE_SCHEMA_VERSION) ||
          existingNames.some((name) => name !== STORE_ASSETS);

        if (shouldResetStores) {
          for (const storeName of existingNames) {
            if (typeof db.deleteObjectStore === 'function') {
              db.deleteObjectStore(storeName);
            }
          }
        }

        if (!db.objectStoreNames.contains(STORE_ASSETS)) {
          const store = db.createObjectStore(STORE_ASSETS, { keyPath: 'path' });
          if (typeof store.createIndex === 'function') {
            store.createIndex('bundleId', 'bundleId', { unique: false });
          }
        }
      };

      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          try {
            db.close();
          } catch {
            // Ignore close error.
          }
          if (this.db === db) {
            this.db = null;
            this.initPromise = null;
            this.onVersionChange();
          }
        };
        resolve(db);
      };
      request.onerror = () => reject(request.error ?? new Error('Failed to open IndexedDB'));
      request.onblocked = () => reject(new Error('IndexedDB open blocked'));
    });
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
      } catch {
        // Ignore.
      }
      this.db = null;
    }
    this.initPromise = null;
  }
}
