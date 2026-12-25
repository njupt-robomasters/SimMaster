import type { PlayerIdentityRecord } from '@/contracts';

export const IDENTITY_STORAGE_KEY = 'simmaster.identity.v1';
export const IDENTITY_VAULT_DB_NAME = 'simmaster-identity-vault';
const IDENTITY_VAULT_DB_VERSION = 1;
const IDENTITY_VAULT_STORE_NAME = 'identities';
const IDENTITY_VAULT_RECORD_KEY = 'primary';

/**
 * Hard-exempted IndexedDB databases that MUST NEVER be deleted by general
 * cache-clearing operations. Only explicit user deletion in IdentityModal may clear them.
 */
export const PROTECTED_IDENTITY_DB_NAMES: ReadonlySet<string> = new Set([
  IDENTITY_VAULT_DB_NAME,
]);

/**
 * Hard-exempted localStorage keys that MUST NEVER be deleted by general
 * cache-clearing operations.
 */
export const PROTECTED_IDENTITY_STORAGE_KEYS: ReadonlySet<string> = new Set([
  IDENTITY_STORAGE_KEY,
]);

export interface StoredVaultEntry {
  id: string;
  record: PlayerIdentityRecord & {
    cryptoKind?: string;
    isNonSecureLanFallback?: boolean;
  };
  updatedAtMs: number;
}

function resolveIndexedDb(override?: IDBFactory | null): IDBFactory | null {
  if (override !== undefined) return override;
  try {
    if (typeof globalThis !== 'undefined' && typeof globalThis.indexedDB !== 'undefined') {
      return globalThis.indexedDB;
    }
  } catch {
    // Restricted storage environment
  }
  return null;
}

function openVaultDb(idb: IDBFactory, dbName = IDENTITY_VAULT_DB_NAME): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const req = idb.open(dbName, IDENTITY_VAULT_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDENTITY_VAULT_STORE_NAME)) {
        db.createObjectStore(IDENTITY_VAULT_STORE_NAME, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Failed to open identity vault IndexedDB'));
  });
}

export async function saveIdentityToVault(
  record: StoredVaultEntry['record'],
  options?: { indexedDB?: IDBFactory | null; dbName?: string }
): Promise<boolean> {
  const idb = resolveIndexedDb(options?.indexedDB);
  if (!idb) return false;
  let db: IDBDatabase | null = null;
  try {
    db = await openVaultDb(idb, options?.dbName);
    await new Promise<void>((resolve, reject) => {
      const tx = db!.transaction(IDENTITY_VAULT_STORE_NAME, 'readwrite');
      const store = tx.objectStore(IDENTITY_VAULT_STORE_NAME);
      const entry: StoredVaultEntry = {
        id: IDENTITY_VAULT_RECORD_KEY,
        record,
        updatedAtMs: Date.now(),
      };
      store.put(entry);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Failed to write identity vault'));
      tx.onabort = () => reject(tx.error ?? new Error('Identity vault write aborted'));
    });
    return true;
  } catch {
    return false;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close error
    }
  }
}

export async function loadIdentityFromVault(options?: {
  indexedDB?: IDBFactory | null;
  dbName?: string;
}): Promise<StoredVaultEntry['record'] | null> {
  const idb = resolveIndexedDb(options?.indexedDB);
  if (!idb) return null;
  let db: IDBDatabase | null = null;
  try {
    db = await openVaultDb(idb, options?.dbName);
    const entry = await new Promise<StoredVaultEntry | undefined>((resolve, reject) => {
      const tx = db!.transaction(IDENTITY_VAULT_STORE_NAME, 'readonly');
      const store = tx.objectStore(IDENTITY_VAULT_STORE_NAME);
      const req = store.get(IDENTITY_VAULT_RECORD_KEY);
      req.onsuccess = () => resolve(req.result as StoredVaultEntry | undefined);
      req.onerror = () => reject(req.error ?? new Error('Failed to read identity vault'));
    });
    return entry?.record ?? null;
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close error
    }
  }
}

/**
 * Deletes the stored private key from the isolated IndexedDB vault.
 * MUST ONLY be called from explicit user identity deletion (never from cache clearing).
 */
export async function deleteIdentityFromVault(options?: {
  indexedDB?: IDBFactory | null;
  dbName?: string;
}): Promise<boolean> {
  const idb = resolveIndexedDb(options?.indexedDB);
  if (!idb) return false;
  let db: IDBDatabase | null = null;
  try {
    db = await openVaultDb(idb, options?.dbName);
    await new Promise<void>((resolve, reject) => {
      const tx = db!.transaction(IDENTITY_VAULT_STORE_NAME, 'readwrite');
      const store = tx.objectStore(IDENTITY_VAULT_STORE_NAME);
      store.delete(IDENTITY_VAULT_RECORD_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Failed to delete from identity vault'));
      tx.onabort = () => reject(tx.error ?? new Error('Identity vault delete aborted'));
    });
    return true;
  } catch {
    return false;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close error
    }
  }
}
