import React, { useEffect, useState } from 'react';
import { RotateCcw, Crosshair, UserPlus, RefreshCw, X } from 'lucide-react';
import type { MatchRobotSnapshot } from '@/contracts';
import {
  CUSTOM_MAX_HP_MAX,
  CUSTOM_MAX_HP_MIN,
  CUSTOM_POWER_LIMIT_MAX_W,
  CUSTOM_POWER_LIMIT_MIN_W,
} from '@/sim/referee/refereeCommands';
import type { ArenaHudMemberInfo } from '../hudTypes';
import type { RosterSlotMeta } from '../hudUtils';
import type { AnchorPos } from './scoreboardHelpers';

export interface RobotContextMenuState {
  meta: RosterSlotMeta;
  pos: AnchorPos;
}

const LEVEL_BUTTONS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] as const;

export interface RobotPrecisionRefereeMenuProps {
  ctxMenu: RobotContextMenuState;
  unit?: MatchRobotSnapshot;
  member?: ArenaHudMemberInfo;
  localRobotId?: number | null;
  onClose: () => void;
  onRefereeAction?: (action: string, targetRobotId?: number, value?: number) => void;
  onMemberAction?: (action: 'toggle-admin' | 'kick', robotId: number) => void;
}

/** Host/Admin precision referee context menu for any scoreboard robot card. */
export function RobotPrecisionRefereeMenu({
  ctxMenu,
  unit,
  member,
  localRobotId = null,
  onClose,
  onRefereeAction,
  onMemberAction,
}: RobotPrecisionRefereeMenuProps) {
  const { robotId } = ctxMenu.meta;
  const maxHp = Math.max(1, unit?.maxHp ?? 200);
  const currentHp = Math.max(0, Math.min(maxHp, Math.round(unit?.hp ?? maxHp)));
  const powerLimitW = Math.round(unit?.chassisPowerLimitWatts ?? 60);
  const isEjected = Boolean(unit?.isRedCardEjected);
  const isUnpilotedOrOffline =
    !unit || !unit.isOnline || !unit.isAlive || (!member?.isOnline && robotId !== localRobotId);

  const statusText = member
    ? `${member.displayName}${member.isHost ? ' ★房主' : member.isAdmin ? ' ◆管理' : ''}`
    : !unit
      ? '未上场'
      : isEjected
        ? '已红牌罚下'
        : !unit.isOnline
          ? '离线'
          : !unit.isAlive
            ? '阵亡'
            : unit.chassisPowerWatts >= 0.5 || robotId === localRobotId
              ? '在线战车'
              : '未上线（待命）';

  return (
    <div
      className="pointer-events-auto fixed z-50 w-[276px] rounded-[4px] border p-2.5 shadow-2xl"
      style={{
        left: ctxMenu.pos.left,
        top: ctxMenu.pos.top,
        background: 'rgba(10, 16, 26, 0.97)',
        borderColor: 'rgba(0, 180, 216, 0.58)',
      }}
      data-robot-context-menu
      onContextMenu={(e) => e.preventDefault()}
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="truncate text-[12px] font-bold text-[#F4F8FC]">{ctxMenu.meta.fullLabel}</div>
          <div className="truncate text-[10.5px] text-[#8FA8C6]">{statusText}</div>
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

      {/* Precision HP / Max HP / Power Limit independent adjusters */}
      <div className="mt-2 space-y-1.5 border-t border-[#22344D] pt-2">
        <PrecisionNumericRow
          label="当前血量"
          hint={`/ ${maxHp}`}
          value={currentHp}
          min={0}
          max={maxHp}
          step={20}
          disabled={isEjected}
          dataTestId="ref-hp"
          onCommit={(val) => onRefereeAction?.('set_hp', robotId, val)}
        />
        <PrecisionNumericRow
          label="血量上限"
          hint="HP"
          value={maxHp}
          min={CUSTOM_MAX_HP_MIN}
          max={CUSTOM_MAX_HP_MAX}
          step={50}
          dataTestId="ref-max-hp"
          onCommit={(val) => onRefereeAction?.('set_max_hp', robotId, val)}
        />
        <PrecisionNumericRow
          label="底盘功率"
          hint="W"
          value={powerLimitW}
          min={CUSTOM_POWER_LIMIT_MIN_W}
          max={CUSTOM_POWER_LIMIT_MAX_W}
          step={10}
          dataTestId="ref-power-limit"
          onCommit={(val) => onRefereeAction?.('set_power_limit', robotId, val)}
        />
      </div>

      {/* Tactical spawn, reset & force-login controls */}
      <div className="mt-2 space-y-1.5 border-t border-[#22344D] pt-2">
        <div className="grid grid-cols-2 gap-1.5">
          <button
            type="button"
            data-action="teleport_spawn"
            onClick={() => onRefereeAction?.('teleport_spawn', robotId)}
            className="inline-flex items-center justify-center gap-1 rounded-[3px] border border-sky-500/45 bg-sky-950/60 py-1 text-[10.6px] font-semibold text-sky-200 hover:bg-sky-900/60"
          >
            <Crosshair className="h-3 w-3" />
            回出生点
          </button>
          <button
            type="button"
            data-action="reset_robot"
            onClick={() => onRefereeAction?.('reset_robot', robotId)}
            className="inline-flex items-center justify-center gap-1 rounded-[3px] border border-slate-500/50 bg-slate-800/80 py-1 text-[10.6px] font-semibold text-slate-100 hover:bg-slate-700/80"
          >
            <RotateCcw className="h-3 w-3" />
            重置该车
          </button>
        </div>

        {isUnpilotedOrOffline && (
          <button
            type="button"
            data-action="force_login_robot"
            onClick={() => onRefereeAction?.('force_login_robot', robotId)}
            className="inline-flex w-full items-center justify-center gap-1.5 rounded-[3px] border border-emerald-400/55 bg-emerald-950/75 py-1 text-[10.8px] font-bold text-emerald-200 hover:bg-emerald-900/70"
          >
            <UserPlus className="h-3 w-3" />
            强制上线到出生点
          </button>
        )}
      </div>

      {/* Penalty and revive controls */}
      <div className="mt-2 grid grid-cols-3 gap-1.5 border-t border-[#22344D] pt-2">
        <button
          type="button"
          disabled={isEjected}
          onClick={() => onRefereeAction?.('yellow-card', robotId)}
          className="rounded-[3px] border border-[#8F6A2E] bg-[#5C431C] py-1 text-[10.5px] font-bold text-[#E8C37D] hover:brightness-110 disabled:opacity-40"
        >
          {unit && unit.yellowCards > 0 ? `黄牌 (${unit.yellowCards}/3)` : '黄牌 5s'}
        </button>
        <button
          type="button"
          disabled={isEjected}
          onClick={() => onRefereeAction?.('red-card', robotId)}
          className="rounded-[3px] bg-[#E03B34] py-1 text-[10.5px] font-bold text-white hover:brightness-110 disabled:opacity-40"
        >
          红牌罚下
        </button>
        <button
          type="button"
          disabled={isEjected}
          onClick={() => onRefereeAction?.('revive', robotId)}
          className="rounded-[3px] bg-[#F2F5F8] py-1 text-[10.5px] font-bold text-[#151922] hover:brightness-95 disabled:opacity-40"
        >
          复活
        </button>
      </div>

      {/* Level 1-10 quick controls */}
      {ctxMenu.meta.supportsLevel && (
        <div className="mt-2 space-y-1 border-t border-[#22344D] pt-2">
          <div className="flex items-center justify-between">
            <span className="text-[10.2px] text-[#9FB6CF]">等级 (1–10)</span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => onRefereeAction?.('set-level', robotId, Math.max(1, (unit?.level ?? 1) - 1))}
                className="flex h-5 w-5 items-center justify-center rounded-[2px] border border-[#3B5270] bg-[#223146] text-xs font-bold text-[#E4EEF8]"
              >
                −
              </button>
              <span className="min-w-[34px] text-center font-mono text-[10.8px] font-bold text-[#F4C461]">
                Lv.{unit?.level ?? 1}
              </span>
              <button
                type="button"
                onClick={() => onRefereeAction?.('set-level', robotId, Math.min(10, (unit?.level ?? 1) + 1))}
                className="flex h-5 w-5 items-center justify-center rounded-[2px] border border-[#3B5270] bg-[#223146] text-xs font-bold text-[#E4EEF8]"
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
                className={`rounded-[2px] border py-0.5 font-mono text-[9.8px] font-bold ${
                  unit?.level === lv
                    ? 'border-amber-300/80 bg-amber-500/20 text-amber-200'
                    : 'border-[#364D6B] bg-[#1D2A3C] text-[#DCE8F5] hover:border-amber-300/60 hover:text-amber-200'
                }`}
              >
                {lv}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Global match reset footer */}
      <div className="mt-2 border-t border-[#22344D] pt-2">
        <button
          type="button"
          data-action="reset_match"
          onClick={() => {
            onRefereeAction?.('reset_match');
            onClose();
          }}
          className="inline-flex w-full items-center justify-center gap-1 rounded-[3px] border border-amber-400/45 bg-amber-950/45 py-1 text-[10.5px] font-semibold text-amber-200 hover:bg-amber-900/50"
        >
          <RefreshCw className="h-3 w-3" />
          重置比赛（恢复 2027 默认规则）
        </button>
      </div>

      {/* Room member management */}
      {(member || onMemberAction) && (
        <div className="mt-2 grid grid-cols-2 gap-1.5 border-t border-[#22344D] pt-2">
          <button
            type="button"
            onClick={() => {
              onMemberAction?.('toggle-admin', robotId);
              onClose();
            }}
            className="rounded-[3px] border border-[#8F6A2E] bg-[#3B2E1A] py-1 text-[10.4px] font-semibold text-[#E8C37D] hover:brightness-110"
          >
            {member?.isAdmin ? '撤销管理员' : '设为管理员'}
          </button>
          <button
            type="button"
            onClick={() => {
              onMemberAction?.('kick', robotId);
              onClose();
            }}
            className="rounded-[3px] border border-[#D9424A] border-l-[3px] bg-[#2B313B] py-1 text-[10.4px] font-semibold text-[#F2F5F8] hover:brightness-110"
          >
            踢出战车
          </button>
        </div>
      )}
    </div>
  );
}

function PrecisionNumericRow({
  label,
  hint,
  value,
  min,
  max,
  step,
  disabled = false,
  dataTestId,
  onCommit,
}: {
  label: string;
  hint: string;
  value: number;
  min: number;
  max: number;
  step: number;
  disabled?: boolean;
  dataTestId: string;
  onCommit: (nextValue: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    if (!focused) setDraft(String(value));
  }, [value, focused]);

  const clampVal = (n: number) => Math.max(min, Math.min(max, Math.round(n)));

  const commitDraft = () => {
    const parsed = Number(draft.trim());
    const next = Number.isFinite(parsed) && draft.trim().length > 0 ? clampVal(parsed) : value;
    setDraft(String(next));
    if (next !== value) onCommit(next);
  };

  const applyStep = (delta: number) => {
    const next = clampVal(value + delta);
    setDraft(String(next));
    onCommit(next);
  };

  return (
    <div className="flex items-center justify-between gap-1.5" data-precision-row={dataTestId}>
      <div className="flex min-w-[78px] shrink-0 items-baseline gap-1">
        <span className="text-[10.6px] font-semibold text-[#CFE0F2]">{label}</span>
        <span className="font-mono text-[9.4px] text-[#7D97B4]">{hint}</span>
      </div>
      <div className="flex min-w-0 flex-1 items-center gap-1">
        <button
          type="button"
          disabled={disabled || value <= min}
          onClick={() => applyStep(-step)}
          className="h-[24px] shrink-0 rounded-[2px] border border-rose-500/45 bg-rose-950/60 px-1.5 font-mono text-[10px] font-bold text-rose-200 hover:bg-rose-900/60 disabled:opacity-35"
        >
          -{step}
        </button>
        <input
          type="number"
          min={min}
          max={max}
          disabled={disabled}
          value={draft}
          aria-label={label}
          onFocus={() => setFocused(true)}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => {
            setFocused(false);
            commitDraft();
          }}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Enter') {
              commitDraft();
              e.currentTarget.blur();
            } else if (e.key === 'Escape') {
              setDraft(String(value));
              e.currentTarget.blur();
            }
          }}
          onKeyUp={(e) => e.stopPropagation()}
          className="h-[24px] w-full min-w-0 rounded-[2px] border border-[#354B66] bg-[#0B121E] px-1.5 text-center font-mono text-[11px] font-bold text-white outline-none focus:border-cyan-400 disabled:opacity-40"
        />
        <button
          type="button"
          disabled={disabled || value >= max}
          onClick={() => applyStep(step)}
          className="h-[24px] shrink-0 rounded-[2px] border border-emerald-500/45 bg-emerald-950/60 px-1.5 font-mono text-[10px] font-bold text-emerald-200 hover:bg-emerald-900/60 disabled:opacity-35"
        >
          +{step}
        </button>
      </div>
    </div>
  );
}
