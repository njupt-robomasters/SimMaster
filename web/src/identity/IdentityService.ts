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

export const IDENTITY_STORAGE_KEY = 'simmaster.identity.v1';
export const LAST_SESSION_STORAGE_KEY = 'simmaster.lastSession.v1';
export const PUBLIC_PLAYER_ID_PREFIX = 'sm1_';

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
}

interface EncodedIdentityCodePayload {
  v: 1;
  /** 'e' = Ed25519, 'p' = ECDSA-P256, 'h' = HMAC-SHA256-LAN */
  a: 'e' | 'p' | 'h';
  n: string;
  k: string;
  p: string;
  c: string;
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
 * Derives the deterministic collision-resistant Public Player ID (`sm1_<12-hex>`)
 * from SHA-256 of the raw public key bytes.
 */
export async function derivePublicPlayerId(
  publicKeyBytes: Uint8Array,
  subtle?: SubtleCrypto | null
): Promise<string> {
  const digest = await sha256(publicKeyBytes, subtle);
  return `${PUBLIC_PLAYER_ID_PREFIX}${bytesToHex(digest).slice(0, 12)}`;
}

export function derivePublicPlayerIdSync(publicKeyBytes: Uint8Array): string {
  const digest = sha256Sync(publicKeyBytes);
  return `${PUBLIC_PLAYER_ID_PREFIX}${bytesToHex(digest).slice(0, 12)}`;
}

function encodeIdentityCode(payload: EncodedIdentityCodePayload): string {
  const jsonBytes = utf8ToBytes(JSON.stringify(payload));
  return `${IDENTITY_CODE_PREFIX}${bytesToBase64Url(jsonBytes)}`;
}

function decodeIdentityCodePayload(code: string): EncodedIdentityCodePayload {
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
  const obj = parsed as Partial<EncodedIdentityCodePayload>;
  if (obj.v !== 1) {
    throw new Error(`Unsupported identity code version: ${String(obj.v)}`);
  }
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

function cryptoKindToCodeTag(kind: IdentityCryptoKind): 'e' | 'p' | 'h' {
  switch (kind) {
    case 'Ed25519':
      return 'e';
    case 'ECDSA-P256':
      return 'p';
    case 'HMAC-SHA256-LAN':
      return 'h';
  }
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

function unwrapLanFallbackSecret(privateKeyBytes: Uint8Array): Uint8Array {
  if (!isLanFallbackKeyBytes(privateKeyBytes)) {
    throw new Error('Invalid LAN fallback private key format');
  }
  return privateKeyBytes.slice(LAN_HMAC_KEY_MAGIC.length);
}

export class IdentityService {
  private readonly storage: StorageLike;
  private readonly subtleOverride?: SubtleCrypto | null;
  private cachedIdentity: LocalIdentityRecord | null | undefined = undefined;
  private readonly listeners = new Set<(identity: LocalIdentityRecord | null) => void>();

  constructor(options: IdentityServiceOptions = {}) {
    this.storage = options.storage ?? resolveDefaultStorage();
    this.subtleOverride = options.subtle;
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

  /**
   * Returns the persisted player identity, or `null` if none has been created yet.
   * Solo play never triggers automatic identity generation.
   */
  getIdentity(): LocalIdentityRecord | null {
    if (this.cachedIdentity !== undefined) {
      return this.cachedIdentity;
    }
    const raw = this.storage.getItem(IDENTITY_STORAGE_KEY);
    if (!raw) {
      this.cachedIdentity = null;
      return null;
    }
    try {
      const parsed = JSON.parse(raw) as Partial<LocalIdentityRecord>;
      if (
        parsed.version !== 1 ||
        typeof parsed.publicPlayerId !== 'string' ||
        typeof parsed.displayName !== 'string' ||
        typeof parsed.publicKeyB64 !== 'string' ||
        typeof parsed.privateKeyB64 !== 'string' ||
        typeof parsed.identityCode !== 'string' ||
        (parsed.algorithm !== 'Ed25519' && parsed.algorithm !== 'ECDSA-P256')
      ) {
        this.cachedIdentity = null;
        return null;
      }
      const cryptoKind = parsed.cryptoKind ?? detectIdentityCryptoKind({
        algorithm: parsed.algorithm,
        publicKeyB64: parsed.publicKeyB64,
      });
      const record: LocalIdentityRecord = {
        version: 1,
        algorithm: parsed.algorithm,
        cryptoKind,
        isNonSecureLanFallback: cryptoKind === 'HMAC-SHA256-LAN',
        publicPlayerId: parsed.publicPlayerId,
        displayName: parsed.displayName,
        publicKeyB64: parsed.publicKeyB64,
        privateKeyB64: parsed.privateKeyB64,
        identityCode: parsed.identityCode,
        createdAtIso: typeof parsed.createdAtIso === 'string' ? parsed.createdAtIso : new Date().toISOString(),
      };
      this.cachedIdentity = record;
      return record;
    } catch {
      this.cachedIdentity = null;
      return null;
    }
  }

  hasIdentity(): boolean {
    return this.getIdentity() !== null;
  }

  /**
   * Lazily creates and persists a new cryptographic player identity.
   * Order of preference:
   * 1. WebCrypto Ed25519
   * 2. WebCrypto ECDSA P-256
   * 3. Deterministic pure-JS HMAC-SHA256 fallback when `crypto.subtle` is unavailable (non-HTTPS LAN IP)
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
    const identityCode = encodeIdentityCode({
      v: 1,
      a: cryptoKindToCodeTag(cryptoKind),
      n: cleanName,
      k: privateKeyB64,
      p: publicKeyB64,
      c: createdAtIso,
    });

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
   * Restores a player identity from a portable `SMID-1-...` code, validates keypair
   * ownership, re-derives the exact same `publicPlayerId`, and persists locally.
   */
  async importIdentityCode(code: string, overrideName?: string): Promise<LocalIdentityRecord> {
    const decoded = decodeIdentityCodePayload(code);
    const cleanName = normalizeDisplayName(overrideName ?? decoded.n);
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
    const identityCode = encodeIdentityCode({
      v: 1,
      a: cryptoKindToCodeTag(cryptoKind),
      n: cleanName,
      k: privateKeyB64,
      p: publicKeyB64,
      c: decoded.c,
    });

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
      createdAtIso: decoded.c,
    };

    this.persistIdentity(record);
    return record;
  }

  updateDisplayName(displayName: string): LocalIdentityRecord | null {
    const current = this.getIdentity();
    if (!current) return null;
    const cleanName = normalizeDisplayName(displayName);
    const identityCode = encodeIdentityCode({
      v: 1,
      a: cryptoKindToCodeTag(current.cryptoKind),
      n: cleanName,
      k: current.privateKeyB64,
      p: current.publicKeyB64,
      c: current.createdAtIso,
    });
    const updated: LocalIdentityRecord = {
      ...current,
      displayName: cleanName,
      identityCode,
    };
    this.persistIdentity(updated);
    return updated;
  }

  exportIdentityCode(record?: PlayerIdentityRecord | null): string | null {
    const target = record ?? this.getIdentity();
    return target ? target.identityCode : null;
  }

  clearIdentity(): void {
    this.cachedIdentity = null;
    this.storage.removeItem(IDENTITY_STORAGE_KEY);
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
    const raw = this.storage.getItem(LAST_SESSION_STORAGE_KEY);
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
      return {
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
    } catch {
      return null;
    }
  }

  clearLastSession(): void {
    this.storage.removeItem(LAST_SESSION_STORAGE_KEY);
  }

  private persistIdentity(record: LocalIdentityRecord): void {
    this.cachedIdentity = record;
    this.storage.setItem(IDENTITY_STORAGE_KEY, JSON.stringify(record));
    this.emitChange(record);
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
