import type { DesktopRoomExitBridge, DesktopRoomExitRequest } from '@/contracts/DesktopBridge';
import { offlineLogger } from '@/logging';
import { useAppStore } from '@/store';
import { getDesktopBridge } from './PlatformShellAdapter';

export interface DesktopRoomExitPrompt {
  reason: DesktopRoomExitRequest['reason'];
  leaving: boolean;
  cancel: () => void;
  confirm: () => Promise<void>;
}

/** Only room presence crosses IPC. The renderer owns the authenticated leave and handoff. */
export function bindDesktopRoomExit(
  show: (prompt: DesktopRoomExitPrompt | null) => void,
  bridge: DesktopRoomExitBridge | undefined = getDesktopBridge(),
): () => void {
  const { setRoomActive, onRoomExitRequest, replyRoomExit } = bridge ?? {};
  if (!setRoomActive || !onRoomExitRequest || !replyRoomExit) return () => {};

  const unsubscribe = onRoomExitRequest(({ id, reason }) => {
    const roomCode = useAppStore.getState().currentRoom?.roomCode;
    if (!roomCode) {
      replyRoomExit(id, 'left');
      return;
    }
    let decided = false;
    const prompt: DesktopRoomExitPrompt = {
      reason,
      leaving: false,
      cancel() {
        if (decided) return;
        decided = true;
        replyRoomExit(id, 'cancel');
        show(null);
      },
      async confirm() {
        if (decided) return;
        const { currentRoom, commands } = useAppStore.getState();
        if (currentRoom && currentRoom.roomCode !== roomCode) return prompt.cancel();
        decided = true;
        show({ ...prompt, leaving: true });
        replyRoomExit(id, 'leaving');
        try {
          if (currentRoom) await commands.leaveRoom?.();
          replyRoomExit(id, 'left');
        } catch (error) {
          offlineLogger.error('ROOM', 'Desktop leave failed', error);
          replyRoomExit(id, 'failed');
        } finally {
          show(null);
        }
      },
    };
    show(prompt);
  });

  setRoomActive(Boolean(useAppStore.getState().currentRoom?.roomCode));
  const unwatch = useAppStore.subscribe((state, previous) => {
    if (state.currentRoom?.roomCode !== previous.currentRoom?.roomCode) {
      setRoomActive(Boolean(state.currentRoom?.roomCode));
    }
  });
  return () => {
    unwatch();
    unsubscribe();
    setRoomActive(false);
  };
}
