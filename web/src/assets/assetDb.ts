export interface CachedAssetMeta {
  path: string;
  sha256: string;
  sizeBytes: number;
  bundleId: string;
  contentType: string;
  cachedAtMs: number;
}

export type AssetStorageBackend = 'cache-storage' | 'indexeddb' | 'memory';

const DEFAULT_DB_NAME = 'simmaster-assets-v1';
const DB_VERSION = 1;
const STORE_META = 'entries';
const STORE_BLOBS = 'blobs';

function isIndexedDbAvailable(): boolean {
  try {
    return typeof globalThis !== 'undefined' && typeof globalThis.indexedDB !== 'undefined';
  } catch {
    return false;
  }
}

function isCacheStorageAvailable(): boolean {
  try {
    return (
      typeof globalThis !== 'undefined' &&
      typeof globalThis.caches !== 'undefined' &&
      typeof globalThis.caches.open === 'function'
    );
  } catch {
    return false;
  }
}

export interface AssetStorageOptions {
  dbName?: string;
  cacheName?: string;
  forceMemory?: boolean;
  /** Prefix used to construct synthetic CacheStorage keys for relative asset paths. */
  cacheKeyPrefix?: string;
}

/**
 * Dual-tier asset persistence:
 * 1) CacheStorage (`simmaster-assets-v1`) for blobs + IndexedDB (`entries`) for SHA-256 metadata.
 * 2) IndexedDB-only fallback (`blobs` + `entries`) for non-HTTPS LAN origins where `caches` is unavailable.
 * 3) In-memory Map fallback for restricted/private browsing contexts or headless tests.
 */
export class AssetStorage {
  private readonly dbName: string;
  private readonly cacheName: string;
  private readonly forceMemory: boolean;
  private readonly cacheKeyPrefix: string;

  private initPromise: Promise<void> | null = null;
  private db: IDBDatabase | null = null;
  private cache: Cache | null = null;
  private backend: AssetStorageBackend = 'memory';

  private readonly memMeta = new Map<string, CachedAssetMeta>();
  private readonly memBlobs = new Map<string, Blob>();

  constructor(options: AssetStorageOptions = {}) {
    this.dbName = options.dbName ?? DEFAULT_DB_NAME;
    this.cacheName = options.cacheName ?? DEFAULT_DB_NAME;
    this.forceMemory = options.forceMemory ?? false;
    this.cacheKeyPrefix = options.cacheKeyPrefix ?? 'https://simmaster.local/__assets__/';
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

    if (isIndexedDbAvailable()) {
      try {
        this.db = await this.openDb();
      } catch {
        this.db = null;
      }
    }

    if (isCacheStorageAvailable()) {
      try {
        this.cache = await globalThis.caches.open(this.cacheName);
      } catch {
        this.cache = null;
      }
    }

    if (this.cache && this.db) {
      this.backend = 'cache-storage';
    } else if (this.cache) {
      // CacheStorage works without IDB: metadata stays in memory, blobs stay in CacheStorage.
      this.backend = 'cache-storage';
    } else if (this.db) {
      this.backend = 'indexeddb';
    } else {
      this.backend = 'memory';
    }
  }

  private openDb(): Promise<IDBDatabase> {
    return new Promise<IDBDatabase>((resolve, reject) => {
      const request = globalThis.indexedDB.open(this.dbName, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_META)) {
          const store = db.createObjectStore(STORE_META, { keyPath: 'path' });
          store.createIndex('bundleId', 'bundleId', { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_BLOBS)) {
          db.createObjectStore(STORE_BLOBS);
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('Failed to open IndexedDB'));
    });
  }

  private cacheKeyFor(path: string): string {
    return `${this.cacheKeyPrefix}${encodeURI(path)}`;
  }

  async getMeta(path: string): Promise<CachedAssetMeta | null> {
    await this.init();
    if (!this.db) {
      return this.memMeta.get(path) ?? null;
    }
    try {
      return await new Promise<CachedAssetMeta | null>((resolve, reject) => {
        const tx = this.db!.transaction(STORE_META, 'readonly');
        const req = tx.objectStore(STORE_META).get(path);
        req.onsuccess = () => resolve((req.result as CachedAssetMeta | undefined) ?? null);
        req.onerror = () => reject(req.error);
      });
    } catch {
      return this.memMeta.get(path) ?? null;
    }
  }

  async getAllMeta(): Promise<CachedAssetMeta[]> {
    await this.init();
    if (!this.db) {
      return Array.from(this.memMeta.values());
    }
    try {
      return await new Promise<CachedAssetMeta[]>((resolve, reject) => {
        const tx = this.db!.transaction(STORE_META, 'readonly');
        const req = tx.objectStore(STORE_META).getAll();
        req.onsuccess = () => resolve((req.result as CachedAssetMeta[]) ?? []);
        req.onerror = () => reject(req.error);
      });
    } catch {
      return Array.from(this.memMeta.values());
    }
  }

  async hasBlob(path: string): Promise<boolean> {
    await this.init();
    if (this.cache) {
      try {
        const matched = await this.cache.match(this.cacheKeyFor(path));
        if (matched) return true;
      } catch {
        // Fall through to secondary checks.
      }
    }
    if (this.db) {
      try {
        const exists = await new Promise<boolean>((resolve, reject) => {
          const tx = this.db!.transaction(STORE_BLOBS, 'readonly');
          const req = tx.objectStore(STORE_BLOBS).getKey(path);
          req.onsuccess = () => resolve(req.result !== undefined);
          req.onerror = () => reject(req.error);
        });
        if (exists) return true;
      } catch {
        // Fall through to memory.
      }
    }
    return this.memBlobs.has(path);
  }

  async getBlob(path: string): Promise<Blob | null> {
    await this.init();
    if (this.cache) {
      try {
        const matched = await this.cache.match(this.cacheKeyFor(path));
        if (matched) return await matched.blob();
      } catch {
        // Fall through.
      }
    }
    if (this.db) {
      try {
        const blob = await new Promise<Blob | null>((resolve, reject) => {
          const tx = this.db!.transaction(STORE_BLOBS, 'readonly');
          const req = tx.objectStore(STORE_BLOBS).get(path);
          req.onsuccess = () => resolve((req.result as Blob | undefined) ?? null);
          req.onerror = () => reject(req.error);
        });
        if (blob) return blob;
      } catch {
        // Fall through.
      }
    }
    return this.memBlobs.get(path) ?? null;
  }

  async put(meta: CachedAssetMeta, blob: Blob): Promise<void> {
    await this.init();
    let storedBlob = false;

    if (this.cache) {
      try {
        const response = new Response(blob, {
          headers: {
            'Content-Type': meta.contentType || blob.type || 'application/octet-stream',
            'X-SimMaster-SHA256': meta.sha256,
          },
        });
        await this.cache.put(this.cacheKeyFor(meta.path), response);
        storedBlob = true;
      } catch {
        storedBlob = false;
      }
    }

    if (this.db) {
      try {
        await new Promise<void>((resolve, reject) => {
          const storeNames = storedBlob ? [STORE_META] : [STORE_META, STORE_BLOBS];
          const tx = this.db!.transaction(storeNames, 'readwrite');
          tx.objectStore(STORE_META).put(meta);
          if (!storedBlob) {
            tx.objectStore(STORE_BLOBS).put(blob, meta.path);
          }
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error ?? new Error('IDB transaction aborted'));
        });
        if (!storedBlob) {
          storedBlob = true;
        }
        return;
      } catch {
        // Fall through to in-memory metadata/blob.
      }
    }

    this.memMeta.set(meta.path, meta);
    if (!storedBlob) {
      this.memBlobs.set(meta.path, blob);
    }
  }

  async deletePaths(paths: string[]): Promise<void> {
    await this.init();
    if (paths.length === 0) return;

    if (this.cache) {
      await Promise.all(
        paths.map(async (p) => {
          try {
            await this.cache!.delete(this.cacheKeyFor(p));
          } catch {
            // Ignore per-key deletion error.
          }
        }),
      );
    }

    if (this.db) {
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = this.db!.transaction([STORE_META, STORE_BLOBS], 'readwrite');
          const metaStore = tx.objectStore(STORE_META);
          const blobStore = tx.objectStore(STORE_BLOBS);
          for (const p of paths) {
            metaStore.delete(p);
            blobStore.delete(p);
          }
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
      } catch {
        // Continue clearing memory fallback.
      }
    }

    for (const p of paths) {
      this.memMeta.delete(p);
      this.memBlobs.delete(p);
    }
  }

  async clearAll(): Promise<number> {
    await this.init();
    const allMeta = await this.getAllMeta();
    const paths = new Set<string>(allMeta.map((m) => m.path));
    for (const p of this.memMeta.keys()) paths.add(p);
    for (const p of this.memBlobs.keys()) paths.add(p);

    if (this.cache) {
      try {
        const keys = await this.cache.keys();
        await Promise.all(keys.map((req) => this.cache!.delete(req)));
      } catch {
        // Ignore.
      }
    }

    if (this.db) {
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = this.db!.transaction([STORE_META, STORE_BLOBS], 'readwrite');
          tx.objectStore(STORE_META).clear();
          tx.objectStore(STORE_BLOBS).clear();
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
      } catch {
        // Ignore.
      }
    }

    this.memMeta.clear();
    this.memBlobs.clear();
    return paths.size;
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
    this.cache = null;
    this.initPromise = null;
  }
}
