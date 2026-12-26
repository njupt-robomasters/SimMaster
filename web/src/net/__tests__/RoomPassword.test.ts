import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IdentityService } from '@/identity/IdentityService';
import { LocalEngineClient } from '../LocalEngineClient';
import { APP_VERSION } from '../ProtoCodec';
import { UnifiedMultiplayerManager } from '../UnifiedMultiplayerManager';
import { PeerAuthProtocol, tryDecodeAuthFrame, type PeerAuthContext } from '../multiplayer/peerAuthProtocol';
import { RoomMembership } from '../multiplayer/RoomMembership';
import { RoomPassword, bindPasswordChallenge } from '../multiplayer/RoomPassword';
import { RoomPasswordVault, type RoomBinding } from '../multiplayer/RoomPasswordVault';
import { createFullMeshWebRtcBus, MemoryStorage } from './roomBus';

const code = '321045';
const password = 'P1-本地自测-🔐';
const db = new Map<string, { id: string; key: CryptoKey; ciphertext: ArrayBuffer; expiresAt: number }>();
const clients: UnifiedMultiplayerManager[] = [];

// Exercise WebCrypto and the actual structured cloning used to persist non-exportable CryptoKeys.
function memoryStore() {
  return {
    open() {
      const req = {
        result: {
          close() {},
          transaction() {
            const tx = {
              oncomplete: () => {},
              objectStore: () => ({
                get: (id: string) => ({ result: structuredClone(db.get(id)) }),
                put: (record: { id: string; key: CryptoKey; ciphertext: ArrayBuffer; expiresAt: number }) => {
                  db.set(record.id, structuredClone(record));
                  return { result: record.id };
                },
                delete: (id: string) => { db.delete(id); return { result: undefined }; },
              }),
            };
            queueMicrotask(() => tx.oncomplete());
            return tx;
          },
        },
        onsuccess: () => {},
      };
      queueMicrotask(() => req.onsuccess());
      return req;
    },
  };
}

beforeEach(() => {
  db.clear();
  vi.stubGlobal('indexedDB', memoryStore());
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map((mp) => mp.dispose()));
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function network() {
  const bus = createFullMeshWebRtcBus();
  let now = Date.now();
  async function client(peerId: string, service?: IdentityService) {
    const id = service ?? new IdentityService({ storage: new MemoryStorage() });
    if (!service) await id.createIdentity(peerId);
    const mp = new UnifiedMultiplayerManager({
      identityService: id, localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: bus.makeLoader(peerId), enableBroadcastChannel: false,
      hostMigrationConfig: { enableTimers: false, nowFn: () => now },
    });
    clients.push(mp);
    return { mp, id };
  }
  const host = await client('host');
  const { roomId } = await host.mp.hostRoom({
    roomCode: code, roomName: 'Protected', arenaId: 'rmul2027_3v3', venueId: 'default_studio',
    broadcastInLobby: false, password,
  });
  const binding = (id: IdentityService): RoomBinding => ({
    roomCode: code, roomId: roomId!, publicKeyB64: id.getIdentity()!.publicKeyB64,
  });
  const resume = { resumeRoomId: roomId!, initialRoomMeta: { hasPassword: true } };
  return { host, client, bus, resume, binding, advance: (ms: number) => { now += ms; } };
}

async function admitted(mp: UnifiedMultiplayerManager) {
  await vi.waitFor(() => {
    expect(mp.getSnapshot().status).toBe('connected');
    const member = mp.getSnapshot().members.find(m => m.peerId === mp.getSelfPeerId());
    expect(member?.isVerifiedIdentity).toBe(true);
  });
}

describe('SMA1 password admission and automatic rejoin', () => {
  it('uses interoperable WebCrypto and non-secure LAN proofs scoped to their signed exchange', async () => {
    const id = new IdentityService({ storage: new MemoryStorage() });
    await id.createIdentity('Test');
    const who = id.getIdentity()!;
    const challenge = bindPasswordChallenge(id.createChallenge('room-one'), 'host', 'member');
    const response = await id.signChallenge(who, challenge);
    const secure = await RoomPassword.create(code, password);
    const proof = await secure.sign(challenge, who.publicPlayerId, response);
    const cryptoImpl = globalThis.crypto;
    vi.stubGlobal('crypto', { getRandomValues: cryptoImpl.getRandomValues.bind(cryptoImpl) });
    const lan = await RoomPassword.create(code, password);
    expect(await lan.verify(proof, challenge, who.publicPlayerId, response)).toBe(true);
    expect(await lan.verify(proof, challenge, who.publicPlayerId)).toBe(false);
    const binding = { roomId: 'room-one', roomCode: code, publicKeyB64: who.publicKeyB64 };
    await new RoomPasswordVault().save(binding, password);
    expect(db.size).toBe(0);
  });

  it('admits only after password and identity verification, then persists a protected room binding', async () => {
    const { host, client, bus, binding } = await network();
    const guest = await client('guest');
    let release!: () => void;
    const wait = new Promise<void>(r => { release = r; });
    const sign = guest.id.signChallenge.bind(guest.id);
    const delayed = vi.spyOn(guest.id, 'signChallenge').mockImplementation(async (...args) => {
      await wait;
      return sign(...args);
    });
    await guest.mp.joinRoomByCode(code, { password });
    try {
      await vi.waitFor(() => expect(delayed).toHaveBeenCalled());
      expect(guest.mp.getSnapshot()).toMatchObject({ status: 'joining', members: [] });
      expect(guest.mp.getHostMigrationController().getLatestCheckpoint()).toBeNull();
      expect(db.size).toBe(1);
    } finally {
      release();
    }
    await admitted(guest.mp);
    await vi.waitFor(() => expect(db.size).toBe(2));
    const messages = bus.sentWire.map(r => tryDecodeAuthFrame(r.bytes)).filter(m => m !== null);
    expect(messages.map(m => m.type)).toEqual(['auth.challenge', 'auth.response']);
    expect(messages.every(m => m.passwordProof?.length === 43)).toBe(true);
    expect(bus.sentWire.every(r => !new TextDecoder().decode(r.bytes).includes(password))).toBe(true);
    expect(JSON.stringify(guest.mp.getSnapshot())).not.toContain(password);
    expect(JSON.stringify(host.mp.getHostMigrationController().getLatestCheckpoint())).not.toContain(password);
    for (const item of db.values()) {
      expect(item.key.extractable).toBe(false);
      expect(item.key.algorithm.name).toBe('AES-GCM');
      expect(new TextDecoder().decode(item.ciphertext)).not.toContain(password);
    }
    const vault = new RoomPasswordVault();
    const current = binding(guest.id);
    expect(await vault.read(current)).toBe(password);
    expect(await vault.read({ ...current, roomId: 'different' })).toBeNull();
    expect(await vault.read({ ...current, publicKeyB64: 'other' })).toBeNull();
    await guest.mp.leaveRoom();
    expect(await vault.read(current)).toBeNull();
    await host.mp.closeRoom();
    expect(db.size).toBe(0);
  });

  it('recovers after a lost tab with the same identity, handles transfer, and clears on switching rooms', async () => {
    const { host, client, bus, resume, advance, binding } = await network();
    const guest = await client('guest');
    await guest.mp.joinRoomByCode(code, { password });
    await admitted(guest.mp);
    await vi.waitFor(() => expect(db.size).toBe(2));
    bus.endpoints.delete('guest');
    advance(9000);
    const fresh = await client('reopened', guest.id);
    await fresh.mp.joinRoomByCode(code, resume);
    await admitted(fresh.mp);
    expect(fresh.mp.getSnapshot().roomId).toBe(resume.resumeRoomId);
    expect(host.mp.transferHost('reopened')).toBe(true);
    await vi.waitFor(() => expect(fresh.mp.getSnapshot().isHost).toBe(true));
    const third = await client('third');
    await third.mp.joinRoomByCode(code, { password });
    await admitted(third.mp);
    expect(third.mp.getSnapshot()).toMatchObject({ roomId: resume.resumeRoomId, hasPassword: true });
    await third.mp.hostRoom({
      roomName: 'another', roomCode: '133334', arenaId: 'rmul2027_3v3', venueId: 'default_studio', broadcastInLobby: false,
    });
    expect(await new RoomPasswordVault().read(binding(third.id))).toBeNull();
  });

  it('restores the original host from its own vault after election and clears a changed identity', async () => {
    const { host, client, bus, resume, binding, advance } = await network();
    const deputy = await client('deputy');
    await deputy.mp.joinRoomByCode(code, { password });
    await admitted(deputy.mp);
    await vi.waitFor(() => expect(db.size).toBe(2));
    bus.endpoints.delete('host');
    for (const leave of bus.endpoints.get('deputy')!.leaveListeners) leave('host');
    advance(9100);
    deputy.mp.tickSelfHealing();
    await vi.waitFor(() => expect(deputy.mp.getSnapshot().isHost).toBe(true));
    const reopened = await client('host-reloaded', host.id);
    await reopened.mp.joinRoomByCode(code, resume);
    await vi.waitFor(() => expect(reopened.mp.getSnapshot().isHost).toBe(true));
    expect(deputy.mp.getSnapshot().isHost).toBe(false);
    const previous = binding(deputy.id);
    await deputy.id.createIdentity('new-name-and-key');
    await vi.waitFor(() => expect(deputy.mp.getSnapshot().status).toBe('idle'));
    expect(await new RoomPasswordVault().read(previous)).toBeNull();
  });

  it('clears a queued write on exit and permits manual entry if storage is unavailable', async () => {
    const { client, binding } = await network();
    const guest = await client('guest');
    const vault = new RoomPasswordVault();
    const room = binding(guest.id);
    const saving = vault.save(room, password);
    await vault.remove(room);
    await saving;
    expect(await vault.read(room)).toBeNull();
    vi.stubGlobal('indexedDB', undefined);
    await guest.mp.joinRoomByCode(code, { password });
    await admitted(guest.mp);
    expect(await vault.read(room)).toBeNull();
  });

  it('reports manual entry for an unavailable or expired record and rejects a mismatched password', async () => {
    const { client, resume } = await network();
    const guest = await client('guest');
    await expect(guest.mp.joinRoomByCode(code, resume)).rejects.toThrow('JOIN_REJECTED_WRONG_PASSWORD');
    await guest.mp.joinRoomByCode(code, { password: 'mistyped' });
    await vi.waitFor(() => expect(guest.mp.getSnapshot()).toMatchObject({
      lastError: 'JOIN_REJECTED_WRONG_PASSWORD', roomId: null, members: [],
    }));
    expect(db.size).toBe(1);
    await guest.mp.joinRoomByCode(code, { password });
    await admitted(guest.mp);
    await vi.waitFor(() => expect(db.size).toBe(2));
    const expired = Date.now() + 24 * 3600_000 + 1;
    vi.spyOn(Date, 'now').mockReturnValue(expired);
    const replacement = await client('restart', guest.id);
    await expect(replacement.mp.joinRoomByCode(code, resume)).rejects.toThrow('JOIN_REJECTED_WRONG_PASSWORD');
    expect(db.size).toBe(1);
  });

  it('honors a legacy 0.13.0 hello and keeps a negotiated peer on signed password challenges', async () => {
    const identity = new IdentityService({ storage: new MemoryStorage() });
    await identity.createIdentity('Legacy');
    const protocol = new PeerAuthProtocol(identity);
    const frames: Uint8Array[] = [];
    const ctx: PeerAuthContext = {
      isHost: true, selfPeerId: 'host', transportKind: 'webrtc', roomId: 'protected', roomCode: code,
      allowDirectControl: true, allowJoin: true, maxMembers: 6, members: [], originalHostPublicId: null,
      actingHostPeerId: 'host', roomOpEpoch: 1, membership: new RoomMembership(),
      password: await RoomPassword.create(code, password), onPasswordMismatch: vi.fn(),
      sendCh3Bytes: bytes => frames.push(bytes), updateMembersAndError: vi.fn(),
      onHostPeerAccepted: vi.fn(), onHostPeerVerified: vi.fn(),
    };
    const hello = { appVersion: APP_VERSION, accountId: identity.getIdentity()!.publicPlayerId, roomCode: code };
    await protocol.handleInboundHelloReq(ctx, 'member', { helloReq: hello });
    const legacy = tryDecodeAuthFrame(frames.at(-1)!)!;
    if (legacy.type !== 'auth.challenge') throw new Error('challenge expected');
    expect(legacy.passwordProof).toBeUndefined();
    await protocol.handleAuthFrame(ctx, 'member', {
      type: 'auth.response', response: await identity.signChallenge(identity.getIdentity()!, legacy.challenge),
    });
    expect(ctx.onHostPeerVerified).toHaveBeenCalledOnce();
    await protocol.handleInboundHelloReq(ctx, 'member', { helloReq: { ...hello, supportsPasswordProof: true } });
    const negotiated = tryDecodeAuthFrame(frames.at(-1)!)!;
    expect(negotiated.passwordProof).toHaveLength(43);
    await protocol.handleInboundHelloReq(ctx, 'member', { helloReq: hello });
    expect(tryDecodeAuthFrame(frames.at(-1)!)).toEqual(negotiated);
  });
});
