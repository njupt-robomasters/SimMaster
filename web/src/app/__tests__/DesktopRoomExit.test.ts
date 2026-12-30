import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RoomDirectoryEntry } from '@/contracts';
import type { DesktopRoomExitRequest } from '@/contracts/DesktopBridge';
import { useAppStore } from '@/store';
import { bindDesktopRoomExit, type DesktopRoomExitPrompt } from '../DesktopRoomExit';

const room: RoomDirectoryEntry = {
  roomId: 'test-room', roomCode: '123456', roomName: 'Room', hostName: 'Host',
  arenaId: 'rmuc2027_7v7', venueId: 'default_studio', format: '7V7',
  memberCount: 2, maxMembers: 14, hasPassword: false, allowDirectControl: true,
  source: 'webrtc-public', lastSeenMs: 1,
};

function attach() {
  const replyRoomExit = vi.fn();
  const setRoomActive = vi.fn();
  const unsubscribe = vi.fn();
  const show = vi.fn<(prompt: DesktopRoomExitPrompt | null) => void>();
  let request!: (request: DesktopRoomExitRequest) => void;
  const detach = bindDesktopRoomExit(show, {
    setRoomActive,
    replyRoomExit,
    onRoomExitRequest: (cb) => {
      request = cb;
      return unsubscribe;
    },
  });
  return { request, show, replyRoomExit, setRoomActive, detach, unsubscribe };
}

afterEach(() => useAppStore.getState().resetStore());

describe('desktop room exit', () => {
  it('publishes only room presence, never prompts outside a room and unsubscribes', () => {
    const { request, setRoomActive, show, replyRoomExit, detach, unsubscribe } = attach();
    request({ id: 1, reason: 'quit' });
    expect(show).not.toHaveBeenCalled();
    expect(replyRoomExit).toHaveBeenCalledWith(1, 'left');
    useAppStore.getState().setCurrentRoom(room);
    useAppStore.getState().setCurrentRoom({ ...room, memberCount: 3 });
    detach();
    useAppStore.getState().setCurrentRoom(null);
    expect(setRoomActive.mock.calls).toEqual([[false], [true], [false]]);
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it('cancels without leaving and never applies a stale confirmation to another room', async () => {
    const leaveRoom = vi.fn();
    useAppStore.setState({ currentRoom: room, commands: { leaveRoom } });
    const { request, show, replyRoomExit, detach } = attach();
    request({ id: 2, reason: 'close' });
    const prompt = show.mock.lastCall![0]!;
    prompt.cancel();
    await prompt.confirm();
    expect(show).toHaveBeenLastCalledWith(null);
    request({ id: 3, reason: 'restart' });
    useAppStore.getState().setCurrentRoom({ ...room, roomId: 'other' });
    await show.mock.lastCall![0]!.confirm();
    expect(leaveRoom).not.toHaveBeenCalled();
    expect(replyRoomExit.mock.calls).toEqual([[2, 'cancel'], [3, 'cancel']]);
    detach();
  });

  it('waits for the room protocol, even if the store clears the room before its ACK', async () => {
    let acknowledge!: () => void;
    const leaveRoom = vi.fn(() => new Promise<void>((resolve) => { acknowledge = resolve; }));
    useAppStore.setState({ currentRoom: room, commands: { leaveRoom } });
    const { request, show, replyRoomExit, detach } = attach();
    request({ id: 4, reason: 'update' });
    const prompt = show.mock.lastCall![0]!;
    const leaving = prompt.confirm();
    prompt.cancel();
    await prompt.confirm();
    useAppStore.getState().setCurrentRoom(null);
    expect(show.mock.lastCall![0]?.leaving).toBe(true);
    expect(replyRoomExit.mock.calls).toEqual([[4, 'leaving']]);
    expect(leaveRoom).toHaveBeenCalledOnce();
    acknowledge();
    await leaving;
    expect(replyRoomExit.mock.calls).toEqual([[4, 'leaving'], [4, 'left']]);
    expect(show).toHaveBeenLastCalledWith(null);
    detach();
  });
});
