import { Check, Copy } from 'lucide-react';
import { useI18n } from '@/i18n';
import { SM_THEME } from '../arenaTheme';
import { RoomAuthorityBadge } from './RoomAuthorityBadge';

export type RoomCapsuleConnectionStatus = 'solo' | 'connected' | 'connecting' | 'error';

export interface RoomCapsuleTriggerProps {
  expanded: boolean;
  canManageRoom: boolean;
  hasRoom: boolean;
  connectionStatus?: RoomCapsuleConnectionStatus;
  capsuleTitle: string;
  roomCode?: string;
  copiedKey: string | null;
  playerCount: number;
  specCount: number;
  roleBadgeText: string;
  onToggle: () => void;
  onCopyCode: () => void;
}

export function RoomCapsuleTrigger({
  expanded,
  canManageRoom,
  hasRoom,
  connectionStatus,
  capsuleTitle,
  roomCode,
  copiedKey,
  playerCount,
  specCount,
  roleBadgeText,
  onToggle,
  onCopyCode,
}: RoomCapsuleTriggerProps) {
  const { t } = useI18n();
  const label = [
    capsuleTitle,
    roomCode && `#${roomCode}`,
    t('hud.TotalPlayersWatching', playerCount + specCount, playerCount, specCount),
    hasRoom && roleBadgeText,
  ].filter(Boolean).join(' · ');
  const resolvedStatus: RoomCapsuleConnectionStatus =
    connectionStatus ?? (hasRoom ? 'connected' : 'solo');
  const isConnecting = resolvedStatus === 'connecting';
  const isError = resolvedStatus === 'error';
  const roleBadgeColor = isError ? '#FCA5A5'
    : isConnecting ? SM_THEME.blueBright
      : SM_THEME.roomMember;
  const statusDotColor = isError
    ? SM_THEME.red
    : resolvedStatus === 'connected' ? SM_THEME.greenBright : SM_THEME.blue;
  const borderColor = expanded ? '#00D4FF' : 'rgba(64, 114, 158, 0.50)';

  return (
    <div
      className="pointer-events-auto min-w-[172px] rounded-[6px] flex items-stretch transition-colors overflow-hidden"
      style={{
        backgroundColor: expanded ? 'rgba(17, 38, 56, 0.92)' : 'rgba(9, 15, 25, 0.80)',
        border: `1px solid ${borderColor}`,
        boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.06)',
      }}
      data-room-capsule
    >
      <button
        type="button"
        aria-label={label}
        aria-expanded={expanded}
        onClick={onToggle}
        className="flex-1 min-w-0 px-2.5 py-[5px] flex items-center justify-between gap-2.5 text-left cursor-pointer bg-transparent border-0"
        style={{ borderColor }}
        title={t('web.roomPanel.capsuleTooltip')}
        data-room-capsule-trigger
      >
        <div className="flex flex-col gap-[2px] min-w-0">
          <div className="flex items-center gap-1.5 min-w-0">
            <span className="w-[6px] h-[6px] rounded-full shrink-0" style={{ backgroundColor: statusDotColor }} />
            <span className="text-[11.5px] leading-none font-semibold text-[#EFF5FC] truncate max-w-[164px]">{capsuleTitle}</span>
          </div>
          <div className="flex items-center gap-1.5 pl-3 text-[10.5px] text-[#B8CCE0]">
            <span>{t('hud.PlayersWatching', playerCount, specCount)}</span>
            {hasRoom && (
              <>
                <span className="text-[#58708C]">·</span>
                {canManageRoom && !isError && !isConnecting
                  ? <RoomAuthorityBadge data-capsule-role-badge>{roleBadgeText}</RoomAuthorityBadge>
                  : <span data-capsule-role-badge className="font-medium" style={{ color: roleBadgeColor }}>{roleBadgeText}</span>}
              </>
            )}
          </div>
        </div>
        <span className="text-[12px] font-bold text-[#95B2CE] shrink-0">{expanded ? '▴' : '▾'}</span>
      </button>
      {roomCode && (
        <button
          type="button"
          onClick={onCopyCode}
          title={t('web.roomPanel.clickCopyRoomCode')}
          aria-label={t('web.roomPanel.copyRoomCodeAria', roomCode)}
          data-capsule-room-code
          className="px-2 border-l border-[#2B4C70]/75 inline-flex items-center gap-1 text-[10px] leading-none font-mono font-semibold text-[#7CE6FC] hover:text-white hover:bg-[#19304A]/65 cursor-pointer shrink-0 transition-colors"
        >
          <span className="leading-none">#{roomCode}</span>
          {copiedKey === 'capsule' ? <Check className="w-2.5 h-2.5 text-[#36D97C]" /> : <Copy className="w-2.5 h-2.5 opacity-80" />}
        </button>
      )}
    </div>
  );
}
