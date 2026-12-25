import {
  IDENTITY_CODE_PREFIX,
  type IdentityChallenge,
  type PlayerIdentityRecord,
  type RoomSourceKind,
  type SignedIdentityResponse,
} from '@/contracts';
import { base64UrlToBytes, bytesToBase64Url } from './cryptoPrimitives';
import { isPkcs8Pem, PEM_PRIVATE_KEY_HEADER } from './pemCodec';
import {
  deleteIdentityFromVault,
  IDENTITY_STORAGE_KEY,
  IDENTITY_VAULT_DB_NAME,
  LEGACY_IDENTITY_STORAGE_KEY,
  LEGACY_IDENTITY_VAULT_DB_NAME,
  loadIdentityFromVault,
  saveIdentityToVault,
} from './identityVault';
import {
  createIdentityChallenge,
  derivePublicPlayerId,
  derivePublicPlayerIdSync,
  detectIdentityCryptoKind,
  encodeIdentityPem,
  formatUidFromSha256,
  generateIdentityKeyMaterial,
  importPkcs8KeyMaterial,
  isLanFallbackKeyBytes,
  isValidPublicPlayerId,
  PUBLIC_PLAYER_ID_PATTERN,
  signIdentityChallenge,
  verifyIdentityChallengeDetailed,
  type ChallengeVerificationResult,
  type IdentityCryptoKind,
  type LocalIdentityRecord,
} from './identityCrypto';
import { importLegacySmid1Record, normalizeAndMigrateStoredRecord } from './legacySmid1Migration';

export {
  IDENTITY_STORAGE_KEY,
  IDENTITY_VAULT_DB_NAME,
  LEGACY_IDENTITY_STORAGE_KEY,
  LEGACY_IDENTITY_VAULT_DB_NAME,
  PUBLIC_PLAYER_ID_PATTERN,
  derivePublicPlayerId,
  derivePublicPlayerIdSync,
  detectIdentityCryptoKind,
  formatUidFromSha256,
  isLanFallbackKeyBytes,
  isValidPublicPlayerId,
};
export type { ChallengeVerificationResult, IdentityCryptoKind, LocalIdentityRecord };

export const LAST_SESSION_STORAGE_KEY = 'simmaster.lastSession';
export const LEGACY_LAST_SESSION_STORAGE_KEY = 'simmaster.lastSession.v1';

export interface LastRoomSession {
  roomId: string;
  roomCode: string;
  roomName: string;
  role: number; // 0 = player, 1 = spectator
  robotId: number;
  profileId: string;
  source: RoomSourceKind;
  hostPeerId?: string;
  lanAddress?: string;
  lanPort?: number;
  savedAtMs: number;
}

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

function normalizeDisplayName(name: string): string {
  const trimmed = name.trim().replace(/\s+/g, ' ');
  if (trimmed.length === 0) throw new Error('Display name cannot be empty');
  return trimmed.slice(0, 32);
}

function defaultDisplayNameForUid(publicPlayerId: string): string {
  return `Pilot-${publicPlayerId.replace(/\D/g, '').slice(-4) || '0000'}`;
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

  /** Returns persisted identity or null; silently migrates legacy keys, `sm1_` UIDs, and `SMID-1` wrappers. */
  getIdentity(): LocalIdentityRecord | null {
    if (this.cachedIdentity !== undefined) return this.cachedIdentity;

    let raw = this.storage.getItem(IDENTITY_STORAGE_KEY);
    let fromLegacyKey = false;
    if (!raw) {
      raw = this.storage.getItem(LEGACY_IDENTITY_STORAGE_KEY);
      fromLegacyKey = Boolean(raw);
    }
    if (!raw) {
      this.cachedIdentity = null;
      return null;
    }

    try {
      const normalized = normalizeAndMigrateStoredRecord(JSON.parse(raw) as Partial<LocalIdentityRecord>);
      if (!normalized) {
        this.cachedIdentity = null;
        return null;
      }
      this.cachedIdentity = normalized.record;
      if (normalized.migrated || fromLegacyKey) {
        this.storage.setItem(IDENTITY_STORAGE_KEY, JSON.stringify(normalized.record));
        if (fromLegacyKey) this.storage.removeItem(LEGACY_IDENTITY_STORAGE_KEY);
        void saveIdentityToVault(normalized.record, { indexedDB: this.vaultIndexedDB });
      }
      return normalized.record;
    } catch {
      this.cachedIdentity = null;
      return null;
    }
  }

  /** Recovers persisted identity from the isolated `simmaster-identity` vault (including legacy vault migration). */
  async restoreFromVault(): Promise<LocalIdentityRecord | null> {
    const existing = this.getIdentity();
    if (existing) return existing;

    const fromVault = await loadIdentityFromVault({ indexedDB: this.vaultIndexedDB });
    if (!fromVault) return null;

    const normalized = normalizeAndMigrateStoredRecord(fromVault as Partial<LocalIdentityRecord>);
    if (!normalized) return null;

    this.persistIdentity(normalized.record);
    return normalized.record;
  }

  hasIdentity(): boolean {
    return this.getIdentity() !== null;
  }

  async createIdentity(displayName: string): Promise<LocalIdentityRecord> {
    const cleanName = normalizeDisplayName(displayName);
    const subtle = this.getSubtle();
    const material = await generateIdentityKeyMaterial(subtle);
    const record: LocalIdentityRecord = {
      version: 1,
      algorithm: material.algorithm,
      cryptoKind: material.cryptoKind,
      isNonSecureLanFallback: material.cryptoKind === 'HMAC-SHA256-LAN',
      publicPlayerId: await derivePublicPlayerId(material.publicKeyBytes, subtle),
      displayName: cleanName,
      publicKeyB64: bytesToBase64Url(material.publicKeyBytes),
      privateKeyB64: bytesToBase64Url(material.privateKeyBytes),
      identityCode: encodeIdentityPem(material.cryptoKind, material.privateKeyBytes),
      createdAtIso: new Date().toISOString(),
    };
    this.persistIdentity(record);
    return record;
  }

  async importIdentityCode(codeOrPem: string, overrideName?: string): Promise<LocalIdentityRecord> {
    const trimmed = codeOrPem.replace(/^\uFEFF/, '').trim();
    if (!trimmed) throw new Error('请输入标准 PKCS#8 PEM 私钥或 SMID-1 身份码');

    if (isPkcs8Pem(trimmed) || trimmed.includes('-----BEGIN ')) {
      const subtle = this.getSubtle();
      const material = await importPkcs8KeyMaterial(trimmed, subtle);
      const publicPlayerId = await derivePublicPlayerId(material.publicKeyBytes, subtle);
      const existing = this.getIdentity();
      const sameUser = existing !== null && existing.publicPlayerId === publicPlayerId;
      const resolvedName = overrideName?.trim()
        ? normalizeDisplayName(overrideName)
        : sameUser
          ? existing.displayName
          : defaultDisplayNameForUid(publicPlayerId);

      const record: LocalIdentityRecord = {
        version: 1,
        algorithm: material.algorithm,
        cryptoKind: material.cryptoKind,
        isNonSecureLanFallback: material.cryptoKind === 'HMAC-SHA256-LAN',
        publicPlayerId,
        displayName: resolvedName,
        publicKeyB64: bytesToBase64Url(material.publicKeyBytes),
        privateKeyB64: bytesToBase64Url(material.privateKeyBytes),
        identityCode: encodeIdentityPem(material.cryptoKind, material.privateKeyBytes),
        createdAtIso: sameUser ? existing.createdAtIso : new Date().toISOString(),
      };
      this.persistIdentity(record);
      return record;
    }

    if (trimmed.startsWith(IDENTITY_CODE_PREFIX)) {
      const record = await importLegacySmid1Record(trimmed, this.getSubtle(), normalizeDisplayName, overrideName);
      this.persistIdentity(record);
      return record;
    }

    throw new Error(`无效的身份私钥格式：请提供标准 PKCS#8 PEM (${PEM_PRIVATE_KEY_HEADER}) 或 ${IDENTITY_CODE_PREFIX} 身份码`);
  }

  importIdentityPem(pemOrCode: string, overrideName?: string): Promise<LocalIdentityRecord> {
    return this.importIdentityCode(pemOrCode, overrideName);
  }

  updateDisplayName(displayName: string): LocalIdentityRecord | null {
    const current = this.getIdentity();
    if (!current) return null;
    const updated: LocalIdentityRecord = { ...current, displayName: normalizeDisplayName(displayName) };
    this.persistIdentity(updated);
    return updated;
  }

  exportIdentityPem(record?: PlayerIdentityRecord | null): string | null {
    const target = record ?? this.getIdentity();
    if (!target) return null;
    if (isPkcs8Pem(target.identityCode)) return target.identityCode;
    try {
      return encodeIdentityPem(detectIdentityCryptoKind(target), base64UrlToBytes(target.privateKeyB64));
    } catch {
      return target.identityCode;
    }
  }

  exportIdentityCode(record?: PlayerIdentityRecord | null): string | null {
    return this.exportIdentityPem(record);
  }

  clearIdentity(): void {
    this.cachedIdentity = null;
    this.storage.removeItem(IDENTITY_STORAGE_KEY);
    this.storage.removeItem(LEGACY_IDENTITY_STORAGE_KEY);
    void deleteIdentityFromVault({ indexedDB: this.vaultIndexedDB });
    this.emitChange(null);
  }

  async clearIdentityAsync(): Promise<void> {
    this.cachedIdentity = null;
    this.storage.removeItem(IDENTITY_STORAGE_KEY);
    this.storage.removeItem(LEGACY_IDENTITY_STORAGE_KEY);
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

  saveLastSession(session: Omit<LastRoomSession, 'savedAtMs'> & { savedAtMs?: number }): LastRoomSession {
    const record: LastRoomSession = { ...session, savedAtMs: session.savedAtMs ?? Date.now() };
    this.storage.setItem(LAST_SESSION_STORAGE_KEY, JSON.stringify(record));
    return record;
  }

  getLastSession(maxAgeMs = 24 * 60 * 60 * 1000): LastRoomSession | null {
    let raw = this.storage.getItem(LAST_SESSION_STORAGE_KEY);
    let fromLegacy = false;
    if (!raw) {
      raw = this.storage.getItem(LEGACY_LAST_SESSION_STORAGE_KEY);
      fromLegacy = Boolean(raw);
    }
    if (!raw) return null;

    try {
      const p = JSON.parse(raw) as Partial<LastRoomSession>;
      if (typeof p.roomId !== 'string' || typeof p.roomCode !== 'string' || typeof p.savedAtMs !== 'number') {
        return null;
      }
      if (maxAgeMs > 0 && Date.now() - p.savedAtMs > maxAgeMs) return null;

      const result: LastRoomSession = {
        roomId: p.roomId,
        roomCode: p.roomCode,
        roomName: typeof p.roomName === 'string' ? p.roomName : '',
        role: typeof p.role === 'number' ? p.role : 0,
        robotId: typeof p.robotId === 'number' ? p.robotId : 0,
        profileId: typeof p.profileId === 'string' ? p.profileId : '',
        source: p.source ?? 'webrtc-public',
        hostPeerId: p.hostPeerId,
        lanAddress: p.lanAddress,
        lanPort: p.lanPort,
        savedAtMs: p.savedAtMs,
      };
      if (fromLegacy) {
        this.storage.setItem(LAST_SESSION_STORAGE_KEY, JSON.stringify(result));
        this.storage.removeItem(LEGACY_LAST_SESSION_STORAGE_KEY);
      }
      return result;
    } catch {
      return null;
    }
  }

  clearLastSession(): void {
    this.storage.removeItem(LAST_SESSION_STORAGE_KEY);
    this.storage.removeItem(LEGACY_LAST_SESSION_STORAGE_KEY);
  }

  private persistIdentity(record: LocalIdentityRecord): void {
    this.cachedIdentity = record;
    this.storage.setItem(IDENTITY_STORAGE_KEY, JSON.stringify(record));
    void saveIdentityToVault(record, { indexedDB: this.vaultIndexedDB });
    this.emitChange(record);
  }
}

export const identityService = new IdentityService();

export const getIdentity = (): LocalIdentityRecord | null => identityService.getIdentity();
export const createIdentity = (displayName: string): Promise<LocalIdentityRecord> => identityService.createIdentity(displayName);
export const importIdentityCode = (code: string, overrideName?: string): Promise<LocalIdentityRecord> =>
  identityService.importIdentityCode(code, overrideName);
export const importIdentityPem = (pemOrCode: string, overrideName?: string): Promise<LocalIdentityRecord> =>
  identityService.importIdentityPem(pemOrCode, overrideName);
export const exportIdentityPem = (record?: PlayerIdentityRecord | null): string | null =>
  identityService.exportIdentityPem(record);
export const clearIdentity = (): void => identityService.clearIdentity();
export const restoreIdentityFromVault = (): Promise<LocalIdentityRecord | null> => identityService.restoreFromVault();
export const createChallenge = (roomId: string): IdentityChallenge => identityService.createChallenge(roomId);
export const signChallenge = (identity: PlayerIdentityRecord, challenge: IdentityChallenge): Promise<SignedIdentityResponse> =>
  identityService.signChallenge(identity, challenge);
export const verifyChallengeSignature = (signedResp: SignedIdentityResponse, expectedNonce: string): Promise<boolean> =>
  identityService.verifyChallengeSignature(signedResp, expectedNonce);
export const saveLastSession = (session: Omit<LastRoomSession, 'savedAtMs'> & { savedAtMs?: number }): LastRoomSession =>
  identityService.saveLastSession(session);
export const getLastSession = (maxAgeMs?: number): LastRoomSession | null => identityService.getLastSession(maxAgeMs);
export const clearLastSession = (): void => identityService.clearLastSession();
