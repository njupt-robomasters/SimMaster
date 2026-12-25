import { describe, expect, it } from 'vitest';
import { IDENTITY_CODE_PREFIX } from '@/contracts';
import {
  bytesToHex,
  hmacSha1Sync,
  hmacSha256Sync,
  sha1Sync,
  sha256Sync,
  utf8ToBytes,
} from '../cryptoPrimitives';
import {
  IDENTITY_STORAGE_KEY,
  IdentityService,
  LAST_SESSION_STORAGE_KEY,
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

describe('IdentityService', () => {
  it('never auto-creates an identity on solo startup', () => {
    const storage = new MockStorage();
    const service = new IdentityService({ storage });

    expect(service.getIdentity()).toBeNull();
    expect(service.hasIdentity()).toBe(false);
    expect(service.exportIdentityCode()).toBeNull();
    expect(storage.store.has(IDENTITY_STORAGE_KEY)).toBe(false);
  });

  it('creates Ed25519 identity, exports SMID-1 code, imports with identical publicPlayerId, and verifies challenges', async () => {
    const storageA = new MockStorage();
    const serviceA = new IdentityService({ storage: storageA });

    const created = await serviceA.createIdentity('RoboPilot Alpha');
    expect(created.version).toBe(1);
    expect(created.algorithm).toBe('Ed25519');
    expect(created.cryptoKind).toBe('Ed25519');
    expect(created.isNonSecureLanFallback).toBe(false);
    expect(created.publicPlayerId).toMatch(/^sm1_[0-9a-f]{12}$/);
    expect(created.identityCode.startsWith(IDENTITY_CODE_PREFIX)).toBe(true);
    expect(storageA.store.has(IDENTITY_STORAGE_KEY)).toBe(true);

    // Import into a brand-new browser/storage instance
    const storageB = new MockStorage();
    const serviceB = new IdentityService({ storage: storageB });
    const imported = await serviceB.importIdentityCode(created.identityCode, 'Renamed Pilot');

    expect(imported.publicPlayerId).toBe(created.publicPlayerId);
    expect(imported.publicKeyB64).toBe(created.publicKeyB64);
    expect(imported.privateKeyB64).toBe(created.privateKeyB64);
    expect(imported.displayName).toBe('Renamed Pilot');

    // Anti-impersonation challenge sign & verify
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
      proof: { ...signed.proof, publicPlayerId: 'sm1_000000000000' },
    };
    expect(await serviceA.verifyChallengeSignature(spoofedPlayer, challenge.nonce)).toBe(false);
  });

  it('automatically falls back to WebCrypto ECDSA P-256 when Ed25519 is unavailable', async () => {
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
    expect(created.publicPlayerId).toMatch(/^sm1_[0-9a-f]{12}$/);

    const serviceB = new IdentityService({ storage: new MockStorage(), subtle: ecdsaOnlySubtle });
    const imported = await serviceB.importIdentityCode(created.identityCode);
    expect(imported.publicPlayerId).toBe(created.publicPlayerId);

    const challenge = serviceA.createChallenge('room_100001');
    const signed = await serviceB.signChallenge(imported, challenge);
    expect(await serviceA.verifyChallengeSignature(signed, challenge.nonce)).toBe(true);
    expect(await serviceA.verifyChallengeSignature(signed, 'wrong_nonce')).toBe(false);
  });

  it('falls back cleanly to pure-JS HMAC-SHA256-LAN when crypto.subtle is unavailable (non-HTTPS LAN IP)', async () => {
    const lanServiceA = new IdentityService({ storage: new MockStorage(), subtle: null });
    const created = await lanServiceA.createIdentity('LAN Pilot');

    expect(created.cryptoKind).toBe('HMAC-SHA256-LAN');
    expect(created.isNonSecureLanFallback).toBe(true);
    expect(created.publicPlayerId).toMatch(/^sm1_[0-9a-f]{12}$/);
    expect(created.identityCode.startsWith(IDENTITY_CODE_PREFIX)).toBe(true);

    // Import into another non-HTTPS LAN instance -> exact same publicPlayerId
    const lanServiceB = new IdentityService({ storage: new MockStorage(), subtle: null });
    const imported = await lanServiceB.importIdentityCode(created.identityCode);
    expect(imported.publicPlayerId).toBe(created.publicPlayerId);
    expect(imported.cryptoKind).toBe('HMAC-SHA256-LAN');
    expect(imported.isNonSecureLanFallback).toBe(true);

    // Challenge verification works and rejects tampering
    const challenge = lanServiceA.createChallenge('room_lan_1');
    const signed = await lanServiceB.signChallenge(imported, challenge);
    const result = await lanServiceA.verifyChallengeSignatureDetailed(signed, challenge.nonce);
    expect(result.valid).toBe(true);
    expect(result.isNonSecureLanFallback).toBe(true);

    const tampered = { ...signed, signatureB64: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' };
    expect(await lanServiceA.verifyChallengeSignature(tampered, challenge.nonce)).toBe(false);
  });

  it('rejects malformed or tampered SMID-1 codes on import', async () => {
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
    )
      .toString('base64url');

    await expect(service.importIdentityCode(`${IDENTITY_CODE_PREFIX}${forgedPayload}`)).rejects.toThrow();
    await expect(service.importIdentityCode('INVALID-CODE')).rejects.toThrow();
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
      source: 'lan-ws',
      savedAtMs: Date.now() - 48 * 60 * 60 * 1000,
    });
    expect(service.getLastSession(24 * 60 * 60 * 1000)).toBeNull();
  });
});
