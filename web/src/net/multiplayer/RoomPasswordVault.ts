import { bytesToUtf8, toArrayBuffer, utf8ToBytes } from '@/identity/cryptoPrimitives';

const DB_NAME = 'simmaster-room-resume';
const STORE = 'rooms';
const TTL_MS = 24 * 60 * 60 * 1000;

export interface RoomBinding {
  roomCode: string;
  roomId: string;
  publicKeyB64: string;
}

interface SealedRoom {
  id: string;
  key: CryptoKey;
  ciphertext: ArrayBuffer;
  iv: Uint8Array;
  expiresAt: number;
}

function recordId(binding: RoomBinding): string {
  return JSON.stringify([binding.publicKeyB64, binding.roomCode, binding.roomId]);
}

function params(record: Pick<SealedRoom, 'id' | 'iv' | 'expiresAt'>): AesGcmParams {
  return {
    name: 'AES-GCM', iv: toArrayBuffer(record.iv),
    additionalData: toArrayBuffer(utf8ToBytes(JSON.stringify([DB_NAME, record.id, record.expiresAt]))),
  };
}

async function transaction<T>(mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = globalThis.indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const request = operation(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

/** A separate, clearable vault. Never fall back to Web Storage on insecure LAN origins. */
export class RoomPasswordVault {
  private writes: Promise<void> = Promise.resolve();

  save(binding: RoomBinding, password: string): Promise<void> {
    const id = recordId(binding);
    // An explicit leave queued during encryption must run after the pending write.
    this.writes = this.writes.then(async () => {
      if (!globalThis.crypto?.subtle || !globalThis.indexedDB) return;
      const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const record = { id, key, iv, expiresAt: Date.now() + TTL_MS };
      const ciphertext = await crypto.subtle.encrypt(params(record), key, toArrayBuffer(utf8ToBytes(password)));
      await transaction('readwrite', (store) => store.put({ ...record, ciphertext }));
    }).catch(() => {
      // Storage denial or an unsupported CryptoKey clone disables automatic password restoration.
      // A successful room admission itself does not depend on IndexedDB.
    });
    return this.writes;
  }

  async read(binding: RoomBinding): Promise<string | null> {
    await this.writes;
    const id = recordId(binding);
    try {
      if (!globalThis.crypto?.subtle || !globalThis.indexedDB) return null;
      const record: SealedRoom | undefined = await transaction('readonly', (store) => store.get(id));
      if (!record) return null;
      if (record.key.extractable || record.id !== id || !Number.isSafeInteger(record.expiresAt) || Date.now() >= record.expiresAt) {
        await this.remove(binding);
        return null;
      }
      const decrypted = await crypto.subtle.decrypt(params(record), record.key, record.ciphertext);
      return bytesToUtf8(new Uint8Array(decrypted));
    } catch {
      // Expired, inaccessible or incomplete credentials return to normal manual entry.
      await this.remove(binding);
      return null;
    }
  }

  remove(binding: RoomBinding): Promise<void> {
    const id = recordId(binding);
    this.writes = this.writes.then(async () => {
      if (globalThis.indexedDB) await transaction('readwrite', (store) => store.delete(id));
    }).catch(() => {
      // Best-effort when IndexedDB is unavailable. The active in-memory key is cleared independently.
    });
    return this.writes;
  }
}
