import type { PersistedSessionState } from '@/contracts/SessionPersistenceTypes';
import { createLanguageTranslator } from '@/i18n';
import { localizeRuntimeError } from '@/i18n/localizeRuntimeError';
import type { UnifiedMultiplayerManager } from '@/net';
import { useAppStore } from '@/store';
import { ownsResumeSession } from '../SessionTab';

type ReloadState = Pick<PersistedSessionState, 'roomCode' | 'pwdHash' | 'cameraMode'>;

/** The normal JOIN applies a verified seat via the same store subscription as a new tab. */
export async function resumeRoom(mp: UnifiedMultiplayerManager, saved: ReloadState, signal: AbortSignal): Promise<void> {
  if (signal.aborted || !ownsResumeSession()) return;
  const { roomCode, pwdHash } = saved;
  const store = useAppStore.getState();
  if (!roomCode || pwdHash === undefined || !mp.getActiveIdentity()) {
    store.setScreen('lobby');
    return;
  }

  let cancelled = false;
  const stop = useAppStore.subscribe(state => {
    if (cancelled || state.screen === 'arena') return;
    cancelled = true;
    const room = mp.getSnapshot();
    if (room.status === 'joining' && room.roomCode === roomCode) void mp.leaveRoom();
  });
  const active = () => !signal.aborted && !cancelled && ownsResumeSession();
  try {
    await mp.joinRoomByCode(roomCode, { pwdHash });
    const room = mp.getSnapshot();
    if (!active() || room.roomCode !== roomCode || (room.status !== 'connected' && room.status !== 'hosting')) return;
    const seat = room.members.find(m => m.uid === mp.getSelfPeerId() && m.isOnline && m.isVerifiedIdentity);
    if (!seat) return;
    const driving = seat.role === 0 && seat.robotId > 0;
    if (!driving && saved.cameraMode < 3) return;
    store.commands.selectCameraMode?.(saved.cameraMode);
    // The model may still be loading. TransferredSeat applies this choice when the body attaches.
    if (driving && useAppStore.getState().cameraMode !== saved.cameraMode) store.setCameraMode(saved.cameraMode);
  } catch (error) {
    const { connectionNotice, lastError } = mp.getSnapshot();
    if (!active() || connectionNotice?.blocking) return;
    store.setScreen('lobby');
    // The store subscription has already surfaced any protocol rejection.
    if (!lastError) {
      const t = createLanguageTranslator(store.language);
      store.pushToast('warning', localizeRuntimeError(error, t('web.roomToast.resumeFailed'), store.language));
    }
  } finally {
    stop();
  }
}
