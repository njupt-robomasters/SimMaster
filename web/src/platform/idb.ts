export class IdbOpenBlockedError extends Error {
  constructor(dbName: string) {
    super(`IndexedDB "${dbName}" open blocked by another tab`);
    this.name = 'IdbOpenBlockedError';
  }
}

export class MissingObjectStoreError extends Error {
  constructor(dbName: string, storeName: string) {
    super(`IndexedDB "${dbName}" missing required object store "${storeName}"`);
    this.name = 'MissingObjectStoreError';
  }
}

export function resolveIndexedDb(override?: IDBFactory | null): IDBFactory | null {
  if (override !== undefined) return override;
  try {
    if (typeof globalThis !== 'undefined' && typeof globalThis.indexedDB !== 'undefined') {
      return globalThis.indexedDB;
    }
  } catch { /* intentionally ignored: restricted storage environment */ }
  return null;
}

export function deleteDatabaseSafe(idb: IDBFactory, dbName: string, timeoutMs = 400): Promise<void> {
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

function isRebuildableIdbError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const name = (error as { name?: unknown }).name;
  if (name === 'IdbOpenBlockedError') return false;
  return (
    name === 'VersionError' ||
    name === 'InvalidStateError' ||
    name === 'MissingObjectStoreError' ||
    name === 'DataError' ||
    name === 'UnknownError'
  );
}

export interface OpenVersionedIdbOptions {
  idb: IDBFactory;
  dbName: string;
  schemaVersion: number;
  requiredStore: string;
  onUpgrade: (db: IDBDatabase, oldVersion: number) => void;
  onVersionChange: (db: IDBDatabase) => void;
  isDisposed?: () => boolean;
  blockedTimeoutMs?: number;
}

function closeDbQuietly(db: IDBDatabase): void {
  try {
    db.close();
  } catch { /* intentionally ignored: best-effort IDB close */ }
}

function openOnce(options: OpenVersionedIdbOptions): Promise<IDBDatabase> {
  const { idb, dbName, schemaVersion, requiredStore, onUpgrade, onVersionChange, blockedTimeoutMs = 150 } = options;
  return new Promise<IDBDatabase>((resolve, reject) => {
    let request: IDBOpenDBRequest;
    try {
      request = idb.open(dbName, schemaVersion);
    } catch (err) {
      reject(err);
      return;
    }

    let settled = false;
    let blockedTimer: ReturnType<typeof setTimeout> | null = null;
    const clearBlockedTimer = () => {
      if (blockedTimer !== null) {
        clearTimeout(blockedTimer);
        blockedTimer = null;
      }
    };
    const finishResolve = (db: IDBDatabase) => {
      if (settled) {
        closeDbQuietly(db);
        return;
      }
      settled = true;
      clearBlockedTimer();
      resolve(db);
    };
    const finishReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      clearBlockedTimer();
      reject(err);
    };

    request.onupgradeneeded = (event) => {
      const db = request.result;
      const oldVersion =
        typeof (event as IDBVersionChangeEvent | undefined)?.oldVersion === 'number'
          ? (event as IDBVersionChangeEvent).oldVersion
          : 0;
      onUpgrade(db, oldVersion);
    };

    request.onsuccess = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(requiredStore)) {
        closeDbQuietly(db);
        finishReject(new MissingObjectStoreError(dbName, requiredStore));
        return;
      }
      db.onversionchange = () => {
        closeDbQuietly(db);
        onVersionChange(db);
      };
      finishResolve(db);
    };

    request.onerror = () => {
      finishReject(request.error ?? new Error(`Failed to open IndexedDB "${dbName}"`));
    };

    request.onblocked = () => {
      if (settled || blockedTimer !== null) return;
      if (blockedTimeoutMs <= 0) {
        finishReject(new IdbOpenBlockedError(dbName));
        return;
      }
      blockedTimer = setTimeout(() => {
        blockedTimer = null;
        finishReject(new IdbOpenBlockedError(dbName));
      }, blockedTimeoutMs);
    };
  });
}

export async function openVersionedIdb(options: OpenVersionedIdbOptions): Promise<IDBDatabase | null> {
  const isDisposed = options.isDisposed ?? (() => false);
  if (isDisposed()) return null;

  try {
    const db = await openOnce(options);
    if (isDisposed()) {
      closeDbQuietly(db);
      return null;
    }
    return db;
  } catch (err) {
    if (isDisposed() || !isRebuildableIdbError(err)) {
      return null;
    }
    await deleteDatabaseSafe(options.idb, options.dbName);
    if (isDisposed()) return null;
    try {
      const rebuilt = await openOnce(options);
      if (isDisposed()) {
        closeDbQuietly(rebuilt);
        return null;
      }
      return rebuilt;
    } catch {
      return null;
    }
  }
}
