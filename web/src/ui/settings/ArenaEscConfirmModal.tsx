import { AlertTriangle, LogOut } from 'lucide-react';
import { useI18n } from '@/i18n';
import { useMobileArena } from '@/mobileArena';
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
  const { language, t } = useI18n();
  const handheld = useMobileArena();
  const en = handheld && language === 'en-US';
  const title = en ? 'Main menu' : '返回主菜单';
  const showHostHandoverWarning = isHost && hasOtherMembers;
  return (
    <div
      className="pointer-events-auto fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#05080E]/74 backdrop-blur-sm select-none"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      data-handheld-exit-confirm={handheld || undefined}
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
            <h2 className="text-[15px] font-bold tracking-wide text-[#F1F6FC]">{title}</h2>
          </div>
          {!handheld && <span className="px-1.5 py-0.5 rounded-[2px] border border-[#304865] bg-[#0B1321] font-mono text-[10px] text-[#8DA6C2]">
            ESC 返回赛场
          </span>}
        </div>

        {/* Concise Confirmation Body */}
        <p
          className={`text-[13px] leading-relaxed ${
            showHostHandoverWarning ? 'text-[#FFE0B5]' : 'text-[#C5D8EC]'
          }`}
          data-arena-esc-message
        >
          {showHostHandoverWarning
            ? en ? 'Return to the main menu and transfer hosting to another member?' : '确认返回主菜单？退出后房主权限将移交其他成员。'
            : isHost
              ? en ? 'You are the last member. Close the room and return to the main menu?' : '确认返回主菜单？当前房间仅您一人，退出后将关闭房间。'
              : en ? 'Leave the arena and return to the main menu?' : '确认离开当前赛场并返回主菜单？'}
        </p>

        {/* Actions */}
        <div className="flex items-center justify-end gap-2.5 pt-1">
          <TacticalActionBtn
            variant="ghost"
            className="min-w-[88px] py-2"
            onClick={onCancel}
            data-arena-esc-cancel
          >
            {handheld ? t('web.common.cancel') : '取消'}
          </TacticalActionBtn>
          <TacticalActionBtn
            variant={showHostHandoverWarning ? 'amber' : 'primary'}
            className="min-w-[104px] py-2"
            onClick={onConfirm}
            data-arena-esc-confirm
          >
            {en ? 'Leave' : '确认返回'}
          </TacticalActionBtn>
        </div>
      </ArenaChamferFrame>
    </div>
  );
}
