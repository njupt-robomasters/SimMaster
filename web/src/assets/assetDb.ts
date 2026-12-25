export const ASSET_CACHE_DB_NAME = 'simmaster-assets';
export const ASSET_CACHE_SCHEMA_VERSION = 2;

const STORE_ASSETS = 'assets';

export interface CachedAssetMeta {
  path: string;
  sha256: string;
  sizeBytes: number;
  bundleId: string;
  contentType: string;
  schemaVersion: number;
  updatedAt: number;
  /** Alias for `updatedAt` kept for callers reading `cachedAtMs`. */
  cachedAtMs?: number;
}

export interface CachedAssetRecord extends CachedAssetMeta {
  blob: Blob;
}

export type AssetStorageBackend = 'indexeddb' | 'memory';

export interface AssetStorageOptions {
  dbName?: string;
  forceMemory?: boolean;
  /** Optional IndexedDB factory override for deterministic unit tests. */
  indexedDB?: IDBFactory | null;
}

export type AssetPutMeta = Omit<CachedAssetMeta, 'schemaVersion' | 'updatedAt'> & {
  schemaVersion?: number;
  updatedAt?: number;
};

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

function isValidBlobLike(val: unknown, expectedSizeBytes: number): val is Blob {
  if (!val || typeof val !== 'object') return false;
  const blob = val as Partial<Blob>;
  if (typeof blob.size !== 'number') return false;
  if (expectedSizeBytes > 0 && blob.size <= 0) return false;
  return true;
}

function toMeta(record: CachedAssetRecord): CachedAssetMeta {
  return {
    path: record.path,
    sha256: record.sha256,
    sizeBytes: record.sizeBytes,
    bundleId: record.bundleId,
    contentType: record.contentType,
    schemaVersion: record.schemaVersion,
    updatedAt: record.updatedAt,
    cachedAtMs: record.updatedAt,
  };
}

/**
 * Single-path IndexedDB asset persistence (`simmaster-assets`, schema v2).
 * Every environment (HTTPS, localhost, plain-HTTP LAN, Electron) stores
 * `{ path, sha256, sizeBytes, bundleId, contentType, schemaVersion, updatedAt, blob }`
 * atomically in one IndexedDB object store transaction, with automatic silent rebuild
 * on schema mismatch or corrupted DB open, and an in-memory fallback when IDB is unavailable.
 */
export class AssetStorage {
  private readonly dbName: string;
  private readonly forceMemory: boolean;
  private readonly indexedDbOverride?: IDBFactory | null;

  private initPromise: Promise<void> | null = null;
  private db: IDBDatabase | null = null;
  private backend: AssetStorageBackend = 'memory';

  private readonly memRecords = new Map<string, CachedAssetRecord>();

  constructor(options: AssetStorageOptions = {}) {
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

  async init(): Promise<void> {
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
      await deleteDatabaseSafe(idb, this.dbName);
      try {
        const rebuilt = await this.openDbOnce(idb);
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
          }
        };
        resolve(db);
      };
      request.onerror = () => reject(request.error ?? new Error('Failed to open IndexedDB'));
      request.onblocked = () => reject(new Error('IndexedDB open blocked'));
    });
  }

  private async clearStoreOnly(): Promise<void> {
    this.memRecords.clear();
    if (!this.db) return;
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = this.db!.transaction(STORE_ASSETS, 'readwrite');
        tx.objectStore(STORE_ASSETS).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error ?? new Error('IDB clear transaction aborted'));
      });
    } catch {
      // Ignore cleanup errors.
    }
  }

  async getRecord(path: string): Promise<CachedAssetRecord | null> {
    await this.init();
    if (!this.db) {
      const mem = this.memRecords.get(path) ?? null;
      if (!mem) return null;
      if (mem.schemaVersion !== ASSET_CACHE_SCHEMA_VERSION) {
        this.memRecords.clear();
        return null;
      }
      return isValidBlobLike(mem.blob, mem.sizeBytes) ? mem : null;
    }

    try {
      const record = await new Promise<CachedAssetRecord | null>((resolve, reject) => {
        const tx = this.db!.transaction(STORE_ASSETS, 'readonly');
        const req = tx.objectStore(STORE_ASSETS).get(path);
        req.onsuccess = () => resolve((req.result as CachedAssetRecord | undefined) ?? null);
        req.onerror = () => reject(req.error);
        tx.onabort = () => reject(tx.error ?? new Error('IDB read transaction aborted'));
      });
      if (!record) {
        const mem = this.memRecords.get(path) ?? null;
        if (!mem) return null;
        if (mem.schemaVersion !== ASSET_CACHE_SCHEMA_VERSION) {
          this.memRecords.delete(path);
          return null;
        }
        return isValidBlobLike(mem.blob, mem.sizeBytes) ? mem : null;
      }
      if (record.schemaVersion !== ASSET_CACHE_SCHEMA_VERSION) {
        await this.clearStoreOnly();
        return null;
      }
      if (!isValidBlobLike(record.blob, record.sizeBytes)) {
        void this.deletePath(path);
        return null;
      }
      return record;
    } catch {
      const mem = this.memRecords.get(path) ?? null;
      return mem &&
        mem.schemaVersion === ASSET_CACHE_SCHEMA_VERSION &&
        isValidBlobLike(mem.blob, mem.sizeBytes)
        ? mem
        : null;
    }
  }

  async getMeta(path: string): Promise<CachedAssetMeta | null> {
    const record = await this.getRecord(path);
    return record ? toMeta(record) : null;
  }

  async getAllMeta(): Promise<CachedAssetMeta[]> {
    await this.init();
    if (!this.db) {
      const out: CachedAssetMeta[] = [];
      for (const rec of this.memRecords.values()) {
        if (rec.schemaVersion !== ASSET_CACHE_SCHEMA_VERSION) {
          this.memRecords.clear();
          return [];
        }
        if (isValidBlobLike(rec.blob, rec.sizeBytes)) {
          out.push(toMeta(rec));
        }
      }
      return out;
    }

    try {
      const records = await new Promise<CachedAssetRecord[]>((resolve, reject) => {
        const tx = this.db!.transaction(STORE_ASSETS, 'readonly');
        const req = tx.objectStore(STORE_ASSETS).getAll();
        req.onsuccess = () => resolve((req.result as CachedAssetRecord[]) ?? []);
        req.onerror = () => reject(req.error);
        tx.onabort = () => reject(tx.error ?? new Error('IDB getAll transaction aborted'));
      });

      const metas: CachedAssetMeta[] = [];
      const seenPaths = new Set<string>();
      for (const rec of records) {
        if (!rec || rec.schemaVersion !== ASSET_CACHE_SCHEMA_VERSION) {
          await this.clearStoreOnly();
          return [];
        }
        if (isValidBlobLike(rec.blob, rec.sizeBytes)) {
          seenPaths.add(rec.path);
          metas.push(toMeta(rec));
        }
      }
      for (const mem of this.memRecords.values()) {
        if (
          !seenPaths.has(mem.path) &&
          mem.schemaVersion === ASSET_CACHE_SCHEMA_VERSION &&
          isValidBlobLike(mem.blob, mem.sizeBytes)
        ) {
          metas.push(toMeta(mem));
        }
      }
      return metas;
    } catch {
      return Array.from(this.memRecords.values())
        .filter(
          (rec) =>
            rec.schemaVersion === ASSET_CACHE_SCHEMA_VERSION &&
            isValidBlobLike(rec.blob, rec.sizeBytes),
        )
        .map(toMeta);
    }
  }

  async hasBlob(path: string): Promise<boolean> {
    const record = await this.getRecord(path);
    return record !== null;
  }

  async getBlob(path: string): Promise<Blob | null> {
    const record = await this.getRecord(path);
    return record?.blob ?? null;
  }

  async put(meta: AssetPutMeta, blob: Blob): Promise<void> {
    await this.init();
    const updatedAt = meta.updatedAt ?? meta.cachedAtMs ?? Date.now();
    const record: CachedAssetRecord = {
      path: meta.path,
      sha256: meta.sha256,
      sizeBytes: meta.sizeBytes,
      bundleId: meta.bundleId,
      contentType: meta.contentType || blob.type || 'application/octet-stream',
      schemaVersion: ASSET_CACHE_SCHEMA_VERSION,
      updatedAt,
      blob,
    };

    if (this.db) {
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = this.db!.transaction(STORE_ASSETS, 'readwrite');
          tx.objectStore(STORE_ASSETS).put(record);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error ?? new Error('IDB transaction aborted'));
        });
        this.memRecords.delete(record.path);
        return;
      } catch {
        // Fall through to in-memory cache when IndexedDB write fails (e.g. quota exceeded).
      }
    }

    this.memRecords.set(record.path, record);
  }

  async deletePath(path: string): Promise<void> {
    await this.deletePaths([path]);
  }

  async deletePaths(paths: string[]): Promise<void> {
    await this.init();
    if (paths.length === 0) return;

    if (this.db) {
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = this.db!.transaction(STORE_ASSETS, 'readwrite');
          const store = tx.objectStore(STORE_ASSETS);
          for (const p of paths) {
            store.delete(p);
          }
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error ?? new Error('IDB delete transaction aborted'));
        });
      } catch {
        // Continue clearing memory fallback.
      }
    }

    for (const p of paths) {
      this.memRecords.delete(p);
    }
  }

  async clearAll(): Promise<number> {
    await this.init();
    let count = this.memRecords.size;

    if (this.db) {
      try {
        const dbRecords = await new Promise<CachedAssetRecord[]>((resolve, reject) => {
          const tx = this.db!.transaction(STORE_ASSETS, 'readonly');
          const req = tx.objectStore(STORE_ASSETS).getAll();
          req.onsuccess = () => resolve((req.result as CachedAssetRecord[]) ?? []);
          req.onerror = () => reject(req.error);
        });
        const uniquePaths = new Set<string>(this.memRecords.keys());
        for (const rec of dbRecords) {
          if (rec?.path) uniquePaths.add(rec.path);
        }
        count = uniquePaths.size;
      } catch {
        // Ignore count error; proceed with clear.
      }
    }

    await this.clearStoreOnly();
    return count;
  }

  dispose(): void {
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
