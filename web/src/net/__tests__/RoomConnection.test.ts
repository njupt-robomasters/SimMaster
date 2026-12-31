import { afterEach, describe, expect, it, vi } from 'vitest';
import { IdentityService } from '@/identity/IdentityService';
import { WebRtcRoomTransport } from '../WebRtcRoomTransport';
import { LEASE_MS, VOTE_HOLD_MS } from '../migration/AuthorityLease';
import { RoomConnection, type AuthoritySignal } from '../migration/RoomConnection';
import { encodeMigrationFrame, tryDecodeMigrationFrame } from '../migration/migrationFrames';
import type { DirectMqttSignalingDiagnostics } from '../transport/DirectMqttSignalingTransport';
import { MemoryStorage } from './roomBus';
import { recoveryRoom } from './roomRecoveryFixture';

function diagnostics(ready: number): DirectMqttSignalingDiagnostics {
  return {
    totalBrokers: 2, connectedBrokers: 2, readyBrokers: ready, totalNostrRelays: 1, connectedNostrRelays: 0,
    discoveredPeers: 0, connectedPeers: 1, failedIcePeers: 0, localNatType: 'unknown', peers: [], brokerStates: [],
  };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('Independent signaling health and authority announcements', () => {
  it('shows jitter first, suspends a host even with a working peer mesh, then renews before reopening', async () => {
    const room = await recoveryRoom(undefined, ['guest']);
    try {
      const { host, advance } = room;
      const signal = vi.spyOn(host, 'getSignalingDiagnostics').mockReturnValue(diagnostics(0));
      host.tickSelfHealing();
      expect(host.getSnapshot().connectionNotice).toEqual({ reason: 'signal', blocking: false });
      advance(900);
      host.tickSelfHealing();
      signal.mockReturnValue({ ...diagnostics(0), connectedNostrRelays: 1 });
      host.tickSelfHealing();
      expect(host.getSnapshot().connectionNotice).toBeNull();
      signal.mockReturnValue(diagnostics(0));
      host.tickSelfHealing();
      advance(2_000);
      host.tickSelfHealing();
      expect(host.getSnapshot()).toMatchObject({ isHost: false, connectionNotice: { reason: 'signal', blocking: true } });
      expect(host.getHostMigrationController().isMutationFrozen()).toBe(true);
      const before = host.getSnapshot();
      host.applyLobbyRules({ allowDirectControl: !before.rules.allowDirectControl });
      expect(host.updateArena('rmul2027_3v3')).toBe(false);
      expect(host.publishAuthoritativeMatchTick({ sequence: 12 })).toBe(false);
      expect(host.getSnapshot()).toEqual(before);
      signal.mockReturnValue(diagnostics(1));
      host.tickSelfHealing();
      await vi.waitFor(() => expect(host.getSnapshot()).toMatchObject({
        isHost: true, status: 'connected', connectionNotice: null,
      }));
    } finally { await room.dispose(); }
  });

  it('fetches a missed majority claim on recovery without trusting the heartbeat itself', async () => {
    const room = await recoveryRoom(undefined, ['b', 'c', 'd', 'e']);
    try {
      const [winner, c, d, e] = room.guests;
      for (const voter of [c, d, e]) expect(voter.selectSeat(0, 1).ok).toBe(true);
      await vi.waitFor(() => expect(winner.getSnapshot().members.filter(m => m.role === 1)).toHaveLength(3));
      const offline = d.getHostMigrationController();
      offline.setBlocked('signal');
      room.bus.endpoints.delete('host');
      room.advance(VOTE_HOLD_MS + 50);
      for (const id of ['b', 'c', 'e']) {
        for (const leave of room.bus.endpoints.get(id)!.leaveListeners) leave('host');
      }
      await vi.waitFor(() => expect(winner.getSnapshot().isHost).toBe(true));
      expect(offline.getSnapshot().authorityEpoch).toBe(1);
      offline.setBlocked(null);
      winner.getHostMigrationController().broadcastHostHeartbeat('d', 3);
      expect(offline.isMutationFrozen()).toBe(true);
      await vi.waitFor(() => {
        expect(offline.getSnapshot()).toMatchObject({ authorityEpoch: 2, actingHostPeerId: 'b' });
        expect(offline.isMutationFrozen()).toBe(false);
      });
    } finally { await room.dispose(); }
  });

  it('treats a handover as a nomination until the target obtains a fresh majority', async () => {
    const room = await recoveryRoom(undefined, ['pilot']);
    try {
      const pilot = room.guests[0];
      const target = room.bus.endpoints.get('pilot')!;
      const deferred: Array<() => void> = [];
      for (const [ns, receive] of target.receivers) {
        target.receivers.set(ns, (bytes, from) => {
          if (tryDecodeMigrationFrame(bytes as Uint8Array)?.type === 'authority_vote') {
            deferred.push(() => receive(bytes, from));
          } else receive(bytes, from);
        });
      }
      expect(room.host.transferHost('pilot')).toBe(true);
      await vi.waitFor(() => expect(deferred).toHaveLength(1));
      expect(room.host.getSnapshot().isHost).toBe(false);
      expect(pilot.getSnapshot().isHost).toBe(false);
      expect(pilot.updateArena('rmul2027_3v3')).toBe(false);
      deferred[0]();
      await vi.waitFor(() => expect(pilot.getSnapshot().isHost).toBe(true));
      expect(room.host.getSnapshot().isHost).toBe(false);
    } finally { await room.dispose(); }
  });

  it('requires two valid, current, incompatible signatures and propagates evidence to observers', async () => {
    const room = await recoveryRoom(undefined, []);
    try {
      let now = Date.now();
      const ids = await Promise.all(['a', 'b', 'observer'].map(async name => {
        const identity = new IdentityService({ storage: new MemoryStorage() });
        await identity.createIdentity(name);
        return identity;
      }));
      const voters = ids.map((id, i): [string, string] => [id.getIdentity()!.publicPlayerId, String(i)]);
      const published: AuthoritySignal[][] = [[], [], []];
      const locks = ids.map(() => vi.fn());
      const cp = room.host.getHostMigrationController().broadcastCheckpoint()!;
      const nodes = ids.map((identity, i) => new RoomConnection({
        identity, now: () => now, roomId: () => cp.roomId,
        authority: () => ({
          ...room.host.getHostMigrationSnapshot(), actingHostPeerId: String(i), actingHostPublicId: voters[i][0],
        }),
        getCheckpoint: () => ({ ...cp, electorate: { version: 4, voters } }),
        verified: (uid, peer) => voters.some(([id, p]) => uid === id && p === peer),
        block: locks[i], writable: () => i < 2, publish: signal => published[i].push(signal),
      }));
      for (const node of nodes) node.tick(diagnostics(1));
      await vi.waitFor(() => expect(published.map(ms => ms.length)).toEqual([1, 1, 0]));
      const [a, b] = published.map(ms => ms[0]);
      if (a.type !== 'authority_summary' || b.type !== 'authority_summary') throw Error('Missing authority signatures');
      await nodes[0].receive('1', { ...b, checkpointDigest: 'f'.repeat(64) });
      await nodes[0].receive('1', { ...b, roomId: cp.roomId + '-other' });
      await nodes[0].receive('foreign', b);
      expect(locks[0]).not.toHaveBeenCalled();
      await nodes[0].receive('1', b);
      const conflict = published[0][1];
      expect(conflict.type).toBe('authority_conflict');
      await nodes[1].receive('0', conflict);
      await nodes[2].receive('0', conflict);
      for (const [i, node] of nodes.entries()) {
        expect(locks[i]).toHaveBeenCalledWith('conflict');
        expect(node.notice(true, 0, true)).toEqual({ reason: 'conflict', blocking: true });
      }
      now += VOTE_HOLD_MS + 350;
      nodes[2].tick(diagnostics(1));
      expect(locks[2]).toHaveBeenLastCalledWith(null);
      expect(nodes[2].notice(true, 0, true)).toEqual({ reason: 'conflict', blocking: true });
      expect(nodes[2].notice(false, 0, true)).toBeNull();
      await nodes[2].receive('0', conflict);
      expect(locks[2]).toHaveBeenCalledTimes(2);
    } finally { await room.dispose(); }
  });

  it('absorbs high-RTT heartbeat jitter without flashing and reports link (not host) when the local host freezes', async () => {
    const room = await recoveryRoom(undefined, ['guest']);
    try {
      let now = Date.now();
      const conn = new RoomConnection({
        identity: room.host.getActiveIdentity() ? (room.host as unknown as { identity: IdentityService }).identity : new IdentityService({ storage: new MemoryStorage() }),
        now: () => now,
        roomId: () => room.host.getSnapshot().roomId,
        authority: () => room.host.getHostMigrationSnapshot(),
        getCheckpoint: () => room.host.getHostMigrationController().getLatestCheckpoint(),
        verified: () => true,
        writable: () => true,
        block: () => {},
        publish: () => {},
      });
      // Up to 1800ms jitter on a 500ms-interval TURN link must not show false warnings.
      expect(conn.notice(false, 1_500, true, false)).toBeNull();
      // Between 1800ms and LEASE_MS shows non-blocking fluctuation notice on guest.
      expect(conn.notice(false, 2_200, true, false)).toEqual({ reason: 'host', blocking: false });
      // Reaching LEASE_MS blocks guest with host-unreachable.
      expect(conn.notice(true, LEASE_MS, true, false)).toEqual({ reason: 'host', blocking: true });
      // When the local acting host itself freezes, report link loss rather than "cannot reach host".
      expect(conn.notice(true, 0, true, true)).toEqual({ reason: 'link', blocking: true });
    } finally { await room.dispose(); }
  });
});

describe('Reliable member departure', () => {
  it('releases the last non-host vote only after a signed kick receipt', async () => {
    const room = await recoveryRoom(undefined, ['pilot']);
    try {
      const host = room.host.getHostMigrationController();
      expect(room.host.kickPeer('pilot')).toBe(true);
      expect(host.isSoloOwner()).toBe(false);
      await vi.waitFor(() => expect(host.isSoloOwner()).toBe(true));
      expect(room.guests[0].getSnapshot().connectionNotice).toEqual({ reason: 'kicked', blocking: true });
    } finally { await room.dispose(); }
  });

  it('retains the voter after transport loss, applies the late signed intent once and retransmits its ACK', async () => {
    const room = await recoveryRoom(undefined, ['pilot']);
    try {
      const host = room.host.getHostMigrationController();
      const endpoint = room.bus.endpoints.get('host')!;
      const pilot = room.guests[0];
      const uid = pilot.getActiveIdentity()!.publicPlayerId;
      let delivered = 0;
      for (const [ns, receive] of endpoint.receivers) {
        endpoint.receivers.set(ns, (data, sender) => {
          const msg = tryDecodeMigrationFrame(data as Uint8Array);
          if (msg?.type !== 'member_departure' || ++delivered !== 1) return receive(data, sender);
          for (const leave of endpoint.leaveListeners) leave(sender);
          expect(host.knowsVoter(uid, sender)).toBe(true);
          expect(host.isMutationFrozen()).toBe(false);
          receive(encodeMigrationFrame({ ...msg, joinSeq: msg.joinSeq + 1 }), sender);
          receive(encodeMigrationFrame({ ...msg, authorityEpoch: msg.authorityEpoch + 1 }), sender);
          receive(data, sender);
          receive(data, sender);
        });
      }
      const signal = vi.spyOn(WebRtcRoomTransport.prototype, 'sendRoomControl');
      const forget = vi.spyOn(host, 'forgetVerifiedMember');
      await pilot.leaveRoom();
      expect(delivered).toBeGreaterThanOrEqual(1);
      expect(forget).toHaveBeenCalledTimes(1);
      expect(host.knowsVoter(uid, 'pilot')).toBe(false);
      expect(host.isSoloOwner()).toBe(true);
      expect(room.host.getSnapshot().members.map(m => m.peerId)).toEqual(['host']);
      const acks = signal.mock.calls.filter(([data, peer]) => peer === 'pilot' && JSON.parse(data).type === 'departure_ack');
      expect(acks.length).toBeGreaterThan(1);
      expect(JSON.parse(acks[0][0])).toEqual(JSON.parse(acks[1][0]));
    } finally { await room.dispose(); }
  });
});
