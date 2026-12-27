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
  getRandomBytes,
  sha256,
  sha256Sync,
  toArrayBuffer,
  utf8ToBytes,
} from './cryptoPrimitives';
import {
  ed25519GetPublicKey,
  ed25519Sign,
  ed25519Verify,
  unwrapEd25519PublicKeyFromSpkiDer,
  unwrapEd25519SeedFromPkcs8Der,
  wrapEd25519PublicKeyAsSpkiDer,
  wrapEd25519SeedAsPkcs8Der,
} from './ed25519Pure';
import {
  decodePkcs8Pem,
  inspectPkcs8Der,
} from './pemCodec';

export const PUBLIC_PLAYER_ID_PATTERN = /^\d{4}-\d{4}-\d{4}$/;

const UID_MODULUS = 1_000_000_000_000n; // 10^12 -> 12-digit decimal UID
const CHALLENGE_DOMAIN = 'simmaster:identity-auth:v1';
const SELF_CHECK_MSG = utf8ToBytes('simmaster:keypair-selfcheck:v1');

export type IdentityCryptoKind = IdentityAlgorithm;

export interface LocalIdentityRecord extends PlayerIdentityRecord {
  cryptoKind: IdentityCryptoKind;
}

export interface ChallengeVerificationResult {
  valid: boolean;
  reason?: string;
  cryptoKind?: IdentityCryptoKind;
}

export interface IdentityKeyMaterial {
  algorithm: IdentityAlgorithm;
  cryptoKind: IdentityCryptoKind;
  publicKeyBytes: Uint8Array;
  privateKeyBytes: Uint8Array;
}

export function isValidPublicPlayerId(id: string): boolean {
  return PUBLIC_PLAYER_ID_PATTERN.test(id);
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

/** Generates fresh asymmetric key material: WebCrypto Ed25519 -> ECDSA-P256, or pure-JS RFC 8032 Ed25519 on plain HTTP LAN. */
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

  // Non-HTTPS LAN context (`crypto.subtle === undefined`): generate real RFC 8032 Ed25519
  // with standard 48-byte PKCS#8 and 44-byte SPKI DER, 100% interoperable with WebCrypto Ed25519.
  const seed32 = getRandomBytes(32);
  const pub32 = ed25519GetPublicKey(seed32);
  return {
    algorithm: 'Ed25519',
    cryptoKind: 'Ed25519',
    privateKeyBytes: wrapEd25519SeedAsPkcs8Der(seed32),
    publicKeyBytes: wrapEd25519PublicKeyAsSpkiDer(pub32),
  };
}

/** Decodes, validates, and derives the public key from a standard PKCS#8 PEM private key. */
export async function importPkcs8KeyMaterial(
  pemText: string,
  subtle: SubtleCrypto | null
): Promise<IdentityKeyMaterial> {
  const derBytes = decodePkcs8Pem(pemText);
  const { algorithm: detected } = inspectPkcs8Der(derBytes);

  if (!detected) throw new Error('不支持该私钥类型，请使用 Ed25519 或 ECDSA P-256 身份备份');

  // Pure-JS Ed25519 supports importing and verifying Ed25519 PKCS#8 PEM even on plain HTTP LAN!
  if (detected === 'Ed25519') {
    if (subtle && typeof subtle.importKey === 'function') {
      try {
        const derived = await derivePublicSpkiFromPkcs8('Ed25519', derBytes, subtle);
        await verifyAsymmetricKeypairObjects('Ed25519', derived.privKey, derived.pubKey, subtle);
        return {
          algorithm: 'Ed25519',
          cryptoKind: 'Ed25519',
          privateKeyBytes: derBytes,
          publicKeyBytes: derived.publicKeyBytes,
        };
      } catch {
        // Fall through to pure-JS Ed25519 when WebCrypto lacks Ed25519 support.
      }
    }
    const seed32 = unwrapEd25519SeedFromPkcs8Der(derBytes);
    const pub32 = ed25519GetPublicKey(seed32);
    const sig = ed25519Sign(SELF_CHECK_MSG, seed32);
    if (!ed25519Verify(sig, SELF_CHECK_MSG, pub32)) {
      throw new Error('Ed25519 keypair integrity check failed');
    }
    return {
      algorithm: 'Ed25519',
      cryptoKind: 'Ed25519',
      privateKeyBytes: wrapEd25519SeedAsPkcs8Der(seed32),
      publicKeyBytes: wrapEd25519PublicKeyAsSpkiDer(pub32),
    };
  }

  if (!subtle) {
    throw new Error(`导入 ${detected} 私钥需要 WebCrypto 安全上下文（HTTPS 或 localhost）`);
  }

  const derived = await derivePublicSpkiFromPkcs8(detected, derBytes, subtle);
  await verifyAsymmetricKeypairObjects(detected, derived.privKey, derived.pubKey, subtle);
  return { algorithm: detected, cryptoKind: detected, privateKeyBytes: derBytes, publicKeyBytes: derived.publicKeyBytes };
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
  const cryptoKind = identity.algorithm;
  const message = buildCanonicalChallengeBytes(identity.publicPlayerId, identity.publicKeyB64, challenge.nonce);

  let signatureBytes: Uint8Array;
  if (cryptoKind === 'Ed25519') {
    const privBytes = base64UrlToBytes(identity.privateKeyB64);
    let signedWithSubtle: Uint8Array | null = null;
    if (subtle && typeof subtle.importKey === 'function' && typeof subtle.sign === 'function') {
      try {
        const privKey = await subtle.importKey('pkcs8', toArrayBuffer(privBytes), getKeyAlgorithm('Ed25519'), false, ['sign']);
        signedWithSubtle = new Uint8Array(await subtle.sign(getSignVerifyAlgorithm('Ed25519'), privKey, toArrayBuffer(message)));
      } catch {
        // Fallback to deterministic RFC 8032 pure-JS Ed25519.
      }
    }
    signatureBytes = signedWithSubtle ?? ed25519Sign(message, unwrapEd25519SeedFromPkcs8Der(privBytes));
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
  const cryptoKind = signedResp.proof.algorithm;
  if (cryptoKind !== 'Ed25519' && cryptoKind !== 'ECDSA-P256') {
    return { valid: false, reason: 'UNSUPPORTED_ALGORITHM' };
  }

  if (cryptoKind === 'Ed25519') {
    if (subtle && typeof subtle.importKey === 'function' && typeof subtle.verify === 'function') {
      try {
        const pubKey = await subtle.importKey('spki', toArrayBuffer(publicKeyBytes), getKeyAlgorithm('Ed25519'), false, ['verify']);
        const valid = await subtle.verify(
          getSignVerifyAlgorithm('Ed25519'),
          pubKey,
          toArrayBuffer(signatureBytes),
          toArrayBuffer(message)
        );
        return { valid, reason: valid ? undefined : 'INVALID_SIGNATURE', cryptoKind };
      } catch {
        // Fall through to pure-JS Ed25519 verification if WebCrypto lacks Ed25519.
      }
    }
    try {
      const pub32 = unwrapEd25519PublicKeyFromSpkiDer(publicKeyBytes);
      const valid = ed25519Verify(signatureBytes, message, pub32);
      return { valid, reason: valid ? undefined : 'INVALID_SIGNATURE', cryptoKind };
    } catch {
      return { valid: false, reason: 'VERIFICATION_ERROR', cryptoKind };
    }
  }

  if (!subtle) {
    return { valid: false, reason: 'WEBCRYPTO_UNAVAILABLE', cryptoKind };
  }

  try {
    const pubKey = await subtle.importKey('spki', toArrayBuffer(publicKeyBytes), getKeyAlgorithm(cryptoKind), false, ['verify']);
    const valid = await subtle.verify(
      getSignVerifyAlgorithm(cryptoKind),
      pubKey,
      toArrayBuffer(signatureBytes),
      toArrayBuffer(message)
    );
    return { valid, reason: valid ? undefined : 'INVALID_SIGNATURE', cryptoKind };
  } catch {
    return { valid: false, reason: 'VERIFICATION_ERROR', cryptoKind };
  }
}
