import { describe, expect, it, vi } from 'vitest';
import { IdentityService, derivePublicPlayerIdSync } from '@/identity/IdentityService';
import { encodeIdentityBackup } from '@/identity/identityBackup';
import { base64UrlToBytes, bytesToBase64Url, bytesToHex, toArrayBuffer, utf8ToBytes } from '@/identity/cryptoPrimitives';
import { ed25519GetPublicKey, sha512Sync, unwrapEd25519SeedFromPkcs8Der,
  unwrapEd25519PublicKeyFromSpkiDer } from '@/identity/ed25519Pure';
import { APP_VERSION, decodeEnvelope, encodeEnvelope, JoinRejectCode as Reject } from '../ProtoCodec';
import { passwordHash, signJoin, validateJoin } from '../multiplayer/join';
import { UnifiedMultiplayerManager } from '../UnifiedMultiplayerManager';
import { createRoomBus, MemoryStorage } from './roomBus';

const room = { code: '112233', pwdHash: passwordHash('112233', '密码'), allow: true, kicked: false };
const host = 'host-session';
const guest = 'guest-session';

describe('Ed25519 JOIN interoperability', () => {
  it('matches the NIST SHA-512 vector', () => {
    expect(bytesToHex(sha512Sync(utf8ToBytes('abc')))).toBe(
      'ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a' +
        '2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f',
    );
  });

  it.each([true, false])('exchanges bit-identical JOIN signatures with WebCrypto (native keygen %s)', async native => {
    const subtle = globalThis.crypto.subtle;
    const service = new IdentityService({ storage: new MemoryStorage(), subtle: native ? subtle : null });
    const id = await service.createIdentity('Pilot');
    expect(id.algorithm).toBe('Ed25519');
    const pkcs8 = base64UrlToBytes(id.privateKeyB64);
    const spki = base64UrlToBytes(id.publicKeyB64);
    expect(pkcs8).toHaveLength(48);
    expect(spki).toHaveLength(44);
    expect(ed25519GetPublicKey(unwrapEd25519SeedFromPkcs8Der(pkcs8))).toEqual(unwrapEd25519PublicKeyFromSpkiDer(spki));

    const privateKey = await subtle.importKey('pkcs8', toArrayBuffer(pkcs8), 'Ed25519', false, ['sign']);
    const publicKey = await subtle.importKey('spki', toArrayBuffer(spki), 'Ed25519', false, ['verify']);
    const message = toArrayBuffer(utf8ToBytes('join:112233:host-session:guest-session'));
    const sig = bytesToBase64Url(new Uint8Array(await subtle.sign('Ed25519', privateKey, message)));
    const join = signJoin(id, room.pwdHash, room.code, host, guest);
    expect(join).toEqual({ appVersion: APP_VERSION, name: 'Pilot', pubKey: id.publicKeyB64, pwdHash: room.pwdHash, sig });
    expect(await subtle.verify('Ed25519', publicKey, toArrayBuffer(base64UrlToBytes(join.sig)), message)).toBe(true);
    const wire = decodeEnvelope(encodeEnvelope({ join: { ...join, sig } })).join!;
    expect(validateJoin(wire, id.publicPlayerId, host, guest, room)).toBe(Reject.NONE);
  });

  it('preserves a valid Unicode nickname through admission and rejects tampered signatures', async () => {
    const service = new IdentityService({ storage: new MemoryStorage(), subtle: null });
    const id = await service.createIdentity('🚗'.repeat(32));
    const join = signJoin(id, room.pwdHash, room.code, host, guest);
    const check = (payload: typeof join) => validateJoin(payload, id.publicPlayerId, host, guest, room);
    expect(check(join)).toBe(Reject.NONE);
    expect(check({ ...join, name: join.name + 'x' })).toBe(Reject.INVALID_IDENTITY);
    expect(check({ ...join, name: 'A\nB' })).toBe(Reject.INVALID_IDENTITY);
    const changed = base64UrlToBytes(join.sig);
    changed[0] ^= 1;
    expect(check({ ...join, sig: bytesToBase64Url(changed) })).toBe(Reject.INVALID_IDENTITY);
  });

  it('allows P-256 backup access but prevents hosting or joining before opening a room transport', async () => {
    const subtle = globalThis.crypto.subtle;
    const pair = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const publicPlayerId = derivePublicPlayerIdSync(new Uint8Array(await subtle.exportKey('spki', pair.publicKey)));
    const privateKeyB64 = bytesToBase64Url(new Uint8Array(await subtle.exportKey('pkcs8', pair.privateKey)));
    const backup = encodeIdentityBackup({ displayName: 'Pilot', publicPlayerId, privateKeyB64 });
    const identityService = new IdentityService({ storage: new MemoryStorage() });
    await identityService.importIdentityPem(backup);
    const network = createRoomBus();
    const open = vi.spyOn(network, 'room');
    const manager = new UnifiedMultiplayerManager({ identityService, network });
    try {
      await expect(manager.hostRoom({ roomName: 'Test', arenaId: 'rmuc2027_7v7', venueId: 'shenzhen_bay_sports_center_gymnasium' }))
        .rejects.toThrow('联机需要 Ed25519 身份');
      await expect(manager.joinRoomByCode(room.code)).rejects.toThrow('联机需要 Ed25519 身份');
      expect(open).not.toHaveBeenCalled();
      expect(identityService.exportIdentityPem()).toEqual(backup);
    } finally {
      await manager.dispose();
    }
  });
});
