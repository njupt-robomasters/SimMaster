import {
  IDENTITY_CODE_PREFIX,
  type IdentityAlgorithm,
  type IdentityChallenge,
  type PlayerIdentityRecord,
  type PublicIdentityProof,
  type RoomSourceKind,
  type SignedIdentityResponse,
} from '@/contracts';
import {
  base64UrlToBytes,
  bytesToBase64Url,
  bytesToHex,
  bytesToUtf8,
  concatBytes,
  getRandomBytes,
  hmacSha256Sync,
  sha256,
  sha256Sync,
  timingSafeEqual,
  toArrayBuffer,
  utf8ToBytes,
} from './cryptoPrimitives';
import {
  decodePkcs8Pem,
  encodePkcs8Pem,
  inspectPkcs8Der,
  isPkcs8Pem,
  PEM_PRIVATE_KEY_HEADER,
  unwrapLanSecretFromPkcs8Der,
  wrapLanSecretAsPkcs8Der,
} from './pemCodec';
import {
  deleteIdentityFromVault,
  IDENTITY_STORAGE_KEY,
  IDENTITY_VAULT_DB_NAME,
  LEGACY_IDENTITY_STORAGE_KEY,
  LEGACY_IDENTITY_VAULT_DB_NAME,
  loadIdentityFromVault,
  saveIdentityToVault,
} from './identityVault';

export {
  IDENTITY_STORAGE_KEY,
  IDENTITY_VAULT_DB_NAME,
  LEGACY_IDENTITY_STORAGE_KEY,
  LEGACY_IDENTITY_VAULT_DB_NAME,
};
export const LAST_SESSION_STORAGE_KEY = 'simmaster.lastSession';
export const LEGACY_LAST_SESSION_STORAGE_KEY = 'simmaster.lastSession.v1';
export const PUBLIC_PLAYER_ID_PATTERN = /^\d{4}-\d{4}-\d{4}$/;

const UID_MODULUS = 1_000_000_000_000n; // 10^12 -> 12-digit decimal UID

/** 8-byte marker distinguishing non-HTTPS LAN fallback keys from DER SPKI/PKCS8 keys (which start with 0x30). */
const LAN_HMAC_KEY_MAGIC = utf8ToBytes('SM-HMAC1');
const LAN_HMAC_PUB_DOMAIN = utf8ToBytes('simmaster:lan-hmac-pub:v1:');
const CHALLENGE_DOMAIN = 'simmaster:identity-auth:v1';
const SELF_CHECK_MSG = utf8ToBytes('simmaster:keypair-selfcheck:v1');

export type IdentityCryptoKind = IdentityAlgorithm | 'HMAC-SHA256-LAN';

export interface LocalIdentityRecord extends PlayerIdentityRecord {
  /** Concrete cryptographic mode used to create or import this identity. */
  cryptoKind: IdentityCryptoKind;
  /** True only when created in a non-HTTPS LAN context without `crypto.subtle`. */
  isNonSecureLanFallback: boolean;
}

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

export interface ChallengeVerificationResult {
  valid: boolean;
  reason?: string;
  cryptoKind?: IdentityCryptoKind;
  isNonSecureLanFallback?: boolean;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface IdentityServiceOptions {
  storage?: StorageLike | null;
  /** Override `crypto.subtle` (pass `null` to simulate non-HTTPS LAN contexts). */
  subtle?: SubtleCrypto | null;
  /** Override IndexedDB factory used by the isolated `simmaster-identity` vault. */
  indexedDB?: IDBFactory | null;
}

interface LegacySmid1Payload {
  v: 1;
  /** 'e' = Ed25519, 'p' = ECDSA-P256, 'h' = HMAC-SHA256-LAN */
  a: 'e' | 'p' | 'h';
  n: string;
  k: string;
  p: string;
  c: string;
}

interface LegacyModalSmid1Payload {
  v?: number;
  alg?: IdentityAlgorithm;
  pub?: string;
  priv?: string;
  name?: string;
}

class MemoryStorage implements StorageLike {
  private readonly map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.has(key) ? (this.map.get(key) ?? null) : null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
}

function resolveDefaultStorage(): StorageLike {
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
      const testKey = '__simmaster_storage_probe__';
      globalThis.localStorage.setItem(testKey, '1');
      globalThis.localStorage.removeItem(testKey);
      return globalThis.localStorage;
    }
  } catch {
    // Restricted browser contexts fall back to process memory storage.
  }
  return new MemoryStorage();
}

function normalizeDisplayName(name: string): string {
  const trimmed = name.trim().replace(/\s+/g, ' ');
  if (trimmed.length === 0) {
    throw new Error('Display name cannot be empty');
  }
  return trimmed.slice(0, 32);
}

function defaultDisplayNameForUid(publicPlayerId: string): string {
  const digits = publicPlayerId.replace(/\D/g, '');
  const suffix = digits.slice(-4) || '0000';
  return `Pilot-${suffix}`;
}

function startsWithMagic(bytes: Uint8Array, magic: Uint8Array): boolean {
  if (bytes.length < magic.length) return false;
  for (let i = 0; i < magic.length; i++) {
    if (bytes[i] !== magic[i]) return false;
  }
  return true;
}

export function isLanFallbackKeyBytes(keyBytes: Uint8Array): boolean {
  return keyBytes.length === LAN_HMAC_KEY_MAGIC.length + 32 && startsWithMagic(keyBytes, LAN_HMAC_KEY_MAGIC);
}

export function isValidPublicPlayerId(id: string): boolean {
  return PUBLIC_PLAYER_ID_PATTERN.test(id);
}

export function detectIdentityCryptoKind(
  recordOrProof: Pick<PlayerIdentityRecord, 'algorithm' | 'publicKeyB64'>
): IdentityCryptoKind {
  try {
    const pubBytes = base64UrlToBytes(recordOrProof.publicKeyB64);
    if (isLanFallbackKeyBytes(pubBytes)) {
      return 'HMAC-SHA256-LAN';
    }
  } catch {
    // Fall through to declared algorithm.
  }
  return recordOrProof.algorithm;
}

/**
 * Unbiased deterministic 12-digit grouped numeric UID (`XXXX-XXXX-XXXX`, e.g. `4829-1034-7261`)
 * derived from the full 256-bit SHA-256 digest of the public key modulo 10^12.
 * Using all 256 bits keeps modulo bias below 10^-65 while staying 100% deterministic across browsers.
 */
export function formatUidFromSha256(digest: Uint8Array): string {
  let value = 0n;
  for (let i = 0; i < digest.length; i += 1) {
    value = (value << 8n) | BigInt(digest[i]);
  }
  const digits = (value % UID_MODULUS).toString().padStart(12, '0');
  return `${digits.slice(0, 4)}-${digits.slice(4, 8)}-${digits.slice(8, 12)}`;
}

/**
 * Derives the deterministic 12-digit grouped Public Player UID (`XXXX-XXXX-XXXX`)
 * from SHA-256 of the full public key bytes.
 */
export async function derivePublicPlayerId(
  publicKeyBytes: Uint8Array,
  subtle?: SubtleCrypto | null
): Promise<string> {
  const digest = await sha256(publicKeyBytes, subtle);
  return formatUidFromSha256(digest);
}

export function derivePublicPlayerIdSync(publicKeyBytes: Uint8Array): string {
  const digest = sha256Sync(publicKeyBytes);
  return formatUidFromSha256(digest);
}

function unwrapLanFallbackSecret(privateKeyBytes: Uint8Array): Uint8Array {
  if (isLanFallbackKeyBytes(privateKeyBytes)) {
    return privateKeyBytes.slice(LAN_HMAC_KEY_MAGIC.length);
  }
  if (privateKeyBytes.length >= 16 && privateKeyBytes[0] === 0x30) {
    return unwrapLanSecretFromPkcs8Der(privateKeyBytes);
  }
  throw new Error('Invalid LAN fallback private key format');
}

function encodeIdentityPem(cryptoKind: IdentityCryptoKind, privateKeyBytes: Uint8Array): string {
  if (cryptoKind === 'HMAC-SHA256-LAN') {
    const secret32 = unwrapLanFallbackSecret(privateKeyBytes);
    return encodePkcs8Pem(wrapLanSecretAsPkcs8Der(secret32));
  }
  return encodePkcs8Pem(privateKeyBytes);
}

function decodeLegacySmid1Payload(code: string): LegacySmid1Payload {
  const trimmed = code.trim();
  if (!trimmed.startsWith(IDENTITY_CODE_PREFIX)) {
    throw new Error(`Identity code must start with "${IDENTITY_CODE_PREFIX}"`);
  }
  const b64Part = trimmed.slice(IDENTITY_CODE_PREFIX.length);
  if (b64Part.length < 16) {
    throw new Error('Identity code payload is truncated');
  }
  let parsed: unknown;
  try {
    const raw = base64UrlToBytes(b64Part);
    parsed = JSON.parse(bytesToUtf8(raw));
  } catch {
    throw new Error('Identity code payload is malformed');
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Identity code payload is not an object');
  }

  const obj = parsed as Partial<LegacySmid1Payload> & LegacyModalSmid1Payload;
  if (obj.v !== 1) {
    throw new Error(`Unsupported identity code version: ${String(obj.v)}`);
  }

  // Primary legacy SMID-1 compact format (`{ v: 1, a, n, k, p, c }`)
  if (typeof obj.a === 'string') {
    if (obj.a !== 'e' && obj.a !== 'p' && obj.a !== 'h') {
      throw new Error(`Unsupported identity algorithm code: ${String(obj.a)}`);
    }
    if (typeof obj.n !== 'string' || typeof obj.k !== 'string' || typeof obj.p !== 'string') {
      throw new Error('Identity code is missing required key fields');
    }
    const created = typeof obj.c === 'string' && obj.c.length > 0 ? obj.c : new Date().toISOString();
    return {
      v: 1,
      a: obj.a,
      n: obj.n,
      k: obj.k,
      p: obj.p,
      c: created,
    };
  }

  // Fallback legacy modal format (`{ v: 1, alg, pub, priv, name }`)
  if (
    (obj.alg === 'Ed25519' || obj.alg === 'ECDSA-P256') &&
    typeof obj.pub === 'string' &&
    typeof obj.priv === 'string'
  ) {
    return {
      v: 1,
      a: obj.alg === 'Ed25519' ? 'e' : 'p',
      n: typeof obj.name === 'string' && obj.name.trim().length > 0 ? obj.name : 'Pilot',
      k: obj.priv,
      p: obj.pub,
      c: new Date().toISOString(),
    };
  }

  throw new Error('Identity code is missing required key fields');
}

function codeTagToCryptoKind(tag: 'e' | 'p' | 'h'): IdentityCryptoKind {
  switch (tag) {
    case 'e':
      return 'Ed25519';
    case 'p':
      return 'ECDSA-P256';
    case 'h':
      return 'HMAC-SHA256-LAN';
  }
}

function buildCanonicalChallengeBytes(
  publicPlayerId: string,
  publicKeyB64: string,
  nonce: string
): Uint8Array {
  return utf8ToBytes(`${CHALLENGE_DOMAIN}\n${publicPlayerId}\n${publicKeyB64}\n${nonce}`);
}

function deriveLanFallbackPublicBytes(secret32: Uint8Array): Uint8Array {
  const pubDigest = sha256Sync(concatBytes(LAN_HMAC_PUB_DOMAIN, secret32));
  return concatBytes(LAN_HMAC_KEY_MAGIC, pubDigest);
}

async function derivePublicSpkiFromPkcs8(
  algorithm: IdentityAlgorithm,
  pkcs8Bytes: Uint8Array,
  subtle: SubtleCrypto
): Promise<{ publicKeyBytes: Uint8Array; privKey: CryptoKey; pubKey: CryptoKey }> {
  const keyAlg =
    algorithm === 'Ed25519'
      ? ({ name: 'Ed25519' } as const)
      : ({ name: 'ECDSA', namedCurve: 'P-256' } as const);

  const privKey = await subtle.importKey(
    'pkcs8',
    toArrayBuffer(pkcs8Bytes),
    keyAlg,
    true,
    ['sign']
  );
  const jwk = await subtle.exportKey('jwk', privKey);

  let pubJwk: JsonWebKey;
  if (algorithm === 'Ed25519') {
    if (!jwk.x) {
      throw new Error('Ed25519 PKCS#8 private key did not yield public coordinate x');
    }
    pubJwk = {
      kty: 'OKP',
      crv: 'Ed25519',
      x: jwk.x,
      ext: true,
      key_ops: ['verify'],
    };
  } else {
    if (!jwk.x || !jwk.y) {
      throw new Error('ECDSA P-256 PKCS#8 private key did not yield public coordinates (x, y)');
    }
    pubJwk = {
      kty: 'EC',
      crv: 'P-256',
      x: jwk.x,
      y: jwk.y,
      ext: true,
      key_ops: ['verify'],
    };
  }

  const pubKey = await subtle.importKey('jwk', pubJwk, keyAlg, true, ['verify']);
  const spkiBuf = await subtle.exportKey('spki', pubKey);
  return {
    publicKeyBytes: new Uint8Array(spkiBuf),
    privKey,
    pubKey,
  };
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
    if (options.indexedDB !== undefined) {
      this.vaultIndexedDB = options.indexedDB;
    } else if (options.storage !== undefined) {
      // Keep isolated mock-storage tests from touching global IndexedDB unless explicitly requested.
      this.vaultIndexedDB = null;
    } else {
      this.vaultIndexedDB = undefined;
    }
  }

  private getSubtle(): SubtleCrypto | null {
    if (this.subtleOverride !== undefined) {
      return this.subtleOverride;
    }
    return globalThis.crypto?.subtle ?? null;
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
    return () => {
      this.listeners.delete(listener);
    };
  }

  private normalizeAndMigrateRecord(
    parsed: Partial<LocalIdentityRecord>
  ): { record: LocalIdentityRecord; migrated: boolean } | null {
    if (
      parsed.version !== 1 ||
      typeof parsed.publicPlayerId !== 'string' ||
      typeof parsed.displayName !== 'string' ||
      typeof parsed.publicKeyB64 !== 'string' ||
      typeof parsed.privateKeyB64 !== 'string' ||
      typeof parsed.identityCode !== 'string' ||
      (parsed.algorithm !== 'Ed25519' && parsed.algorithm !== 'ECDSA-P256')
    ) {
      return null;
    }

    const cryptoKind =
      parsed.cryptoKind ??
      detectIdentityCryptoKind({
        algorithm: parsed.algorithm,
        publicKeyB64: parsed.publicKeyB64,
      });

    let publicPlayerId = parsed.publicPlayerId;
    let identityCode = parsed.identityCode;
    let migrated = false;

    // Silent lossless migration from legacy `sm1_...` UID -> 12-digit grouped numeric UID
    if (!isValidPublicPlayerId(publicPlayerId)) {
      try {
        const pubBytes = base64UrlToBytes(parsed.publicKeyB64);
        if (pubBytes.length >= 32) {
          publicPlayerId = derivePublicPlayerIdSync(pubBytes);
          migrated = true;
        }
      } catch {
        // Preserve original if non-key fixture
      }
    }

    // Silent lossless migration from legacy `SMID-1-...` JSON wrapper -> standard PKCS#8 PEM
    if (!isPkcs8Pem(identityCode)) {
      try {
        const privBytes = base64UrlToBytes(parsed.privateKeyB64);
        if (privBytes.length >= 32) {
          identityCode = encodeIdentityPem(cryptoKind, privBytes);
          migrated = true;
        }
      } catch {
        // Preserve original if non-key fixture
      }
    }

    const record: LocalIdentityRecord = {
      version: 1,
      algorithm: parsed.algorithm,
      cryptoKind,
      isNonSecureLanFallback: cryptoKind === 'HMAC-SHA256-LAN',
      publicPlayerId,
      displayName: parsed.displayName,
      publicKeyB64: parsed.publicKeyB64,
      privateKeyB64: parsed.privateKeyB64,
      identityCode,
      createdAtIso:
        typeof parsed.createdAtIso === 'string' ? parsed.createdAtIso : new Date().toISOString(),
    };

    return { record, migrated };
  }

  /**
   * Returns the persisted player identity, or `null` if none has been created yet.
   * Solo play never triggers automatic identity generation.
   * Automatically migrates legacy stored `sm1_` / `SMID-1` records in-place.
   */
  getIdentity(): LocalIdentityRecord | null {
    if (this.cachedIdentity !== undefined) {
      return this.cachedIdentity;
    }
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
      const parsed = JSON.parse(raw) as Partial<LocalIdentityRecord>;
      const normalized = this.normalizeAndMigrateRecord(parsed);
      if (!normalized) {
        this.cachedIdentity = null;
        return null;
      }
      this.cachedIdentity = normalized.record;
      if (normalized.migrated || fromLegacyKey) {
        this.storage.setItem(IDENTITY_STORAGE_KEY, JSON.stringify(normalized.record));
        if (fromLegacyKey) {
          this.storage.removeItem(LEGACY_IDENTITY_STORAGE_KEY);
        }
        void saveIdentityToVault(normalized.record, { indexedDB: this.vaultIndexedDB });
      }
      return normalized.record;
    } catch {
      this.cachedIdentity = null;
      return null;
    }
  }

  /**
   * Attempts to recover a persisted identity from the isolated `simmaster-identity`
   * IndexedDB (with silent 1-time migration from legacy `simmaster-identity-vault`)
   * if `localStorage` was cleared externally.
   */
  async restoreFromVault(): Promise<LocalIdentityRecord | null> {
    const existing = this.getIdentity();
    if (existing) return existing;

    const fromVault = await loadIdentityFromVault({ indexedDB: this.vaultIndexedDB });
    if (!fromVault) return null;

    const normalized = this.normalizeAndMigrateRecord(fromVault as Partial<LocalIdentityRecord>);
    if (!normalized) return null;

    this.persistIdentity(normalized.record);
    return normalized.record;
  }

  hasIdentity(): boolean {
    return this.getIdentity() !== null;
  }

  /**
   * Lazily creates and persists a new cryptographic player identity.
   * Exports standard PKCS#8 PEM private key and 12-digit grouped numeric UID (`XXXX-XXXX-XXXX`).
   * Order of preference:
   * 1. WebCrypto Ed25519 (48-byte PKCS#8 DER -> 3-line standard PEM)
   * 2. WebCrypto ECDSA P-256 (standard PKCS#8 PEM)
   * 3. Pure-JS HMAC-SHA256-LAN fallback when `crypto.subtle` is unavailable (PKCS#8 PEM with OID 1.2.840.113549.2.9)
   */
  async createIdentity(displayName: string): Promise<LocalIdentityRecord> {
    const cleanName = normalizeDisplayName(displayName);
    const subtle = this.getSubtle();
    const createdAtIso = new Date().toISOString();

    let algorithm: IdentityAlgorithm;
    let cryptoKind: IdentityCryptoKind;
    let publicKeyBytes: Uint8Array;
    let privateKeyBytes: Uint8Array;

    if (subtle && typeof subtle.generateKey === 'function') {
      try {
        const keyPair = (await subtle.generateKey(
          { name: 'Ed25519' },
          true,
          ['sign', 'verify']
        )) as CryptoKeyPair;
        publicKeyBytes = new Uint8Array(await subtle.exportKey('spki', keyPair.publicKey));
        privateKeyBytes = new Uint8Array(await subtle.exportKey('pkcs8', keyPair.privateKey));
        algorithm = 'Ed25519';
        cryptoKind = 'Ed25519';
      } catch {
        const keyPair = await subtle.generateKey(
          { name: 'ECDSA', namedCurve: 'P-256' },
          true,
          ['sign', 'verify']
        );
        publicKeyBytes = new Uint8Array(await subtle.exportKey('spki', keyPair.publicKey));
        privateKeyBytes = new Uint8Array(await subtle.exportKey('pkcs8', keyPair.privateKey));
        algorithm = 'ECDSA-P256';
        cryptoKind = 'ECDSA-P256';
      }
    } else {
      const secret32 = getRandomBytes(32);
      privateKeyBytes = concatBytes(LAN_HMAC_KEY_MAGIC, secret32);
      publicKeyBytes = deriveLanFallbackPublicBytes(secret32);
      algorithm = 'ECDSA-P256';
      cryptoKind = 'HMAC-SHA256-LAN';
    }

    const publicKeyB64 = bytesToBase64Url(publicKeyBytes);
    const privateKeyB64 = bytesToBase64Url(privateKeyBytes);
    const publicPlayerId = await derivePublicPlayerId(publicKeyBytes, subtle);
    const identityCode = encodeIdentityPem(cryptoKind, privateKeyBytes);

    const record: LocalIdentityRecord = {
      version: 1,
      algorithm,
      cryptoKind,
      isNonSecureLanFallback: cryptoKind === 'HMAC-SHA256-LAN',
      publicPlayerId,
      displayName: cleanName,
      publicKeyB64,
      privateKeyB64,
      identityCode,
      createdAtIso,
    };

    this.persistIdentity(record);
    return record;
  }

  /**
   * Restores a player identity from either:
   * 1. Standard PKCS#8 PEM private key (`-----BEGIN PRIVATE KEY----- ... -----END PRIVATE KEY-----`)
   * 2. Legacy `SMID-1-...` identity code (auto-validated and silently migrated to standard PKCS#8 PEM!)
   */
  async importIdentityCode(codeOrPem: string, overrideName?: string): Promise<LocalIdentityRecord> {
    const trimmed = codeOrPem.replace(/^\uFEFF/, '').trim();
    if (!trimmed) {
      throw new Error('请输入标准 PKCS#8 PEM 私钥或旧版 SMID-1 身份码');
    }

    if (
      isPkcs8Pem(trimmed) ||
      trimmed.includes('-----BEGIN ')
    ) {
      return this.importFromPkcs8Pem(trimmed, overrideName);
    }

    if (trimmed.startsWith(IDENTITY_CODE_PREFIX)) {
      return this.importFromLegacySmid1(trimmed, overrideName);
    }

    throw new Error(
      `无效的身份私钥格式：请提供标准 PKCS#8 PEM (${PEM_PRIVATE_KEY_HEADER}) 或旧版 ${IDENTITY_CODE_PREFIX} 身份码`
    );
  }

  /** Alias emphasizing standard PKCS#8 PEM import (also seamlessly migrates legacy `SMID-1-...`). */
  async importIdentityPem(pemOrCode: string, overrideName?: string): Promise<LocalIdentityRecord> {
    return this.importIdentityCode(pemOrCode, overrideName);
  }

  private async importFromPkcs8Pem(
    pemText: string,
    overrideName?: string
  ): Promise<LocalIdentityRecord> {
    const derBytes = decodePkcs8Pem(pemText);
    const { algorithm: detected } = inspectPkcs8Der(derBytes);
    const subtle = this.getSubtle();

    let algorithm: IdentityAlgorithm;
    let cryptoKind: IdentityCryptoKind;
    let privateKeyBytes: Uint8Array;
    let publicKeyBytes: Uint8Array;

    if (detected === 'HMAC-SHA256-LAN') {
      const secret32 = unwrapLanSecretFromPkcs8Der(derBytes);
      privateKeyBytes = concatBytes(LAN_HMAC_KEY_MAGIC, secret32);
      publicKeyBytes = deriveLanFallbackPublicBytes(secret32);
      algorithm = 'ECDSA-P256';
      cryptoKind = 'HMAC-SHA256-LAN';
    } else {
      if (!subtle) {
        throw new Error(
          `导入 ${detected ?? 'PKCS#8'} 私钥需要 WebCrypto 安全上下文（HTTPS 或 localhost）`
        );
      }
      const candidates: IdentityAlgorithm[] = detected
        ? [detected]
        : ['Ed25519', 'ECDSA-P256'];

      let matched: {
        alg: IdentityAlgorithm;
        publicKeyBytes: Uint8Array;
      } | null = null;
      let lastErr: unknown = null;

      for (const candidate of candidates) {
        try {
          const derived = await derivePublicSpkiFromPkcs8(candidate, derBytes, subtle);
          await this.verifyAsymmetricKeypairObjects(candidate, derived.privKey, derived.pubKey, subtle);
          matched = { alg: candidate, publicKeyBytes: derived.publicKeyBytes };
          break;
        } catch (err) {
          lastErr = err;
        }
      }

      if (!matched) {
        throw new Error(
          `无法解析 PKCS#8 私钥：${lastErr instanceof Error ? lastErr.message : String(lastErr)}`
        );
      }

      algorithm = matched.alg;
      cryptoKind = matched.alg;
      privateKeyBytes = derBytes;
      publicKeyBytes = matched.publicKeyBytes;
    }

    const publicKeyB64 = bytesToBase64Url(publicKeyBytes);
    const privateKeyB64 = bytesToBase64Url(privateKeyBytes);
    const publicPlayerId = await derivePublicPlayerId(publicKeyBytes, subtle);
    const existing = this.getIdentity();
    const resolvedName = overrideName?.trim()
      ? normalizeDisplayName(overrideName)
      : existing && existing.publicPlayerId === publicPlayerId
        ? existing.displayName
        : defaultDisplayNameForUid(publicPlayerId);

    const record: LocalIdentityRecord = {
      version: 1,
      algorithm,
      cryptoKind,
      isNonSecureLanFallback: cryptoKind === 'HMAC-SHA256-LAN',
      publicPlayerId,
      displayName: resolvedName,
      publicKeyB64,
      privateKeyB64,
      identityCode: encodeIdentityPem(cryptoKind, privateKeyBytes),
      createdAtIso:
        existing && existing.publicPlayerId === publicPlayerId
          ? existing.createdAtIso
          : new Date().toISOString(),
    };

    this.persistIdentity(record);
    return record;
  }

  private async importFromLegacySmid1(
    code: string,
    overrideName?: string
  ): Promise<LocalIdentityRecord> {
    const decoded = decodeLegacySmid1Payload(code);
    const cleanName = normalizeDisplayName(overrideName?.trim() ? overrideName : decoded.n);
    const cryptoKind = codeTagToCryptoKind(decoded.a);
    const subtle = this.getSubtle();

    const privateKeyBytes = base64UrlToBytes(decoded.k);
    let publicKeyBytes = base64UrlToBytes(decoded.p);

    if (cryptoKind === 'HMAC-SHA256-LAN') {
      const secret32 = unwrapLanFallbackSecret(privateKeyBytes);
      const derivedPublic = deriveLanFallbackPublicBytes(secret32);
      if (publicKeyBytes.length > 0 && !timingSafeEqual(publicKeyBytes, derivedPublic)) {
        throw new Error('Identity code public key does not match private key');
      }
      publicKeyBytes = derivedPublic;
    } else {
      if (!subtle) {
        throw new Error(
          `Importing ${cryptoKind} identity requires WebCrypto (HTTPS or localhost)`
        );
      }
      await this.verifyAsymmetricKeypairIntegrity(
        cryptoKind,
        privateKeyBytes,
        publicKeyBytes,
        subtle
      );
    }

    const algorithm: IdentityAlgorithm = cryptoKind === 'Ed25519' ? 'Ed25519' : 'ECDSA-P256';
    const publicKeyB64 = bytesToBase64Url(publicKeyBytes);
    const privateKeyB64 = bytesToBase64Url(privateKeyBytes);
    const publicPlayerId = await derivePublicPlayerId(publicKeyBytes, subtle);
    // Silently migrate legacy SMID-1 payload to standard PKCS#8 PEM on persistence!
    const identityPem = encodeIdentityPem(cryptoKind, privateKeyBytes);

    const record: LocalIdentityRecord = {
      version: 1,
      algorithm,
      cryptoKind,
      isNonSecureLanFallback: cryptoKind === 'HMAC-SHA256-LAN',
      publicPlayerId,
      displayName: cleanName,
      publicKeyB64,
      privateKeyB64,
      identityCode: identityPem,
      createdAtIso: decoded.c,
    };

    this.persistIdentity(record);
    return record;
  }

  updateDisplayName(displayName: string): LocalIdentityRecord | null {
    const current = this.getIdentity();
    if (!current) return null;
    const cleanName = normalizeDisplayName(displayName);
    const updated: LocalIdentityRecord = {
      ...current,
      displayName: cleanName,
    };
    this.persistIdentity(updated);
    return updated;
  }

  exportIdentityPem(record?: PlayerIdentityRecord | null): string | null {
    const target = record ?? this.getIdentity();
    if (!target) return null;
    if (isPkcs8Pem(target.identityCode)) {
      return target.identityCode;
    }
    try {
      const kind = detectIdentityCryptoKind(target);
      return encodeIdentityPem(kind, base64UrlToBytes(target.privateKeyB64));
    } catch {
      return target.identityCode;
    }
  }

  exportIdentityCode(record?: PlayerIdentityRecord | null): string | null {
    return this.exportIdentityPem(record);
  }

  /**
   * Explicitly deletes the local private key from BOTH protected `localStorage`
   * and the isolated `simmaster-identity` IndexedDB (plus legacy keys/vault if present).
   * Only invoked after explicit user confirmation in IdentityModal.
   */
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
    const randomPart = bytesToHex(getRandomBytes(16));
    const safeRoomId = roomId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
    return {
      roomId: safeRoomId,
      nonce: `${safeRoomId}:${randomPart}`,
      issuedAtMs: Date.now(),
    };
  }

  async signChallenge(
    identity: PlayerIdentityRecord,
    challenge: IdentityChallenge
  ): Promise<SignedIdentityResponse> {
    const subtle = this.getSubtle();
    const cryptoKind = detectIdentityCryptoKind(identity);
    const message = buildCanonicalChallengeBytes(
      identity.publicPlayerId,
      identity.publicKeyB64,
      challenge.nonce
    );

    let signatureBytes: Uint8Array;
    if (cryptoKind === 'HMAC-SHA256-LAN') {
      const pubBytes = base64UrlToBytes(identity.publicKeyB64);
      const privBytes = base64UrlToBytes(identity.privateKeyB64);
      const secret32 = unwrapLanFallbackSecret(privBytes);
      const expectedPub = deriveLanFallbackPublicBytes(secret32);
      if (!timingSafeEqual(pubBytes, expectedPub)) {
        throw new Error('Local LAN identity keypair mismatch');
      }
      signatureBytes = hmacSha256Sync(pubBytes, message);
    } else if (cryptoKind === 'Ed25519') {
      if (!subtle) {
        throw new Error('WebCrypto is unavailable for Ed25519 signing');
      }
      const privKey = await subtle.importKey(
        'pkcs8',
        toArrayBuffer(base64UrlToBytes(identity.privateKeyB64)),
        { name: 'Ed25519' },
        false,
        ['sign']
      );
      const sig = await subtle.sign({ name: 'Ed25519' }, privKey, toArrayBuffer(message));
      signatureBytes = new Uint8Array(sig);
    } else {
      if (!subtle) {
        throw new Error('WebCrypto is unavailable for ECDSA-P256 signing');
      }
      const privKey = await subtle.importKey(
        'pkcs8',
        toArrayBuffer(base64UrlToBytes(identity.privateKeyB64)),
        { name: 'ECDSA', namedCurve: 'P-256' },
        false,
        ['sign']
      );
      const sig = await subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        privKey,
        toArrayBuffer(message)
      );
      signatureBytes = new Uint8Array(sig);
    }

    const proof: PublicIdentityProof = {
      publicPlayerId: identity.publicPlayerId,
      displayName: identity.displayName,
      algorithm: identity.algorithm,
      publicKeyB64: identity.publicKeyB64,
    };

    return {
      proof,
      nonce: challenge.nonce,
      signatureB64: bytesToBase64Url(signatureBytes),
    };
  }

  async verifyChallengeSignatureDetailed(
    signedResp: SignedIdentityResponse,
    expectedNonce: string
  ): Promise<ChallengeVerificationResult> {
    if (!signedResp || !signedResp.proof || typeof signedResp.nonce !== 'string') {
      return { valid: false, reason: 'MALFORMED_RESPONSE' };
    }
    if (!expectedNonce || signedResp.nonce !== expectedNonce) {
      return { valid: false, reason: 'NONCE_MISMATCH' };
    }

    let publicKeyBytes: Uint8Array;
    let signatureBytes: Uint8Array;
    try {
      publicKeyBytes = base64UrlToBytes(signedResp.proof.publicKeyB64);
      signatureBytes = base64UrlToBytes(signedResp.signatureB64);
    } catch {
      return { valid: false, reason: 'INVALID_ENCODING' };
    }

    if (publicKeyBytes.length === 0 || signatureBytes.length === 0) {
      return { valid: false, reason: 'EMPTY_KEY_OR_SIGNATURE' };
    }

    const subtle = this.getSubtle();
    const expectedPlayerId = await derivePublicPlayerId(publicKeyBytes, subtle);
    if (expectedPlayerId !== signedResp.proof.publicPlayerId) {
      return { valid: false, reason: 'PLAYER_ID_MISMATCH' };
    }

    const message = buildCanonicalChallengeBytes(
      signedResp.proof.publicPlayerId,
      signedResp.proof.publicKeyB64,
      signedResp.nonce
    );
    const cryptoKind = detectIdentityCryptoKind(signedResp.proof);

    if (cryptoKind === 'HMAC-SHA256-LAN') {
      const expectedMac = hmacSha256Sync(publicKeyBytes, message);
      const valid = timingSafeEqual(expectedMac, signatureBytes);
      return {
        valid,
        reason: valid ? undefined : 'INVALID_SIGNATURE',
        cryptoKind,
        isNonSecureLanFallback: true,
      };
    }

    if (!subtle) {
      return {
        valid: false,
        reason: 'WEBCRYPTO_UNAVAILABLE',
        cryptoKind,
        isNonSecureLanFallback: false,
      };
    }

    try {
      if (cryptoKind === 'Ed25519') {
        const pubKey = await subtle.importKey(
          'spki',
          toArrayBuffer(publicKeyBytes),
          { name: 'Ed25519' },
          false,
          ['verify']
        );
        const valid = await subtle.verify(
          { name: 'Ed25519' },
          pubKey,
          toArrayBuffer(signatureBytes),
          toArrayBuffer(message)
        );
        return {
          valid,
          reason: valid ? undefined : 'INVALID_SIGNATURE',
          cryptoKind,
          isNonSecureLanFallback: false,
        };
      }

      const pubKey = await subtle.importKey(
        'spki',
        toArrayBuffer(publicKeyBytes),
        { name: 'ECDSA', namedCurve: 'P-256' },
        false,
        ['verify']
      );
      const valid = await subtle.verify(
        { name: 'ECDSA', hash: 'SHA-256' },
        pubKey,
        toArrayBuffer(signatureBytes),
        toArrayBuffer(message)
      );
      return {
        valid,
        reason: valid ? undefined : 'INVALID_SIGNATURE',
        cryptoKind,
        isNonSecureLanFallback: false,
      };
    } catch {
      return {
        valid: false,
        reason: 'VERIFICATION_ERROR',
        cryptoKind,
        isNonSecureLanFallback: false,
      };
    }
  }

  async verifyChallengeSignature(
    signedResp: SignedIdentityResponse,
    expectedNonce: string
  ): Promise<boolean> {
    const result = await this.verifyChallengeSignatureDetailed(signedResp, expectedNonce);
    return result.valid;
  }

  saveLastSession(session: Omit<LastRoomSession, 'savedAtMs'> & { savedAtMs?: number }): LastRoomSession {
    const record: LastRoomSession = {
      ...session,
      savedAtMs: session.savedAtMs ?? Date.now(),
    };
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
      const parsed = JSON.parse(raw) as Partial<LastRoomSession>;
      if (
        typeof parsed.roomId !== 'string' ||
        typeof parsed.roomCode !== 'string' ||
        typeof parsed.savedAtMs !== 'number'
      ) {
        return null;
      }
      if (maxAgeMs > 0 && Date.now() - parsed.savedAtMs > maxAgeMs) {
        return null;
      }
      const result: LastRoomSession = {
        roomId: parsed.roomId,
        roomCode: parsed.roomCode,
        roomName: typeof parsed.roomName === 'string' ? parsed.roomName : '',
        role: typeof parsed.role === 'number' ? parsed.role : 0,
        robotId: typeof parsed.robotId === 'number' ? parsed.robotId : 0,
        profileId: typeof parsed.profileId === 'string' ? parsed.profileId : '',
        source: parsed.source ?? 'webrtc-public',
        hostPeerId: parsed.hostPeerId,
        lanAddress: parsed.lanAddress,
        lanPort: parsed.lanPort,
        savedAtMs: parsed.savedAtMs,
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

  private async verifyAsymmetricKeypairObjects(
    algorithm: IdentityAlgorithm,
    privKey: CryptoKey,
    pubKey: CryptoKey,
    subtle: SubtleCrypto
  ): Promise<void> {
    if (algorithm === 'Ed25519') {
      const sig = await subtle.sign({ name: 'Ed25519' }, privKey, toArrayBuffer(SELF_CHECK_MSG));
      const ok = await subtle.verify(
        { name: 'Ed25519' },
        pubKey,
        sig,
        toArrayBuffer(SELF_CHECK_MSG)
      );
      if (!ok) {
        throw new Error('Ed25519 keypair integrity check failed');
      }
      return;
    }

    const sig = await subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      privKey,
      toArrayBuffer(SELF_CHECK_MSG)
    );
    const ok = await subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      pubKey,
      sig,
      toArrayBuffer(SELF_CHECK_MSG)
    );
    if (!ok) {
      throw new Error('ECDSA-P256 keypair integrity check failed');
    }
  }

  private async verifyAsymmetricKeypairIntegrity(
    algorithm: IdentityAlgorithm,
    privateKeyBytes: Uint8Array,
    publicKeyBytes: Uint8Array,
    subtle: SubtleCrypto
  ): Promise<void> {
    if (algorithm === 'Ed25519') {
      const privKey = await subtle.importKey(
        'pkcs8',
        toArrayBuffer(privateKeyBytes),
        { name: 'Ed25519' },
        false,
        ['sign']
      );
      const pubKey = await subtle.importKey(
        'spki',
        toArrayBuffer(publicKeyBytes),
        { name: 'Ed25519' },
        false,
        ['verify']
      );
      await this.verifyAsymmetricKeypairObjects('Ed25519', privKey, pubKey, subtle);
      return;
    }

    const privKey = await subtle.importKey(
      'pkcs8',
      toArrayBuffer(privateKeyBytes),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['sign']
    );
    const pubKey = await subtle.importKey(
      'spki',
      toArrayBuffer(publicKeyBytes),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify']
    );
    await this.verifyAsymmetricKeypairObjects('ECDSA-P256', privKey, pubKey, subtle);
  }
}

export const identityService = new IdentityService();

export function getIdentity(): LocalIdentityRecord | null {
  return identityService.getIdentity();
}

export function createIdentity(displayName: string): Promise<LocalIdentityRecord> {
  return identityService.createIdentity(displayName);
}

export function importIdentityCode(
  code: string,
  overrideName?: string
): Promise<LocalIdentityRecord> {
  return identityService.importIdentityCode(code, overrideName);
}

export function importIdentityPem(
  pemOrCode: string,
  overrideName?: string
): Promise<LocalIdentityRecord> {
  return identityService.importIdentityPem(pemOrCode, overrideName);
}

export function exportIdentityPem(record?: PlayerIdentityRecord | null): string | null {
  return identityService.exportIdentityPem(record);
}

export function clearIdentity(): void {
  identityService.clearIdentity();
}

export function restoreIdentityFromVault(): Promise<LocalIdentityRecord | null> {
  return identityService.restoreFromVault();
}

export function createChallenge(roomId: string): IdentityChallenge {
  return identityService.createChallenge(roomId);
}

export function signChallenge(
  identity: PlayerIdentityRecord,
  challenge: IdentityChallenge
): Promise<SignedIdentityResponse> {
  return identityService.signChallenge(identity, challenge);
}

export function verifyChallengeSignature(
  signedResp: SignedIdentityResponse,
  expectedNonce: string
): Promise<boolean> {
  return identityService.verifyChallengeSignature(signedResp, expectedNonce);
}

export function saveLastSession(
  session: Omit<LastRoomSession, 'savedAtMs'> & { savedAtMs?: number }
): LastRoomSession {
  return identityService.saveLastSession(session);
}

export function getLastSession(maxAgeMs?: number): LastRoomSession | null {
  return identityService.getLastSession(maxAgeMs);
}

export function clearLastSession(): void {
  identityService.clearLastSession();
}
