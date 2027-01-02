import { useEffect, useRef, useState } from 'react';
import { Check, Crosshair, RotateCcw, UserPlus, X } from 'lucide-react';
import type { MatchRobotSnapshot } from '@/contracts';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import { PlayerNameUidPopover } from '@/ui/common/PlayerNameUidPopover';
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
import { getRobotFullLabel, type RosterSlotMeta } from '../hudUtils';
import { ROBOT_MENU_WIDTH, type AnchorPos } from './scoreboardHelpers';
import { RobotPenaltyActions } from './RobotPenaltyActions';

export interface RobotContextMenuState {
  refereeOnly?: boolean;
  meta: RosterSlotMeta;
  pos: AnchorPos;
}

const LEVEL_BUTTONS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] as const;

export interface RobotPrecisionRefereeMenuProps {
  ctxMenu: RobotContextMenuState;
  canManageRoom?: boolean;
  unit?: MatchRobotSnapshot;
  member?: ArenaHudMemberInfo;
  localRobotId?: number | null;
  onClose: () => void;
  onRefereeAction?: (action: string, targetRobotId?: number, value?: number) => void;
  onMemberAction?: ArenaHudRootProps['onMemberAction'];
}

export function RobotPrecisionRefereeMenu({
  ctxMenu,
  canManageRoom = true,
  unit,
  member,
  localRobotId = null,
  onClose,
  onRefereeAction,
  onMemberAction,
}: RobotPrecisionRefereeMenuProps) {
  const { robotId } = ctxMenu.meta;
  const { t, language } = useI18n();
  const identity = useAppStore(s => s.identity);
  const local = robotId === localRobotId ? identity : null;
  const name = member?.displayName || local?.displayName;
  const uid = member?.uid || local?.publicPlayerId;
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
    (!member && robotId !== localRobotId && unit.hasParticipated === false);

  const statusText = name
    ? <>
        <PlayerNameUidPopover uid={uid} className="hover:text-[#7CE6FC]">{name}</PlayerNameUidPopover>
        {member?.isActingHost
          ? ` ★${t('web.roomPanel.roleActingHost')}`
          : member?.isHost
            ? ` ★${t('web.roomPanel.roleHost')}`
            : member?.isAdmin
              ? ` ◆${t('web.roomPanel.roleAdminShort')}`
              : ''}
      </>
    : !unit
      ? t('web.refMenu.notFielded')
      : isEjected
        ? t('web.refMenu.ejected')
        : !unit.isOnline
          ? unit.hasParticipated === false
            ? t('web.refMenu.notJoined')
            : t('web.refMenu.offline')
          : !unit.isAlive
            ? t('web.refMenu.dead')
            : unit.hasParticipated === false && robotId !== localRobotId
              ? t('web.refMenu.standby')
              : t('web.refMenu.onlineRobot');

  const displayLevel = Math.max(1, Math.min(10, Math.round(unit?.level ?? 1)));
  const allowTransfer = member?.canTransferHost && member.isOnline && member.uid && unit?.isOnline;
  return (
    <div
      className="pointer-events-auto fixed z-50 max-w-[calc(100vw-20px)] overflow-auto overscroll-contain sm-scroll rounded-[4px] border p-2.5 shadow-2xl"
      style={{
        left: ctxMenu.pos.left,
        top: ctxMenu.pos.top,
        width: ROBOT_MENU_WIDTH,
        maxHeight: `calc(100dvh - ${ctxMenu.pos.top + 10}px)`,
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
              {getRobotFullLabel(robotId, language)}
            </span>
            {isCustomOverride ? (
              <span
                data-custom-override-badge="true"
                className="shrink-0 rounded-[2px] border border-cyan-400/55 bg-cyan-950/75 px-1.5 py-[1px] text-[9.6px] font-semibold text-cyan-200"
              >
                {t('web.refMenu.customParams')}
              </span>
            ) : ctxMenu.meta.supportsLevel && unit ? (
              <span
                data-menu-level-badge="true"
                className="shrink-0 rounded-[2px] border border-amber-400/50 bg-amber-950/60 px-1.5 py-[1px] font-mono text-[9.8px] font-bold text-[#F4C461]"
              >
                Lv.{displayLevel}
              </span>
            ) : null}
            {isCustomOverride && !ctxMenu.meta.supportsLevel && (
              <button type="button" onClick={() => onRefereeAction?.('set-level', robotId, displayLevel)}
                className="shrink-0 text-[10.5px] text-[#7CE6FC] hover:underline">
                {t('settings.Defaults')}
              </button>
            )}
          </div>
          {!ctxMenu.refereeOnly && <div className="truncate text-[10.5px] text-[#8FA8C6]">{statusText}</div>}
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rounded p-0.5 text-[#95ABC6] hover:bg-slate-800 hover:text-white"
          aria-label={t('web.refMenu.closeMenu')}
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      <div className="mt-2 border-t border-[#22344D] pt-2">
        <div className={canManageRoom ? 'grid grid-cols-2 gap-1.5' : 'grid'}>
          <button
            type="button"
            data-action="upright-robot"
            onClick={() => onRefereeAction?.('upright-robot', robotId)}
            className="inline-flex items-center justify-center gap-1 rounded-[3px] border border-slate-500/50 bg-slate-800/80 py-1 text-[10.6px] font-semibold text-slate-100 hover:bg-slate-700/80"
          >
            <RotateCcw className="h-3 w-3" />
            {t('globalTopChrome.RightRobot')}
          </button>
          {canManageRoom && (isOfflineOrUnspawned ? (
            <button
              type="button"
              data-action="force_login_robot"
              disabled={isReservedAerialSeat(robotId)}
              onClick={() => onRefereeAction?.('force_login_robot', robotId)}
              className="inline-flex items-center justify-center gap-1 rounded-[3px] border border-emerald-400/60 bg-emerald-950/75 py-1 text-[10.6px] font-bold text-emerald-200 enabled:hover:bg-emerald-900/70 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <UserPlus className="h-3 w-3" />
              {t('web.refMenu.forceLogin')}
            </button>
          ) : (
            <button
              type="button"
              data-action="teleport_spawn"
              onClick={() => onRefereeAction?.('teleport_spawn', robotId)}
              className="inline-flex items-center justify-center gap-1 rounded-[3px] border border-sky-500/45 bg-sky-950/60 py-1 text-[10.6px] font-semibold text-sky-200 hover:bg-sky-900/60"
            >
              <Crosshair className="h-3 w-3" />
              {t('web.refMenu.returnSpawn')}
            </button>
          ))}
        </div>
      </div>

      {canManageRoom && (
        <RobotPenaltyActions
          key={`${robotId}-${isEjected}`}
          meta={ctxMenu.meta}
          ejected={isEjected}
          yellowCards={unit?.yellowCards ?? 0}
          onRefereeAction={onRefereeAction}
          onClose={onClose}
        />
      )}

      {ctxMenu.meta.supportsLevel && (
        <div
          className="mt-2 space-y-1 border-t border-[#22344D] pt-2"
          data-level-section
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[10.2px] text-[#9FB6CF]">{t('web.refMenu.levelRange')}</span>
            {!isCustomOverride && (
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
                  data-level-btn={lv}
                  onClick={() => onRefereeAction?.('set-level', robotId, lv)}
                  className={`rounded-[2px] border py-0.5 font-mono text-[9.8px] font-bold transition-colors ${
                    isSelectedLevel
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

      <div className="mt-2 grid grid-cols-2 gap-1.5 border-t border-[#22344D] pt-2" data-direct-param-inputs>
        <DirectNumericInputRow
          label={t('web.refMenu.currentHp')}
          value={currentHp}
          min={0}
          max={maxHp}
          disabled={isEjected}
          dataTestId="ref-hp"
          onCommit={(val) => onRefereeAction?.('set_hp', robotId, val)}
        />
        <DirectNumericInputRow
          label={t('web.refMenu.maxHp')}
          value={maxHp}
          min={CUSTOM_MAX_HP_MIN}
          max={CUSTOM_MAX_HP_MAX}
          dataTestId="ref-max-hp"
          onCommit={(val) => onRefereeAction?.('set_max_hp', robotId, val)}
        />
        <DirectNumericInputRow
          label={t('web.refMenu.heatLimit')}
          value={heatLimit}
          min={CUSTOM_HEAT_LIMIT_MIN}
          max={CUSTOM_HEAT_LIMIT_MAX}
          dataTestId="ref-heat-limit"
          onCommit={(val) => onRefereeAction?.('set_heat_limit', robotId, val)}
        />
        <DirectNumericInputRow
          label={t('web.refMenu.coolingRate')}
          value={coolingRate}
          min={CUSTOM_COOLING_RATE_MIN}
          max={CUSTOM_COOLING_RATE_MAX}
          dataTestId="ref-cooling-rate"
          onCommit={(val) => onRefereeAction?.('set_cooling_rate', robotId, val)}
        />
        <DirectNumericInputRow
          label={t('web.refMenu.chassisPowerW')}
          value={powerLimitW}
          min={CUSTOM_POWER_LIMIT_MIN_W}
          max={CUSTOM_POWER_LIMIT_MAX_W}
          unlimitedOption
          dataTestId="ref-power-limit"
          onCommit={(val) => onRefereeAction?.('set_power_limit', robotId, val)}
        />
      </div>

      {/* Room member management */}
      {canManageRoom && !ctxMenu.refereeOnly && member && onMemberAction && (member.canTransferHost || member.canKick) && (
        <div className="mt-2 grid grid-cols-2 gap-1.5 border-t border-[#22344D] pt-2">
          {member.canTransferHost && (
            <button
              type="button"
              data-member-action="toggle-admin"
              onClick={() => {
                onMemberAction('toggle-admin', robotId, member.uid);
                onClose();
              }}
              className="rounded-[3px] border border-[#8F6A2E] bg-[#3B2E1A] py-1 text-[10.4px] font-semibold text-[#E8C37D] hover:brightness-110"
            >
              {member.isAdmin ? t('web.refMenu.revokeAdmin') : t('web.refMenu.grantAdmin')}
            </button>
          )}
          {member.canKick && (
            <button
              type="button"
              data-member-action="kick"
              onClick={() => {
                onMemberAction('kick', robotId, member.uid);
                onClose();
              }}
              className="rounded-[3px] border border-[#D9424A] border-l-[3px] bg-[#2B313B] py-1 text-[10.4px] font-semibold text-[#F2F5F8] hover:brightness-110"
            >
              {t('web.refMenu.kickRobot')}
            </button>
          )}
          {allowTransfer && (
            <button
              type="button"
              data-member-action="transfer-host"
              onClick={() => {
                onMemberAction('transfer-host', robotId, member.uid);
                onClose();
              }}
              className="col-span-2 rounded-[3px] border border-[#38BDF8]/65 bg-[#10263B] py-1 text-[10.4px] font-semibold text-[#7CE6FC] hover:brightness-110 cursor-pointer"
            >
              {member.transferHostLabel}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function DirectNumericInputRow({
  label,
  value,
  min,
  max,
  disabled = false,
  unlimitedOption = false,
  dataTestId,
  onCommit,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  disabled?: boolean;
  unlimitedOption?: boolean;
  dataTestId: string;
  onCommit: (nextValue: number) => void;
}) {
  const { t } = useI18n();
  const [draft, setDraft] = useState(String(value));
  const [focused, setFocused] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const lastCommittedRef = useRef<number | null>(null);
  const skipBlurCommitRef = useRef(false);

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
    <div className={`grid min-w-0 gap-1 ${unlimitedOption ? 'grid-cols-[minmax(0,1fr)_24px_auto]' : 'grid-cols-[minmax(0,1fr)_24px]'}`} data-precision-row={dataTestId}>
      <span className="col-span-full shrink-0 text-[10.6px] font-semibold text-[#CFE0F2]">{label}</span>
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
        onFocus={() => {
          skipBlurCommitRef.current = false;
          setFocused(true);
        }}
        onChange={(e) => {
          lastCommittedRef.current = null;
          setDraft(e.target.value);
        }}
        onBlur={() => {
          setFocused(false);
          if (skipBlurCommitRef.current) {
            skipBlurCommitRef.current = false;
            return;
          }
          commitDraft();
        }}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Enter') {
            e.preventDefault();
            skipBlurCommitRef.current = true;
            commitDraft();
            e.currentTarget.blur();
            skipBlurCommitRef.current = false;
          } else if (e.key === 'Escape') {
            e.preventDefault();
            lastCommittedRef.current = null;
            skipBlurCommitRef.current = true;
            setDraft(String(value));
            e.currentTarget.blur();
            skipBlurCommitRef.current = false;
          }
        }}
        onKeyUp={(e) => e.stopPropagation()}
        className="h-[24px] min-w-0 rounded-[2px] border border-[#354B66] bg-[#0B121E] px-1 text-right font-mono text-[11px] font-bold text-white outline-none focus:border-cyan-400 disabled:opacity-40 [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
      />
      <button
        type="button"
        disabled={disabled}
        aria-label={t('web.refMenu.applyField', label)}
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
      {unlimitedOption && (
        <button
          type="button"
          data-unlimited-power
          title={t('globalTopChrome.UnlimitedPower')}
          onMouseDown={event => event.preventDefault()}
          onClick={() => {
            lastCommittedRef.current = max;
            setDraft(String(max));
            if (value !== max) onCommit(max);
          }}
          className="col-start-3 row-start-2 h-6 rounded-[2px] border border-cyan-400/60 bg-cyan-950/75 px-1 text-[10px] font-semibold text-cyan-200 hover:bg-cyan-900/80"
        >
          {t('globalTopChrome.Unlimited')}
        </button>
      )}
    </div>
  );
}
