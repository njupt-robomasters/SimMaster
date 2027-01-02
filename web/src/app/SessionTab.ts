import type { UnifiedMultiplayerManager } from '@/net/UnifiedMultiplayerManager';

export {
  RESUME_STORAGE_KEY,
  SESSION_STORAGE_KEY,
  claimSessionTab,
  detectNavigationType,
  isReloadNavigation,
  ownsResumeSession,
} from '@/platform/SessionStorage';

type ExitSource = Pick<UnifiedMultiplayerManager, 'getSnapshot' | 'getSelfPeerId' | 'subscribe' | 'dispose'>;

/** Web browsers own the native prompt. No async resignation is inferred from pagehide. */
export function bindRoomUnloadGuard(source: ExitSource, lifetime: AbortSignal, prompt = true): void {
  if (typeof window === 'undefined' || lifetime.aborted) return;
  let attached = false;
  const warn = (event: BeforeUnloadEvent) => {
    event.preventDefault();
    event.returnValue = true;
  };
  const update = (room: ReturnType<ExitSource['getSnapshot']>) => {
    const self = room.roomCode && room.members.find(m => m.uid === source.getSelfPeerId());
    const costly = prompt && !!(self && self.isVerifiedIdentity && (self.uid === room.hostUid ||
      self.isAdmin || (self.role === 0 && self.robotId > 0)));
    if (costly === attached) return;
    attached = costly;
    if (costly) window.addEventListener('beforeunload', warn);
    else window.removeEventListener('beforeunload', warn);
  };
  const unsubscribe = source.subscribe(update);
  const stop = () => {
    unsubscribe();
    window.removeEventListener('beforeunload', warn);
    window.removeEventListener('pagehide', close);
    lifetime.removeEventListener('abort', stop);
  };
  const close = () => {
    stop();
    // Close the links synchronously without sending a voluntary seat release on refresh.
    void source.dispose();
  };
  update(source.getSnapshot());
  lifetime.addEventListener('abort', stop, { once: true });
  window.addEventListener('pagehide', close, { once: true });
}
