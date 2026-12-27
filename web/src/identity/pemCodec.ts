import { base64ToBytes, bytesToBase64 } from './cryptoPrimitives';

export const PEM_PRIVATE_KEY_HEADER = '-----BEGIN PRIVATE KEY-----';
export const PEM_PRIVATE_KEY_FOOTER = '-----END PRIVATE KEY-----';

export type Pkcs8DetectedAlgorithm = 'Ed25519' | 'ECDSA-P256';

// Standard ASN.1 DER OID value bytes (without tag/length)
const OID_ED25519 = new Uint8Array([0x2b, 0x65, 0x70]); // 1.3.101.112
const OID_EC_PUBLIC_KEY = new Uint8Array([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01]); // 1.2.840.10045.2.1
const OID_PRIME256V1 = new Uint8Array([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07]); // 1.2.840.10045.3.1.7
interface DerTlv {
  tag: number;
  valueStart: number;
  valueEnd: number;
  nextOffset: number;
}

function readDerTlv(bytes: Uint8Array, offset: number, limit = bytes.length): DerTlv {
  if (offset + 2 > limit) {
    throw new Error('密钥 ASN.1 DER 结构不完整');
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
      throw new Error('密钥 ASN.1 DER 长度编码无效');
    }
    for (let i = 0; i < numBytes; i++) {
      length = length * 256 + bytes[valueStart + i];
    }
    valueStart += numBytes;
  }

  const valueEnd = valueStart + length;
  if (valueEnd > limit) {
    throw new Error('密钥 ASN.1 DER 数据超出范围');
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
    throw new Error('无法编码空的 PKCS#8 DER 密钥数据');
  }
  const b64 = bytesToBase64(derBytes);
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 64) {
    lines.push(b64.slice(i, i + 64));
  }
  return `${PEM_PRIVATE_KEY_HEADER}\n${lines.join('\n')}\n${PEM_PRIVATE_KEY_FOOTER}`;
}

/**
 * Decodes a standard RFC 7468 PKCS#8 PEM private key string into DER bytes.
 */
export function decodePkcs8Pem(pemText: string): Uint8Array {
  const normalized = pemText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
  if (/-----BEGIN ENCRYPTED PRIVATE KEY-----/.test(normalized)) {
    throw new Error('仅支持未加密的 PKCS#8 私钥，请导入标准 PRIVATE KEY PEM');
  }
  if (/-----BEGIN PUBLIC KEY-----/.test(normalized) && !normalized.includes(PEM_PRIVATE_KEY_HEADER)) {
    throw new Error('检测到公钥 (PUBLIC KEY)，请导入本机私钥文件或文本 (PRIVATE KEY)');
  }

  const match = /^-----BEGIN PRIVATE KEY-----\n([A-Za-z0-9+/=\n]+)\n-----END PRIVATE KEY-----$/.exec(normalized);
  if (!match) {
    throw new Error('无效的 PKCS#8 PEM 格式：缺少 BEGIN/END PRIVATE KEY 标记');
  }
  const body = match[1].replace(/\s+/g, '');
  if (body.length < 16) {
    throw new Error('PKCS#8 PEM 私钥内容不完整');
  }
  const der = base64ToBytes(body);
  if (bytesToBase64(der) !== body || der.length < 16 || der[0] !== 0x30) {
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
  if (outer.tag !== 0x30 || outer.valueEnd !== derBytes.length) {
    throw new Error('PKCS#8 密钥结构无效：外层元素必须为 SEQUENCE');
  }

  // 1. version INTEGER
  const version = readDerTlv(derBytes, outer.valueStart, outer.valueEnd);
  if (version.tag !== 0x02 || version.valueEnd !== version.valueStart + 1 || derBytes[version.valueStart] !== 0) {
    throw new Error('PKCS#8 密钥结构无效：缺少版本号字段');
  }

  // 2. privateKeyAlgorithm SEQUENCE { algorithm OID, parameters OPTIONAL }
  const algSeq = readDerTlv(derBytes, version.nextOffset, outer.valueEnd);
  if (algSeq.tag !== 0x30) {
    throw new Error('PKCS#8 密钥结构无效：缺少算法标识字段');
  }
  const oidTlv = readDerTlv(derBytes, algSeq.valueStart, algSeq.valueEnd);
  if (oidTlv.tag !== 0x06) {
    throw new Error('PKCS#8 密钥结构无效：缺少算法 OID');
  }
  const oidBytes = derBytes.slice(oidTlv.valueStart, oidTlv.valueEnd);

  // 3. privateKey OCTET STRING
  const keyOctetsTlv = readDerTlv(derBytes, algSeq.nextOffset, outer.valueEnd);
  if (keyOctetsTlv.tag !== 0x04 || keyOctetsTlv.nextOffset !== outer.valueEnd) {
    throw new Error('PKCS#8 密钥结构无效：缺少私钥字节段');
  }
  const privateKeyOctets = derBytes.slice(keyOctetsTlv.valueStart, keyOctetsTlv.valueEnd);

  let algorithm: Pkcs8DetectedAlgorithm | null = null;
  if (bytesEqual(oidBytes, OID_ED25519) && oidTlv.nextOffset === algSeq.valueEnd) {
    algorithm = 'Ed25519';
  } else if (bytesEqual(oidBytes, OID_EC_PUBLIC_KEY)) {
    if (oidTlv.nextOffset < algSeq.valueEnd) {
      const paramTlv = readDerTlv(derBytes, oidTlv.nextOffset, algSeq.valueEnd);
      if (paramTlv.tag === 0x06 && paramTlv.nextOffset === algSeq.valueEnd) {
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
