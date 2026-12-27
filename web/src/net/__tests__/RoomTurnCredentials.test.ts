import { afterEach, describe, expect, it, vi } from 'vitest';
import { IdentityService } from '@/identity/IdentityService';
import type { DataChannelIndex } from '@/contracts';
import { encodeMigrationFrame, tryDecodeMigrationFrame } from '../HostMigrationController';
import type { RoomTurnMessage } from '../migration/migrationFrames';
import * as turn from '../TurnCredentialResolver';
import { WebRtcRoomTransport } from '../WebRtcRoomTransport';
import { recoveryRoom } from './roomRecoveryFixture';

const config = {
  ...turn.DEFAULT_TURN_CONFIG, mode: 'host-local-secret' as const, ttlSeconds: 180,
  turnUrls: ['turn:relay.test:3478', 'turns:relay.test:443?transport=tcp'], sharedSecret: 'issuer-only-credential',
};
type Room = Awaited<ReturnType<typeof recoveryRoom>>;

function messages(room: Room) {
  return room.bus.sentWire.flatMap(wire => {
    const frame = tryDecodeMigrationFrame(wire.bytes);
    return frame?.type === 'room_turn_credentials' ? [{ frame, wire }] : [];
  });
}

afterEach(() => vi.restoreAllMocks());

describe('Direct room TURN credentials', () => {
  it('issues separate one-hour credentials to verified guests, automatically renews once, revokes and cleans up', async () => {
    const resolver = new turn.TurnCredentialResolver(config);
    const update = vi.spyOn(WebRtcRoomTransport.prototype, 'updateIceServers');
    const room = await recoveryRoom(resolver);
    try {
      await vi.waitFor(() => expect(messages(room)).toHaveLength(2));
      const first = messages(room);
      const now = room.advance(0);
      for (const { frame, wire } of first) {
        const guest = room.guests.find(g => g.getSelfPeerId() === frame.targetPeerId)!;
        expect(wire).toMatchObject({ from: 'host', ns: 'ch3-control', to: frame.targetPeerId, targetArg: frame.targetPeerId });
        const expected = await turn.mintLocalTurnCredentials({
          ...config, ttlSeconds: 3600, peerId: guest.getSelfPeerId(), nowMs: now,
        });
        const { urls, username, credential, expiresAtUnixSec } = expected;
        expect(frame.lease).toEqual({ urls, username, credential, expiresAtUnixSec });
        expect(expiresAtUnixSec).toBe(Math.floor(now / 1000) + 3600);
        const active = guest.getSnapshot().activeIceConfig!;
        expect(active.turnActive).toBe(true);
        expect(active.iceServers).toContainEqual({ urls, username, credential });
        expect(update).toHaveBeenCalledWith(active.iceServers);
      }
      expect(first[0].frame.lease!.credential).not.toBe(first[1].frame.lease!.credential);
      const allBytes = room.bus.sentWire.map(w => new TextDecoder().decode(w.bytes)).join('');
      expect(allBytes).not.toContain(config.sharedSecret);
      expect(allBytes).not.toContain('sharedSecret');

      room.advance(3540000);
      for (const g of room.guests) g.getHostMigrationController().broadcastReachabilityGossip();
      await Promise.resolve();
      room.host.tickSelfHealing();
      room.host.tickSelfHealing();
      await vi.waitFor(() => expect(messages(room)).toHaveLength(4));
      for (const guest of room.guests) {
        const active = guest.getSnapshot().activeIceConfig!;
        expect(active.expiresAtUnixSec).toBe(Math.floor(now / 1000) + 7140);
        expect(active.iceServers.filter(s => s.username)).toHaveLength(1);
        expect(update).toHaveBeenCalledWith(active.iceServers);
      }
      resolver.setConfig(turn.DEFAULT_TURN_CONFIG, false);
      room.host.refreshRoomIceConfig();
      await vi.waitFor(() => expect(messages(room).filter(m => m.frame.lease === null)).toHaveLength(2));
      for (const guest of room.guests) expect(guest.getSnapshot().activeIceConfig?.turnActive).toBe(false);
      resolver.setConfig(config, false);
      room.host.refreshRoomIceConfig();
      await vi.waitFor(() => expect(room.guests[0].getSnapshot().activeIceConfig?.turnActive).toBe(true));
      await room.guests[0].leaveRoom();
      expect(room.guests[0].getSnapshot().activeIceConfig).toBeNull();
    } finally {
      await room.dispose();
    }
  });

  it('rejects spoofed, relayed, malformed or stale leases, then restores the local configuration across handover', async () => {
    const room = await recoveryRoom(new turn.TurnCredentialResolver(config));
    try {
      const [guest, deputy] = room.guests;
      await vi.waitFor(() => expect(messages(room)).toHaveLength(2));
      const { frame } = messages(room).find(m => m.frame.targetPeerId === guest.getSelfPeerId())!;
      const update = vi.spyOn(WebRtcRoomTransport.prototype, 'updateIceServers');
      const transport = guest as unknown as {
        handleTransportBytes(peerId: string, ch: DataChannelIndex, bytes: Uint8Array, fromOverlay: boolean): Promise<void>;
      };
      const inject = (msg: RoomTurnMessage, sender = 'host', ch: DataChannelIndex = 3, relayed = false) =>
        transport.handleTransportBytes(sender, ch, encodeMigrationFrame(msg), relayed);
      const revoke = { ...frame, lease: null };
      await inject(revoke, 'b');
      await inject(revoke, 'host', 1);
      await inject(revoke, 'host', 3, true);
      await inject({ ...revoke, roomId: 'other' });
      await inject({ ...revoke, authorityEpoch: frame.authorityEpoch - 1 });
      await inject({ ...revoke, targetPeerId: 'b' });
      const expiresAtUnixSec = frame.lease!.expiresAtUnixSec + 10;
      const lease = { ...frame.lease!, expiresAtUnixSec, username: expiresAtUnixSec + ':a' };
      await inject({ ...frame, lease: { ...lease, urls: ['https://invalid.test'] } });
      await inject({ ...frame, lease: { ...lease, username: expiresAtUnixSec + ':b' } });
      await inject({ ...frame, lease: { ...lease, expiresAtUnixSec: 1, username: '1:a' } });
      expect(update).not.toHaveBeenCalled();
      expect(guest.getSnapshot().activeIceConfig?.turnActive).toBe(true);

      expect(room.host.transferHost('b')).toBe(true);
      await vi.waitFor(() => expect(deputy.getSnapshot().isHost).toBe(true));
      for (const g of room.guests) expect(g.getSnapshot().activeIceConfig?.turnActive).toBe(false);
      await inject(frame);
      expect(guest.getSnapshot().activeIceConfig?.turnActive).toBe(false);
    } finally {
      await room.dispose();
    }
  });

  it('waits for admission and expires the lease separately from guest settings during a partition', async () => {
    const room = await recoveryRoom(new turn.TurnCredentialResolver(config), []);
    const local = new turn.TurnCredentialResolver({ ...turn.DEFAULT_TURN_CONFIG, stunUrls: ['stun:local.test'] });
    const before = local.getConfig();
    const guest = await room.client('pending', local);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const sign = IdentityService.prototype.signChallenge;
    const delayed = vi.spyOn(IdentityService.prototype, 'signChallenge').mockImplementationOnce(async function (this: IdentityService, ...args) {
      await pending;
      return sign.apply(this, args);
    });
    try {
      await guest.joinRoomByCode(room.code);
      await vi.waitFor(() => expect(delayed).toHaveBeenCalled());
      room.host.tickSelfHealing();
      await Promise.resolve();
      expect(messages(room)).toEqual([]);
      release();
      await vi.waitFor(() => expect(guest.getSnapshot().activeIceConfig?.turnActive).toBe(true));
      expect(guest.getSnapshot().activeIceConfig?.iceServers).toContainEqual({ urls: 'stun:local.test' });
      expect(local.getConfig()).toEqual(before);
      local.setConfig({ ...before, stunUrls: ['stun:updated.test'] }, false);
      guest.refreshRoomIceConfig();
      await vi.waitFor(() => expect(guest.getSnapshot().activeIceConfig?.iceServers).toContainEqual({ urls: 'stun:updated.test' }));
      expect(guest.getSnapshot().activeIceConfig?.turnActive).toBe(true);
      room.bus.endpoints.clear();
      guest.tickSelfHealing(room.advance(3600000));
      expect(guest.getSnapshot().activeIceConfig).toEqual(await local.resolve());
      expect(local.getConfig().mode).toEqual('none');
    } finally {
      release();
      await room.dispose();
    }
  });

  it('discards an in-flight replacement if the host turns off issuance', async () => {
    const resolver = new turn.TurnCredentialResolver(config);
    const room = await recoveryRoom(resolver, ['a']);
    let release!: (lease: turn.MintedTurnCredential) => void;
    const delayed = new Promise<turn.MintedTurnCredential>(resolve => { release = resolve; });
    try {
      await vi.waitFor(() => expect(messages(room)).toHaveLength(1));
      const mint = vi.spyOn(turn, 'mintLocalTurnCredentials').mockReturnValueOnce(delayed);
      room.host.refreshRoomIceConfig();
      await vi.waitFor(() => expect(mint).toHaveBeenCalled());
      resolver.setConfig(turn.DEFAULT_TURN_CONFIG, false);
      room.host.refreshRoomIceConfig();
      release({ ...messages(room)[0].frame.lease!, ttlSeconds: 3600 });
      await delayed;
      await Promise.resolve();
      expect(messages(room).filter(m => m.frame.lease)).toHaveLength(1);
      expect(room.guests[0].getSnapshot().activeIceConfig?.turnActive).toBe(false);
    } finally {
      await room.dispose();
    }
  });
});
