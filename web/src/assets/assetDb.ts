import type { AssetFileEntry } from '@/contracts';
import { sameAssetContent, validStoredAsset } from './assetIntegrity';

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
  return Number.isSafeInteger(expectedSizeBytes) && expectedSizeBytes >= 0 && blob.size === expectedSizeBytes;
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
  private metaCache: Map<string, CachedAssetMeta> | null = null;
  private metaLoadPromise: Promise<Map<string, CachedAssetMeta>> | null = null;
  private metaEpoch = 0;
  private readonly accessed = new Map<string, number>();
  private writes = Promise.resolve();
  private disposed = false;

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
            this.metaCache = null;
            this.metaLoadPromise = null;
            this.metaEpoch += 1;
          }
        };
        resolve(db);
      };
      request.onerror = () => reject(request.error ?? new Error('Failed to open IndexedDB'));
      request.onblocked = () => reject(new Error('IndexedDB open blocked'));
    });
  }

  private async clearStoreOnly(): Promise<void> {
    this.metaEpoch += 1;
    this.memRecords.clear();
    this.accessed.clear();
    if (this.metaCache !== null) {
      this.metaCache.clear();
    }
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

  private readAllRecords(waitForCommit = false): Promise<CachedAssetRecord[]> {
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

  private async loadMetaCacheOnce(attempt = 0): Promise<Map<string, CachedAssetMeta>> {
    await this.init();
    let startEpoch = this.metaEpoch;

    if (!this.db) {
      const map = new Map<string, CachedAssetMeta>();
      for (const rec of this.memRecords.values()) {
        if (rec.schemaVersion !== ASSET_CACHE_SCHEMA_VERSION) {
          this.memRecords.clear();
          this.metaCache = new Map();
          return this.metaCache;
        }
        if (isValidBlobLike(rec.blob, rec.sizeBytes)) {
          map.set(rec.path, toMeta(rec));
        }
      }
      if (this.metaEpoch === startEpoch) {
        this.metaCache = map;
      }
      return this.metaCache ?? map;
    }

    try {
      const records = await this.readAllRecords();
      if (records.some((rec) => rec?.schemaVersion !== ASSET_CACHE_SCHEMA_VERSION)) {
        await this.clearStoreOnly();
        this.metaCache = new Map();
        return this.metaCache;
      }
      // Schema v2 predates mandatory hashes. Validate existing blobs once per open, in small
      // batches so startup never materializes an entire asset library as ArrayBuffers.
      const map = new Map<string, CachedAssetMeta>();
      const invalid: string[] = [];
      for (let start = 0; start < records.length; start += 2) {
        const batch = records.slice(start, start + 2);
        const checks = await Promise.all(batch.map(validStoredAsset));
        batch.forEach((rec, index) => {
          if (checks[index]) map.set(rec.path, toMeta(rec));
          else if (!this.memRecords.has(rec.path)) invalid.push(rec.path);
        });
      }
      if (invalid.length && this.metaEpoch === startEpoch) {
        // A quota-recovery write may be waiting on this scan. Do the guarded cleanup
        // directly, so it cannot queue behind its own caller.
        await this.removeRecords(invalid);
        startEpoch++;
      }
      for (const mem of this.memRecords.values()) {
        if (
          mem.schemaVersion === ASSET_CACHE_SCHEMA_VERSION &&
          isValidBlobLike(mem.blob, mem.sizeBytes)
        ) {
          map.set(mem.path, toMeta(mem));
        }
      }
      if (this.metaEpoch === startEpoch) {
        this.metaCache = map;
        return map;
      }
      if (this.disposed) return new Map();
      if (attempt < 2) {
        return this.loadMetaCacheOnce(attempt + 1);
      }
      return map;
    } catch {
      const fallback = new Map<string, CachedAssetMeta>();
      for (const rec of this.memRecords.values()) {
        if (
          rec.schemaVersion === ASSET_CACHE_SCHEMA_VERSION &&
          isValidBlobLike(rec.blob, rec.sizeBytes)
        ) {
          fallback.set(rec.path, toMeta(rec));
        }
      }
      return fallback;
    }
  }

  private ensureMetaCache(): Promise<Map<string, CachedAssetMeta>> {
    if (this.disposed) return Promise.resolve(new Map());
    if (this.metaCache !== null) {
      return Promise.resolve(this.metaCache);
    }
    if (!this.metaLoadPromise) {
      this.metaLoadPromise = this.loadMetaCacheOnce().finally(() => {
        this.metaLoadPromise = null;
      });
    }
    return this.metaLoadPromise;
  }

  async getRecord(path: string): Promise<CachedAssetRecord | null> {
    await this.init();
    const mem = this.memRecords.get(path);
    if (mem) {
      if (mem.schemaVersion !== ASSET_CACHE_SCHEMA_VERSION || !isValidBlobLike(mem.blob, mem.sizeBytes)) {
        this.memRecords.delete(path);
        this.metaCache?.delete(path);
        return null;
      }
      this.accessed.set(path, Date.now());
      return mem;
    }
    if (!this.db) return null;
    const readEpoch = this.metaEpoch;
    try {
      const record = await this.readRecord(path);
      if (!record) {
        if (readEpoch === this.metaEpoch) this.metaCache?.delete(path);
        return null;
      }
      if (record.schemaVersion !== ASSET_CACHE_SCHEMA_VERSION) {
        await this.enqueueWrite(async () => {
          if (readEpoch === this.metaEpoch) await this.clearStoreOnly();
        });
        return null;
      }
      if (record.path !== path || !await validStoredAsset(record)) {
        await this.enqueueWrite(async () => {
          if (readEpoch === this.metaEpoch) await this.removeRecords([path]);
        });
        return null;
      }
      if (this.disposed) return null;
      if (readEpoch === this.metaEpoch) this.metaCache?.set(path, toMeta(record));
      this.accessed.set(path, Date.now());
      return record;
    } catch {
      return null;
    }
  }

  private readRecord(path: string): Promise<CachedAssetRecord | null> {
    return new Promise((resolve, reject) => {
      const tx = this.db!.transaction(STORE_ASSETS, 'readonly');
      const req = tx.objectStore(STORE_ASSETS).get(path);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => reject(req.error);
      tx.onabort = () => reject(tx.error ?? new Error('IDB read transaction aborted'));
    });
  }

  async getMeta(path: string): Promise<CachedAssetMeta | null> {
    const cache = await this.ensureMetaCache();
    return cache.get(path) ?? null;
  }

  async getMetaMap(): Promise<ReadonlyMap<string, CachedAssetMeta>> {
    return this.ensureMetaCache();
  }

  /** Export is observational only. Never open/rebuild storage or trust the UI's warm index. */
  async readDiagnosticMeta(): Promise<ReadonlyMap<string, CachedAssetMeta>> {
    await this.initPromise;
    await this.writes;
    if (this.disposed || (!this.db && !this.forceMemory && resolveIndexedDb(this.indexedDbOverride))) {
      throw new Error('Asset storage unavailable');
    }
    const memory = Array.from(this.memRecords.values());
    const records = this.db ? await this.readAllRecords(true) : [];
    const snapshot = new Map<string, CachedAssetMeta>();
    for (const record of records) {
      if (record?.schemaVersion !== ASSET_CACHE_SCHEMA_VERSION || !await validStoredAsset(record)) {
        throw new Error('Invalid asset cache record');
      }
      snapshot.set(record.path, toMeta(record));
    }
    // The in-process fallback already holds verified writes and shadows stale IDB values.
    for (const record of memory) {
      if (record.schemaVersion !== ASSET_CACHE_SCHEMA_VERSION || !isValidBlobLike(record.blob, record.sizeBytes)) {
        throw new Error('Invalid in-memory asset');
      }
      snapshot.set(record.path, toMeta(record));
    }
    return snapshot;
  }

  async getAllMeta(): Promise<CachedAssetMeta[]> {
    const cache = await this.ensureMetaCache();
    return Array.from(cache.values());
  }

  async hasBlob(path: string): Promise<boolean> {
    const cache = await this.ensureMetaCache();
    return cache.has(path);
  }

  async getBlob(path: string): Promise<Blob | null> {
    const record = await this.getRecord(path);
    return record?.blob ?? null;
  }

  /** Queue at call time, before waiting on an IndexedDB open. A clear fences all earlier writes. */
  private enqueueWrite(action: () => Promise<void>): Promise<void> {
    const task = this.writes.then(async () => {
      await this.init();
      if (!this.disposed) await action();
    });
    this.writes = task.catch(() => {});
    return task;
  }

  put(meta: AssetPutMeta, blob: Blob, protectedPaths?: ReadonlySet<string>): Promise<void> {
    const record: CachedAssetRecord = {
      path: meta.path,
      sha256: meta.sha256,
      sizeBytes: meta.sizeBytes,
      bundleId: meta.bundleId,
      contentType: meta.contentType || blob.type || 'application/octet-stream',
      schemaVersion: ASSET_CACHE_SCHEMA_VERSION,
      updatedAt: meta.updatedAt ?? meta.cachedAtMs ?? Date.now(),
      blob,
    };
    return this.enqueueWrite(() => this.commit(record, protectedPaths));
  }

  private async commit(record: CachedAssetRecord, protectedPaths?: ReadonlySet<string>): Promise<void> {
    this.metaEpoch++;
    const persisted = this.db && await this.persist(record, protectedPaths);
    if (this.disposed) return;
    if (persisted) this.memRecords.delete(record.path);
    else this.memRecords.set(record.path, record);
    this.accessed.set(record.path, Date.now());
    this.metaCache?.set(record.path, toMeta(record));
    this.metaEpoch++;
  }

  private async persist(record: CachedAssetRecord, protectedPaths?: ReadonlySet<string>): Promise<boolean> {
    try {
      await this.writeRecords([record]);
      return true;
    } catch (error) {
      if ((error as DOMException)?.name !== 'QuotaExceededError') return false;
    }

    const metadata = await this.getAllMeta();
    const recency = (meta: CachedAssetMeta) => this.accessed.get(meta.path) ?? meta.updatedAt;
    const candidates = metadata.filter((m) => m.path !== record.path && !protectedPaths?.has(m.path) &&
      !this.memRecords.has(m.path)).sort((a, b) => recency(a) - recency(b));
    const victims: string[] = [];
    let reclaimed = 0;
    for (const item of candidates) {
      victims.push(item.path);
      reclaimed += item.sizeBytes;
      if (reclaimed >= record.sizeBytes) break;
    }
    if (!victims.length) return false;
    try {
      await this.writeRecords([record], victims);
    } catch {
      // A second quota failure rolls back both write and deletions. Keep this version in memory.
      return false;
    }
    for (const path of victims) {
      this.metaCache?.delete(path);
      this.accessed.delete(path);
    }
    return true;
  }

  private writeRecords(records: CachedAssetRecord[], victims: string[] = []): Promise<void> {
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

  /** Move retired paths and reassign bundles in a single transaction, including one-to-many renames. */
  reconcileManifest(files: ReadonlyMap<string, AssetFileEntry>, signal: AbortSignal): Promise<void> {
    return this.enqueueWrite(async () => {
      const meta = await this.ensureMetaCache();
      const retired = new Map<string, CachedAssetMeta[]>();
      for (const item of meta.values()) {
        if (files.has(item.path)) continue;
        const candidates = retired.get(item.sha256) ?? [];
        candidates.push(item);
        retired.set(item.sha256, candidates);
      }

      const sources = new Map<string, CachedAssetRecord>();
      const replacements: CachedAssetRecord[] = [];
      for (const file of files.values()) {
        signal.throwIfAborted();
        const existing = meta.get(file.path);
        const unchanged = existing && sameAssetContent(existing, file);
        if (unchanged && existing.bundleId === file.bundleId) continue;
        const source = unchanged ? existing : retired.get(file.sha256)?.find(item => sameAssetContent(item, file));
        if (!source) continue;
        let record = sources.get(source.path);
        if (!record) {
          const stored = this.memRecords.get(source.path) ?? (this.db && await this.readRecord(source.path));
          if (!stored || stored.schemaVersion !== ASSET_CACHE_SCHEMA_VERSION || stored.path !== source.path ||
              !sameAssetContent(stored, file) || !await validStoredAsset(stored)) continue;
          sources.set(source.path, stored);
          record = stored;
        }
        replacements.push({ ...record, path: file.path, bundleId: file.bundleId, contentType: file.contentType });
      }
      if (!replacements.length || this.disposed) return;
      signal.throwIfAborted();
      const moved = [...sources.keys()].filter(path => !files.has(path));
      this.metaEpoch++;
      if (this.db) await this.writeRecords(replacements, moved);
      if (this.disposed) return;
      for (const path of moved) {
        this.accessed.delete(path);
        this.memRecords.delete(path);
        meta.delete(path);
      }
      for (const record of replacements) {
        if (this.db) this.memRecords.delete(record.path);
        else this.memRecords.set(record.path, record);
        meta.set(record.path, toMeta(record));
      }
      this.metaEpoch++;
    });
  }

  async deletePath(path: string): Promise<void> {
    await this.deletePaths([path]);
  }

  async deletePaths(paths: string[]): Promise<void> {
    if (paths.length === 0) return;
    await this.enqueueWrite(() => this.removeRecords(paths));
  }

  async deleteMatching(matches: (meta: CachedAssetMeta) => boolean): Promise<string[]> {
    let paths: string[] = [];
    await this.enqueueWrite(async () => {
      paths = (await this.getAllMeta()).filter(matches).map(meta => meta.path);
      if (paths.length) await this.removeRecords(paths);
    });
    return paths;
  }

  private async removeRecords(paths: string[]): Promise<void> {
    this.metaEpoch += 1;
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
      this.accessed.delete(p);
      this.memRecords.delete(p);
      this.metaCache?.delete(p);
    }
  }

  async clearAll(): Promise<number> {
    let removed = 0;
    await this.enqueueWrite(async () => {
      removed = await this.countRecords();
      await this.clearStoreOnly();
    });
    return removed;
  }

  private async countRecords(): Promise<number> {
    let count = this.memRecords.size;

    if (this.metaCache !== null) {
      count = this.metaCache.size;
    } else if (this.db) {
      try {
        const dbCount = await new Promise<number>((resolve, reject) => {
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
              const uniquePaths = new Set<string>(this.memRecords.keys());
              for (const rec of dbRecords) {
                if (rec?.path) uniquePaths.add(rec.path);
              }
              resolve(uniquePaths.size);
            };
            req.onerror = () => reject(req.error);
          }
        });
        count = Math.max(count, dbCount);
      } catch {
        // Ignore count error; proceed with clear.
      }
    }

    return count;
  }

  dispose(): void {
    this.disposed = true;
    this.metaEpoch += 1;
    this.accessed.clear();
    this.memRecords.clear();
    this.metaCache = null;
    this.metaLoadPromise = null;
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
