import React from 'react';
import type { MatchRobotSnapshot, MatchSnapshot } from '@/contracts';
import type { ArenaHudMemberInfo } from '../hudTypes';
import { formatRttMs, type RosterSlotMeta } from '../hudUtils';
import type { AnchorPos } from './scoreboardHelpers';
import {
  RoundEditorPopup,
  ValueEditorPopup,
  type RoundEditorState,
  type ValueEditorState,
} from './ScoreboardInlineEditors';
import {
  RobotPrecisionRefereeMenu,
  type RobotContextMenuState,
} from './RobotPrecisionRefereeMenu';

export type { RoundEditorState, ValueEditorState } from './ScoreboardInlineEditors';
export type { RobotContextMenuState } from './RobotPrecisionRefereeMenu';

export interface HoverPopoverState {
  meta: RosterSlotMeta;
  pos: AnchorPos;
}

export interface ScoreboardPopoversProps {
  snapshot: MatchSnapshot;
  membersByRobotId?: ReadonlyMap<number, ArenaHudMemberInfo>;
  canManageRoom?: boolean;
  /** Strict hover inspection gate: true ONLY for Solo, Host/ActingHost/Admin, or Spectator. */
  canInspectRobotHover?: boolean;
  localRobotId?: number | null;
  hoverInfo: HoverPopoverState | null;
  ctxMenu: RobotContextMenuState | null;
  valEditor: ValueEditorState | null;
  roundEditor: RoundEditorState | null;
  onCloseCtxMenu: () => void;
  onCloseValEditor: () => void;
  onCloseRoundEditor: () => void;
  onValDraftChange: (draft: string) => void;
  onCommitValEditor: (closeAfter: boolean, overrideVal?: number) => void;
  onRoundEditorChange: (updater: (prev: RoundEditorState | null) => RoundEditorState | null) => void;
  onCommitRoundEditor: () => void;
  onRefereeAction?: (action: string, targetRobotId?: number, value?: number) => void;
  onMemberAction?: (action: 'toggle-admin' | 'kick', robotId: number) => void;
}

/** Renders the active scoreboard popover (hover detail, Host/Admin precision referee menu, value editor, or round editor). */
export function ScoreboardPopovers({
  snapshot,
  membersByRobotId,
  canManageRoom = true,
  canInspectRobotHover,
  localRobotId = null,
  hoverInfo,
  ctxMenu,
  valEditor,
  roundEditor,
  onCloseCtxMenu,
  onCloseValEditor,
  onCloseRoundEditor,
  onValDraftChange,
  onCommitValEditor,
  onRoundEditorChange,
  onCommitRoundEditor,
  onRefereeAction,
  onMemberAction,
}: ScoreboardPopoversProps) {
  const resolvedCanInspectHover =
    canInspectRobotHover ??
    (canManageRoom || localRobotId === null || localRobotId <= 0);
  const hoveredUnit = hoverInfo
    ? snapshot.robots.find((r) => r.robotId === hoverInfo.meta.robotId)
    : undefined;
  const hoveredMember = hoverInfo ? membersByRobotId?.get(hoverInfo.meta.robotId) : undefined;

  const ctxUnit = ctxMenu
    ? snapshot.robots.find((r) => r.robotId === ctxMenu.meta.robotId)
    : undefined;
  const ctxMember = ctxMenu ? membersByRobotId?.get(ctxMenu.meta.robotId) : undefined;

  return (
    <>
      {hoverInfo && resolvedCanInspectHover && !ctxMenu && !valEditor && !roundEditor && (
        <RobotHoverPopup hoverInfo={hoverInfo} unit={hoveredUnit} member={hoveredMember} />
      )}

      {ctxMenu && canManageRoom && (
        <RobotPrecisionRefereeMenu
          key={ctxMenu.meta.robotId}
          ctxMenu={ctxMenu}
          unit={ctxUnit}
          member={ctxMember}
          localRobotId={localRobotId}
          onClose={onCloseCtxMenu}
          onRefereeAction={onRefereeAction}
          onMemberAction={onMemberAction}
        />
      )}

      {valEditor && canManageRoom && (
        <ValueEditorPopup
          snapshot={snapshot}
          valEditor={valEditor}
          onClose={onCloseValEditor}
          onDraftChange={onValDraftChange}
          onCommit={onCommitValEditor}
        />
      )}

      {roundEditor && canManageRoom && (
        <RoundEditorPopup
          roundEditor={roundEditor}
          onClose={onCloseRoundEditor}
          onChange={onRoundEditorChange}
          onCommit={onCommitRoundEditor}
        />
      )}
    </>
  );
}

function RobotHoverPopup({
  hoverInfo,
  unit,
  member,
}: {
  hoverInfo: HoverPopoverState;
  unit?: MatchRobotSnapshot;
  member?: ArenaHudMemberInfo;
}) {
  return (
    <div
      className="pointer-events-none fixed z-50 w-[224px] rounded-[4px] border px-2.5 py-2 shadow-xl"
      style={{
        left: hoverInfo.pos.left,
        top: hoverInfo.pos.top,
        background: 'rgba(12, 18, 29, 0.96)',
        borderColor: 'rgba(122, 160, 196, 0.45)',
      }}
      data-robot-hover-popup
    >
      <div className="flex items-center justify-between gap-2">
        <span className="truncate text-[11.5px] font-bold text-[#F2F7FC]">
          {hoverInfo.meta.fullLabel}
          {hoverInfo.meta.supportsLevel && unit && !unit.hasCustomPerformanceOverride
            ? ` · Lv.${unit.level}`
            : ''}
        </span>
        {unit && (
          <span className="shrink-0 font-mono text-[10.8px] text-[#A2B7CE]">
            {unit.hp}/{unit.maxHp}
            {unit.ammoRemaining !== undefined ? ` · ${unit.ammoRemaining}发` : ''}
          </span>
        )}
      </div>
      <div className="mt-1 flex items-center justify-between gap-2 text-[11px]">
        <span
          className="truncate"
          style={{
            color: member?.isOnline ? '#7CE6FC' : unit ? '#F4A261' : '#8B9AAC',
          }}
        >
          {member?.isOnline
            ? `${member.displayName}${member.isHost ? ' ★房主' : member.isAdmin ? ' ◆管理' : ''}`
            : unit
              ? unit.isOnline
                ? '在线战车'
                : unit.hasParticipated === false
                  ? '未参战'
                  : '离线'
              : '未参战'}
          {unit && unit.yellowCards > 0 ? ` · 黄牌 ${unit.yellowCards}/3` : ''}
          {unit?.isRedCardEjected ? ' · 罚下' : ''}
        </span>
        {member?.isOnline && member.rttMs !== undefined && (
          <span
            className="shrink-0 font-mono text-[10.8px] font-semibold"
            style={{ color: member.rttMs >= 100 ? '#F4A261' : '#36D97C' }}
          >
            {formatRttMs(member.rttMs)}
          </span>
        )}
      </div>
      {unit && (
        <div className="mt-1 flex items-center justify-between border-t border-slate-700/60 pt-1 font-mono text-[10px] text-slate-400">
          <span>
            功率 {Math.round(unit.chassisPowerWatts)}/{Math.round(unit.chassisPowerLimitWatts)}W
          </span>
          <span>
            热量 {Math.round(unit.currentHeat)}/{unit.heatLimit}
          </span>
        </div>
      )}
    </div>
  );
}
