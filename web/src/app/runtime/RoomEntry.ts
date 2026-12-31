import type { UnifiedMultiplayerManager } from '@/net';
import { useAppStore } from '@/store';

/** Only user-initiated joins own an entry. Reconnects and live map changes still follow room updates. */
const pending = new WeakMap<UnifiedMultiplayerManager, object>();

export function isRoomEntryPending(manager: UnifiedMultiplayerManager): boolean {
  return pending.has(manager);
}

export function beginRoomEntry(manager: UnifiedMultiplayerManager) {
  const token = {};
  pending.set(manager, token);
  const screen = useAppStore.getState().screen;
  let cancelled = false;
  let roomCode: string | null | undefined;
  const unsubscribe = useAppStore.subscribe(state => {
    if (cancelled || pending.get(manager) !== token || state.screen === screen || state.screen !== 'menu') return;
    cancelled = true;
    if (manager.getSnapshot().status === 'joining') void manager.leaveRoom();
  });
  return {
    accept(code: string | null | undefined) {
      roomCode = code;
      return !cancelled && pending.get(manager) === token;
    },
    async finish() {
      unsubscribe();
      if (pending.get(manager) !== token) return;
      try {
        // If the player backed out or the entry load failed, leave only this pending room.
        if (!roomCode || useAppStore.getState().screen === 'arena') return;
        if (manager.getSnapshot().roomCode === roomCode) await manager.leaveRoom();
      } finally {
        if (pending.get(manager) === token) pending.delete(manager);
      }
    },
  };
}
