import React, { useEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import type { MatchRobotSnapshot } from '@/contracts';
import { useAppStore } from '@/store';
import { resolveHoverMemberLinkInfo } from '@/ui/arena/room/meshTopologyAdapter';
import { formatMemberDisplayUid } from '@/ui/arena/room/roomMemberHelpers';
import type { ArenaHudMemberInfo } from '../hudTypes';
import type { HoverPopoverState } from './ScoreboardPopovers';

export const HOVER_POPUP_WIDTH = 268;

export interface RobotHoverPopupProps {
  hoverInfo: HoverPopoverState;
  unit?: MatchRobotSnapshot;
  member?: ArenaHudMemberInfo;
  localRobotId?: number | null;
  /** True ONLY for Host / ActingHost / Admin / Spectator / Solo. False for normal seated players. */
  canInspectTelemetry: boolean;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
}

export function RobotHoverPopup({
  hoverInfo,
  unit,
  member,
  localRobotId = null,
  canInspectTelemetry,
  onMouseEnter,
  onMouseLeave,
}: RobotHoverPopupProps) {
  const identity = useAppStore((s) => s.identity);
  const [copiedUid, setCopiedUid] = useState<string | null>(null);
  const copyResetTimerRef = useRef<number | null>(null);

  useEffect(() => {
    setCopiedUid(null);
    return () => {
      if (copyResetTimerRef.current !== null) {
        window.clearTimeout(copyResetTimerRef.current);
        copyResetTimerRef.current = null;
      }
    };
  }, [hoverInfo.meta.robotId]);

  const effectiveMember: ArenaHudMemberInfo | undefined =
    member ??
    (localRobotId != null && localRobotId > 0 && localRobotId === hoverInfo.meta.robotId
      ? {
          robotId: localRobotId,
          publicPlayerId: identity?.publicPlayerId,
          displayName: identity?.displayName || '本地操作手',
          isOnline: true,
          isSelf: true,
          connectionPath: 'local-host',
          rttMs: 0,
        }
      : undefined);

  const isSelf = Boolean(
    effectiveMember &&
      (effectiveMember.isSelf ||
        effectiveMember.linkBadge?.tone === 'self' ||
        (identity?.publicPlayerId &&
          effectiveMember.publicPlayerId &&
          effectiveMember.publicPlayerId === identity.publicPlayerId) ||
        (localRobotId != null &&
          localRobotId > 0 &&
          localRobotId === hoverInfo.meta.robotId &&
          effectiveMember.isSelf !== false)),
  );

  const rawUid = (effectiveMember?.publicPlayerId ?? '').trim();
  const formattedUid =
    rawUid.length > 0 && rawUid !== 'solo-local'
      ? formatMemberDisplayUid({
          publicPlayerId: rawUid,
          peerId: effectiveMember?.peerId ?? '',
        })
      : null;

  const linkDisplay = effectiveMember
    ? resolveHoverMemberLinkInfo({
        isSelf,
        isOnline: effectiveMember.isOnline,
        connectionPath: effectiveMember.connectionPath,
        rttMs: effectiveMember.rttMs,
        linkBadge: effectiveMember.linkBadge,
      })
    : null;

  const isUidCopied = Boolean(formattedUid && copiedUid === formattedUid);

  const handleCopyUid = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (!formattedUid) return;
    try {
      const writeResult = navigator.clipboard?.writeText?.(formattedUid);
      if (writeResult && typeof writeResult.catch === 'function') {
        void writeResult.catch(() => {});
      }
    } catch {
      // Ignore clipboard permission errors in restricted environments
    }
    setCopiedUid(formattedUid);
    useAppStore
      .getState()
      .pushToast('success', `已复制玩家 UID：${formattedUid}`, 2200, `scoreboard:copy-uid:${formattedUid}`);
    if (copyResetTimerRef.current !== null) {
      window.clearTimeout(copyResetTimerRef.current);
    }
    copyResetTimerRef.current = window.setTimeout(() => {
      setCopiedUid((cur) => (cur === formattedUid ? null : cur));
      copyResetTimerRef.current = null;
    }, 1500);
  };

  const teamAccent = hoverInfo.meta.team === 'red' ? '#EE3026' : '#18A6E8';
  const statusPill = effectiveMember
    ? !effectiveMember.isOnline
      ? { text: '离线', color: '#F4A261', bg: 'rgba(244, 162, 97, 0.14)', border: 'rgba(244, 162, 97, 0.45)' }
      : canInspectTelemetry && unit?.isRedCardEjected
        ? { text: '罚下', color: '#FF6B77', bg: 'rgba(230, 57, 70, 0.16)', border: 'rgba(230, 57, 70, 0.48)' }
        : canInspectTelemetry && unit && !unit.isAlive
          ? { text: '阵亡', color: '#FF6B77', bg: 'rgba(230, 57, 70, 0.16)', border: 'rgba(230, 57, 70, 0.48)' }
          : { text: '在线', color: '#34D399', bg: 'rgba(16, 185, 129, 0.15)', border: 'rgba(52, 211, 153, 0.45)' }
    : unit && unit.hasParticipated !== false && !unit.isOnline
      ? { text: '离线', color: '#F4A261', bg: 'rgba(244, 162, 97, 0.14)', border: 'rgba(244, 162, 97, 0.45)' }
      : { text: '空闲', color: '#94A3B8', bg: 'rgba(148, 163, 184, 0.12)', border: 'rgba(148, 163, 184, 0.35)' };

  const roleTag = effectiveMember
    ? (effectiveMember.isOwner || effectiveMember.isHost) && !effectiveMember.isActingHost
      ? { text: '房主', cls: 'bg-[#0E283D] border-[#38BDF8]/70 text-[#7CE6FC]' }
      : effectiveMember.isActingHost
        ? { text: '代理房主', cls: 'bg-[#3B2613] border-[#F4A261] text-[#FFE0B5]' }
        : effectiveMember.isAdmin
          ? { text: '管理', cls: 'bg-[#271F45] border-[#8B5CF6]/70 text-[#C4B5FD]' }
          : null
    : null;

  const hasPlayerSection = Boolean(effectiveMember && linkDisplay);
  const showTelemetrySection = Boolean(canInspectTelemetry && unit);

  return (
    <div
      className="pointer-events-auto fixed z-50 rounded-[5px] border px-2.5 py-2 shadow-xl select-none"
      style={{
        left: hoverInfo.pos.left,
        top: hoverInfo.pos.top,
        width: HOVER_POPUP_WIDTH,
        maxWidth: 'calc(100vw - 20px)',
        background: 'rgba(11, 17, 28, 0.96)',
        borderColor: 'rgba(122, 160, 196, 0.48)',
      }}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      data-robot-hover-popup
      data-hover-robot-id={hoverInfo.meta.robotId}
    >
      {/* Invisible zero-gap hover bridge spanning anchor offset between roster card & popup */}
      <div aria-hidden="true" className="absolute -top-[10px] inset-x-0 h-[10px]" />

      {/* Header: Robot identity + online/seat status (level ONLY for telemetry-authorized roles) */}
      <div className="flex items-center justify-between gap-2 pb-1.5 border-b border-slate-700/55">
        <div className="flex items-center gap-1.5 min-w-0">
          <span
            className="h-[13px] w-[3px] shrink-0 rounded-[1px]"
            style={{ backgroundColor: teamAccent }}
          />
          <span className="truncate text-[12px] font-bold text-[#F2F7FC]">
            {hoverInfo.meta.fullLabel}
            {canInspectTelemetry &&
            hoverInfo.meta.supportsLevel &&
            unit &&
            !unit.hasCustomPerformanceOverride
              ? ` · Lv.${unit.level}`
              : ''}
          </span>
        </div>
        <span
          className="shrink-0 rounded-[3px] px-1.5 py-[1px] text-[10px] font-semibold leading-tight"
          style={{
            color: statusPill.color,
            backgroundColor: statusPill.bg,
            border: `1px solid ${statusPill.border}`,
          }}
          data-hover-seat-status
        >
          {statusPill.text}
        </span>
      </div>

      {/* Player & Network Info Block (Shown to ALL users when occupied; compact single line only when unoccupied & no telemetry below) */}
      {hasPlayerSection && effectiveMember && linkDisplay ? (
        <div className="mt-1.5 space-y-1.5 text-[11px]" data-hover-player-section>
          {/* Logged-in player nickname + role / self badges */}
          <div className="flex items-center justify-between gap-2">
            <span className="shrink-0 text-[10.5px] text-[#8FA8C4]">登录玩家</span>
            <div className="flex items-center justify-end gap-1 min-w-0">
              <span
                className="truncate text-[11.5px] font-semibold text-[#F1F6FC]"
                data-hover-player-name
              >
                {effectiveMember.displayName}
              </span>
              {roleTag && (
                <span
                  className={`shrink-0 rounded-[3px] border px-1 py-[0.5px] text-[9.5px] font-semibold leading-tight ${roleTag.cls}`}
                >
                  {roleTag.text}
                </span>
              )}
              {isSelf && (
                <span
                  className="shrink-0 rounded-[3px] border border-[#2ECC71]/60 bg-[#2ECC71]/16 px-1 py-[0.5px] text-[9.5px] font-semibold leading-tight text-[#6EE7A8]"
                  data-hover-self-badge
                >
                  本机
                </span>
              )}
            </div>
          </div>

          {/* UID row: monospace #7CE6FC strictly baseline-aligned with UID label + clickable Copy button */}
          <div className="flex items-center justify-between gap-2 rounded-[4px] border border-[#1E3B5A]/80 bg-[#081322] px-2 py-1">
            <div className="flex items-baseline gap-1.5 min-w-0 leading-none">
              <span className="shrink-0 font-mono text-[10.5px] leading-none font-semibold uppercase tracking-wider text-[#8FB5D4]">
                UID
              </span>
              <span
                data-hover-member-uid
                className="truncate font-mono text-[10.5px] leading-none font-semibold text-[#7CE6FC] select-all"
              >
                {formattedUid ?? '--'}
              </span>
            </div>
            {formattedUid && (
              <button
                type="button"
                data-hover-copy-uid
                onClick={handleCopyUid}
                aria-label={`复制 UID ${formattedUid}`}
                className="inline-flex h-[20px] shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded-[3px] border border-[#00B4D8]/70 bg-[#0E253B] px-1.5 text-[9.8px] leading-none font-semibold text-[#7CE6FC] transition-colors hover:border-[#38C8E8] hover:text-white"
              >
                {isUidCopied ? (
                  <Check className="h-2.5 w-2.5 text-[#36D97C]" />
                ) : (
                  <Copy className="h-2.5 w-2.5" />
                )}
                <span>{isUidCopied ? '已复制' : '复制'}</span>
              </button>
            )}
          </div>

          {/* RTT latency to self */}
          <div className="flex items-center justify-between gap-2">
            <span className="shrink-0 text-[10.5px] text-[#8FA8C4]">到本机延迟</span>
            <span
              data-hover-member-rtt
              className="shrink-0 font-mono text-[11px] font-semibold"
              style={{ color: linkDisplay.rttColor }}
            >
              {linkDisplay.rttText}
            </span>
          </div>

          {/* Connection relation to self (1:1 same source of truth as top-left topology) */}
          <div className="flex items-center justify-between gap-2">
            <span className="shrink-0 text-[10.5px] text-[#8FA8C4]">连接关系</span>
            <span
              data-hover-member-link
              data-hover-link-tone={linkDisplay.tone}
              className="inline-flex max-w-[178px] items-center gap-1.5 rounded-[3px] px-1.5 py-[1px] text-[10.5px] font-semibold"
              style={{
                color: linkDisplay.color,
                backgroundColor: linkDisplay.bg,
                border: `1px solid ${linkDisplay.border}`,
              }}
            >
              <span
                className="h-1.5 w-1.5 shrink-0 rounded-full"
                style={{ backgroundColor: linkDisplay.color }}
              />
              <span className="truncate">{linkDisplay.relationLabel}</span>
            </span>
          </div>
        </div>
      ) : !showTelemetrySection ? (
        <div
          className="mt-1.5 text-[11px] leading-tight text-[#7D95B0]"
          data-hover-unoccupied="true"
        >
          {unit && unit.hasParticipated !== false && !unit.isOnline ? '操作手已离线' : '暂无操作手'}
        </div>
      ) : null}

      {/* Referee Combat Telemetry Section: STRICTLY Host / ActingHost / Admin / Spectator / Solo ONLY (ZERO buffs!) */}
      {showTelemetrySection && unit && (
        <div
          className={
            hasPlayerSection
              ? 'mt-2 space-y-1 border-t border-slate-700/60 pt-1.5 font-mono text-[10.5px] text-slate-400'
              : 'mt-1.5 space-y-1 font-mono text-[10.5px] text-slate-400'
          }
          data-hover-referee-telemetry="true"
        >
          <div className="flex items-center justify-between gap-2">
            <span>
              血量 <span className="font-semibold text-[#E8F1FA]">{unit.hp}/{unit.maxHp}</span>
            </span>
            {unit.ammoRemaining !== undefined && (
              <span>
                弹量 <span className="font-semibold text-[#E8F1FA]">{unit.ammoRemaining}发</span>
              </span>
            )}
          </div>
          <div className="flex items-center justify-between gap-2">
            <span>
              功率{' '}
              <span className="font-semibold text-[#E8F1FA]">
                {Math.round(unit.chassisPowerWatts)}/{Math.round(unit.chassisPowerLimitWatts)}W
              </span>
            </span>
            <span>
              热量{' '}
              <span className="font-semibold text-[#E8F1FA]">
                {Math.round(unit.currentHeat)}/{unit.heatLimit}
              </span>
            </span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span>
              冷却 <span className="font-semibold text-[#E8F1FA]">{Math.round(unit.coolingRate)}/s</span>
            </span>
            {unit.isRedCardEjected ? (
              <span className="font-sans text-[10px] font-semibold text-[#FF6B77]">红牌罚下</span>
            ) : unit.yellowCards > 0 ? (
              <span className="font-sans text-[10px] font-semibold text-[#F4C461]">
                黄牌 {unit.yellowCards}/3
              </span>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}
