import type { LogLevel, LogRecord, LogStorageStats } from '@/contracts';

const DEFAULT_DB_NAME = 'simmaster-logs-v1';
const DB_VERSION = 1;
const STORE_RECORDS = 'records';
const INDEX_TIMESTAMP = 'timestampMs';
const MS_PER_DAY = 86_400_000;

const textEncoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

export function utf8ByteLength(text: string): number {
  if (textEncoder) {
    return textEncoder.encode(text).byteLength;
  }
  return text.length;
}

export function estimateLogRecordBytes(record: LogRecord): number {
  // Approximate formatted line overhead: timestamp + level + component + category + newline (~64 B).
  const base = 64;
  return (
    base +
    utf8ByteLength(record.category) +
    utf8ByteLength(record.message) +
    (record.contextJson ? utf8ByteLength(record.contextJson) + 8 : 0) +
    (record.fatal ? 7 : 0)
  );
}

function isIndexedDbAvailable(): boolean {
  try {
    return typeof globalThis !== 'undefined' && typeof globalThis.indexedDB !== 'undefined';
  } catch {
    return false;
  }
}

export interface LogStoreOptions {
  dbName?: string;
  forceMemory?: boolean;
  /** Maximum number of records kept in memory fallback ring buffer. */
  memoryMaxRecords?: number;
}

export interface PruneResult {
  removed: number;
  totalRecords: number;
  estimatedBytes: number;
  oldestTimestampMs: number | null;
  newestTimestampMs: number | null;
}

/**
 * IndexedDB rolling log store (`simmaster-logs-v1`, object store `records`, index `timestampMs`)
 * with an automatic in-memory ring-buffer fallback.
 */
export class LogStore {
  private readonly dbName: string;
  private readonly forceMemory: boolean;
  private readonly memoryMaxRecords: number;

  private initPromise: Promise<void> | null = null;
  private db: IDBDatabase | null = null;
  private memRecords: LogRecord[] = [];
  private nextMemId = 1;

  constructor(options: LogStoreOptions = {}) {
    this.dbName = options.dbName ?? DEFAULT_DB_NAME;
    this.forceMemory = options.forceMemory ?? false;
    this.memoryMaxRecords = Math.max(100, options.memoryMaxRecords ?? 20_000);
  }

  isUsingIndexedDb(): boolean {
    return this.db !== null;
  }

  async init(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.doInit();
    }
    return this.initPromise;
  }

  private async doInit(): Promise<void> {
    if (this.forceMemory || !isIndexedDbAvailable()) {
      return;
    }
    try {
      this.db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = globalThis.indexedDB.open(this.dbName, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_RECORDS)) {
            const store = db.createObjectStore(STORE_RECORDS, {
              keyPath: 'id',
              autoIncrement: true,
            });
            store.createIndex(INDEX_TIMESTAMP, 'timestampMs', { unique: false });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error ?? new Error('Failed to open log IndexedDB'));
      });
    } catch {
      this.db = null;
    }
  }

  async appendBatch(records: LogRecord[]): Promise<void> {
    if (records.length === 0) return;
    await this.init();

    if (!this.db) {
      for (const rec of records) {
        this.memRecords.push({
          ...rec,
          id: this.nextMemId++,
        });
      }
      if (this.memRecords.length > this.memoryMaxRecords) {
        this.memRecords.splice(0, this.memRecords.length - this.memoryMaxRecords);
      }
      return;
    }

    try {
      await new Promise<void>((resolve, reject) => {
        const tx = this.db!.transaction(STORE_RECORDS, 'readwrite');
        const store = tx.objectStore(STORE_RECORDS);
        for (const rec of records) {
          const copy: LogRecord = { ...rec };
          delete copy.id;
          store.add(copy);
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error ?? new Error('Log IDB transaction aborted'));
      });
    } catch {
      // Never drop crash diagnostics silently: retain in memory fallback.
      for (const rec of records) {
        this.memRecords.push({
          ...rec,
          id: this.nextMemId++,
        });
      }
      if (this.memRecords.length > this.memoryMaxRecords) {
        this.memRecords.splice(0, this.memRecords.length - this.memoryMaxRecords);
      }
    }
  }

  async getAllOrdered(): Promise<LogRecord[]> {
    await this.init();
    if (!this.db) {
      return [...this.memRecords].sort(
        (a, b) => a.timestampMs - b.timestampMs || (a.id ?? 0) - (b.id ?? 0),
      );
    }

    try {
      const dbRecords = await new Promise<LogRecord[]>((resolve, reject) => {
        const tx = this.db!.transaction(STORE_RECORDS, 'readonly');
        const req = tx.objectStore(STORE_RECORDS).getAll();
        req.onsuccess = () => resolve((req.result as LogRecord[]) ?? []);
        req.onerror = () => reject(req.error);
      });
      const combined = this.memRecords.length > 0 ? dbRecords.concat(this.memRecords) : dbRecords;
      return combined.sort((a, b) => a.timestampMs - b.timestampMs || (a.id ?? 0) - (b.id ?? 0));
    } catch {
      return [...this.memRecords].sort(
        (a, b) => a.timestampMs - b.timestampMs || (a.id ?? 0) - (b.id ?? 0),
      );
    }
  }

  async prune(maxBytes: number, retentionDays: number, nowMs = Date.now()): Promise<PruneResult> {
    await this.init();
    const cutoffMs = retentionDays > 0 ? nowMs - retentionDays * MS_PER_DAY : -Infinity;
    const all = await this.getAllOrdered();

    const toDeleteIds: number[] = [];
    const surviving: Array<{ rec: LogRecord; size: number }> = [];
    let totalBytes = 0;

    for (const rec of all) {
      if (rec.timestampMs < cutoffMs) {
        if (rec.id !== undefined) toDeleteIds.push(rec.id);
        continue;
      }
      const size = estimateLogRecordBytes(rec);
      surviving.push({ rec, size });
      totalBytes += size;
    }

    if (maxBytes > 0 && totalBytes > maxBytes) {
      let dropIdx = 0;
      while (dropIdx < surviving.length && totalBytes > maxBytes) {
        const item = surviving[dropIdx];
        totalBytes -= item.size;
        if (item.rec.id !== undefined) toDeleteIds.push(item.rec.id);
        dropIdx += 1;
      }
      surviving.splice(0, dropIdx);
    }

    if (toDeleteIds.length > 0) {
      const idSet = new Set<number>(toDeleteIds);
      if (this.memRecords.length > 0) {
        this.memRecords = this.memRecords.filter((rec) => rec.id === undefined || !idSet.has(rec.id));
      }
      if (this.db) {
        try {
          await new Promise<void>((resolve, reject) => {
            const tx = this.db!.transaction(STORE_RECORDS, 'readwrite');
            const store = tx.objectStore(STORE_RECORDS);
            for (const id of toDeleteIds) {
              store.delete(id);
            }
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
          });
        } catch {
          // Ignore prune error.
        }
      }
    }

    return {
      removed: toDeleteIds.length,
      totalRecords: surviving.length,
      estimatedBytes: totalBytes,
      oldestTimestampMs: surviving.length > 0 ? surviving[0].rec.timestampMs : null,
      newestTimestampMs: surviving.length > 0 ? surviving[surviving.length - 1].rec.timestampMs : null,
    };
  }

  async getStats(
    maxBytes: number,
    retentionDays: number,
    currentLevel: LogLevel,
  ): Promise<LogStorageStats> {
    const all = await this.getAllOrdered();
    let estimatedBytes = 0;
    for (const rec of all) {
      estimatedBytes += estimateLogRecordBytes(rec);
    }
    return {
      totalRecords: all.length,
      estimatedBytes,
      maxBytes,
      retentionDays,
      oldestTimestampMs: all.length > 0 ? all[0].timestampMs : null,
      newestTimestampMs: all.length > 0 ? all[all.length - 1].timestampMs : null,
      currentLevel,
    };
  }

  async clear(): Promise<void> {
    await this.init();
    this.memRecords = [];
    if (!this.db) return;
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = this.db!.transaction(STORE_RECORDS, 'readwrite');
        tx.objectStore(STORE_RECORDS).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch {
      // Ignore.
    }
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
