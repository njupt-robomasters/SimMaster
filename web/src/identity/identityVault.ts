import type { PlayerIdentityRecord } from '@/contracts';

export const IDENTITY_STORAGE_KEY = 'simmaster.identity';

export const IDENTITY_VAULT_DB_NAME = 'simmaster-identity';

const IDENTITY_VAULT_DB_VERSION = 1;
const IDENTITY_VAULT_STORE_NAME = 'identities';
const IDENTITY_VAULT_RECORD_KEY = 'primary';

// Cache clearing excludes the entire private identity namespace. Vault reads only use the active key.
export function isIdentityDatabase(name: string): boolean {
  return name === IDENTITY_VAULT_DB_NAME || name.startsWith(IDENTITY_VAULT_DB_NAME + '-');
}

export function isIdentityStorageKey(key: string): boolean {
  return key === IDENTITY_STORAGE_KEY || key.startsWith(IDENTITY_STORAGE_KEY + '.');
}

export interface StoredVaultEntry {
  id: string;
  record: PlayerIdentityRecord;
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

function openVaultDb(idb: IDBFactory): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const req = idb.open(IDENTITY_VAULT_DB_NAME, IDENTITY_VAULT_DB_VERSION);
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

export async function loadIdentityFromVault(options?: { indexedDB?: IDBFactory | null }): Promise<PlayerIdentityRecord | null> {
  const idb = resolveIndexedDb(options?.indexedDB);
  if (!idb) return null;
  let db: IDBDatabase | null = null;
  try {
    db = await openVaultDb(idb);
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

export async function saveIdentityToVault(
  record: StoredVaultEntry['record'],
  options?: { indexedDB?: IDBFactory | null },
): Promise<boolean> {
  const idb = resolveIndexedDb(options?.indexedDB);
  if (!idb) return false;
  let db: IDBDatabase | null = null;
  try {
    db = await openVaultDb(idb);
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

// Only explicit identity deletion can remove this private key.
export async function deleteIdentityFromVault(options?: { indexedDB?: IDBFactory | null }): Promise<boolean> {
  const idb = resolveIndexedDb(options?.indexedDB);
  if (!idb) return false;
  let db: IDBDatabase | null = null;
  try {
    db = await openVaultDb(idb);
    if (!db.objectStoreNames.contains(IDENTITY_VAULT_STORE_NAME)) {
      return true;
    }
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
