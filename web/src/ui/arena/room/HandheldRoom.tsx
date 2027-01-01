import { Check, Copy, UsersRound } from 'lucide-react';
import type { ReactNode } from 'react';
import { useI18n } from '@/i18n';
import { HandheldFrame } from '@/ui/common/HandheldFrame';

interface HandheldRoomProps {
  title: string;
  roomCode?: string;
  copied: boolean;
  onCopy: () => void;
  onClose: () => void;
  children: ReactNode;
}

export function HandheldRoom({ title, roomCode, copied, onCopy, onClose, children }: HandheldRoomProps) {
  const { language } = useI18n();
  const copyLabel = language === 'en-US' ? 'Copy room code' : '复制房间号';
  const copy = roomCode && (
    <button type="button" className="sm-handheld-action font-mono text-[#7CE6FC]"
      data-capsule-room-code onClick={onCopy} aria-label={copyLabel + ' ' + roomCode}>
      #{roomCode}
      {copied ? <Check size={16} className="text-[#36D97C]" /> : <Copy size={16} />}
    </button>
  );
  return (
    <HandheldFrame panel="room" icon={UsersRound} title={title} actions={copy} onClose={onClose}>
      <div data-hud-room-panel data-room-popover className="flex min-h-0 flex-1 flex-col">
        {children}
      </div>
    </HandheldFrame>
  );
}
