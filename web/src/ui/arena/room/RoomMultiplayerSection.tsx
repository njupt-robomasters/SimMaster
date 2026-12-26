import React from 'react';
import { AlertTriangle } from 'lucide-react';
import type { RoomDirectoryEntry } from '@/contracts';
import { TacticalToggleSwitch } from '../arenaTheme';

export interface RoomMultiplayerSectionProps {
  currentRoom: RoomDirectoryEntry | null;
  canControlSession: boolean;
  enablingMultiplayer: boolean;
  allowJoin: boolean;
  publicVisible: boolean;
  otherOnlineCount: number;
  confirmLeaveSolo: boolean;
  onToggleMultiplayer: (nextEnabled: boolean) => void;
  onConfirmLeaveSolo: () => void;
  onCancelLeaveSolo: () => void;
  onUpdateRoomAccess: (patch: { allowJoin?: boolean; publicVisible?: boolean }) => void;
}

/**
 * Full-enclosed (`全包裹`) in-arena Multiplayer Room card mounted at the top of `房间设置`.
 * Lets solo players enable multiplayer seamlessly in-place, and lets hosts manage room access or return to solo.
 */
export function RoomMultiplayerSection({
  currentRoom,
  canControlSession,
  enablingMultiplayer,
  allowJoin,
  publicVisible,
  otherOnlineCount,
  confirmLeaveSolo,
  onToggleMultiplayer,
  onConfirmLeaveSolo,
  onCancelLeaveSolo,
  onUpdateRoomAccess,
}: RoomMultiplayerSectionProps) {
  const isMultiplayer = Boolean(currentRoom);

  return (
    <div
      className="p-2.5 rounded-md border border-[#2C415C] bg-[#0B1422]/90 space-y-1.5 text-xs"
      data-room-multiplayer-section
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11.5px] font-semibold text-[#EEF4FC]">联机房间</span>
        <span
          className={`px-1.5 py-[1px] rounded-[4px] border text-[9.8px] font-semibold ${
            isMultiplayer
              ? 'border-[#2ECC71]/60 bg-[#2ECC71]/16 text-[#6EE7A8]'
              : 'border-[#334B69] bg-[#101C2D]/85 text-[#9EB5CE]'
          }`}
        >
          {isMultiplayer ? '联机中' : '单机模式'}
        </span>
      </div>

      <div className="space-y-1">
        <div
          className="px-2 py-0.5 rounded-[5px] border border-[#1E3148] bg-[#0F1B2C]/75"
          data-enable-multiplayer-row
        >
          <TacticalToggleSwitch
            title="开启联机"
            compact
            showDivider={false}
            checked={isMultiplayer}
            disabled={isMultiplayer ? !canControlSession : enablingMultiplayer}
            onChange={(checked) => onToggleMultiplayer(checked)}
          />
        </div>

        {isMultiplayer && confirmLeaveSolo && (
          <div
            className="p-2 rounded-md border border-[#F4A261]/70 bg-[#3B2613]/90 space-y-1.5"
            data-confirm-solo-banner
          >
            <div className="flex items-center gap-1.5 text-[10.5px] font-semibold text-[#FFE0B5]">
              <AlertTriangle className="w-3.5 h-3.5 text-[#F4A261] shrink-0" />
              <span>当前有 {otherOnlineCount} 名成员在线，确认关闭联机并切回单机？</span>
            </div>
            <div className="flex items-center justify-end gap-1.5">
              <button
                type="button"
                onClick={onCancelLeaveSolo}
                className="px-2 py-1 rounded-[4px] border border-[#355478] bg-[#101C2D] text-[10.2px] font-semibold text-[#C8DAEE] hover:text-white cursor-pointer"
              >
                取消
              </button>
              <button
                type="button"
                onClick={onConfirmLeaveSolo}
                data-confirm-solo-btn
                className="px-2 py-1 rounded-[4px] border border-[#C93844] bg-[#36151D] text-[10.2px] font-semibold text-[#FFB2B9] hover:brightness-115 cursor-pointer"
              >
                确认切回单机
              </button>
            </div>
          </div>
        )}

        {isMultiplayer && (
          <>
            <div className="px-2 py-0.5 rounded-[5px] border border-[#1E3148] bg-[#0F1B2C]/75">
              <TacticalToggleSwitch
                title="允许新成员加入"
                compact
                showDivider={false}
                checked={allowJoin}
                disabled={!canControlSession}
                onChange={(checked) => onUpdateRoomAccess({ allowJoin: checked })}
              />
            </div>
            <div className="px-2 py-0.5 rounded-[5px] border border-[#1E3148] bg-[#0F1B2C]/75">
              <TacticalToggleSwitch
                title="在大厅公开可见"
                compact
                showDivider={false}
                checked={publicVisible}
                disabled={!canControlSession || !allowJoin}
                onChange={(checked) => onUpdateRoomAccess({ publicVisible: checked })}
              />
            </div>
          </>
        )}
      </div>
    </div>
  );
}
