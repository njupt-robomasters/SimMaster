import { afterEach, expect, it, vi } from 'vitest';
import type { MultiplayerSnapshot, UnifiedMultiplayerManager } from '@/net/UnifiedMultiplayerManager';
import { useAppStore } from '@/store';
import { beginRoomEntry, isRoomEntryPending } from '../runtime/RoomEntry';
import { resumeRoom } from '../runtime/RoomRestore';

const saved = { roomCode: '987654', pwdHash: 'a'.repeat(64), cameraMode: 2 as const };
function makeRoom() {
  const selectCameraMode = vi.fn();
  const pushToast = vi.fn();
  useAppStore.setState({ screen: 'arena', commands: { selectCameraMode }, pushToast });
  const state = {
    roomCode: saved.roomCode, status: 'connected',
    members: [{ uid: 'self', role: 0, robotId: 4, isOnline: true, isVerifiedIdentity: true }],
  } as MultiplayerSnapshot;
  const joinRoomByCode = vi.fn(async () => state);
  const leaveRoom = vi.fn(async () => { state.status = 'idle'; state.roomCode = null; });
  const mp = {
    getActiveIdentity: () => ({}), getSnapshot: () => state, getSelfPeerId: () => 'self',
    joinRoomByCode, leaveRoom,
  } as unknown as UnifiedMultiplayerManager;
  return { state, mp, joinRoomByCode, leaveRoom, selectCameraMode, pushToast, signal: new AbortController().signal };
}

afterEach(() => useAppStore.getState().resetStore());

it('issues a single normal JOIN with only the tab hash and restores the camera after WELCOME', async () => {
  const { mp, joinRoomByCode, selectCameraMode, signal } = makeRoom();
  const restoring = resumeRoom(mp, saved, signal);
  expect(selectCameraMode).not.toHaveBeenCalled();
  await restoring;
  expect(joinRoomByCode.mock.calls).toEqual([[saved.roomCode, { pwdHash: saved.pwdHash }]]);
  expect(selectCameraMode).toHaveBeenCalledWith(2);
});

it.each([{ role: 1, robotId: 0 }, { uid: 'other' }, { isVerifiedIdentity: false }, { isOnline: false }])(
  'never resumes a driver camera without a verified seat %o', async patch => {
    const { mp, state, selectCameraMode, signal } = makeRoom();
    Object.assign(state.members[0], patch);
    await resumeRoom(mp, saved, signal);
    expect(selectCameraMode).not.toHaveBeenCalled();
  },
);

it.each([true, false])('preserves a blocking notice and reports other JOIN errors only once (blocking %s)', async blocking => {
  const { mp, state, joinRoomByCode, pushToast, signal } = makeRoom();
  state.status = 'error';
  state.connectionNotice = blocking ? { blocking, reason: 'host' } : null;
  joinRoomByCode.mockRejectedValue(new Error('房间密码错误'));
  await resumeRoom(mp, saved, signal);
  expect(useAppStore.getState().screen).toBe(blocking ? 'arena' : 'lobby');
  expect(pushToast.mock.calls).toEqual(blocking ? [] : [['warning', '房间密码错误']]);
});

it('cancels an in-flight reload immediately on leaving the arena', async () => {
  const { mp, state, leaveRoom, selectCameraMode, signal } = makeRoom();
  state.status = 'joining';
  const restoring = resumeRoom(mp, saved, signal);
  useAppStore.getState().setScreen('menu');
  expect(leaveRoom).toHaveBeenCalledOnce();
  await restoring;
  expect(selectCameraMode).not.toHaveBeenCalled();
});

it('lets only the latest entry cancel its JOIN when the player returns to menu', async () => {
  const { mp, state, leaveRoom } = makeRoom();
  state.status = 'joining';
  useAppStore.getState().setScreen('lobby');
  const older = beginRoomEntry(mp);
  const current = beginRoomEntry(mp);
  expect(older.accept(saved.roomCode)).toBe(false);
  await older.finish();
  expect(leaveRoom).not.toHaveBeenCalled();
  expect(isRoomEntryPending(mp)).toBe(true);
  useAppStore.getState().setScreen('menu');
  expect(leaveRoom).toHaveBeenCalledOnce();
  expect(current.accept(saved.roomCode)).toBe(false);
  await current.finish();
  expect(leaveRoom).toHaveBeenCalledOnce();
  expect(isRoomEntryPending(mp)).toBe(false);
});
