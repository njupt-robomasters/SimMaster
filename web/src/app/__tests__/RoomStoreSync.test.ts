import { afterEach, expect, it } from 'vitest';
import { offlineLogger } from '@/logging';
import { APP_VERSION, initialRoom, type MultiplayerSnapshot } from '@/net';
import { participant } from '@/net/multiplayer/RoomMembership';
import { useAppStore } from '@/store';
import { bindDiagnosticSources } from '../runtime/DiagnosticSources';
import { bindMultiplayerStoreSync } from '../runtime/RuntimeCommandRegistrar';

afterEach(() => useAppStore.getState().resetStore());

it('keeps the room through outages, publishes verified authority changes once and samples only local links', () => {
  const self = participant('1111-2222-3333', 'Self', 2);
  const host = { ...participant('4444-5555-6666', 'Other', 1), connectionPath: 'lan' as const, rttMs: 6 };
  const idle = initialRoom(useAppStore.getState().capabilities);
  const room: MultiplayerSnapshot = {
    ...idle, status: 'connected', roomCode: '123456', roomName: 'Demo', hostUid: host.uid, ownerUid: host.uid,
    members: [host, self, { ...participant('7777-8888-9999', 'Guest', 3), isOnline: false }],
  };
  let notify!: (view: MultiplayerSnapshot) => void;
  const mp = {
    getSnapshot: () => idle,
    getSelfPeerId: () => self.uid,
    subscribe: (fn: typeof notify) => { notify = fn; },
  };
  const controller = new AbortController();
  bindMultiplayerStoreSync(mp as never);
  bindDiagnosticSources({} as never, mp as never, controller.signal);
  try {
    const state = useAppStore.getState;
    notify({ ...room, status: 'joining' });
    expect(state().currentRoom).toBeNull();
    notify(room);
    const active = state().currentRoom;
    expect(active).toEqual({ protocolVersion: APP_VERSION, roomCode: room.roomCode, roomName: 'Demo',
      format: '7V7', memberCount: 2, hasPassword: false });
    notify({ ...room, connectionNotice: { reason: 'signal', blocking: true } });
    expect(state().currentRoom).toBe(active);
    expect(state().roomConnectionNotice).toEqual({ reason: 'signal', blocking: true });
    expect(offlineLogger.samples.getLinkSample?.()).toEqual({
      connection: 'signal', peers: [{ path: 'lan', rttMs: 6, online: true }],
    });
    const promoted = { ...room, status: 'hosting' as const, isHost: true, hostUid: self.uid, epoch: room.epoch + 1 };
    notify(promoted);
    notify({ ...promoted, propStates: [] });
    expect(state()).toMatchObject({ hostUid: self.uid, ownerUid: host.uid, roomConnectionNotice: null });
    expect(state().toastNotifications).toHaveLength(1);
    expect(offlineLogger.samples.getLinkSample?.()?.peers).toHaveLength(2);
    notify(idle);
    expect(state()).toMatchObject({ currentRoom: null, roomMembers: [], hostUid: null, ownerUid: null });
    expect(offlineLogger.samples.getLinkSample?.()).toBeNull();
  } finally {
    controller.abort();
  }
});
