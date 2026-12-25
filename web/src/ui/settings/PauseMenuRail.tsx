import React from 'react';
import type { AppScreen } from '@/store';
import { TacticalActionBtn } from '@/ui/arena/arenaTheme';

export interface PauseMenuRailProps {
  screen: AppScreen;
  expanded: boolean;
  onToggleExpanded: () => void;
  onOpenPlayerSettings: () => void;
  onLeaveToMenu: () => void;
  onClose: () => void;
}

/**
 * Stage 1 left-anchored 278px Pause Rail inside `SettingsOverlay`.
 * Arena-only actions (`战车与席位 (P)`, `返回主菜单`) are strictly gated to `screen === 'arena'`.
 */
export function PauseMenuRail({
  screen,
  expanded,
  onToggleExpanded,
  onOpenPlayerSettings,
  onLeaveToMenu,
  onClose,
}: PauseMenuRailProps) {
  return (
    <aside
      className="w-[278px] shrink-0 bg-[#090F19]/95 p-5 flex flex-col justify-between gap-4"
      data-settings-pause-rail
    >
      <div className="space-y-4">
        <div className="text-[10.5px] font-bold tracking-[2.2px] text-[#00B4D8]">
          按 ESC 返回
        </div>

        <div className="flex flex-col gap-2.5">
          {screen === 'arena' && (
            <TacticalActionBtn
              variant="ghost"
              className="w-full justify-center py-2.5"
              onClick={onOpenPlayerSettings}
            >
              战车与席位 (P)
            </TacticalActionBtn>
          )}

          <TacticalActionBtn
            variant="ghost"
            active={expanded}
            className="w-full justify-center py-2.5"
            onClick={onToggleExpanded}
            data-settings-expand-btn
          >
            <span>{expanded ? '系统设置 ▾' : '系统设置 ▸'}</span>
          </TacticalActionBtn>
        </div>
      </div>

      {screen === 'arena' ? (
        <TacticalActionBtn
          variant="danger"
          className="w-full justify-center py-2.5"
          onClick={onLeaveToMenu}
        >
          返回主菜单
        </TacticalActionBtn>
      ) : (
        <TacticalActionBtn
          variant="ghost"
          className="w-full justify-center py-2.5"
          onClick={onClose}
        >
          关闭
        </TacticalActionBtn>
      )}
    </aside>
  );
}
