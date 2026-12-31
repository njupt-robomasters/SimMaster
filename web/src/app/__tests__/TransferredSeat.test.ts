import { afterEach, expect, it, vi } from 'vitest';
import type { RoomMemberView } from '@/contracts';
import { initialRoom } from '@/net/multiplayer/roomShareAndDirectory';
import { APP_VERSION } from '@/net/ProtoCodec';
import { useAppStore } from '@/store';
import { transferredSeatHandler } from '../runtime/TransferredSeat';

const seat: RoomMemberView = {
  uid: '1000-2000-3000', displayName: 'Pilot', joinSeq: 4,
  role: 0, robotId: 103, profileId: 'wheel_leg',
  isReady: true, isOnline: true, isVerifiedIdentity: true, isAdmin: true,
  connectionPath: 'lan', rttMs: 5, hasLocalEngine: false,
};

function setup(status: 'connected' | 'hosting' = 'connected') {
  const s = useAppStore.getState();
  const roomCode = '123456';
  s.setCurrentRoom({ roomCode, protocolVersion: APP_VERSION, roomName: 'Test', format: '7V7', hasPassword: false, memberCount: 2 });
  s.setPlayerSelection({ team: 'spectator', robotId: 0 });
  s.setCameraMode(3);
  s.setScreen('arena');
  const room = { ...initialRoom(s.capabilities), roomCode, status, isHost: status === 'hosting', members: [seat] };
  const pose = { seq: 2 };
  const manager = {
    getSnapshot: () => room,
    getSelfPeerId: () => seat.uid,
    remoteSync: { getLatestRobotPose: () => pose },
  };
  const session = {
    getArenaId: () => room.arenaId, getLocalRobotId: () => seat.robotId, getLocalProfileId: () => seat.profileId,
    setLocalPlayerSeat: vi.fn().mockResolvedValue(undefined), setCameraMode: vi.fn(), getLatestMatchSnapshot: () => null,
  };
  const handle = transferredSeatHandler(manager as never);
  handle({ ...room, status: 'joining' });
  return { room, session, pose, accept: (rejected = false) => handle(room, seat, session as never, rejected) };
}

afterEach(() => useAppStore.getState().resetStore());

it.each(['connected', 'hosting'] as const)('restores one verified seat with pose and camera in %s', async status => {
  const { accept, session, pose } = setup(status);
  accept();
  accept();
  useAppStore.getState().setCameraMode(2);
  await Promise.resolve();
  expect(session.setLocalPlayerSeat).toHaveBeenCalledExactlyOnceWith(103, 'wheel_leg', 1, 'wheel_leg', pose);
  expect(session.setCameraMode).toHaveBeenCalledWith(2);
  expect(useAppStore.getState()).toMatchObject({ selectedTeam: 'blue', selectedRobotId: 103, cameraMode: 2 });
});

it('does not reload a body that survived the reconnect', () => {
  const { accept, session } = setup();
  useAppStore.getState().setPlayerSelection({ team: 'blue', robotId: seat.robotId, profileId: seat.profileId });
  accept();
  expect(session.setLocalPlayerSeat).not.toHaveBeenCalled();
});

it('restores the previous authorized seat after a contested slot is rejected', () => {
  const { accept, session } = setup();
  useAppStore.getState().setPlayerSelection({ team: 'blue', robotId: seat.robotId, profileId: seat.profileId });
  accept();
  useAppStore.getState().setPlayerSelection({ team: 'red', robotId: 3 });
  accept(true);
  expect(session.setLocalPlayerSeat).toHaveBeenCalledOnce();
  expect(useAppStore.getState()).toMatchObject({ selectedTeam: 'blue', selectedRobotId: seat.robotId });
});

it('discards a delayed transfer after the slot changes hands', () => {
  const { accept, room, session } = setup();
  useAppStore.getState().setScreen('lobby');
  accept();
  room.members = [{ ...seat, uid: '1111-2222-3333' }];
  useAppStore.getState().setScreen('arena');
  expect(session.setLocalPlayerSeat).not.toHaveBeenCalled();
  expect(useAppStore.getState().selectedRobotId).toBe(0);
});
