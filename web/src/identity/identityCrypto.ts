import type { IdentityAlgorithm, PlayerIdentityRecord } from '@/contracts';
import {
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
const SELF_CHECK_MSG = utf8ToBytes('simmaster:keypair-selfcheck:v1');

export type IdentityCryptoKind = IdentityAlgorithm;

export interface LocalIdentityRecord extends PlayerIdentityRecord {
  cryptoKind: IdentityCryptoKind;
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

/** New keys must be usable by the same Ed25519 JOIN on HTTPS and plain LAN. */
export async function generateIdentityKeyMaterial(subtle: SubtleCrypto | null): Promise<IdentityKeyMaterial> {
  if (subtle?.generateKey) {
    try {
      const pair = await subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']) as CryptoKeyPair;
      return {
        algorithm: 'Ed25519',
        cryptoKind: 'Ed25519',
        publicKeyBytes: new Uint8Array(await subtle.exportKey('spki', pair.publicKey)),
        privateKeyBytes: new Uint8Array(await subtle.exportKey('pkcs8', pair.privateKey)),
      };
    } catch { /* intentionally ignored: some browsers expose WebCrypto but cannot generate or export Ed25519 keys */ }
  }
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
      } catch { /* intentionally ignored: fall through to pure-JS Ed25519 when WebCrypto lacks Ed25519 support */ }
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
