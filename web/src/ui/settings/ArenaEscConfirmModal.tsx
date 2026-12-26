import React from 'react';
import { AlertTriangle, LogOut } from 'lucide-react';
import { ArenaChamferFrame, SM_THEME, TacticalActionBtn } from '@/ui/arena/arenaTheme';

export interface ArenaEscConfirmModalProps {
  /** True when the local player is currently the authoritative multiplayer host */
  isHost: boolean;
  /** True when there is at least one other member in the room to receive host ownership */
  hasOtherMembers?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * Ultra-lean centered ESC confirmation modal inside Arena / Room.
 * Pressing ESC again dismisses the modal and returns smoothly to the arena.
 */
export function ArenaEscConfirmModal({
  isHost,
  hasOtherMembers = true,
  onConfirm,
  onCancel,
}: ArenaEscConfirmModalProps) {
  const showHostHandoverWarning = isHost && hasOtherMembers;
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#05080E]/74 backdrop-blur-sm select-none"
      role="dialog"
      aria-modal="true"
      aria-label="返回主菜单"
      data-arena-esc-modal
      data-settings-overlay
      onClick={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <ArenaChamferFrame
        cutSize={12}
        accentEdge="top"
        accentColor={showHostHandoverWarning ? SM_THEME.amber : SM_THEME.blue}
        showBrackets
        surfaceColor="rgba(11, 18, 31, 0.96)"
        borderColor="#3D597A"
        className="w-[388px] max-w-[92vw] p-5 space-y-4"
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-2 pb-2.5 border-b border-[#243852]">
          <div className="flex items-center gap-2">
            {showHostHandoverWarning ? (
              <AlertTriangle className="w-4 h-4 text-[#F4A261] shrink-0" />
            ) : (
              <LogOut className="w-4 h-4 text-[#00B4D8] shrink-0" />
            )}
            <h2 className="text-[15px] font-bold tracking-wide text-[#F1F6FC]">返回主菜单</h2>
          </div>
          <span className="px-1.5 py-0.5 rounded-[2px] border border-[#304865] bg-[#0B1321] font-mono text-[10px] text-[#8DA6C2]">
            ESC 返回赛场
          </span>
        </div>

        {/* Concise Confirmation Body */}
        <p
          className={`text-[13px] leading-relaxed ${
            showHostHandoverWarning ? 'text-[#FFE0B5]' : 'text-[#C5D8EC]'
          }`}
          data-arena-esc-message
        >
          {showHostHandoverWarning
            ? '确认返回主菜单？退出后房主权限将移交其他成员。'
            : isHost
              ? '确认返回主菜单？当前房间仅您一人，退出后将关闭房间。'
              : '确认离开当前赛场并返回主菜单？'}
        </p>

        {/* Actions */}
        <div className="flex items-center justify-end gap-2.5 pt-1">
          <TacticalActionBtn
            variant="ghost"
            className="min-w-[88px] py-2"
            onClick={onCancel}
            data-arena-esc-cancel
          >
            取消
          </TacticalActionBtn>
          <TacticalActionBtn
            variant={showHostHandoverWarning ? 'amber' : 'primary'}
            className="min-w-[104px] py-2"
            onClick={onConfirm}
            data-arena-esc-confirm
          >
            确认返回
          </TacticalActionBtn>
        </div>
      </ArenaChamferFrame>
    </div>
  );
}
