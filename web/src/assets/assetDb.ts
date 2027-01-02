import type { AssetFileEntry } from '@/contracts';
import { sameAssetContent, validStoredAsset } from './assetIntegrity';
import { ASSET_CACHE_SCHEMA_VERSION, IndexedAssetStore } from './IndexedAssetStore';

export { ASSET_CACHE_DB_NAME, ASSET_CACHE_SCHEMA_VERSION } from './IndexedAssetStore';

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
  private readonly disk: IndexedAssetStore;
  private readonly memRecords = new Map<string, CachedAssetRecord>();
  private metaCache: Map<string, CachedAssetMeta> | null = null;
  private metaLoadPromise: Promise<Map<string, CachedAssetMeta>> | null = null;
  private metaEpoch = 0;
  private readonly accessed = new Map<string, number>();
  private writes = Promise.resolve();

  constructor(options: AssetStorageOptions = {}) {
    this.disk = new IndexedAssetStore(options, () => {
      this.metaCache = null;
      this.metaLoadPromise = null;
      this.metaEpoch += 1;
    });
  }

  getDbName(): string {
    return this.disk.getDbName();
  }

  getBackend(): AssetStorageBackend {
    return this.disk.getBackend();
  }

  init(): Promise<void> {
    return this.disk.init();
  }

  private async clearStoreOnly(): Promise<void> {
    this.metaEpoch += 1;
    this.memRecords.clear();
    this.accessed.clear();
    if (this.metaCache !== null) {
      this.metaCache.clear();
    }
    if (!this.disk.available) return;
    try {
      await this.disk.clear();
    } catch {
      // Ignore cleanup errors.
    }
  }

  private addMemoryMetadata(map: Map<string, CachedAssetMeta>): void {
    for (const record of this.memRecords.values()) {
      if (record.schemaVersion === ASSET_CACHE_SCHEMA_VERSION && isValidBlobLike(record.blob, record.sizeBytes)) {
        map.set(record.path, toMeta(record));
      }
    }
  }

  private async loadMetaCacheOnce(attempt = 0): Promise<Map<string, CachedAssetMeta>> {
    await this.init();
    let startEpoch = this.metaEpoch;

    if (!this.disk.available) {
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
      const records = await this.disk.readAllRecords();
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
      this.addMemoryMetadata(map);
      if (this.metaEpoch === startEpoch) {
        this.metaCache = map;
        return map;
      }
      if (this.disk.disposed) return new Map();
      if (attempt < 2) {
        return this.loadMetaCacheOnce(attempt + 1);
      }
      return map;
    } catch {
      const fallback = new Map<string, CachedAssetMeta>();
      this.addMemoryMetadata(fallback);
      return fallback;
    }
  }

  private ensureMetaCache(): Promise<Map<string, CachedAssetMeta>> {
    if (this.disk.disposed) return Promise.resolve(new Map());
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
    if (!this.disk.available) return null;
    const readEpoch = this.metaEpoch;
    try {
      const record = await this.disk.readRecord(path);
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
      if (this.disk.disposed) return null;
      if (readEpoch === this.metaEpoch) this.metaCache?.set(path, toMeta(record));
      this.accessed.set(path, Date.now());
      return record;
    } catch {
      return null;
    }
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
    await this.disk.pendingOpen;
    await this.writes;
    if (!this.disk.diagnosticsAvailable) {
      throw new Error('Asset storage unavailable');
    }
    const memory = Array.from(this.memRecords.values());
    const records = this.disk.available ? await this.disk.readAllRecords(true) : [];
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
      if (!this.disk.disposed) await action();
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
    const persisted = this.disk.available && await this.persist(record, protectedPaths);
    if (this.disk.disposed) return;
    if (persisted) this.memRecords.delete(record.path);
    else this.memRecords.set(record.path, record);
    this.accessed.set(record.path, Date.now());
    this.metaCache?.set(record.path, toMeta(record));
    this.metaEpoch++;
  }

  private async persist(record: CachedAssetRecord, protectedPaths?: ReadonlySet<string>): Promise<boolean> {
    try {
      await this.disk.writeRecords([record]);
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
      await this.disk.writeRecords([record], victims);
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
      const moved = new Set<string>();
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
          const stored = this.memRecords.get(source.path) ?? (this.disk.available && await this.disk.readRecord(source.path));
          if (!stored || stored.schemaVersion !== ASSET_CACHE_SCHEMA_VERSION || stored.path !== source.path ||
              !sameAssetContent(stored, file) || !await validStoredAsset(stored)) continue;
          sources.set(source.path, stored);
          record = stored;
        }
        replacements.push({ ...record, path: file.path, bundleId: file.bundleId, contentType: file.contentType });
        // Several venues can share identical probes. Retire every superseded copy
        // once its verified replacement is part of the same transaction.
        for (const old of retired.get(file.sha256) ?? []) {
          if (sameAssetContent(old, file)) moved.add(old.path);
        }
      }
      if (!replacements.length || this.disk.disposed) return;
      signal.throwIfAborted();
      this.metaEpoch++;
      if (this.disk.available) await this.disk.writeRecords(replacements, [...moved]);
      if (this.disk.disposed) return;
      for (const path of moved) {
        this.accessed.delete(path);
        this.memRecords.delete(path);
        meta.delete(path);
      }
      for (const record of replacements) {
        if (this.disk.available) this.memRecords.delete(record.path);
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
    if (this.disk.available) {
      try {
        await this.disk.removeRecords(paths);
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
    } else if (this.disk.available) {
      try {
        const dbCount = await this.disk.countRecords(this.memRecords.keys());
        count = Math.max(count, dbCount);
      } catch {
        // Ignore count error; proceed with clear.
      }
    }

    return count;
  }

  dispose(): void {
    this.disk.dispose();
    this.metaEpoch += 1;
    this.accessed.clear();
    this.memRecords.clear();
    this.metaCache = null;
    this.metaLoadPromise = null;
  }
}
