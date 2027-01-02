import { useI18n } from '@/i18n';
import { useDefaultNickname } from '@/ui/common/identityActions';
import { PlayerNameUidPopover } from '@/ui/common/PlayerNameUidPopover';
import { isFullCustomPerformanceOverride, type MatchRobotSnapshot } from '@/contracts';
import { useAppStore } from '@/store';
import { resolveHoverMemberLinkInfo } from '@/ui/arena/room/roomMemberLinks';
import { RoomAuthorityBadge } from '@/ui/arena/room/RoomAuthorityBadge';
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
  const { t, language } = useI18n();
  const defaultNickname = useDefaultNickname();
  const en = language === 'en-US';
  const effectiveMember: ArenaHudMemberInfo | undefined =
    member ??
    (localRobotId != null && localRobotId > 0 && localRobotId === hoverInfo.meta.robotId
      ? {
          robotId: localRobotId,
          uid: identity?.publicPlayerId,
          displayName: identity?.displayName || defaultNickname,
          isOnline: true,
          isSelf: true,
          connectionPath: 'local-host',
          rttMs: 0,
        }
      : undefined);

  const isSelf = Boolean(effectiveMember?.isSelf ||
    (effectiveMember?.uid && effectiveMember.uid === identity?.publicPlayerId));
  const linkDisplay = effectiveMember ? resolveHoverMemberLinkInfo(effectiveMember, isSelf, t) : null;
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

  const roleTag = effectiveMember?.isActingHost
    ? '代理房主'
    : effectiveMember?.isHost ? '房主' : effectiveMember?.isAdmin ? '管理员' : null;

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
            !isFullCustomPerformanceOverride(unit)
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
      {effectiveMember && linkDisplay ? (
        <div className="mt-1.5 space-y-1.5 text-[11px]" data-hover-player-section>
          {/* Logged-in player nickname + role / self badges */}
          <div className="flex items-center justify-between gap-2">
            <span className="shrink-0 text-[10.5px] text-[#8FA8C4]">登录玩家</span>
            <div className="flex items-center justify-end gap-1 min-w-0">
              <PlayerNameUidPopover uid={effectiveMember.uid} className="truncate text-[11.5px] font-semibold text-[#F1F6FC]">
                <span data-hover-player-name>{effectiveMember.displayName}</span>
              </PlayerNameUidPopover>
              {roleTag && <RoomAuthorityBadge data-hover-role>{roleTag}</RoomAuthorityBadge>}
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

          {!isSelf && <>
            <div className="flex items-center justify-between gap-2">
              <span className="shrink-0 text-[10.5px] text-[#8FA8C4]">{en ? 'Latency' : '延迟'}</span>
              <span
                data-hover-member-rtt
                className="shrink-0 font-mono text-[11px] font-semibold"
                style={{ color: linkDisplay.rttColor }}
              >
                {linkDisplay.rttLabel}
              </span>
            </div>

            <div className="flex items-center justify-between gap-2">
              <span className="shrink-0 text-[10.5px] text-[#8FA8C4]">{en ? 'Connection' : '连接关系'}</span>
              <span
                data-hover-member-link
                data-hover-link-tone={linkDisplay.tone}
                className="inline-flex max-w-[178px] items-center gap-1.5 rounded-[3px] px-1.5 py-[1px] text-[10.5px] font-semibold"
                style={{
                  color: linkDisplay.color,
                  backgroundColor: linkDisplay.color + '24',
                  border: `1px solid ${linkDisplay.color}70`,
                }}
              >
                <span
                  className="h-1.5 w-1.5 shrink-0 rounded-full"
                  style={{ backgroundColor: linkDisplay.color }}
                />
                <span className="truncate">{linkDisplay.label}</span>
              </span>
            </div>
          </>}
        </div>
      ) : !showTelemetrySection ? (
        <div
          className="mt-1.5 text-[11px] leading-tight text-[#7D95B0]"
          data-hover-unoccupied="true"
        >
          {unit && unit.hasParticipated !== false && !unit.isOnline ? '操作手已离线' : '暂无操作手'}
        </div>
      ) : null}

      {showTelemetrySection && unit && (
        <dl className={`mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] text-slate-400 ${effectiveMember ? 'border-t border-slate-700/60 pt-1.5' : ''}`} data-hover-referee-telemetry="true">
          <div className="flex justify-between"><dt>{en ? 'Max HP' : '血量上限'}</dt><dd>{unit.maxHp}</dd></div>
          <div className="flex justify-between"><dt>{en ? 'Power limit' : '功率上限'}</dt><dd>{unit.chassisPowerLimitWatts} W</dd></div>
          <div className="flex justify-between"><dt>{en ? 'Heat limit' : '热量上限'}</dt><dd>{unit.heatLimit}</dd></div>
          <div className="flex justify-between"><dt>{en ? 'Cooling rate' : '每秒冷却'}</dt><dd>{unit.coolingRate}/s</dd></div>
        </dl>
      )}
    </div>
  );
}
