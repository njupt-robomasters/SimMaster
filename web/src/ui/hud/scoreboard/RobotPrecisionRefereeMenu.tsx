import React, { useEffect, useRef, useState } from 'react';
import { Check, Crosshair, RotateCcw, UserPlus, X } from 'lucide-react';
import type { MatchRobotSnapshot } from '@/contracts';
import { isReservedAerialSeat } from '@/sim/referee/RuleSet2027';
import {
  CUSTOM_COOLING_RATE_MAX,
  CUSTOM_COOLING_RATE_MIN,
  CUSTOM_HEAT_LIMIT_MAX,
  CUSTOM_HEAT_LIMIT_MIN,
  CUSTOM_MAX_HP_MAX,
  CUSTOM_MAX_HP_MIN,
  CUSTOM_POWER_LIMIT_MAX_W,
  CUSTOM_POWER_LIMIT_MIN_W,
} from '@/sim/referee/refereeCommands';
import type { ArenaHudMemberInfo, ArenaHudRootProps } from '../hudTypes';
import type { RosterSlotMeta } from '../hudUtils';
import type { AnchorPos } from './scoreboardHelpers';

export interface RobotContextMenuState {
  refereeOnly?: boolean;
  meta: RosterSlotMeta;
  pos: AnchorPos;
}

const LEVEL_BUTTONS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] as const;
const LOCKED_LEVEL_TOOLTIP = '已手动设定参数，点击「重置该车」恢复裁判系统等级';

export interface RobotPrecisionRefereeMenuProps {
  ctxMenu: RobotContextMenuState;
  unit?: MatchRobotSnapshot;
  member?: ArenaHudMemberInfo;
  localRobotId?: number | null;
  onClose: () => void;
  onRefereeAction?: (action: string, targetRobotId?: number, value?: number) => void;
  onMemberAction?: ArenaHudRootProps['onMemberAction'];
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
  const maxHp = Math.max(1, Math.round(unit?.maxHp ?? 200));
  const currentHp = Math.max(0, Math.min(maxHp, Math.round(unit?.hp ?? maxHp)));
  const powerLimitW = Math.round(unit?.chassisPowerLimitWatts ?? 60);
  const heatLimit = Math.round(unit?.heatLimit ?? 100);
  const coolingRate = Math.round(unit?.coolingRate ?? 20);
  const isCustomOverride = Boolean(unit?.hasCustomPerformanceOverride);
  const isEjected = Boolean(unit?.isRedCardEjected);
  const isOfflineOrUnspawned =
    !unit ||
    !unit.isOnline ||
    (!member && robotId !== localRobotId && unit.chassisPowerWatts < 0.5);

  const statusText = member
    ? `${member.displayName}${member.isActingHost ? ' ★代理房主' : member.isHost ? ' ★房主' : member.isAdmin ? ' ◆管理' : ''}`
    : !unit
      ? '未上场'
      : isEjected
        ? '已红牌罚下'
        : !unit.isOnline
          ? unit.hasParticipated === false
            ? '未参战'
            : '离线'
          : !unit.isAlive
            ? '阵亡'
            : unit.chassisPowerWatts >= 0.5 || robotId === localRobotId
              ? '在线战车'
              : '未上线（待命）';

  const displayLevel = Math.max(1, Math.min(10, Math.round(unit?.level ?? 1)));
  const isTargetSelf = Boolean(
    member?.isSelf || (localRobotId !== null && localRobotId > 0 && robotId === localRobotId),
  );
  const isTargetHost = Boolean(member?.isHost);
  const memberActionsLocked = isTargetSelf || isTargetHost;
  const adminDisabledReason = isTargetHost
    ? isTargetSelf
      ? '您是房主，已拥有全部管理权限'
      : '房主默认拥有管理权限，不可变更'
    : isTargetSelf
      ? '您已是管理员，不可修改自身权限'
      : undefined;
  const kickDisabledReason = isTargetSelf
    ? '不能踢出自己'
    : isTargetHost
      ? '不能踢出房主'
      : undefined;

  return (
    <div
      className="pointer-events-auto fixed z-50 w-[276px] max-h-[calc(100vh-120px)] overflow-y-auto sm-scroll rounded-[4px] border p-2.5 shadow-2xl"
      style={{
        left: ctxMenu.pos.left,
        top: ctxMenu.pos.top,
        scale: ctxMenu.pos.scale,
        transformOrigin: 'top left',
        background: 'rgba(10, 16, 26, 0.97)',
        borderColor: 'rgba(0, 180, 216, 0.58)',
      }}
      data-robot-context-menu
      data-custom-override={isCustomOverride ? 'true' : 'false'}
      onContextMenu={(e) => e.preventDefault()}
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-[12px] font-bold text-[#F4F8FC]">
              {ctxMenu.meta.fullLabel}
            </span>
            {isCustomOverride ? (
              <span
                data-custom-override-badge="true"
                className="shrink-0 rounded-[2px] border border-cyan-400/55 bg-cyan-950/75 px-1.5 py-[1px] text-[9.6px] font-semibold text-cyan-200"
              >
                自定义参数
              </span>
            ) : ctxMenu.meta.supportsLevel && unit ? (
              <span
                data-menu-level-badge="true"
                className="shrink-0 rounded-[2px] border border-amber-400/50 bg-amber-950/60 px-1.5 py-[1px] font-mono text-[9.8px] font-bold text-[#F4C461]"
              >
                Lv.{displayLevel}
              </span>
            ) : null}
          </div>
          {!ctxMenu.refereeOnly && <div className="truncate text-[10.5px] text-[#8FA8C6]">{statusText}</div>}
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

      {/* 1. Topmost 2-button row: Reset robot | Force login (offline) or Teleport spawn (online) */}
      <div className="mt-2 border-t border-[#22344D] pt-2">
        <div className="grid grid-cols-2 gap-1.5">
          <button
            type="button"
            data-action="reset_robot"
            onClick={() => onRefereeAction?.('reset_robot', robotId)}
            className="inline-flex items-center justify-center gap-1 rounded-[3px] border border-slate-500/50 bg-slate-800/80 py-1 text-[10.6px] font-semibold text-slate-100 hover:bg-slate-700/80"
          >
            <RotateCcw className="h-3 w-3" />
            重置该车
          </button>
          {isOfflineOrUnspawned ? (
            <button
              type="button"
              data-action="force_login_robot"
              disabled={isReservedAerialSeat(robotId)}
              onClick={() => onRefereeAction?.('force_login_robot', robotId)}
              className="inline-flex items-center justify-center gap-1 rounded-[3px] border border-emerald-400/60 bg-emerald-950/75 py-1 text-[10.6px] font-bold text-emerald-200 enabled:hover:bg-emerald-900/70 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <UserPlus className="h-3 w-3" />
              强制上线
            </button>
          ) : (
            <button
              type="button"
              data-action="teleport_spawn"
              onClick={() => onRefereeAction?.('teleport_spawn', robotId)}
              className="inline-flex items-center justify-center gap-1 rounded-[3px] border border-sky-500/45 bg-sky-950/60 py-1 text-[10.6px] font-semibold text-sky-200 hover:bg-sky-900/60"
            >
              <Crosshair className="h-3 w-3" />
              回出生点
            </button>
          )}
        </div>
      </div>

      {/* 2. Penalty (yellow/red cards) and revive controls */}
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
          onClick={() => onRefereeAction?.('revive', robotId)}
          className="rounded-[3px] bg-[#F2F5F8] py-1 text-[10.5px] font-bold text-[#151922] hover:brightness-95"
        >
          复活
        </button>
      </div>

      {/* 3. Level 1-10 quick grid (locked when custom performance override is active) */}
      {ctxMenu.meta.supportsLevel && (
        <div
          className="mt-2 space-y-1 border-t border-[#22344D] pt-2"
          data-level-section
          title={isCustomOverride ? LOCKED_LEVEL_TOOLTIP : undefined}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[10.2px] text-[#9FB6CF]">等级 (1–10)</span>
            {isCustomOverride ? (
              <span
                data-level-locked-hint="true"
                className="truncate text-[9.6px] text-cyan-300/85"
              >
                点击「重置该车」恢复
              </span>
            ) : (
              <span
                data-level-current="true"
                className="font-mono text-[10.6px] font-bold text-[#F4C461]"
              >
                Lv.{displayLevel}
              </span>
            )}
          </div>
          <div className="grid grid-cols-5 gap-1">
            {LEVEL_BUTTONS.map((lv) => {
              const isSelectedLevel = !isCustomOverride && unit?.level === lv;
              return (
                <button
                  key={lv}
                  type="button"
                  disabled={isCustomOverride}
                  data-level-btn={lv}
                  title={isCustomOverride ? LOCKED_LEVEL_TOOLTIP : undefined}
                  onClick={() => onRefereeAction?.('set-level', robotId, lv)}
                  className={`rounded-[2px] border py-0.5 font-mono text-[9.8px] font-bold transition-colors ${
                    isCustomOverride
                      ? 'cursor-not-allowed border-[#2A3B52] bg-[#141E2C] text-[#6B7F97] opacity-45'
                      : isSelectedLevel
                        ? 'border-amber-300/80 bg-amber-500/20 text-amber-200'
                        : 'border-[#364D6B] bg-[#1D2A3C] text-[#DCE8F5] hover:border-amber-300/60 hover:text-amber-200'
                  }`}
                >
                  {lv}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* 4. Five direct-input performance fields (max HP, HP, power limit, heat limit, cooling rate) */}
      <div className="mt-2 space-y-1.5 border-t border-[#22344D] pt-2" data-direct-param-inputs>
        <DirectNumericInputRow
          label="血量上限"
          unit="HP"
          value={maxHp}
          min={CUSTOM_MAX_HP_MIN}
          max={CUSTOM_MAX_HP_MAX}
          dataTestId="ref-max-hp"
          onCommit={(val) => onRefereeAction?.('set_max_hp', robotId, val)}
        />
        <DirectNumericInputRow
          label="当前血量"
          unit="HP"
          value={currentHp}
          min={0}
          max={maxHp}
          disabled={isEjected}
          dataTestId="ref-hp"
          onCommit={(val) => onRefereeAction?.('set_hp', robotId, val)}
        />
        <DirectNumericInputRow
          label="底盘功率"
          unit="W"
          value={powerLimitW}
          min={CUSTOM_POWER_LIMIT_MIN_W}
          max={CUSTOM_POWER_LIMIT_MAX_W}
          dataTestId="ref-power-limit"
          onCommit={(val) => onRefereeAction?.('set_power_limit', robotId, val)}
        />
        <DirectNumericInputRow
          label="热量上限"
          unit="热"
          value={heatLimit}
          min={CUSTOM_HEAT_LIMIT_MIN}
          max={CUSTOM_HEAT_LIMIT_MAX}
          dataTestId="ref-heat-limit"
          onCommit={(val) => onRefereeAction?.('set_heat_limit', robotId, val)}
        />
        <DirectNumericInputRow
          label="每秒冷却"
          unit="/s"
          value={coolingRate}
          min={CUSTOM_COOLING_RATE_MIN}
          max={CUSTOM_COOLING_RATE_MAX}
          dataTestId="ref-cooling-rate"
          onCommit={(val) => onRefereeAction?.('set_cooling_rate', robotId, val)}
        />
      </div>

      {/* Room member management */}
      {!ctxMenu.refereeOnly && (member || onMemberAction) && (
        <div className="mt-2 grid grid-cols-2 gap-1.5 border-t border-[#22344D] pt-2">
          <button
            type="button"
            disabled={memberActionsLocked}
            data-member-action="toggle-admin"
            title={adminDisabledReason}
            onClick={() => {
              if (memberActionsLocked) return;
              onMemberAction?.('toggle-admin', robotId);
              onClose();
            }}
            className={
              memberActionsLocked
                ? 'rounded-[3px] border border-[#344052] bg-[#1A212C] py-1 text-[10.4px] font-semibold text-[#7D8A9C] opacity-45 cursor-not-allowed'
                : 'rounded-[3px] border border-[#8F6A2E] bg-[#3B2E1A] py-1 text-[10.4px] font-semibold text-[#E8C37D] hover:brightness-110'
            }
          >
            {memberActionsLocked ? '已是管理员' : member?.isAdmin ? '撤销管理员' : '设为管理员'}
          </button>
          <button
            type="button"
            disabled={memberActionsLocked}
            data-member-action="kick"
            title={kickDisabledReason}
            onClick={() => {
              if (memberActionsLocked) return;
              onMemberAction?.('kick', robotId);
              onClose();
            }}
            className={
              memberActionsLocked
                ? 'rounded-[3px] border border-[#344052] border-l-[3px] bg-[#1A212C] py-1 text-[10.4px] font-semibold text-[#7D8A9C] opacity-45 cursor-not-allowed'
                : 'rounded-[3px] border border-[#D9424A] border-l-[3px] bg-[#2B313B] py-1 text-[10.4px] font-semibold text-[#F2F5F8] hover:brightness-110'
            }
          >
            踢出战车
          </button>
          {member?.canTransferHost && member.isOnline && member.peerId && unit?.isOnline && !memberActionsLocked && onMemberAction && (
            <button
              type="button"
              data-member-action="transfer-host"
              onClick={() => {
                onMemberAction('transfer-host', robotId, member.peerId);
                onClose();
              }}
              className="col-span-2 rounded-[3px] border border-[#38BDF8]/65 bg-[#10263B] py-1 text-[10.4px] font-semibold text-[#7CE6FC] hover:brightness-110 cursor-pointer"
            >
              移交房主
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function DirectNumericInputRow({
  label,
  unit,
  value,
  min,
  max,
  disabled = false,
  dataTestId,
  onCommit,
}: {
  label: string;
  unit: string;
  value: number;
  min: number;
  max: number;
  disabled?: boolean;
  dataTestId: string;
  onCommit: (nextValue: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));
  const [focused, setFocused] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const lastCommittedRef = useRef<number | null>(null);

  useEffect(() => {
    lastCommittedRef.current = null;
    if (!focused) setDraft(String(value));
  }, [value, focused]);

  const clampVal = (n: number) => Math.max(min, Math.min(max, Math.round(n)));
  const trimmed = draft.trim();
  const parsed = trimmed.length > 0 ? Number(trimmed) : Number.NaN;
  const resolvedDraft = Number.isFinite(parsed) ? clampVal(parsed) : value;
  const isDirty = Number.isFinite(parsed) && resolvedDraft !== value;

  const commitDraft = () => {
    if (disabled) return;
    const next = resolvedDraft;
    setDraft(String(next));
    if (next !== value && next !== lastCommittedRef.current) {
      lastCommittedRef.current = next;
      onCommit(next);
    }
  };

  return (
    <div className="flex items-center gap-1.5" data-precision-row={dataTestId}>
      <span className="w-[56px] shrink-0 text-[10.6px] font-semibold text-[#CFE0F2]">{label}</span>
      <input
        ref={inputRef}
        type="number"
        inputMode="numeric"
        min={min}
        max={max}
        disabled={disabled}
        value={draft}
        aria-label={label}
        data-param-input={dataTestId}
        onFocus={() => setFocused(true)}
        onChange={(e) => {
          lastCommittedRef.current = null;
          setDraft(e.target.value);
        }}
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
            lastCommittedRef.current = null;
            setDraft(String(value));
            e.currentTarget.blur();
          }
        }}
        onKeyUp={(e) => e.stopPropagation()}
        className="h-[24px] min-w-0 flex-1 rounded-[2px] border border-[#354B66] bg-[#0B121E] px-2 text-right font-mono text-[11px] font-bold text-white outline-none focus:border-cyan-400 disabled:opacity-40 [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
      />
      <span className="w-[22px] shrink-0 font-mono text-[9.6px] text-[#7D97B4]">{unit}</span>
      <button
        type="button"
        disabled={disabled}
        aria-label={`应用${label}`}
        data-apply-btn={dataTestId}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          commitDraft();
          inputRef.current?.blur();
        }}
        className={`flex h-[24px] w-[24px] shrink-0 items-center justify-center rounded-[2px] border transition-colors disabled:opacity-35 ${
          isDirty
            ? 'border-cyan-400/75 bg-cyan-950/80 text-cyan-200 hover:bg-cyan-900/80'
            : 'border-[#334863] bg-[#172334] text-[#8FA8C6] hover:border-cyan-400/50 hover:text-cyan-200'
        }`}
      >
        <Check className="h-3 w-3" />
      </button>
    </div>
  );
}
