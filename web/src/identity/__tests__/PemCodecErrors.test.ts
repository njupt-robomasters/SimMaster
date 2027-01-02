import { describe, expect, it } from 'vitest';
import { decodePkcs8Pem, encodePkcs8Pem } from '@/identity/pemCodec';

describe('PKCS#8 PEM codec localized error messages', () => {
  it('throws clear Chinese errors for encrypted PEM, public-key PEM, and empty DER payloads', () => {
    expect(() =>
      decodePkcs8Pem('-----BEGIN ENCRYPTED PRIVATE KEY-----\nAAAA\n-----END ENCRYPTED PRIVATE KEY-----'),
    ).toThrow(/仅支持未加密的 PKCS#8 私钥/);
    expect(() =>
      decodePkcs8Pem('-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----'),
    ).toThrow(/本机私钥/);
    expect(() => encodePkcs8Pem(new Uint8Array(0))).toThrow(/无法编码空的 PKCS#8 DER/);
  });
});
