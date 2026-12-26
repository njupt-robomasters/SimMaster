import { IDENTITY_CODE_PREFIX, type IdentityAlgorithm } from '@/contracts';
import {
  base64UrlToBytes,
  bytesToBase64Url,
  bytesToUtf8,
  timingSafeEqual,
} from './cryptoPrimitives';
import { isPkcs8Pem } from './pemCodec';
import {
  derivePublicPlayerId,
  derivePublicPlayerIdSync,
  detectIdentityCryptoKind,
  encodeIdentityPem,
  isValidPublicPlayerId,
  verifyAsymmetricKeypairIntegrity,
  type IdentityCryptoKind,
  type LocalIdentityRecord,
} from './identityCrypto';
import {
  ed25519GetPublicKey,
  unwrapEd25519PublicKeyFromSpkiDer,
  unwrapEd25519SeedFromPkcs8Der,
} from './ed25519Pure';

export interface LegacySmid1Payload {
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

export function decodeLegacySmid1Payload(code: string): LegacySmid1Payload {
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
    parsed = JSON.parse(bytesToUtf8(base64UrlToBytes(b64Part)));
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

  // Primary compact SMID-1 format (`{ v: 1, a, n, k, p, c }`)
  if (typeof obj.a === 'string') {
    if (obj.a !== 'e' && obj.a !== 'p' && obj.a !== 'h') {
      throw new Error(`Unsupported identity algorithm code: ${String(obj.a)}`);
    }
    if (typeof obj.n !== 'string' || typeof obj.k !== 'string' || typeof obj.p !== 'string') {
      throw new Error('Identity code is missing required key fields');
    }
    const created = typeof obj.c === 'string' && obj.c.length > 0 ? obj.c : new Date().toISOString();
    return { v: 1, a: obj.a, n: obj.n, k: obj.k, p: obj.p, c: created };
  }

  // Fallback modal SMID-1 format (`{ v: 1, alg, pub, priv, name }`)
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

/**
 * Validates a legacy `SMID-1-...` identity code and silently migrates it into a
 * standard PKCS#8 PEM + 12-digit numeric UID `LocalIdentityRecord`.
 */
export async function importLegacySmid1Record(
  code: string,
  subtle: SubtleCrypto | null,
  normalizeName: (rawName: string) => string,
  overrideName?: string
): Promise<LocalIdentityRecord> {
  const decoded = decodeLegacySmid1Payload(code);
  const cleanName = normalizeName(overrideName?.trim() ? overrideName : decoded.n);
  const cryptoKind = codeTagToCryptoKind(decoded.a);

  const privateKeyBytes = base64UrlToBytes(decoded.k);
  let publicKeyBytes = base64UrlToBytes(decoded.p);

  if (cryptoKind === 'HMAC-SHA256-LAN') {
    throw new Error('不支持该身份码格式，请重新创建标准 Ed25519 身份');
  } else if (cryptoKind === 'Ed25519' && !subtle) {
    const seed32 = unwrapEd25519SeedFromPkcs8Der(privateKeyBytes);
    const derivedPub32 = ed25519GetPublicKey(seed32);
    const providedPub32 = unwrapEd25519PublicKeyFromSpkiDer(publicKeyBytes);
    if (!timingSafeEqual(derivedPub32, providedPub32)) {
      throw new Error('Identity code public key does not match private key');
    }
  } else {
    if (!subtle) {
      throw new Error(`Importing ${cryptoKind} identity requires WebCrypto (HTTPS or localhost)`);
    }
    await verifyAsymmetricKeypairIntegrity(cryptoKind, privateKeyBytes, publicKeyBytes, subtle);
  }

  const algorithm: IdentityAlgorithm = cryptoKind === 'Ed25519' ? 'Ed25519' : 'ECDSA-P256';
  const publicPlayerId = await derivePublicPlayerId(publicKeyBytes, subtle);
  return {
    version: 1,
    algorithm,
    cryptoKind,
    isNonSecureLanFallback: false,
    publicPlayerId,
    displayName: cleanName,
    publicKeyB64: bytesToBase64Url(publicKeyBytes),
    privateKeyB64: bytesToBase64Url(privateKeyBytes),
    identityCode: encodeIdentityPem(cryptoKind, privateKeyBytes),
    createdAtIso: decoded.c,
  };
}

/**
 * Normalizes a persisted identity record and silently upgrades legacy `sm1_...` UIDs
 * and `SMID-1-...` wrappers in-place to 12-digit UIDs and standard PKCS#8 PEM.
 */
export function normalizeAndMigrateStoredRecord(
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

  return {
    record: {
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
    },
    migrated,
  };
}
