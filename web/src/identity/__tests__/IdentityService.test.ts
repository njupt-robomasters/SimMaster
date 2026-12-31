import { describe, expect, it, vi } from 'vitest';
import { createPrivateKey } from 'node:crypto';
import { encodeIdentityBackup, parseIdentityBackup } from '../identityBackup';
import {
  bytesToHex,
  bytesToBase64Url,
  sha256Sync,
  toArrayBuffer,
  utf8ToBytes,
} from '../cryptoPrimitives';
import {
  decodePkcs8Pem,
  PEM_PRIVATE_KEY_FOOTER,
  PEM_PRIVATE_KEY_HEADER,
} from '../pemCodec';
import {
  IDENTITY_STORAGE_KEY,
  derivePublicPlayerIdSync,
  IdentityService,
  PUBLIC_PLAYER_ID_PATTERN,
  type StorageLike,
} from '../IdentityService';

class MockStorage implements StorageLike {
  readonly store = new Map<string, string>();
  getItem(key: string): string | null {
    return this.store.has(key) ? (this.store.get(key) ?? null) : null;
  }
  setItem(key: string, value: string): void {
    this.store.set(key, value);
  }
  removeItem(key: string): void {
    this.store.delete(key);
  }
}

it('matches the NIST SHA-256 vector for the pure-JS UID path', () => {
  expect(bytesToHex(sha256Sync(utf8ToBytes('abc')))).toBe(
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
  );
});

describe('IdentityService — Standard PKCS#8 PEM, 12-Digit UID & strict identity backup', () => {
  it('never auto-creates an identity on solo startup', () => {
    const storage = new MockStorage();
    const service = new IdentityService({ storage });

    expect(service.getIdentity()).toBeNull();
    expect(service.hasIdentity()).toBe(false);
    expect(service.exportIdentityPem()).toBeNull();
    expect(storage.store.has(IDENTITY_STORAGE_KEY)).toBe(false);
  });

  it('can delete a local-only identity without IndexedDB', async () => {
    const storage = new MockStorage();
    const service = new IdentityService({ storage, indexedDB: null });
    await service.createIdentity('本地用户');
    await service.clearIdentityAsync();
    expect(service.hasIdentity()).toBe(false);
    expect(storage.store.has(IDENTITY_STORAGE_KEY)).toBe(false);
  });

  it('creates Ed25519 identity with headed PKCS#8 PEM (48-byte DER), 12-digit grouped UID and WebCrypto import compatibility', async () => {
    const storageA = new MockStorage();
    const serviceA = new IdentityService({ storage: storageA });

    const created = await serviceA.createIdentity('RoboPilot Alpha');
    expect(created.version).toBe(1);
    expect(created.algorithm).toBe('Ed25519');
    expect(created.cryptoKind).toBe('Ed25519');

    expect(created.publicPlayerId).toMatch(PUBLIC_PLAYER_ID_PATTERN);
    const pemLines = created.identityCode.split('\n');
    expect(pemLines).toEqual([
      '# SimMaster Identity Backup',
      '# DisplayName: RoboPilot Alpha',
      '# UID: ' + created.publicPlayerId,
      PEM_PRIVATE_KEY_HEADER,
      expect.stringMatching(/^[A-Za-z0-9+/]{64}$/),
      PEM_PRIVATE_KEY_FOOTER,
    ]);
    expect(createPrivateKey(created.identityCode).asymmetricKeyType).toBe('ed25519');
    expect(serviceA.exportIdentityPem()).toBe(created.identityCode);

    // Directly compatible with standard WebCrypto importKey('pkcs8', ...)
    const der = decodePkcs8Pem(parseIdentityBackup(created.identityCode).privateKeyPem);
    expect(der.byteLength).toBe(48);
    const webCryptoKey = await globalThis.crypto.subtle.importKey(
      'pkcs8',
      toArrayBuffer(der),
      { name: 'Ed25519' },
      false,
      ['sign']
    );
    expect(webCryptoKey.type).toBe('private');
    expect(storageA.store.has(IDENTITY_STORAGE_KEY)).toBe(true);

    // Import a backup into a brand-new browser/storage instance (with nickname override)
    const storageB = new MockStorage();
    const serviceB = new IdentityService({ storage: storageB });
    const imported = await serviceB.importIdentityPem(created.identityCode, 'Renamed Pilot');

    expect(imported.publicPlayerId).toBe(created.publicPlayerId);
    expect(imported.publicKeyB64).toBe(created.publicKeyB64);
    expect(imported.privateKeyB64).toBe(created.privateKeyB64);
    expect(imported.identityCode).toBe(created.identityCode.replace('RoboPilot Alpha', 'Renamed Pilot'));
    expect(imported.displayName).toBe('Renamed Pilot');

    // The backup's nickname is the default.
    const serviceC = new IdentityService({ storage: new MockStorage() });
    const importedNoName = await serviceC.importIdentityPem(created.identityCode);
    expect(importedNoName.publicPlayerId).toBe(created.publicPlayerId);
    expect(importedNoName.displayName).toBe(created.displayName);
  });

  it('creates Ed25519 keys even when WebCrypto cannot generate Ed25519', async () => {
    const native = globalThis.crypto.subtle;
    const generateKey = vi.fn().mockRejectedValue(new DOMException('unsupported', 'NotSupportedError'));
    const subtle = { digest: native.digest.bind(native), generateKey } as unknown as SubtleCrypto;
    const service = new IdentityService({ storage: new MockStorage(), subtle });
    const created = await service.createIdentity('Pilot');
    expect(generateKey).toHaveBeenCalledExactlyOnceWith({ name: 'Ed25519' }, true, ['sign', 'verify']);
    expect(created.algorithm).toBe('Ed25519');
    expect(createPrivateKey(created.identityCode).asymmetricKeyType).toBe('ed25519');
    const restored = await new IdentityService({ storage: new MockStorage() }).importIdentityPem(created.identityCode);
    expect(restored.publicPlayerId).toBe(created.publicPlayerId);
    expect(restored.publicKeyB64).toBe(created.publicKeyB64);
  });

  it('keeps existing P-256 keys and their original UID readable and exportable', async () => {
    const subtle = globalThis.crypto.subtle;
    const pair = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const spki = new Uint8Array(await subtle.exportKey('spki', pair.publicKey));
    const pkcs8 = new Uint8Array(await subtle.exportKey('pkcs8', pair.privateKey));
    const publicPlayerId = derivePublicPlayerIdSync(spki);
    const backup = encodeIdentityBackup({ displayName: 'Pilot', publicPlayerId, privateKeyB64: bytesToBase64Url(pkcs8) });
    const storage = new MockStorage();
    const imported = await new IdentityService({ storage }).importIdentityPem(backup);
    expect(imported).toMatchObject({ algorithm: 'ECDSA-P256', publicPlayerId, publicKeyB64: bytesToBase64Url(spki) });
    const stored = storage.getItem(IDENTITY_STORAGE_KEY);
    const reloaded = new IdentityService({ storage, subtle: null });
    expect(reloaded.getIdentity()).toEqual(imported);
    expect(reloaded.exportIdentityPem()).toEqual(backup);
    await expect(reloaded.importIdentityPem(backup)).rejects.toThrow(/PKCS#8/);
    expect(storage.getItem(IDENTITY_STORAGE_KEY)).toBe(stored);
  });

  it('does not persist a key when no secure random source is available', async () => {
    const storage = new MockStorage();
    vi.stubGlobal('crypto', undefined);
    try {
      await expect(new IdentityService({ storage }).createIdentity('Pilot')).rejects.toThrow('安全随机数');
      expect(storage.store.size).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('uses pure-JS RFC 8032 Ed25519 with standard 48-byte PKCS#8 PEM & 12-digit UID when crypto.subtle is unavailable, interoperable bit-for-bit with WebCrypto', async () => {
    const lanServiceA = new IdentityService({ storage: new MockStorage(), subtle: null });
    const created = await lanServiceA.createIdentity('LAN Pilot');

    expect(created.algorithm).toBe('Ed25519');
    expect(created.cryptoKind).toBe('Ed25519');
    expect(created.publicPlayerId).toMatch(PUBLIC_PLAYER_ID_PATTERN);
    expect(parseIdentityBackup(created.identityCode).headerUid).toBe(created.publicPlayerId);

    // Import PKCS#8 PEM into another non-HTTPS LAN instance -> exact same 12-digit UID
    const lanServiceB = new IdentityService({ storage: new MockStorage(), subtle: null });
    const imported = await lanServiceB.importIdentityPem(created.identityCode);
    expect(imported.publicPlayerId).toBe(created.publicPlayerId);
    expect(imported.publicKeyB64).toBe(created.publicKeyB64);
    expect(imported.cryptoKind).toBe('Ed25519');
    const native = await new IdentityService({ storage: new MockStorage() }).importIdentityPem(created.identityCode);
    expect(native.privateKeyB64).toBe(created.privateKeyB64);
    expect(native.publicKeyB64).toBe(created.publicKeyB64);
  });

  it('imports CRLF and Unicode, adopts the header when the override is blank and exports the current name after renaming', async () => {
    const storage = new MockStorage();
    const service = new IdentityService({ storage });
    const source = await service.createIdentity('蓝方 3 号');
    const saved = '\uFEFF' + source.identityCode.replace(/\n/g, '\r\n') + '\r\n';
    const restored = await service.importIdentityPem(saved, '   ');
    expect(restored).toEqual(source);
    const name = '机'.repeat(32);
    const renamed = service.updateDisplayName(name)!;
    expect(renamed.publicPlayerId).toBe(source.publicPlayerId);
    expect(renamed.identityCode).toBe(source.identityCode.replace('蓝方 3 号', name));
    expect(new IdentityService({ storage }).exportIdentityPem()).toBe(renamed.identityCode);
    expect(() => service.updateDisplayName('a\n# UID: 0000-0000-0000')).toThrow(/昵称/);
    expect(() => service.updateDisplayName('a'.repeat(33))).toThrow(/昵称/);
    expect(service.exportIdentityPem()).toBe(renamed.identityCode);
  });

  it.each([true, false])('rejects an unrelated UID derived from another key without replacing the active identity (WebCrypto %s)', async (native) => {
    const storage = new MockStorage();
    const service = new IdentityService({ storage, subtle: native ? globalThis.crypto.subtle : null });
    const current = await service.createIdentity('Pilot');
    const other = await new IdentityService({ storage: new MockStorage() }).createIdentity('Other');
    const mismatch = other.identityCode.replace(other.publicPlayerId, current.publicPlayerId);
    await expect(service.importIdentityPem(mismatch, 'Alice')).rejects.toThrow('UID 与私钥不匹配');
    expect(service.getIdentity()).toEqual(current);
    expect(new IdentityService({ storage }).getIdentity()).toEqual(current);
  });

  it('requires an exact header and one complete PKCS#8 key even with a name override', async () => {
    const storage = new MockStorage();
    const service = new IdentityService({ storage });
    const { identityCode, publicPlayerId } = await new IdentityService({ storage: new MockStorage() }).createIdentity('Pilot');
    const body = parseIdentityBackup(identityCode).privateKeyPem;
    const invalid: [string, RegExp][] = [
      [body, /标识/],
      ['SMID-1-invalid', /标识/],
      [identityCode.replace('SimMaster', 'Other'), /标识/],
      [identityCode.replace('# DisplayName: Pilot\n', ''), /昵称/],
      [identityCode.replace('Pilot', ''), /昵称/],
      [identityCode.replace('Pilot', '   '), /昵称/],
      [identityCode.replace('Pilot', 'x'.repeat(33)), /昵称/],
      [identityCode.replace('Pilot', 'x\u0000'), /昵称/],
      [identityCode.replace('# UID: ' + publicPlayerId + '\n', ''), /UID/],
      [identityCode.replace(publicPlayerId, '1234-1234-123A'), /UID/],
      [identityCode.replace(publicPlayerId, '123456789012'), /UID/],
      [identityCode.replace(publicPlayerId, publicPlayerId + '\n# UID: ' + publicPlayerId), /PKCS/],
      [identityCode + '\n' + body, /PKCS/],
      [identityCode.replaceAll('PRIVATE KEY', 'PUBLIC KEY'), /PKCS/],
      [identityCode.replaceAll('PRIVATE KEY', 'ENCRYPTED PRIVATE KEY'), /PKCS/],
      [identityCode.replace(body.split('\n')[1], 'AAAA'), /PKCS/],
      [identityCode.replace(body.split('\n')[1], '!!!'), /PKCS/],
    ];
    for (const [text, error] of invalid) {
      await expect(service.importIdentityPem(text, 'Override')).rejects.toThrow(error);
    }
    expect(service.hasIdentity()).toBe(false);
    expect(storage.store.size).toBe(0);
  });

  it('never accepts or rewrites stored identities with an unverified or missing header', async () => {
    const storage = new MockStorage();
    const record = await new IdentityService({ storage }).createIdentity('Pilot');
    for (const identityCode of [parseIdentityBackup(record.identityCode).privateKeyPem, 'SMID-1-test', record.identityCode.replace('Pilot', 'Other')]) {
      const raw = JSON.stringify({ ...record, identityCode });
      storage.setItem(IDENTITY_STORAGE_KEY, raw);
      expect(new IdentityService({ storage }).getIdentity()).toBeNull();
      expect(storage.getItem(IDENTITY_STORAGE_KEY)).toBe(raw);
    }
  });
});
