import { describe, expect, it } from 'vitest';
import { IDENTITY_CODE_PREFIX } from '@/contracts';
import {
  bytesToBase64Url,
  bytesToHex,
  hmacSha1Sync,
  hmacSha256Sync,
  sha1Sync,
  sha256Sync,
  toArrayBuffer,
  utf8ToBytes,
} from '../cryptoPrimitives';
import {
  decodePkcs8Pem,
  encodePkcs8Pem,
  isPkcs8Pem,
  PEM_PRIVATE_KEY_FOOTER,
  PEM_PRIVATE_KEY_HEADER,
  wrapLanSecretAsPkcs8Der,
} from '../pemCodec';
import {
  IDENTITY_STORAGE_KEY,
  IdentityService,
  LAST_SESSION_STORAGE_KEY,
  LEGACY_IDENTITY_STORAGE_KEY,
  LEGACY_LAST_SESSION_STORAGE_KEY,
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

describe('cryptoPrimitives (FIPS 180-4 & RFC 2104 test vectors)', () => {
  it('matches standard SHA-256, HMAC-SHA256, SHA-1, and HMAC-SHA1 vectors', () => {
    // NIST SHA-256("abc")
    expect(bytesToHex(sha256Sync(utf8ToBytes('abc')))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    );
    // NIST SHA-1("abc")
    expect(bytesToHex(sha1Sync(utf8ToBytes('abc')))).toBe(
      'a9993e364706816aba3e25717850c26c9cd0d89d'
    );
    // RFC 4231 Test Case 2 (HMAC-SHA256, key="Jefe", data="what do ya want for nothing?")
    expect(
      bytesToHex(hmacSha256Sync(utf8ToBytes('Jefe'), utf8ToBytes('what do ya want for nothing?')))
    ).toBe('5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843');
    // RFC 2202 Test Case 2 (HMAC-SHA1, key="Jefe", data="what do ya want for nothing?")
    expect(
      bytesToHex(hmacSha1Sync(utf8ToBytes('Jefe'), utf8ToBytes('what do ya want for nothing?')))
    ).toBe('effcdf6ae5eb2fa2d27416d5f184df9c259a7c79');
  });
});

describe('IdentityService — Standard PKCS#8 PEM, 12-Digit UID & Legacy SMID-1 Migration', () => {
  it('never auto-creates an identity on solo startup', () => {
    const storage = new MockStorage();
    const service = new IdentityService({ storage });

    expect(service.getIdentity()).toBeNull();
    expect(service.hasIdentity()).toBe(false);
    expect(service.exportIdentityCode()).toBeNull();
    expect(service.exportIdentityPem()).toBeNull();
    expect(storage.store.has(IDENTITY_STORAGE_KEY)).toBe(false);
  });

  it('creates Ed25519 identity with 3-line PKCS#8 PEM (48-byte DER), 12-digit grouped UID, WebCrypto import compatibility, and challenge verification', async () => {
    const storageA = new MockStorage();
    const serviceA = new IdentityService({ storage: storageA });

    const created = await serviceA.createIdentity('RoboPilot Alpha');
    expect(created.version).toBe(1);
    expect(created.algorithm).toBe('Ed25519');
    expect(created.cryptoKind).toBe('Ed25519');
    expect(created.isNonSecureLanFallback).toBe(false);

    // 12-digit grouped numeric UID without sm1_ prefix
    expect(created.publicPlayerId).toMatch(PUBLIC_PLAYER_ID_PATTERN);
    expect(created.publicPlayerId.startsWith('sm1_')).toBe(false);

    // Standard 3-line PKCS#8 PEM (48-byte Ed25519 DER -> 64 base64 chars -> 3 lines total!)
    expect(isPkcs8Pem(created.identityCode)).toBe(true);
    expect(created.identityCode.startsWith(PEM_PRIVATE_KEY_HEADER)).toBe(true);
    expect(created.identityCode.endsWith(PEM_PRIVATE_KEY_FOOTER)).toBe(true);
    const pemLines = created.identityCode.split('\n');
    expect(pemLines).toHaveLength(3);
    expect(pemLines[1]).toHaveLength(64);
    expect(serviceA.exportIdentityPem()).toBe(created.identityCode);

    // Directly compatible with standard WebCrypto importKey('pkcs8', ...)
    const der = decodePkcs8Pem(created.identityCode);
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

    // Import pure PEM into a brand-new browser/storage instance (with nickname override)
    const storageB = new MockStorage();
    const serviceB = new IdentityService({ storage: storageB });
    const imported = await serviceB.importIdentityPem(created.identityCode, 'Renamed Pilot');

    expect(imported.publicPlayerId).toBe(created.publicPlayerId);
    expect(imported.publicKeyB64).toBe(created.publicKeyB64);
    expect(imported.privateKeyB64).toBe(created.privateKeyB64);
    expect(imported.identityCode).toBe(created.identityCode);
    expect(imported.displayName).toBe('Renamed Pilot');

    // Import pure PEM WITHOUT nickname override -> derives default nickname and identical UID
    const serviceC = new IdentityService({ storage: new MockStorage() });
    const importedNoName = await serviceC.importIdentityCode(created.identityCode);
    expect(importedNoName.publicPlayerId).toBe(created.publicPlayerId);
    expect(importedNoName.displayName).toMatch(/^Pilot-\d{4}$/);

    // Anti-impersonation challenge sign & verify (bound to full public key & 12-digit UID)
    const challenge = serviceA.createChallenge('room_482913');
    const signed = await serviceB.signChallenge(imported, challenge);

    expect(await serviceA.verifyChallengeSignature(signed, challenge.nonce)).toBe(true);

    // Replay / wrong nonce rejection
    expect(await serviceA.verifyChallengeSignature(signed, 'room_482913:wrongnonce')).toBe(false);

    // Tampered signature rejection
    const tamperedSig = {
      ...signed,
      signatureB64:
        signed.signatureB64.slice(0, -2) + (signed.signatureB64.endsWith('AA') ? 'BB' : 'AA'),
    };
    expect(await serviceA.verifyChallengeSignature(tamperedSig, challenge.nonce)).toBe(false);

    // Spoofed publicPlayerId rejection
    const spoofedPlayer = {
      ...signed,
      proof: {
        ...signed.proof,
        publicPlayerId:
          created.publicPlayerId === '0000-0000-0000' ? '9999-9999-9999' : '0000-0000-0000',
      },
    };
    expect(await serviceA.verifyChallengeSignature(spoofedPlayer, challenge.nonce)).toBe(false);
  });

  it('automatically falls back to WebCrypto ECDSA P-256 with standard PKCS#8 PEM & 12-digit UID when Ed25519 is unavailable', async () => {
    const realSubtle = globalThis.crypto.subtle;
    const ecdsaOnlySubtle = {
      digest: realSubtle.digest.bind(realSubtle),
      exportKey: realSubtle.exportKey.bind(realSubtle),
      importKey: realSubtle.importKey.bind(realSubtle),
      sign: realSubtle.sign.bind(realSubtle),
      verify: realSubtle.verify.bind(realSubtle),
      generateKey: (alg: AlgorithmIdentifier, extractable: boolean, usages: KeyUsage[]) => {
        if (typeof alg === 'object' && 'name' in alg && alg.name === 'Ed25519') {
          return Promise.reject(new DOMException('Ed25519 not supported', 'NotSupportedError'));
        }
        return realSubtle.generateKey(alg as EcKeyGenParams, extractable, usages);
      },
    } as unknown as SubtleCrypto;

    const serviceA = new IdentityService({ storage: new MockStorage(), subtle: ecdsaOnlySubtle });
    const created = await serviceA.createIdentity('ECDSA Pilot');

    expect(created.algorithm).toBe('ECDSA-P256');
    expect(created.cryptoKind).toBe('ECDSA-P256');
    expect(created.isNonSecureLanFallback).toBe(false);
    expect(created.publicPlayerId).toMatch(PUBLIC_PLAYER_ID_PATTERN);
    expect(isPkcs8Pem(created.identityCode)).toBe(true);

    const serviceB = new IdentityService({ storage: new MockStorage(), subtle: ecdsaOnlySubtle });
    const imported = await serviceB.importIdentityCode(created.identityCode);
    expect(imported.publicPlayerId).toBe(created.publicPlayerId);
    expect(imported.publicKeyB64).toBe(created.publicKeyB64);

    const challenge = serviceA.createChallenge('room_100001');
    const signed = await serviceB.signChallenge(imported, challenge);
    expect(await serviceA.verifyChallengeSignature(signed, challenge.nonce)).toBe(true);
    expect(await serviceA.verifyChallengeSignature(signed, 'wrong_nonce')).toBe(false);
  });

  it('uses pure-JS RFC 8032 Ed25519 with standard 48-byte PKCS#8 PEM & 12-digit UID when crypto.subtle is unavailable, interoperable bit-for-bit with WebCrypto', async () => {
    const lanServiceA = new IdentityService({ storage: new MockStorage(), subtle: null });
    const created = await lanServiceA.createIdentity('LAN Pilot');

    expect(created.algorithm).toBe('Ed25519');
    expect(created.cryptoKind).toBe('Ed25519');
    expect(created.isNonSecureLanFallback).toBe(false);
    expect(created.publicPlayerId).toMatch(PUBLIC_PLAYER_ID_PATTERN);
    expect(isPkcs8Pem(created.identityCode)).toBe(true);
    expect(created.identityCode.startsWith(IDENTITY_CODE_PREFIX)).toBe(false);

    // Import PKCS#8 PEM into another non-HTTPS LAN instance -> exact same 12-digit UID
    const lanServiceB = new IdentityService({ storage: new MockStorage(), subtle: null });
    const imported = await lanServiceB.importIdentityPem(created.identityCode);
    expect(imported.publicPlayerId).toBe(created.publicPlayerId);
    expect(imported.publicKeyB64).toBe(created.publicKeyB64);
    expect(imported.cryptoKind).toBe('Ed25519');
    expect(imported.isNonSecureLanFallback).toBe(false);

    // Challenge verification works and cross-verifies with WebCrypto (localhost <-> plain HTTP LAN)
    const subtleService = new IdentityService({ storage: new MockStorage() });
    const challenge = lanServiceA.createChallenge('room_lan_1');
    const signedByPureJs = await lanServiceB.signChallenge(imported, challenge);
    const resultPure = await lanServiceA.verifyChallengeSignatureDetailed(signedByPureJs, challenge.nonce);
    expect(resultPure.valid).toBe(true);
    expect(resultPure.isNonSecureLanFallback).toBe(false);
    expect(await subtleService.verifyChallengeSignature(signedByPureJs, challenge.nonce)).toBe(true);

    const tampered = { ...signedByPureJs, signatureB64: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' };
    expect(await lanServiceA.verifyChallengeSignature(tampered, challenge.nonce)).toBe(false);
  });

  it('seamlessly imports legacy SMID-1 codes (service & modal schemas) and silently migrates them to PKCS#8 PEM + 12-digit UID', async () => {
    const srcService = new IdentityService({ storage: new MockStorage() });
    const ed = await srcService.createIdentity('Legacy Ed25519');

    // Construct a legacy SMID-1 compact code (exact historical format)
    const legacyCompactCode = `${IDENTITY_CODE_PREFIX}${bytesToBase64Url(
      utf8ToBytes(
        JSON.stringify({
          v: 1,
          a: 'e',
          n: 'Legacy Compact Pilot',
          k: ed.privateKeyB64,
          p: ed.publicKeyB64,
          c: ed.createdAtIso,
        })
      )
    )}`;

    const targetStorage = new MockStorage();
    const targetService = new IdentityService({ storage: targetStorage });
    const migrated = await targetService.importIdentityCode(legacyCompactCode);

    expect(migrated.publicPlayerId).toBe(ed.publicPlayerId);
    expect(migrated.publicPlayerId).toMatch(PUBLIC_PLAYER_ID_PATTERN);
    expect(migrated.displayName).toBe('Legacy Compact Pilot');
    expect(isPkcs8Pem(migrated.identityCode)).toBe(true);
    expect(migrated.identityCode).toBe(ed.identityCode);

    // Persisted storage MUST already be migrated to PKCS#8 PEM (no SMID-1 leftover!)
    const persistedRaw = targetStorage.getItem(IDENTITY_STORAGE_KEY);
    expect(persistedRaw).toBeTruthy();
    const persisted = JSON.parse(persistedRaw!);
    expect(isPkcs8Pem(persisted.identityCode)).toBe(true);
    expect(persisted.publicPlayerId).toBe(ed.publicPlayerId);

    // Also verify legacy modal fallback SMID-1 schema (`{ v: 1, alg, pub, priv, name }`)
    const legacyModalCode = `${IDENTITY_CODE_PREFIX}${bytesToBase64Url(
      utf8ToBytes(
        JSON.stringify({
          v: 1,
          alg: 'Ed25519',
          pub: ed.publicKeyB64,
          priv: ed.privateKeyB64,
          name: 'Legacy Modal Pilot',
        })
      )
    )}`;
    const modalTarget = new IdentityService({ storage: new MockStorage() });
    const migratedModal = await modalTarget.importIdentityPem(legacyModalCode);
    expect(migratedModal.publicPlayerId).toBe(ed.publicPlayerId);
    expect(migratedModal.displayName).toBe('Legacy Modal Pilot');
    expect(isPkcs8Pem(migratedModal.identityCode)).toBe(true);

    // Also verify plain-HTTP (`subtle: null`) Ed25519 SMID-1 lossless migration
    const lanSrc = new IdentityService({ storage: new MockStorage(), subtle: null });
    const lanRec = await lanSrc.createIdentity('Legacy LAN');
    const legacyLanCode = `${IDENTITY_CODE_PREFIX}${bytesToBase64Url(
      utf8ToBytes(
        JSON.stringify({
          v: 1,
          a: 'e',
          n: 'Legacy LAN Pilot',
          k: lanRec.privateKeyB64,
          p: lanRec.publicKeyB64,
          c: lanRec.createdAtIso,
        })
      )
    )}`;
    const lanDst = new IdentityService({ storage: new MockStorage(), subtle: null });
    const migratedLan = await lanDst.importIdentityCode(legacyLanCode);
    expect(migratedLan.publicPlayerId).toBe(lanRec.publicPlayerId);
    expect(isPkcs8Pem(migratedLan.identityCode)).toBe(true);
  });

  it('silently upgrades previously persisted sm1_/SMID-1 records in localStorage on first getIdentity()', async () => {
    const helper = new IdentityService({ storage: new MockStorage() });
    const fresh = await helper.createIdentity('Existing Browser User');

    const legacyStorage = new MockStorage();
    legacyStorage.setItem(
      IDENTITY_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        algorithm: fresh.algorithm,
        cryptoKind: fresh.cryptoKind,
        isNonSecureLanFallback: false,
        publicPlayerId: 'sm1_deadbeef1234',
        displayName: 'Existing Browser User',
        publicKeyB64: fresh.publicKeyB64,
        privateKeyB64: fresh.privateKeyB64,
        identityCode: 'SMID-1-legacy-placeholder',
        createdAtIso: fresh.createdAtIso,
      })
    );

    const upgradedService = new IdentityService({ storage: legacyStorage });
    const loaded = upgradedService.getIdentity();
    expect(loaded).not.toBeNull();
    expect(loaded!.publicPlayerId).toBe(fresh.publicPlayerId);
    expect(loaded!.publicPlayerId).toMatch(PUBLIC_PLAYER_ID_PATTERN);
    expect(isPkcs8Pem(loaded!.identityCode)).toBe(true);
    expect(loaded!.identityCode).toBe(fresh.identityCode);

    // Written back to storage silently
    const rewritten = JSON.parse(legacyStorage.getItem(IDENTITY_STORAGE_KEY)!);
    expect(rewritten.publicPlayerId).toBe(fresh.publicPlayerId);
    expect(isPkcs8Pem(rewritten.identityCode)).toBe(true);
  });

  it('rejects PUBLIC KEY PEM, encrypted PEM, corrupted PEM, and forged SMID-1 codes on import', async () => {
    const service = new IdentityService({ storage: new MockStorage() });
    const id1 = await service.createIdentity('User 1');
    const id2 = await new IdentityService({ storage: new MockStorage() }).createIdentity('User 2');

    // Mix id1 private key with id2 public key inside a forged SMID-1 payload
    const forgedPayload = Buffer.from(
      JSON.stringify({
        v: 1,
        a: id1.algorithm === 'Ed25519' ? 'e' : 'p',
        n: 'Forged',
        k: id1.privateKeyB64,
        p: id2.publicKeyB64,
        c: id1.createdAtIso,
      })
    ).toString('base64url');

    await expect(service.importIdentityCode(`${IDENTITY_CODE_PREFIX}${forgedPayload}`)).rejects.toThrow();
    await expect(service.importIdentityCode('INVALID-CODE')).rejects.toThrow();
    await expect(
      service.importIdentityPem('-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEA1234\n-----END PUBLIC KEY-----')
    ).rejects.toThrow(/PUBLIC KEY/);
    await expect(
      service.importIdentityPem(
        '-----BEGIN ENCRYPTED PRIVATE KEY-----\nMIIFDjBABgkqhkiG9w0BBQ0wMzAb\n-----END ENCRYPTED PRIVATE KEY-----'
      )
    ).rejects.toThrow(/加密/);
    await expect(
      service.importIdentityPem(`${PEM_PRIVATE_KEY_HEADER}\nAAAA\n${PEM_PRIVATE_KEY_FOOTER}`)
    ).rejects.toThrow();

    const unsupportedHmacPem = encodePkcs8Pem(wrapLanSecretAsPkcs8Der(new Uint8Array(32).fill(7)));
    await expect(service.importIdentityPem(unsupportedHmacPem)).rejects.toThrow(
      '不支持该密钥格式，请重新生成标准 Ed25519 身份密钥'
    );
  });

  it('persists and recovers last room session cleanly', () => {
    const storage = new MockStorage();
    const service = new IdentityService({ storage });

    expect(service.getLastSession()).toBeNull();

    service.saveLastSession({
      roomId: 'room_482913_abc',
      roomCode: '482913',
      roomName: 'RMUC Finals',
      role: 0,
      robotId: 3,
      profileId: 'standard_infantry',
      source: 'webrtc-public',
      savedAtMs: Date.now(),
    });

    expect(storage.store.has(LAST_SESSION_STORAGE_KEY)).toBe(true);
    const restored = service.getLastSession();
    expect(restored?.roomCode).toBe('482913');
    expect(restored?.robotId).toBe(3);

    // Expired session returns null
    service.saveLastSession({
      roomId: 'old_room',
      roomCode: '111111',
      roomName: 'Old',
      role: 1,
      robotId: 0,
      profileId: 'standard_infantry',
      source: 'webrtc-public',
      savedAtMs: Date.now() - 48 * 60 * 60 * 1000,
    });
    expect(service.getLastSession(24 * 60 * 60 * 1000)).toBeNull();
  });

  it('silently migrates legacy simmaster.identity.v1 and simmaster.lastSession.v1 keys on first read', async () => {
    expect(IDENTITY_STORAGE_KEY).toBe('simmaster.identity');
    expect(LAST_SESSION_STORAGE_KEY).toBe('simmaster.lastSession');

    const fresh = await new IdentityService({ storage: new MockStorage() }).createIdentity(
      'Legacy Key Pilot'
    );
    const storage = new MockStorage();
    storage.setItem(LEGACY_IDENTITY_STORAGE_KEY, JSON.stringify(fresh));
    storage.setItem(
      LEGACY_LAST_SESSION_STORAGE_KEY,
      JSON.stringify({
        roomId: 'room_legacy',
        roomCode: '654321',
        roomName: 'Legacy Room',
        role: 0,
        robotId: 1,
        profileId: 'wheel_leg',
        source: 'lan-ws',
        savedAtMs: Date.now(),
      })
    );

    const service = new IdentityService({ storage });
    const migratedId = service.getIdentity();
    expect(migratedId?.publicPlayerId).toBe(fresh.publicPlayerId);
    expect(migratedId?.privateKeyB64).toBe(fresh.privateKeyB64);
    expect(storage.getItem(IDENTITY_STORAGE_KEY)).toBeTruthy();
    expect(storage.getItem(LEGACY_IDENTITY_STORAGE_KEY)).toBeNull();

    const migratedSession = service.getLastSession();
    expect(migratedSession?.roomCode).toBe('654321');
    expect(migratedSession?.source).toBe('webrtc-public');
    expect(storage.getItem(LAST_SESSION_STORAGE_KEY)).toBeTruthy();
    expect(storage.getItem(LEGACY_LAST_SESSION_STORAGE_KEY)).toBeNull();
  });
});
