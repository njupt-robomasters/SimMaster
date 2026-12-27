import {
  type IdentityChallenge,
  type PlayerIdentityRecord,
  type SignedIdentityResponse,
} from '@/contracts';
import { base64UrlToBytes, bytesToBase64Url } from './cryptoPrimitives';
import { encodeIdentityBackup, normalizeDisplayName, parseIdentityBackup } from './identityBackup';
import {
  deleteIdentityFromVault,
  IDENTITY_STORAGE_KEY,
  IDENTITY_VAULT_DB_NAME,
  loadIdentityFromVault,
  saveIdentityToVault,
} from './identityVault';
import {
  createIdentityChallenge,
  derivePublicPlayerId,
  derivePublicPlayerIdSync,
  formatUidFromSha256,
  generateIdentityKeyMaterial,
  importPkcs8KeyMaterial,
  isValidPublicPlayerId,
  PUBLIC_PLAYER_ID_PATTERN,
  signIdentityChallenge,
  verifyIdentityChallengeDetailed,
  type ChallengeVerificationResult,
  type IdentityCryptoKind,
  type IdentityKeyMaterial,
  type LocalIdentityRecord,
} from './identityCrypto';

export {
  IDENTITY_STORAGE_KEY,
  IDENTITY_VAULT_DB_NAME,
  PUBLIC_PLAYER_ID_PATTERN,
  derivePublicPlayerId,
  derivePublicPlayerIdSync,
  formatUidFromSha256,
  isValidPublicPlayerId,
};
export type { ChallengeVerificationResult, IdentityCryptoKind, LocalIdentityRecord };

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface IdentityServiceOptions {
  storage?: StorageLike | null;
  subtle?: SubtleCrypto | null;
  indexedDB?: IDBFactory | null;
}

class MemoryStorage implements StorageLike {
  private readonly map = new Map<string, string>();
  getItem = (key: string): string | null => (this.map.has(key) ? (this.map.get(key) ?? null) : null);
  setItem = (key: string, value: string): void => { this.map.set(key, value); };
  removeItem = (key: string): void => { this.map.delete(key); };
}

function resolveDefaultStorage(): StorageLike {
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
      const probe = '__simmaster_storage_probe__';
      globalThis.localStorage.setItem(probe, '1');
      globalThis.localStorage.removeItem(probe);
      return globalThis.localStorage;
    }
  } catch {
    // Restricted browser contexts fall back to process memory storage.
  }
  return new MemoryStorage();
}

function readStoredIdentity(record: PlayerIdentityRecord | null): LocalIdentityRecord | null {
  if (!record || record.version !== 1 || !['Ed25519', 'ECDSA-P256'].includes(record.algorithm) ||
      !record.privateKeyB64 || !record.publicKeyB64 || !record.createdAtIso) return null;
  try {
    if (derivePublicPlayerIdSync(base64UrlToBytes(record.publicKeyB64)) !== record.publicPlayerId ||
        record.identityCode !== encodeIdentityBackup(record)) return null;
    return { ...record, cryptoKind: record.algorithm };
  } catch {
    return null;
  }
}

export class IdentityService {
  private readonly storage: StorageLike;
  private readonly subtleOverride?: SubtleCrypto | null;
  private readonly vaultIndexedDB?: IDBFactory | null;
  private cachedIdentity: LocalIdentityRecord | null | undefined = undefined;
  private readonly listeners = new Set<(identity: LocalIdentityRecord | null) => void>();

  constructor(options: IdentityServiceOptions = {}) {
    this.storage = options.storage ?? resolveDefaultStorage();
    this.subtleOverride = options.subtle;
    // Keep isolated mock-storage tests from touching global IndexedDB unless explicitly requested.
    this.vaultIndexedDB = options.indexedDB !== undefined ? options.indexedDB : options.storage !== undefined ? null : undefined;
  }

  private getSubtle(): SubtleCrypto | null {
    return this.subtleOverride !== undefined ? this.subtleOverride : (globalThis.crypto?.subtle ?? null);
  }

  private emitChange(identity: LocalIdentityRecord | null): void {
    for (const listener of this.listeners) {
      try {
        listener(identity);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  subscribe(listener: (identity: LocalIdentityRecord | null) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  getIdentity(): LocalIdentityRecord | null {
    if (this.cachedIdentity !== undefined) return this.cachedIdentity;
    const raw = this.storage.getItem(IDENTITY_STORAGE_KEY);
    try {
      this.cachedIdentity = raw ? readStoredIdentity(JSON.parse(raw)) : null;
    } catch {
      this.cachedIdentity = null;
    }
    return this.cachedIdentity;
  }

  async restoreFromVault(): Promise<LocalIdentityRecord | null> {
    const existing = this.getIdentity();
    if (existing) return existing;
    const record = readStoredIdentity(await loadIdentityFromVault({ indexedDB: this.vaultIndexedDB }));
    if (record) this.persistIdentity(record);
    return record;
  }

  hasIdentity(): boolean {
    return this.getIdentity() !== null;
  }

  async createIdentity(displayName: string): Promise<LocalIdentityRecord> {
    const cleanName = normalizeDisplayName(displayName);
    const subtle = this.getSubtle();
    const material = await generateIdentityKeyMaterial(subtle);
    const uid = await derivePublicPlayerId(material.publicKeyBytes, subtle);
    return this.saveKey(material, cleanName, uid);
  }

  async importIdentityPem(text: string, overrideName?: string): Promise<LocalIdentityRecord> {
    const { displayName, headerUid, privateKeyPem } = parseIdentityBackup(text);
    const subtle = this.getSubtle();
    let material: IdentityKeyMaterial;
    try {
      material = await importPkcs8KeyMaterial(privateKeyPem, subtle);
    } catch {
      throw new Error('备份中的 PKCS#8 私钥无效或当前浏览器不支持该密钥');
    }
    const computedUid = await derivePublicPlayerId(material.publicKeyBytes, subtle);
    if (headerUid !== computedUid) throw new Error('备份中的 UID 与私钥不匹配');
    const name = overrideName?.trim() ? normalizeDisplayName(overrideName) : displayName;
    return this.saveKey(material, name, computedUid);
  }

  private saveKey(material: IdentityKeyMaterial, displayName: string, publicPlayerId: string): LocalIdentityRecord {
    const publicKeyB64 = bytesToBase64Url(material.publicKeyBytes);
    const privateKeyB64 = bytesToBase64Url(material.privateKeyBytes);
    const existing = this.getIdentity();
    const record: LocalIdentityRecord = {
      version: 1,
      algorithm: material.algorithm,
      cryptoKind: material.cryptoKind,
      publicPlayerId, displayName, publicKeyB64, privateKeyB64,
      identityCode: encodeIdentityBackup({ publicPlayerId, displayName, privateKeyB64 }),
      createdAtIso: existing?.publicKeyB64 === publicKeyB64 ? existing.createdAtIso : new Date().toISOString(),
    };
    this.persistIdentity(record);
    return record;
  }

  updateDisplayName(displayName: string): LocalIdentityRecord | null {
    const current = this.getIdentity();
    if (!current) return null;
    const updated = { ...current, displayName: normalizeDisplayName(displayName) };
    updated.identityCode = encodeIdentityBackup(updated);
    this.persistIdentity(updated);
    return updated;
  }

  exportIdentityPem(record?: PlayerIdentityRecord | null): string | null {
    const target = record ?? this.getIdentity();
    return target ? encodeIdentityBackup(target) : null;
  }

  clearIdentity(): void {
    this.cachedIdentity = null;
    this.storage.removeItem(IDENTITY_STORAGE_KEY);
    void deleteIdentityFromVault({ indexedDB: this.vaultIndexedDB });
    this.emitChange(null);
  }

  async clearIdentityAsync(): Promise<void> {
    this.cachedIdentity = null;
    this.storage.removeItem(IDENTITY_STORAGE_KEY);
    await deleteIdentityFromVault({ indexedDB: this.vaultIndexedDB });
    this.emitChange(null);
  }

  createChallenge(roomId: string): IdentityChallenge {
    return createIdentityChallenge(roomId);
  }

  signChallenge(identity: PlayerIdentityRecord, challenge: IdentityChallenge): Promise<SignedIdentityResponse> {
    return signIdentityChallenge(identity, challenge, this.getSubtle());
  }

  verifyChallengeSignatureDetailed(
    signedResp: SignedIdentityResponse,
    expectedNonce: string
  ): Promise<ChallengeVerificationResult> {
    return verifyIdentityChallengeDetailed(signedResp, expectedNonce, this.getSubtle());
  }

  async verifyChallengeSignature(signedResp: SignedIdentityResponse, expectedNonce: string): Promise<boolean> {
    return (await this.verifyChallengeSignatureDetailed(signedResp, expectedNonce)).valid;
  }

  private persistIdentity(record: LocalIdentityRecord): void {
    this.storage.setItem(IDENTITY_STORAGE_KEY, JSON.stringify(record));
    this.cachedIdentity = record;
    void saveIdentityToVault(record, { indexedDB: this.vaultIndexedDB });
    this.emitChange(record);
  }
}

export const identityService = new IdentityService();

export const getIdentity = (): LocalIdentityRecord | null => identityService.getIdentity();
export const createIdentity = (displayName: string): Promise<LocalIdentityRecord> => identityService.createIdentity(displayName);
export const importIdentityPem = (pem: string, overrideName?: string): Promise<LocalIdentityRecord> =>
  identityService.importIdentityPem(pem, overrideName);
export const exportIdentityPem = (record?: PlayerIdentityRecord | null): string | null =>
  identityService.exportIdentityPem(record);
export const clearIdentity = (): void => identityService.clearIdentity();
export const restoreIdentityFromVault = (): Promise<LocalIdentityRecord | null> => identityService.restoreFromVault();
export const createChallenge = (roomId: string): IdentityChallenge => identityService.createChallenge(roomId);
export const signChallenge = (identity: PlayerIdentityRecord, challenge: IdentityChallenge): Promise<SignedIdentityResponse> =>
  identityService.signChallenge(identity, challenge);
export const verifyChallengeSignature = (signedResp: SignedIdentityResponse, expectedNonce: string): Promise<boolean> =>
  identityService.verifyChallengeSignature(signedResp, expectedNonce);
