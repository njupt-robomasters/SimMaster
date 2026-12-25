import type {
  IdentityAlgorithm,
  IdentityChallenge,
  PlayerIdentityRecord,
  PublicIdentityProof,
  SignedIdentityResponse,
} from '@/contracts';
import {
  base64UrlToBytes,
  bytesToBase64Url,
  bytesToHex,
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
  unwrapLanSecretFromPkcs8Der,
  wrapLanSecretAsPkcs8Der,
} from './pemCodec';

export const PUBLIC_PLAYER_ID_PATTERN = /^\d{4}-\d{4}-\d{4}$/;

const UID_MODULUS = 1_000_000_000_000n; // 10^12 -> 12-digit decimal UID
/** 8-byte marker distinguishing non-HTTPS LAN fallback keys from DER SPKI/PKCS8 keys (0x30). */
export const LAN_HMAC_KEY_MAGIC = utf8ToBytes('SM-HMAC1');
const LAN_HMAC_PUB_DOMAIN = utf8ToBytes('simmaster:lan-hmac-pub:v1:');
const CHALLENGE_DOMAIN = 'simmaster:identity-auth:v1';
const SELF_CHECK_MSG = utf8ToBytes('simmaster:keypair-selfcheck:v1');

export type IdentityCryptoKind = IdentityAlgorithm | 'HMAC-SHA256-LAN';

export interface LocalIdentityRecord extends PlayerIdentityRecord {
  cryptoKind: IdentityCryptoKind;
  isNonSecureLanFallback: boolean;
}

export interface ChallengeVerificationResult {
  valid: boolean;
  reason?: string;
  cryptoKind?: IdentityCryptoKind;
  isNonSecureLanFallback?: boolean;
}

export interface IdentityKeyMaterial {
  algorithm: IdentityAlgorithm;
  cryptoKind: IdentityCryptoKind;
  publicKeyBytes: Uint8Array;
  privateKeyBytes: Uint8Array;
}

function startsWithMagic(bytes: Uint8Array, magic: Uint8Array): boolean {
  if (bytes.length < magic.length) return false;
  for (let i = 0; i < magic.length; i++) if (bytes[i] !== magic[i]) return false;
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
    if (isLanFallbackKeyBytes(base64UrlToBytes(recordOrProof.publicKeyB64))) return 'HMAC-SHA256-LAN';
  } catch {
    // Fall through to declared algorithm.
  }
  return recordOrProof.algorithm;
}

/** Deterministic 12-digit grouped UID (`XXXX-XXXX-XXXX`) from full SHA-256 mod 10^12. */
export function formatUidFromSha256(digest: Uint8Array): string {
  let value = 0n;
  for (let i = 0; i < digest.length; i += 1) value = (value << 8n) | BigInt(digest[i]);
  const digits = (value % UID_MODULUS).toString().padStart(12, '0');
  return `${digits.slice(0, 4)}-${digits.slice(4, 8)}-${digits.slice(8, 12)}`;
}

export async function derivePublicPlayerId(
  publicKeyBytes: Uint8Array,
  subtle?: SubtleCrypto | null
): Promise<string> {
  return formatUidFromSha256(await sha256(publicKeyBytes, subtle));
}

export function derivePublicPlayerIdSync(publicKeyBytes: Uint8Array): string {
  return formatUidFromSha256(sha256Sync(publicKeyBytes));
}

export function unwrapLanFallbackSecret(privateKeyBytes: Uint8Array): Uint8Array {
  if (isLanFallbackKeyBytes(privateKeyBytes)) return privateKeyBytes.slice(LAN_HMAC_KEY_MAGIC.length);
  if (privateKeyBytes.length >= 16 && privateKeyBytes[0] === 0x30) {
    return unwrapLanSecretFromPkcs8Der(privateKeyBytes);
  }
  throw new Error('Invalid LAN fallback private key format');
}

export function deriveLanFallbackPublicBytes(secret32: Uint8Array): Uint8Array {
  return concatBytes(LAN_HMAC_KEY_MAGIC, sha256Sync(concatBytes(LAN_HMAC_PUB_DOMAIN, secret32)));
}

export function encodeIdentityPem(cryptoKind: IdentityCryptoKind, privateKeyBytes: Uint8Array): string {
  if (cryptoKind === 'HMAC-SHA256-LAN') {
    return encodePkcs8Pem(wrapLanSecretAsPkcs8Der(unwrapLanFallbackSecret(privateKeyBytes)));
  }
  return encodePkcs8Pem(privateKeyBytes);
}

function buildCanonicalChallengeBytes(publicPlayerId: string, publicKeyB64: string, nonce: string): Uint8Array {
  return utf8ToBytes(`${CHALLENGE_DOMAIN}\n${publicPlayerId}\n${publicKeyB64}\n${nonce}`);
}

function getKeyAlgorithm(algorithm: IdentityAlgorithm): AlgorithmIdentifier | EcKeyImportParams {
  return algorithm === 'Ed25519'
    ? ({ name: 'Ed25519' } as const)
    : ({ name: 'ECDSA', namedCurve: 'P-256' } as const);
}

function getSignVerifyAlgorithm(algorithm: IdentityAlgorithm): AlgorithmIdentifier | EcdsaParams {
  return algorithm === 'Ed25519'
    ? ({ name: 'Ed25519' } as const)
    : ({ name: 'ECDSA', hash: 'SHA-256' } as const);
}

async function verifyAsymmetricKeypairObjects(
  algorithm: IdentityAlgorithm,
  privKey: CryptoKey,
  pubKey: CryptoKey,
  subtle: SubtleCrypto
): Promise<void> {
  const opAlg = getSignVerifyAlgorithm(algorithm);
  const sig = await subtle.sign(opAlg, privKey, toArrayBuffer(SELF_CHECK_MSG));
  if (!(await subtle.verify(opAlg, pubKey, sig, toArrayBuffer(SELF_CHECK_MSG)))) {
    throw new Error(`${algorithm} keypair integrity check failed`);
  }
}

export async function verifyAsymmetricKeypairIntegrity(
  algorithm: IdentityAlgorithm,
  privateKeyBytes: Uint8Array,
  publicKeyBytes: Uint8Array,
  subtle: SubtleCrypto
): Promise<void> {
  const keyAlg = getKeyAlgorithm(algorithm);
  const privKey = await subtle.importKey('pkcs8', toArrayBuffer(privateKeyBytes), keyAlg, false, ['sign']);
  const pubKey = await subtle.importKey('spki', toArrayBuffer(publicKeyBytes), keyAlg, false, ['verify']);
  await verifyAsymmetricKeypairObjects(algorithm, privKey, pubKey, subtle);
}

async function derivePublicSpkiFromPkcs8(
  algorithm: IdentityAlgorithm,
  pkcs8Bytes: Uint8Array,
  subtle: SubtleCrypto
): Promise<{ publicKeyBytes: Uint8Array; privKey: CryptoKey; pubKey: CryptoKey }> {
  const keyAlg = getKeyAlgorithm(algorithm);
  const privKey = await subtle.importKey('pkcs8', toArrayBuffer(pkcs8Bytes), keyAlg, true, ['sign']);
  const jwk = await subtle.exportKey('jwk', privKey);

  let pubJwk: JsonWebKey;
  if (algorithm === 'Ed25519') {
    if (!jwk.x) throw new Error('Ed25519 PKCS#8 private key did not yield public coordinate x');
    pubJwk = { kty: 'OKP', crv: 'Ed25519', x: jwk.x, ext: true, key_ops: ['verify'] };
  } else {
    if (!jwk.x || !jwk.y) {
      throw new Error('ECDSA P-256 PKCS#8 private key did not yield public coordinates (x, y)');
    }
    pubJwk = { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, ext: true, key_ops: ['verify'] };
  }

  const pubKey = await subtle.importKey('jwk', pubJwk, keyAlg, true, ['verify']);
  return { publicKeyBytes: new Uint8Array(await subtle.exportKey('spki', pubKey)), privKey, pubKey };
}

/** Generates fresh key material preferring Ed25519 -> ECDSA-P256 -> pure-JS HMAC-SHA256-LAN. */
export async function generateIdentityKeyMaterial(
  subtle: SubtleCrypto | null
): Promise<IdentityKeyMaterial> {
  if (subtle && typeof subtle.generateKey === 'function') {
    for (const alg of ['Ed25519', 'ECDSA-P256'] as const) {
      try {
        const keyPair = (await subtle.generateKey(
          getKeyAlgorithm(alg) as AlgorithmIdentifier,
          true,
          ['sign', 'verify']
        )) as CryptoKeyPair;
        return {
          algorithm: alg,
          cryptoKind: alg,
          publicKeyBytes: new Uint8Array(await subtle.exportKey('spki', keyPair.publicKey)),
          privateKeyBytes: new Uint8Array(await subtle.exportKey('pkcs8', keyPair.privateKey)),
        };
      } catch (err) {
        if (alg === 'ECDSA-P256') throw err;
      }
    }
  }

  const secret32 = getRandomBytes(32);
  return {
    algorithm: 'ECDSA-P256',
    cryptoKind: 'HMAC-SHA256-LAN',
    privateKeyBytes: concatBytes(LAN_HMAC_KEY_MAGIC, secret32),
    publicKeyBytes: deriveLanFallbackPublicBytes(secret32),
  };
}

/** Decodes, validates, and derives the public key from a standard PKCS#8 PEM private key. */
export async function importPkcs8KeyMaterial(
  pemText: string,
  subtle: SubtleCrypto | null
): Promise<IdentityKeyMaterial> {
  const derBytes = decodePkcs8Pem(pemText);
  const { algorithm: detected } = inspectPkcs8Der(derBytes);

  if (detected === 'HMAC-SHA256-LAN') {
    const secret32 = unwrapLanSecretFromPkcs8Der(derBytes);
    return {
      algorithm: 'ECDSA-P256',
      cryptoKind: 'HMAC-SHA256-LAN',
      privateKeyBytes: concatBytes(LAN_HMAC_KEY_MAGIC, secret32),
      publicKeyBytes: deriveLanFallbackPublicBytes(secret32),
    };
  }
  if (!subtle) {
    throw new Error(`导入 ${detected ?? 'PKCS#8'} 私钥需要 WebCrypto 安全上下文（HTTPS 或 localhost）`);
  }

  const candidates: IdentityAlgorithm[] = detected ? [detected] : ['Ed25519', 'ECDSA-P256'];
  let lastErr: unknown = null;
  for (const candidate of candidates) {
    try {
      const derived = await derivePublicSpkiFromPkcs8(candidate, derBytes, subtle);
      await verifyAsymmetricKeypairObjects(candidate, derived.privKey, derived.pubKey, subtle);
      return { algorithm: candidate, cryptoKind: candidate, privateKeyBytes: derBytes, publicKeyBytes: derived.publicKeyBytes };
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(`无法解析 PKCS#8 私钥：${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
}

export function createIdentityChallenge(roomId: string): IdentityChallenge {
  const safeRoomId = roomId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
  return { roomId: safeRoomId, nonce: `${safeRoomId}:${bytesToHex(getRandomBytes(16))}`, issuedAtMs: Date.now() };
}

export async function signIdentityChallenge(
  identity: PlayerIdentityRecord,
  challenge: IdentityChallenge,
  subtle: SubtleCrypto | null
): Promise<SignedIdentityResponse> {
  const cryptoKind = detectIdentityCryptoKind(identity);
  const message = buildCanonicalChallengeBytes(identity.publicPlayerId, identity.publicKeyB64, challenge.nonce);

  let signatureBytes: Uint8Array;
  if (cryptoKind === 'HMAC-SHA256-LAN') {
    const pubBytes = base64UrlToBytes(identity.publicKeyB64);
    const secret32 = unwrapLanFallbackSecret(base64UrlToBytes(identity.privateKeyB64));
    if (!timingSafeEqual(pubBytes, deriveLanFallbackPublicBytes(secret32))) {
      throw new Error('Local LAN identity keypair mismatch');
    }
    signatureBytes = hmacSha256Sync(pubBytes, message);
  } else {
    if (!subtle) throw new Error(`WebCrypto is unavailable for ${cryptoKind} signing`);
    const privKey = await subtle.importKey(
      'pkcs8',
      toArrayBuffer(base64UrlToBytes(identity.privateKeyB64)),
      getKeyAlgorithm(cryptoKind),
      false,
      ['sign']
    );
    signatureBytes = new Uint8Array(await subtle.sign(getSignVerifyAlgorithm(cryptoKind), privKey, toArrayBuffer(message)));
  }

  const proof: PublicIdentityProof = {
    publicPlayerId: identity.publicPlayerId,
    displayName: identity.displayName,
    algorithm: identity.algorithm,
    publicKeyB64: identity.publicKeyB64,
  };
  return { proof, nonce: challenge.nonce, signatureB64: bytesToBase64Url(signatureBytes) };
}

export async function verifyIdentityChallengeDetailed(
  signedResp: SignedIdentityResponse,
  expectedNonce: string,
  subtle: SubtleCrypto | null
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

  if ((await derivePublicPlayerId(publicKeyBytes, subtle)) !== signedResp.proof.publicPlayerId) {
    return { valid: false, reason: 'PLAYER_ID_MISMATCH' };
  }

  const message = buildCanonicalChallengeBytes(
    signedResp.proof.publicPlayerId,
    signedResp.proof.publicKeyB64,
    signedResp.nonce
  );
  const cryptoKind = detectIdentityCryptoKind(signedResp.proof);

  if (cryptoKind === 'HMAC-SHA256-LAN') {
    const valid = timingSafeEqual(hmacSha256Sync(publicKeyBytes, message), signatureBytes);
    return { valid, reason: valid ? undefined : 'INVALID_SIGNATURE', cryptoKind, isNonSecureLanFallback: true };
  }
  if (!subtle) {
    return { valid: false, reason: 'WEBCRYPTO_UNAVAILABLE', cryptoKind, isNonSecureLanFallback: false };
  }

  try {
    const pubKey = await subtle.importKey('spki', toArrayBuffer(publicKeyBytes), getKeyAlgorithm(cryptoKind), false, ['verify']);
    const valid = await subtle.verify(
      getSignVerifyAlgorithm(cryptoKind),
      pubKey,
      toArrayBuffer(signatureBytes),
      toArrayBuffer(message)
    );
    return { valid, reason: valid ? undefined : 'INVALID_SIGNATURE', cryptoKind, isNonSecureLanFallback: false };
  } catch {
    return { valid: false, reason: 'VERIFICATION_ERROR', cryptoKind, isNonSecureLanFallback: false };
  }
}
