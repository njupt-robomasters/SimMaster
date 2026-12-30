import React from 'react';
import { Check, Copy } from 'lucide-react';
import { useI18n } from '@/i18n';
import { SM_THEME } from '../arenaTheme';
import { RoomAuthorityBadge } from './RoomAuthorityBadge';

export interface RoomCapsuleTriggerProps {
  expanded: boolean;
  canManageRoom: boolean;
  hasRoom: boolean;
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
  const isConnectingBadge = roleBadgeText === '连接中…';
  const isErrorBadge = roleBadgeText === '未连接';
  const roleBadgeColor = isErrorBadge ? '#FCA5A5'
    : isConnectingBadge ? SM_THEME.blueBright
      : SM_THEME.roomMember;
  const statusDotColor = isErrorBadge
    ? SM_THEME.red
    : hasRoom && !isConnectingBadge ? SM_THEME.greenBright : SM_THEME.blue;

  return (
    <div
      role="button"
      aria-label={label}
      aria-expanded={expanded}
      tabIndex={0}
      onClick={onToggle}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onToggle(); } }}
      className="pointer-events-auto min-w-[172px] px-2.5 py-[5px] rounded-[6px] flex items-center justify-between gap-2.5 cursor-pointer transition-colors"
      style={{
        backgroundColor: expanded ? 'rgba(17, 38, 56, 0.92)' : 'rgba(9, 15, 25, 0.80)',
        border: `1px solid ${expanded ? '#00D4FF' : 'rgba(64, 114, 158, 0.50)'}`,
        boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.06)',
      }}
      title="房间成员、设置与出生排布"
      data-room-capsule-trigger
    >
      <div className="flex flex-col gap-[2px] min-w-0">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="w-[6px] h-[6px] rounded-full shrink-0" style={{ backgroundColor: statusDotColor }} />
          <span className="text-[11.5px] leading-none font-semibold text-[#EFF5FC] truncate max-w-[164px]">{capsuleTitle}</span>
          {roomCode && (
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); onCopyCode(); }}
              title="点击复制房间号"
              data-capsule-room-code
              className="inline-flex items-center gap-0.5 text-[10px] leading-none font-mono font-semibold text-[#7CE6FC] hover:text-white cursor-pointer shrink-0"
            >
              <span className="leading-none">#{roomCode}</span>
              {copiedKey === 'capsule' ? <Check className="w-2.5 h-2.5 text-[#36D97C]" /> : <Copy className="w-2.5 h-2.5 opacity-80" />}
            </button>
          )}
        </div>
        <div className="flex items-center gap-1.5 pl-3 text-[10.5px] text-[#B8CCE0]">
          <span>{t('hud.PlayersWatching', playerCount, specCount)}</span>
          {hasRoom && (
            <>
              <span className="text-[#58708C]">·</span>
              {canManageRoom && !isErrorBadge && !isConnectingBadge
                ? <RoomAuthorityBadge data-capsule-role-badge>{roleBadgeText}</RoomAuthorityBadge>
                : <span data-capsule-role-badge className="font-medium" style={{ color: roleBadgeColor }}>{roleBadgeText}</span>}
            </>
          )}
        </div>
      </div>
      <span className="text-[12px] font-bold text-[#95B2CE] shrink-0">{expanded ? '▴' : '▾'}</span>
    </div>
  );
}
