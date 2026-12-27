import type { PersistedSessionState } from '@/contracts/SessionPersistenceTypes';
import { isRobotSeatAvailableInArena, type UnifiedMultiplayerManager } from '@/net';
import { useAppStore } from '@/store';
import { ownsResumeSession } from '../SessionTab';

/** Start as a spectator and wait for the instance, identity and current authority before requesting a seat. */
export async function resumeRoom(mp: UnifiedMultiplayerManager, saved: PersistedSessionState, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  const { roomCode, roomId, roomPlayerId } = saved;
  const store = useAppStore.getState();
  if (!roomCode || !roomId || !roomPlayerId || !ownsResumeSession() ||
      roomPlayerId !== mp.getActiveIdentity()?.publicPlayerId) {
    store.setScreen('lobby');
    store.pushToast('info', '请选择房间重新加入');
    return;
  }

  let joining = false;
  let confirmed = false;
  let cancelled = false;
  let finish!: () => void;
  const done = new Promise<void>((resolve) => { finish = resolve; });
  const cancel = () => {
    cancelled = true;
    finish();
  };
  signal.addEventListener('abort', cancel, { once: true });
  const stopNavigation = useAppStore.subscribe((state) => {
    if (state.screen !== 'arena' || state.identity?.publicPlayerId !== roomPlayerId) cancel();
  });
  const stopRoom = mp.subscribe((snap) => {
    // The join watchdog reports a timeout while the transport is still healing.
    // Retain the saved seat and encrypted password through retries and another F5.
    if (snap.status === 'error' && snap.roomCode === roomCode && snap.lastError?.startsWith('JOIN_TIMEOUT_')) return;
    if (snap.status === 'error' || snap.lastError?.startsWith('MEMBERSHIP_ENDED')) return finish();
    if (snap.status === 'idle') {
      if (joining) cancel();
      return;
    }
    if (snap.roomCode !== roomCode) return cancel();
    joining = true;
    if (confirmed && snap.isHost) finish();
  });
  let ownerTimer: ReturnType<typeof setTimeout> | undefined;
  const stopCheckpoint = mp.onAuthoritativeCheckpoint((checkpoint) => {
    if (confirmed || checkpoint.roomId !== roomId || !checkpoint.members.some((member) =>
      member.peerId === mp.getSelfPeerId() && member.publicPlayerId === roomPlayerId &&
      member.isOnline && member.isVerifiedIdentity)) return;
    confirmed = true;
    if (checkpoint.originalHostPublicId === roomPlayerId && !mp.getSnapshot().isHost) {
      // The signed handover may still replace the roster. Wait before issuing SEAT_UPDATE.
      ownerTimer = setTimeout(finish, 4000);
    } else finish();
  });
  try {
    const initial = await mp.joinRoomByCode(roomCode, {
      resumeRoomId: roomId,
      initialRoomMeta: {
        arenaId: saved.arenaId, venueId: saved.venueId, roomName: saved.roomName, hasPassword: saved.hasPassword,
      },
    });
    if (initial.status === 'idle') return;
    await done;
    if (cancelled || !ownsResumeSession()) return;
    const latest = mp.getSnapshot();
    if (!confirmed || latest.status !== 'connected' || latest.roomId !== roomId) {
      if (latest.roomCode === roomCode) await mp.leaveRoom();
      if (useAppStore.getState().screen === 'arena') store.setScreen('lobby');
      return;
    }
    const robotId = saved.selectedRobotId;
    if (saved.selectedTeam === 'spectator' || !robotId || useAppStore.getState().selectedRobotId > 0) return;
    if (!isRobotSeatAvailableInArena(latest.arenaId, robotId, latest.rules)) {
      store.pushToast('info', '上次的席位在当前赛场不可用，已进入观战');
      return;
    }
    await store.commands.switchPlayerRobot?.({
      team: saved.selectedTeam, robotId, profileId: saved.selectedProfileId, controlSource: saved.controlSource,
    });
    const current = useAppStore.getState();
    if (current.currentRoom?.roomId === roomId && current.selectedRobotId === robotId) {
      current.commands.selectCameraMode?.(saved.cameraMode);
    }
  } catch (err) {
    if (cancelled) return;
    if (mp.getSnapshot().roomCode === roomCode) await mp.leaveRoom();
    store.setScreen('lobby');
    store.pushToast('warning', err instanceof Error && err.message === 'JOIN_REJECTED_WRONG_PASSWORD'
      ? '请重新输入房间密码' : '未能恢复上次的房间，请重新加入');
  } finally {
    signal.removeEventListener('abort', cancel);
    clearTimeout(ownerTimer);
    stopCheckpoint();
    stopRoom();
    stopNavigation();
  }
}
