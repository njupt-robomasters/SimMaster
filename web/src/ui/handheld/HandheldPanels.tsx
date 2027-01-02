import type { ReactNode } from 'react';
import { Gavel } from 'lucide-react';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import { HandheldFrame } from '@/ui/common/HandheldFrame';
import { ArenaEscConfirmModal } from '@/ui/settings/ArenaEscConfirmModal';

export function HandheldReferee({ children, onClose }: { children: ReactNode; onClose: () => void }) {
  const en = useI18n().language === 'en-US';
  return (
    <HandheldFrame panel="referee" icon={Gavel} title={en ? 'Match controls' : '裁判操作'} onClose={onClose}>
      <div className="sm-handheld-scroll flex flex-col" data-handheld-sheet="referee">
        {children}
      </div>
    </HandheldFrame>
  );
}

export function HandheldExitConfirm({
  onClose,
  onReturnToLobby,
}: {
  onClose: () => void;
  onReturnToLobby?: () => void;
}) {
  const currentRoom = useAppStore((s) => s.currentRoom);
  const roomMembers = useAppStore((s) => s.roomMembers);
  const hostUid = useAppStore((s) => s.hostUid);
  const identity = useAppStore((s) => s.identity);
  const localPlayerId = identity?.publicPlayerId;
  const isHost = Boolean(currentRoom && hostUid && hostUid === localPlayerId);
  const hasOtherMembers =
    roomMembers.length > 0
      ? roomMembers.some((member) => !localPlayerId || member.uid !== localPlayerId)
      : (currentRoom?.memberCount ?? 1) > 1;

  return (
    <ArenaEscConfirmModal
      isHost={isHost}
      hasOtherMembers={hasOtherMembers}
      onCancel={onClose}
      onConfirm={() => {
        onClose();
        if (onReturnToLobby) {
          onReturnToLobby();
          return;
        }
        const st = useAppStore.getState();
        if (st.commands.leaveToMenu) void st.commands.leaveToMenu();
        else st.setScreen('menu');
      }}
    />
  );
}
