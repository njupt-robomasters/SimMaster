import { base64ToBytes, bytesToBase64, concatBytes } from './cryptoPrimitives';

export const PEM_PRIVATE_KEY_HEADER = '-----BEGIN PRIVATE KEY-----';
export const PEM_PRIVATE_KEY_FOOTER = '-----END PRIVATE KEY-----';

export type Pkcs8DetectedAlgorithm = 'Ed25519' | 'ECDSA-P256' | 'HMAC-SHA256-LAN';

// Standard ASN.1 DER OID value bytes (without tag/length)
const OID_ED25519 = new Uint8Array([0x2b, 0x65, 0x70]); // 1.3.101.112
const OID_EC_PUBLIC_KEY = new Uint8Array([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01]); // 1.2.840.10045.2.1
const OID_PRIME256V1 = new Uint8Array([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07]); // 1.2.840.10045.3.1.7
const OID_HMAC_WITH_SHA256 = new Uint8Array([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x02, 0x09]); // 1.2.840.113549.2.9

/**
 * Fixed DER prefix for RFC 5958 PrivateKeyInfo wrapping a 32-byte HMAC-SHA256-LAN secret:
 *   SEQUENCE (0x33 = 51 bytes) {
 *     INTEGER 0                 (02 01 00)
 *     SEQUENCE (0x0c = 12 bytes) {
 *       OID 1.2.840.113549.2.9  (06 08 2a 86 48 86 f7 0d 02 09)
 *       NULL                    (05 00)
 *     }
 *     OCTET STRING (0x20 = 32 bytes) <secret32>
 *   }
 */
const LAN_HMAC_PKCS8_PREFIX = new Uint8Array([
  0x30, 0x33,
  0x02, 0x01, 0x00,
  0x30, 0x0c,
  0x06, 0x08, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x02, 0x09,
  0x05, 0x00,
  0x04, 0x20,
]);

interface DerTlv {
  tag: number;
  valueStart: number;
  valueEnd: number;
  nextOffset: number;
}

function readDerTlv(bytes: Uint8Array, offset: number, limit = bytes.length): DerTlv {
  if (offset + 2 > limit) {
    throw new Error('Truncated ASN.1 DER structure');
  }
  const tag = bytes[offset];
  const lenByte = bytes[offset + 1];
  let length = 0;
  let valueStart = offset + 2;

  if ((lenByte & 0x80) === 0) {
    length = lenByte;
  } else {
    const numBytes = lenByte & 0x7f;
    if (numBytes === 0 || numBytes > 4 || valueStart + numBytes > limit) {
      throw new Error('Invalid ASN.1 DER length encoding');
    }
    for (let i = 0; i < numBytes; i++) {
      length = (length << 8) | bytes[valueStart + i];
    }
    valueStart += numBytes;
  }

  const valueEnd = valueStart + length;
  if (valueEnd > limit) {
    throw new Error('ASN.1 DER element exceeds buffer bounds');
  }
  return { tag, valueStart, valueEnd, nextOffset: valueEnd };
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Wraps raw PKCS#8 DER bytes into standard RFC 7468 PEM (`-----BEGIN PRIVATE KEY-----`).
 * For 48-byte Ed25519 PKCS#8 DER, the output is a compact 3-line standard PEM.
 */
export function encodePkcs8Pem(derBytes: Uint8Array): string {
  if (derBytes.length === 0) {
    throw new Error('Cannot encode empty PKCS#8 DER buffer');
  }
  const b64 = bytesToBase64(derBytes);
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 64) {
    lines.push(b64.slice(i, i + 64));
  }
  return `${PEM_PRIVATE_KEY_HEADER}\n${lines.join('\n')}\n${PEM_PRIVATE_KEY_FOOTER}`;
}

export function isPkcs8Pem(input: string): boolean {
  const normalized = input.replace(/^\uFEFF/, '').trim();
  return (
    normalized.includes(PEM_PRIVATE_KEY_HEADER) &&
    normalized.includes(PEM_PRIVATE_KEY_FOOTER)
  );
}

/**
 * Decodes a standard RFC 7468 PKCS#8 PEM private key string into DER bytes.
 */
export function decodePkcs8Pem(pemText: string): Uint8Array {
  const normalized = pemText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
  if (/-----BEGIN ENCRYPTED PRIVATE KEY-----/.test(normalized)) {
    throw new Error('暂不支持加密的 PKCS#8 私钥，请导入未加密的标准 PRIVATE KEY PEM');
  }
  if (/-----BEGIN PUBLIC KEY-----/.test(normalized) && !normalized.includes(PEM_PRIVATE_KEY_HEADER)) {
    throw new Error('检测到公钥 (PUBLIC KEY)，请导入您的私钥文件或文本 (PRIVATE KEY)');
  }

  const match = /-----BEGIN PRIVATE KEY-----([\s\S]*?)-----END PRIVATE KEY-----/.exec(normalized);
  if (!match) {
    throw new Error('无效的 PKCS#8 PEM 格式：缺少 BEGIN/END PRIVATE KEY 标记');
  }
  const body = match[1].replace(/\s+/g, '');
  if (body.length < 16) {
    throw new Error('PKCS#8 PEM 私钥内容不完整');
  }
  const der = base64ToBytes(body);
  if (der.length < 16 || der[0] !== 0x30) {
    throw new Error('PKCS#8 PEM 解码后的 ASN.1 DER 数据无效');
  }
  return der;
}

/**
 * Parses a PKCS#8 `PrivateKeyInfo` DER structure and identifies the algorithm OID.
 */
export function inspectPkcs8Der(derBytes: Uint8Array): {
  algorithm: Pkcs8DetectedAlgorithm | null;
  privateKeyOctets: Uint8Array;
} {
  const outer = readDerTlv(derBytes, 0);
  if (outer.tag !== 0x30) {
    throw new Error('PKCS#8 DER outer element must be a SEQUENCE');
  }

  // 1. version INTEGER
  const version = readDerTlv(derBytes, outer.valueStart, outer.valueEnd);
  if (version.tag !== 0x02) {
    throw new Error('PKCS#8 DER missing version INTEGER');
  }

  // 2. privateKeyAlgorithm SEQUENCE { algorithm OID, parameters OPTIONAL }
  const algSeq = readDerTlv(derBytes, version.nextOffset, outer.valueEnd);
  if (algSeq.tag !== 0x30) {
    throw new Error('PKCS#8 DER missing AlgorithmIdentifier SEQUENCE');
  }
  const oidTlv = readDerTlv(derBytes, algSeq.valueStart, algSeq.valueEnd);
  if (oidTlv.tag !== 0x06) {
    throw new Error('PKCS#8 DER missing algorithm OID');
  }
  const oidBytes = derBytes.slice(oidTlv.valueStart, oidTlv.valueEnd);

  // 3. privateKey OCTET STRING
  const keyOctetsTlv = readDerTlv(derBytes, algSeq.nextOffset, outer.valueEnd);
  if (keyOctetsTlv.tag !== 0x04) {
    throw new Error('PKCS#8 DER missing privateKey OCTET STRING');
  }
  const privateKeyOctets = derBytes.slice(keyOctetsTlv.valueStart, keyOctetsTlv.valueEnd);

  let algorithm: Pkcs8DetectedAlgorithm | null = null;
  if (bytesEqual(oidBytes, OID_ED25519)) {
    algorithm = 'Ed25519';
  } else if (bytesEqual(oidBytes, OID_HMAC_WITH_SHA256)) {
    algorithm = 'HMAC-SHA256-LAN';
  } else if (bytesEqual(oidBytes, OID_EC_PUBLIC_KEY)) {
    if (oidTlv.nextOffset < algSeq.valueEnd) {
      const paramTlv = readDerTlv(derBytes, oidTlv.nextOffset, algSeq.valueEnd);
      if (paramTlv.tag === 0x06) {
        const curveOid = derBytes.slice(paramTlv.valueStart, paramTlv.valueEnd);
        if (bytesEqual(curveOid, OID_PRIME256V1)) {
          algorithm = 'ECDSA-P256';
        }
      }
    }
  }

  return { algorithm, privateKeyOctets };
}

export function detectPkcs8Algorithm(derBytes: Uint8Array): Pkcs8DetectedAlgorithm | null {
  return inspectPkcs8Der(derBytes).algorithm;
}

/**
 * Encodes a 32-byte non-HTTPS LAN fallback secret into standard PKCS#8 DER
 * using the RFC 4231 `id-hmacWithSHA256` (1.2.840.113549.2.9) algorithm OID.
 */
export function wrapLanSecretAsPkcs8Der(secret32: Uint8Array): Uint8Array {
  if (secret32.length !== 32) {
    throw new Error(`Expected 32-byte LAN secret, got ${secret32.length} bytes`);
  }
  return concatBytes(LAN_HMAC_PKCS8_PREFIX, secret32);
}

/**
 * Extracts the 32-byte LAN fallback secret from a PKCS#8 DER buffer.
 */
export function unwrapLanSecretFromPkcs8Der(derBytes: Uint8Array): Uint8Array {
  const { algorithm, privateKeyOctets } = inspectPkcs8Der(derBytes);
  if (algorithm !== 'HMAC-SHA256-LAN' || privateKeyOctets.length !== 32) {
    throw new Error('Invalid HMAC-SHA256-LAN PKCS#8 private key');
  }
  return privateKeyOctets;
}
