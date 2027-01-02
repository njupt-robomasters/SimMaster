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
  } catch {
    // Restricted storage environment.
  }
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
  /** How long to wait for another tab's `onversionchange` to unblock before falling back to memory. */
  blockedTimeoutMs?: number;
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
        try {
          db.close();
        } catch {
          // Ignore close error on late-resolved blocked connection.
        }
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
        try {
          db.close();
        } catch {
          // Ignore close error.
        }
        finishReject(new MissingObjectStoreError(dbName, requiredStore));
        return;
      }
      db.onversionchange = () => {
        try {
          db.close();
        } catch {
          // Ignore close error.
        }
        onVersionChange(db);
      };
      finishResolve(db);
    };

    request.onerror = () => {
      finishReject(request.error ?? new Error(`Failed to open IndexedDB "${dbName}"`));
    };

    request.onblocked = () => {
      if (settled || blockedTimer !== null) return;
      // Another live tab still holds the DB open. Wait briefly for its `onversionchange`
      // handler to close; NEVER delete the shared database on `onblocked`.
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

/**
 * Opens a versioned IndexedDB safely across multiple tabs.
 * - Schema mismatch (`VersionError`), corruption (`InvalidStateError`/`DataError`/`UnknownError`),
 *   or missing required object store triggers a single silent delete + rebuild.
 * - Multi-tab `onblocked` NEVER deletes the shared database; it returns `null` so the caller
 *   can fall back to in-memory storage without destroying another tab's live data.
 */
export async function openVersionedIdb(options: OpenVersionedIdbOptions): Promise<IDBDatabase | null> {
  const isDisposed = options.isDisposed ?? (() => false);
  if (isDisposed()) return null;

  try {
    const db = await openOnce(options);
    if (isDisposed()) {
      try {
        db.close();
      } catch {
        // Ignore close error.
      }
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
        try {
          rebuilt.close();
        } catch {
          // Ignore close error.
        }
        return null;
      }
      return rebuilt;
    } catch {
      return null;
    }
  }
}
