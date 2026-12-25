import React from 'react';
import { X } from 'lucide-react';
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

export type { RoundEditorState, ValueEditorState } from './ScoreboardInlineEditors';

export interface HoverPopoverState {
  meta: RosterSlotMeta;
  pos: AnchorPos;
}

export interface RobotContextMenuState {
  meta: RosterSlotMeta;
  pos: AnchorPos;
}

export interface ScoreboardPopoversProps {
  snapshot: MatchSnapshot;
  membersByRobotId?: ReadonlyMap<number, ArenaHudMemberInfo>;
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

const LEVEL_BUTTONS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] as const;

/** Renders the active scoreboard popover (hover detail, robot context menu, value editor, or round editor). */
export function ScoreboardPopovers({
  snapshot,
  membersByRobotId,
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
      {hoverInfo && !ctxMenu && !valEditor && !roundEditor && (
        <RobotHoverPopup hoverInfo={hoverInfo} unit={hoveredUnit} member={hoveredMember} />
      )}

      {ctxMenu && (
        <RobotContextMenuPopup
          ctxMenu={ctxMenu}
          unit={ctxUnit}
          member={ctxMember}
          onClose={onCloseCtxMenu}
          onRefereeAction={onRefereeAction}
          onMemberAction={onMemberAction}
        />
      )}

      {valEditor && (
        <ValueEditorPopup
          snapshot={snapshot}
          valEditor={valEditor}
          onClose={onCloseValEditor}
          onDraftChange={onValDraftChange}
          onCommit={onCommitValEditor}
        />
      )}

      {roundEditor && (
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
          {hoverInfo.meta.supportsLevel && unit ? ` · Lv.${unit.level}` : ''}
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
          <span>增益 {unit.buffs.length}</span>
        </div>
      )}
    </div>
  );
}

function RobotContextMenuPopup({
  ctxMenu,
  unit,
  member,
  onClose,
  onRefereeAction,
  onMemberAction,
}: {
  ctxMenu: RobotContextMenuState;
  unit?: MatchRobotSnapshot;
  member?: ArenaHudMemberInfo;
  onClose: () => void;
  onRefereeAction?: (action: string, targetRobotId?: number, value?: number) => void;
  onMemberAction?: (action: 'toggle-admin' | 'kick', robotId: number) => void;
}) {
  const { robotId } = ctxMenu.meta;

  return (
    <div
      className="pointer-events-auto fixed z-50 w-[244px] rounded-[4px] border p-2.5 shadow-2xl"
      style={{
        left: ctxMenu.pos.left,
        top: ctxMenu.pos.top,
        background: 'rgba(11, 17, 28, 0.97)',
        borderColor: 'rgba(0, 180, 216, 0.58)',
      }}
      data-robot-context-menu
    >
      <div className="flex items-start justify-between gap-2">
        <div>
          <div className="text-[12px] font-bold text-[#F4F8FC]">{ctxMenu.meta.fullLabel}</div>
          <div className="text-[10.5px] text-[#8FA8C6]">
            {member
              ? `玩家：${member.displayName}${member.isHost ? ' ★房主' : member.isAdmin ? ' ◆管理' : ''}`
              : unit
                ? unit.isOnline
                  ? '状态：在线'
                  : '离线（保留场上车体）'
                : '玩家：未上场'}
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rounded p-0.5 text-[#95ABC6] hover:bg-slate-800 hover:text-white"
          aria-label="关闭菜单"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Penalty and revive controls */}
      <div className="mt-2 grid grid-cols-3 gap-1.5">
        <button
          type="button"
          disabled={unit?.isRedCardEjected}
          onClick={() => onRefereeAction?.('yellow-card', robotId)}
          className="rounded-[3px] border border-[#8F6A2E] bg-[#5C431C] py-1 text-[10.8px] font-bold text-[#E8C37D] hover:brightness-110 disabled:opacity-40"
        >
          {unit && unit.yellowCards > 0 ? `黄牌 (${unit.yellowCards}/3)` : '黄牌 5s'}
        </button>
        <button
          type="button"
          disabled={unit?.isRedCardEjected}
          onClick={() => onRefereeAction?.('red-card', robotId)}
          className="rounded-[3px] bg-[#E03B34] py-1 text-[10.8px] font-bold text-white hover:brightness-110 disabled:opacity-40"
        >
          红牌罚下
        </button>
        <button
          type="button"
          onClick={() => onRefereeAction?.('revive', robotId)}
          className="rounded-[3px] bg-[#F2F5F8] py-1 text-[10.8px] font-bold text-[#151922] hover:brightness-95"
        >
          复活
        </button>
      </div>

      {/* Quick HP actions */}
      <div className="mt-1.5 grid grid-cols-2 gap-1.5">
        <button
          type="button"
          onClick={() => onRefereeAction?.('damage', robotId, 50)}
          className="rounded-[3px] border border-rose-500/45 bg-rose-950/60 py-1 text-[10.5px] font-semibold text-rose-200 hover:bg-rose-900/60"
        >
          扣血 -50
        </button>
        <button
          type="button"
          onClick={() => onRefereeAction?.('full-hp', robotId, unit?.maxHp ?? 200)}
          className="rounded-[3px] border border-emerald-500/45 bg-emerald-950/60 py-1 text-[10.5px] font-semibold text-emerald-200 hover:bg-emerald-900/60"
        >
          满血
        </button>
      </div>

      {/* Level 1-10 quick controls */}
      {ctxMenu.meta.supportsLevel && (
        <div className="mt-2 space-y-1.5 border-t border-[#253852] pt-2">
          <div className="flex items-center justify-between">
            <span className="text-[10.5px] text-[#9FB6CF]">修改等级 (1–10)</span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => onRefereeAction?.('set-level', robotId, Math.max(1, (unit?.level ?? 1) - 1))}
                className="flex h-6 w-6 items-center justify-center rounded-[3px] border border-[#3B5270] bg-[#223146] text-xs font-bold text-[#E4EEF8]"
              >
                −
              </button>
              <span className="font-mono text-[11px] font-bold text-[#F4C461]">
                Lv.{unit?.level ?? 1}
              </span>
              <button
                type="button"
                onClick={() => onRefereeAction?.('set-level', robotId, Math.min(10, (unit?.level ?? 1) + 1))}
                className="flex h-6 w-6 items-center justify-center rounded-[3px] border border-[#3B5270] bg-[#223146] text-xs font-bold text-[#E4EEF8]"
              >
                +
              </button>
            </div>
          </div>
          <div className="grid grid-cols-5 gap-1">
            {LEVEL_BUTTONS.map((lv) => (
              <button
                key={lv}
                type="button"
                onClick={() => onRefereeAction?.('set-level', robotId, lv)}
                className="rounded-[2px] border border-[#364D6B] bg-[#1D2A3C] py-0.5 font-mono text-[10px] font-bold text-[#DCE8F5] hover:border-amber-300/70 hover:text-amber-200"
              >
                {lv}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Room member management */}
      {(member || onMemberAction) && (
        <div className="mt-2 space-y-1.5 border-t border-[#253852] pt-2">
          <button
            type="button"
            onClick={() => {
              onMemberAction?.('toggle-admin', robotId);
              onClose();
            }}
            className="w-full rounded-[3px] border border-[#8F6A2E] bg-[#3B2E1A] py-1 text-[10.8px] font-semibold text-[#E8C37D] hover:brightness-110"
          >
            {member?.isAdmin ? '撤销管理员' : '设为管理员'}
          </button>
          <button
            type="button"
            onClick={() => {
              onMemberAction?.('kick', robotId);
              onClose();
            }}
            className="w-full rounded-[3px] border border-[#D9424A] border-l-[3px] bg-[#2B313B] py-1 text-[10.8px] font-semibold text-[#F2F5F8] hover:brightness-110"
          >
            踢出战车
          </button>
        </div>
      )}
    </div>
  );
}
