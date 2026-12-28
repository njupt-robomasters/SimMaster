import { expect, vi } from 'vitest';
import { IdentityService } from '@/identity/IdentityService';
import type { RoomMemberView } from '@/contracts';
import { LocalEngineClient } from '../LocalEngineClient';
import { TurnCredentialResolver, DEFAULT_TURN_CONFIG } from '../TurnCredentialResolver';
import { UnifiedMultiplayerManager } from '../UnifiedMultiplayerManager';
import { createFullMeshWebRtcBus, MemoryStorage } from './roomBus';

export function electionMember(peerId: string, publicPlayerId: string, role = 0): RoomMemberView {
  return {
    peerId, publicPlayerId, displayName: peerId, role, robotId: 0, profileId: 'wheel_leg',
    isReady: true, isOwner: false, isAdmin: false, isOnline: true, isVerifiedIdentity: true,
    connectionPath: 'lan-direct', rttMs: 10, hasLocalEngine: false,
  };
}

/** Preserve a verified majority in migration tests without changing the candidate's seat. */
export async function joinElectionWitness(
  deputy: UnifiedMultiplayerManager, code: string,
  options: ConstructorParameters<typeof UnifiedMultiplayerManager>[0], password?: string,
) {
  const identityService = new IdentityService({ storage: new MemoryStorage() });
  await identityService.createIdentity('Witness');
  const witness = new UnifiedMultiplayerManager({
    localEngineClient: new LocalEngineClient(), hostMigrationConfig: { enableTimers: false },
    ...options, identityService,
  });
  await witness.joinRoomByCode(code, { password });
  await vi.waitFor(() => expect(witness.getSnapshot().status).toBe('connected'));
  expect(witness.selectSeat(0, 1).ok).toBe(true);
  await vi.waitFor(() => {
    const members = deputy.getHostMigrationController().getLatestCheckpoint()?.members;
    expect(members?.find(m => m.peerId === witness.getSelfPeerId())).toMatchObject({ isVerifiedIdentity: true, role: 1 });
  });
  return witness;
}

export async function recoveryRoom(
  hostTurn = new TurnCredentialResolver(DEFAULT_TURN_CONFIG), guests = ['a', 'b'], password?: string,
) {
  const bus = createFullMeshWebRtcBus();
  let now = Date.now();
  const managers: UnifiedMultiplayerManager[] = [];
  const code = '197538';

  async function client(peerId: string, turn = new TurnCredentialResolver(DEFAULT_TURN_CONFIG)) {
    const identity = new IdentityService({ storage: new MemoryStorage() });
    await identity.createIdentity(peerId);
    const mp = new UnifiedMultiplayerManager({
      identityService: identity, localEngineClient: new LocalEngineClient(), turnResolver: turn,
      webrtcStrategyLoader: bus.makeLoader(peerId), enableBroadcastChannel: false,
      hostMigrationConfig: { enableTimers: false, nowFn: () => now },
    });
    managers.push(mp);
    return mp;
  }

  const host = await client('host', hostTurn);
  await host.hostRoom({
    roomName: 'Recovery', roomCode: code, arenaId: 'rmuc2027_7v7', venueId: 'default_studio', password,
    broadcastInLobby: false,
  });
  for (const peer of guests) {
    const mp = await client(peer);
    await mp.joinRoomByCode(code, { password });
    await vi.waitFor(() => expect(mp.getSnapshot().status).toBe('connected'));
  }
  await vi.waitFor(() => {
    for (const manager of managers) {
      expect(manager.getSnapshot().members.filter(m => m.isVerifiedIdentity && m.isOnline)).toHaveLength(guests.length + 1);
    }
  });
  return {
    host, guests: managers.slice(1), bus, client, code,
    advance: (deltaMs: number) => now += deltaMs,
    dispose: () => Promise.all(managers.map(mp => mp.dispose())),
  };
}
