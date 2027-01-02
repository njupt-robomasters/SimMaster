import type { LogLevel, LogRecord, LogStorageStats } from '@/contracts';
import { openVersionedIdb, resolveIndexedDb } from '@/platform/idb';

export const LOG_DB_NAME = 'simmaster-logs';
export const LOG_DB_SCHEMA_VERSION = 1;
const STORE_RECORDS = 'records';
const INDEX_TIMESTAMP = 'timestampMs';
const MS_PER_DAY = 86_400_000;

const textEncoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

export function utf8ByteLength(text: string): number {
  const safe = typeof text === 'string' ? text : '';
  if (textEncoder) {
    return textEncoder.encode(safe).byteLength;
  }
  return safe.length;
}

export function estimateLogRecordBytes(record: LogRecord): number {
  // Approximate formatted line overhead: timestamp + level + component + category + newline (~64 B).
  const base = 64;
  return (
    base +
    utf8ByteLength(record?.category ?? '') +
    utf8ByteLength(record?.message ?? '') +
    (record?.contextJson ? utf8ByteLength(record.contextJson) + 8 : 0) +
    (record?.fatal ? 7 : 0)
  );
}

export interface LogStoreOptions {
  dbName?: string;
  forceMemory?: boolean;
  /** Maximum number of records kept in memory fallback ring buffer. */
  memoryMaxRecords?: number;
  /** Optional IndexedDB factory override for deterministic tests. */
  indexedDB?: IDBFactory | null;
}

export interface PruneResult {
  removed: number;
  totalRecords: number;
  estimatedBytes: number;
  oldestTimestampMs: number | null;
  newestTimestampMs: number | null;
}

export type LogReadSource = 'indexeddb' | 'memory' | 'mixed' | 'read-error';

/**
 * IndexedDB rolling log store (`simmaster-logs`, schema v1, object store `records`, index `timestampMs`)
 * with automatic silent rebuild on schema mismatch/corrupted open and an in-memory ring-buffer fallback.
 */
export class LogStore {
  private readonly dbName: string;
  private readonly forceMemory: boolean;
  private readonly memoryMaxRecords: number;
  private readonly indexedDbOverride?: IDBFactory | null;

  private initPromise: Promise<void> | null = null;
  private db: IDBDatabase | null = null;
  private memRecords: LogRecord[] = [];
  private nextMemId = 1;

  constructor(options: LogStoreOptions = {}) {
    this.dbName = options.dbName ?? LOG_DB_NAME;
    this.forceMemory = options.forceMemory ?? false;
    this.memoryMaxRecords = Math.max(100, options.memoryMaxRecords ?? 20_000);
    this.indexedDbOverride = options.indexedDB;
  }

  getDbName(): string {
    return this.dbName;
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
    if (this.forceMemory) {
      return;
    }
    const idb = resolveIndexedDb(this.indexedDbOverride);
    if (!idb) {
      return;
    }
    const db = await openVersionedIdb({
      idb,
      dbName: this.dbName,
      schemaVersion: LOG_DB_SCHEMA_VERSION,
      requiredStore: STORE_RECORDS,
      onUpgrade: (upgradeDb, oldVersion) => {
        const existingNames = Array.from(upgradeDb.objectStoreNames ?? []);
        const shouldResetStores =
          (oldVersion > 0 && oldVersion !== LOG_DB_SCHEMA_VERSION) ||
          existingNames.some((name) => name !== STORE_RECORDS);
        if (shouldResetStores) {
          for (const storeName of existingNames) {
            if (typeof upgradeDb.deleteObjectStore === 'function') {
              upgradeDb.deleteObjectStore(storeName);
            }
          }
        }
        if (!upgradeDb.objectStoreNames.contains(STORE_RECORDS)) {
          const store = upgradeDb.createObjectStore(STORE_RECORDS, {
            keyPath: 'id',
            autoIncrement: true,
          });
          if (typeof store.createIndex === 'function') {
            store.createIndex(INDEX_TIMESTAMP, 'timestampMs', { unique: false });
          }
        }
      },
      onVersionChange: (changedDb) => {
        if (this.db === changedDb) {
          this.db = null;
          this.initPromise = null;
        }
      },
    });
    this.db = db;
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
    return (await this.readOrdered()).records;
  }

  async readOrdered(): Promise<{ records: LogRecord[]; source: LogReadSource }> {
    await this.init();
    let source: LogReadSource = 'memory';
    let records: LogRecord[] = [];
    if (this.db) {
      try {
        records = await new Promise<LogRecord[]>((resolve, reject) => {
          const tx = this.db!.transaction(STORE_RECORDS, 'readonly');
          const req = tx.objectStore(STORE_RECORDS).getAll();
          req.onsuccess = () => resolve((req.result as LogRecord[]) ?? []);
          req.onerror = () => reject(req.error);
          tx.onabort = () => reject(tx.error ?? new Error('Log IDB read aborted'));
        });
        source = this.memRecords.length ? 'mixed' : 'indexeddb';
      } catch {
        source = 'read-error';
      }
    }
    if (this.memRecords.length) records = records.concat(this.memRecords);
    records.sort((a, b) => (a.timestampMs || 0) - (b.timestampMs || 0) || (a.id ?? 0) - (b.id ?? 0));
    return { records, source };
  }

  async prune(maxBytes: number, retentionDays: number, nowMs = Date.now()): Promise<PruneResult> {
    await this.init();
    const cutoffMs = retentionDays > 0 ? nowMs - retentionDays * MS_PER_DAY : -Infinity;

    // Fetch IDB records and memory fallback records separately so IDB autoIncrement IDs
    // never collide with in-memory fallback IDs after a QuotaExceededError.
    let dbRecords: LogRecord[] = [];
    if (this.db) {
      try {
        dbRecords = await new Promise<LogRecord[]>((resolve, reject) => {
          const tx = this.db!.transaction(STORE_RECORDS, 'readonly');
          const req = tx.objectStore(STORE_RECORDS).getAll();
          req.onsuccess = () => resolve((req.result as LogRecord[]) ?? []);
          req.onerror = () => reject(req.error);
          tx.onabort = () => reject(tx.error ?? new Error('Log IDB prune read aborted'));
        });
      } catch {
        dbRecords = [];
      }
    }

    const tagged: Array<{ rec: LogRecord; source: 'idb' | 'mem' }> = [
      ...dbRecords.map((rec) => ({ rec, source: 'idb' as const })),
      ...this.memRecords.map((rec) => ({ rec, source: 'mem' as const })),
    ].sort(
      (a, b) =>
        (a.rec.timestampMs || 0) - (b.rec.timestampMs || 0) || (a.rec.id ?? 0) - (b.rec.id ?? 0),
    );

    const dbIdsToDelete: number[] = [];
    const memToDelete = new Set<LogRecord>();
    const surviving: Array<{ rec: LogRecord; source: 'idb' | 'mem'; size: number }> = [];
    let totalBytes = 0;
    let removed = 0;

    for (const item of tagged) {
      const ts = Number.isFinite(item.rec.timestampMs) ? item.rec.timestampMs : 0;
      if (ts < cutoffMs) {
        removed += 1;
        if (item.source === 'idb') {
          if (item.rec.id !== undefined) dbIdsToDelete.push(item.rec.id);
        } else {
          memToDelete.add(item.rec);
        }
        continue;
      }
      const size = estimateLogRecordBytes(item.rec);
      surviving.push({ rec: item.rec, source: item.source, size });
      totalBytes += size;
    }

    if (maxBytes > 0 && totalBytes > maxBytes) {
      let dropIdx = 0;
      while (dropIdx < surviving.length && totalBytes > maxBytes) {
        const item = surviving[dropIdx];
        totalBytes -= item.size;
        removed += 1;
        if (item.source === 'idb') {
          if (item.rec.id !== undefined) dbIdsToDelete.push(item.rec.id);
        } else {
          memToDelete.add(item.rec);
        }
        dropIdx += 1;
      }
      surviving.splice(0, dropIdx);
    }

    if (memToDelete.size > 0) {
      this.memRecords = this.memRecords.filter((rec) => !memToDelete.has(rec));
    }

    if (dbIdsToDelete.length > 0 && this.db) {
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = this.db!.transaction(STORE_RECORDS, 'readwrite');
          const store = tx.objectStore(STORE_RECORDS);
          for (const id of dbIdsToDelete) {
            store.delete(id);
          }
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error ?? new Error('Log IDB prune write aborted'));
        });
      } catch { /* intentionally ignored: prune error */ }
    }

    return {
      removed,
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
    return (await this.snapshot(maxBytes, retentionDays, currentLevel)).stats;
  }

  /** Events and the storage figures in a ZIP must describe exactly the same read. */
  async snapshot(
    maxBytes: number,
    retentionDays: number,
    currentLevel: LogLevel,
  ): Promise<{ records: LogRecord[]; stats: LogStorageStats; source: LogReadSource }> {
    const { records, source } = await this.readOrdered();
    let estimatedBytes = 0;
    for (const rec of records) {
      estimatedBytes += estimateLogRecordBytes(rec);
    }
    const stats = {
      totalRecords: records.length,
      estimatedBytes,
      maxBytes,
      retentionDays,
      oldestTimestampMs: records[0]?.timestampMs ?? null,
      newestTimestampMs: records.at(-1)?.timestampMs ?? null,
      currentLevel,
    };
    return { records, stats, source };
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
        tx.onabort = () => reject(tx.error ?? new Error('Log IDB clear aborted'));
      });
    } catch { /* intentionally ignored: IDB clear failure is non-fatal during log reset */ }
  }

  dispose(): void {
    if (this.db) {
      try {
        this.db.close();
      } catch { /* intentionally ignored: IDB handle may already be closed */ }
      this.db = null;
    }
    this.initPromise = null;
  }
}
