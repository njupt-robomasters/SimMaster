import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowRightLeft, Check, Copy, Crown, Search, ShieldOff, UserMinus, Users } from 'lucide-react';
import { canReceiveHostTransfer, type RoomMemberView } from '@/contracts';
import { NatBadge } from '@/ui/common/NatBadge';
import { useNatReport } from '@/ui/common/useNatProbe';
import { formatSeatBadge, type PeerLinkBadge } from './meshTopologyAdapter';
import {
  formatMemberDisplayUid,
  isProtectedRoomAuthority,
  isRoomMemberSpectator,
  isTemporaryRoomHost,
  partitionAndSortRoomMembers,
  selectRemovableRegularMemberPeerIds,
  selectRemovableRegularSpectatorPeerIds,
  selectRevocableAdminPeerIds,
  sortRoomMembers,
} from './roomMemberHelpers';

export {
  formatMemberDisplayUid,
  isProtectedRoomAuthority,
  isRoomMemberSpectator,
  partitionAndSortRoomMembers,
  selectRemovableRegularMemberPeerIds,
  selectRemovableRegularSpectatorPeerIds,
  selectRevocableAdminPeerIds,
  sortRoomMembers,
};

export interface RoomMembersAndAdminsSectionProps {
  members: readonly RoomMemberView[];
  selfPeerId: string;
  actingHostPeerId?: string | null;
  isLocalHost: boolean;
  isLocalAdmin: boolean;
  showAuthoritySection?: boolean;
  linkBadges: Readonly<Record<string, PeerLinkBadge>>;
  remarkDraft: string;
  onRemarkDraftChange: (value: string) => void;
  onSaveRemark: () => void;
  selectedPeerId: string | null;
  hoveredPeerId: string | null;
  onSelectPeer: (peerId: string | null) => void;
  onHoverPeer: (peerId: string | null) => void;
  onToggleAdmin: (peerId: string, nextAdmin: boolean) => void;
  onTransferHost: (peerId: string) => void;
  onKickMember: (peerId: string) => void;
  onCopyMemberUid?: (peerId: string, formattedUid: string) => void;
  copiedKey?: string | null;
  onKickRegularMembers?: () => void;
  onKickSpectators?: () => void;
  onRevokeAllAdmins?: () => void;
}

/**
 * Unified Room Member Roster partitioned into `参赛` (Red->Blue ascending by Robot ID)
 * and `观众` (Host -> Acting Host -> Admins -> Regular spectators), with Host/Admin batch management toolbar.
 */
export function RoomMembersAndAdminsSection({
  members, selfPeerId, actingHostPeerId, isLocalHost, isLocalAdmin, showAuthoritySection = true, linkBadges,
  remarkDraft, onRemarkDraftChange, onSaveRemark,
  selectedPeerId, hoveredPeerId, onSelectPeer, onHoverPeer,
  onToggleAdmin, onTransferHost, onKickMember,
  onCopyMemberUid, copiedKey,
  onKickRegularMembers, onKickSpectators, onRevokeAllAdmins,
}: RoomMembersAndAdminsSectionProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const localNat = useNatReport()?.natType;
  const [uidPopoverState, setUidPopoverState] = useState<{
    peerId: string;
    left: number;
    top: number;
  } | null>(null);
  const hideUidTimerRef = useRef<number | null>(null);
  const nameElRefs = useRef<Map<string, HTMLElement>>(new Map());

  const cancelHideUidTimer = useCallback(() => {
    if (hideUidTimerRef.current !== null) {
      window.clearTimeout(hideUidTimerRef.current);
      hideUidTimerRef.current = null;
    }
  }, []);

  const computeUidPopoverPos = useCallback((peerId: string, anchorEl?: HTMLElement | null) => {
    const el = anchorEl ?? nameElRefs.current.get(peerId);
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const left = Math.max(8, Math.min(Math.round(rect.left), Math.max(8, vw - 220)));
    const top = Math.round(rect.top);
    return { peerId, left, top };
  }, []);

  const revealMemberUid = useCallback((peerId: string, anchorEl?: HTMLElement | null) => {
    cancelHideUidTimer();
    const pos = computeUidPopoverPos(peerId, anchorEl);
    setUidPopoverState(pos ?? { peerId, left: 16, top: 64 });
  }, [cancelHideUidTimer, computeUidPopoverPos]);

  const scheduleHideMemberUid = useCallback((peerId: string) => {
    cancelHideUidTimer();
    hideUidTimerRef.current = window.setTimeout(() => {
      setUidPopoverState((cur) => (cur?.peerId === peerId ? null : cur));
      hideUidTimerRef.current = null;
    }, 140);
  }, [cancelHideUidTimer]);

  useEffect(() => () => cancelHideUidTimer(), [cancelHideUidTimer]);

  const activeUidPeerId = uidPopoverState?.peerId ?? null;
  const activeUidMember = useMemo(
    () => (activeUidPeerId ? members.find((m) => m.peerId === activeUidPeerId) ?? null : null),
    [members, activeUidPeerId],
  );

  useEffect(() => {
    if (!activeUidPeerId) return;
    if (!activeUidMember) {
      setUidPopoverState(null);
      return;
    }
    const syncPos = () => {
      const next = computeUidPopoverPos(activeUidPeerId);
      if (next) setUidPopoverState(next);
    };
    window.addEventListener('resize', syncPos);
    window.addEventListener('scroll', syncPos, true);
    return () => {
      window.removeEventListener('resize', syncPos);
      window.removeEventListener('scroll', syncPos, true);
    };
  }, [activeUidPeerId, activeUidMember, computeUidPopoverPos]);

  const { players, spectators } = useMemo(
    () => partitionAndSortRoomMembers(members, { actingHostPeerId }),
    [members, actingHostPeerId],
  );

  const { filteredPlayers, filteredSpectators } = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return { filteredPlayers: players, filteredSpectators: spectators };
    const matches = (m: RoomMemberView) => {
      const seat = formatSeatBadge(m.robotId, m.role);
      return (
        m.displayName.toLowerCase().includes(q) ||
        m.publicPlayerId.toLowerCase().includes(q) ||
        seat.full.toLowerCase().includes(q)
      );
    };
    return {
      filteredPlayers: players.filter(matches),
      filteredSpectators: spectators.filter(matches),
    };
  }, [players, spectators, searchQuery]);

  const selectorOpts = useMemo(
    () => ({ selfPeerId, actingHostPeerId }),
    [selfPeerId, actingHostPeerId],
  );
  const revocableAdminIds = useMemo(
    () => selectRevocableAdminPeerIds(members, selectorOpts),
    [members, selectorOpts],
  );
  const removableSpectatorIds = useMemo(
    () => selectRemovableRegularSpectatorPeerIds(members, selectorOpts),
    [members, selectorOpts],
  );
  const removableRegularIds = useMemo(
    () => selectRemovableRegularMemberPeerIds(members, selectorOpts),
    [members, selectorOpts],
  );

  const showBatchToolbar = showAuthoritySection && (isLocalHost || isLocalAdmin);
  const totalFiltered = filteredPlayers.length + filteredSpectators.length;

  const renderMemberRow = (m: RoomMemberView) => {
    const seat = formatSeatBadge(m.robotId, m.role);
    const isSelf = m.peerId === selfPeerId;
    const isActing = isTemporaryRoomHost(m, actingHostPeerId);
    const isAuthorityTarget = isProtectedRoomAuthority(m, { actingHostPeerId });
    const badge = linkBadges[m.peerId];
    const isSelected = selectedPeerId === m.peerId;
    const isHovered = hoveredPeerId === m.peerId;
    const canToggleAdmin = isLocalHost && !isAuthorityTarget && !isSelf;
    const canTransfer = showAuthoritySection && isLocalHost && !isAuthorityTarget && canReceiveHostTransfer(m, selfPeerId);
    const canKick = (isLocalHost || isLocalAdmin) && !isAuthorityTarget && !isSelf && (isLocalHost || !m.isAdmin);
    const showDisabledSelfOrHostAdminBtn = showAuthoritySection && isLocalHost && (isSelf || isAuthorityTarget);
    const showDisabledSelfOrHostKickBtn = showAuthoritySection && (isLocalHost || isLocalAdmin) && (isSelf || isAuthorityTarget);

    return (
      <div
        key={m.peerId}
        className="relative"
        onMouseEnter={() => onHoverPeer(m.peerId)}
        onMouseLeave={() => onHoverPeer(null)}
      >
        <div
          tabIndex={0}
          data-member-row={m.peerId}
          data-member-selected={isSelected ? 'true' : 'false'}
          data-member-hovered={isHovered ? 'true' : 'false'}
          onClick={() => onSelectPeer(isSelected ? null : m.peerId)}
          className={`flex items-center justify-between gap-1.5 px-2 py-1.5 rounded-[5px] border cursor-pointer transition-colors flex-nowrap focus:outline-none focus:border-[#38BDF8] ${
            isSelected ? 'bg-[#14324C] border-[#38BDF8] shadow-[0_0_0_1px_rgba(56,189,248,0.28)]'
              : isHovered ? 'bg-[#16273D] border-[#4A80B0]'
                : isSelf ? 'bg-[#112236]/95 border-[#2C4E73]' : 'bg-[#111C2D]/90 border-[#253A54]'
          }`}
        >
          <div className="flex items-center gap-1 min-w-0 flex-1 flex-nowrap">
            <span className="w-[3px] h-[20px] rounded-[1px] shrink-0" style={{ backgroundColor: seat.color }} />
            <span className="px-1.5 py-[1px] rounded-[3px] text-[9.8px] font-bold text-white shrink-0 whitespace-nowrap" style={{ backgroundColor: `${seat.color}33`, border: `1px solid ${seat.color}88` }}>
              {seat.full}
            </span>
            <span
              ref={(el) => {
                if (el) nameElRefs.current.set(m.peerId, el);
                else nameElRefs.current.delete(m.peerId);
              }}
              tabIndex={0}
              data-member-name={m.peerId}
              onMouseEnter={(e) => revealMemberUid(m.peerId, e.currentTarget)}
              onMouseLeave={() => scheduleHideMemberUid(m.peerId)}
              onFocus={(e) => revealMemberUid(m.peerId, e.currentTarget)}
              onBlur={() => scheduleHideMemberUid(m.peerId)}
              className="text-[11.5px] font-semibold text-[#F1F6FC] hover:text-[#7CE6FC] transition-colors truncate min-w-0 focus:outline-none"
            >
              {m.displayName}
            </span>
            {isActing ? (
              <span data-member-acting-badge={m.peerId} className="px-1.5 py-[0.5px] rounded-[4px] bg-[#3B2613] border border-[#F4A261] text-[9.5px] font-semibold text-[#FFE0B5] shrink-0 whitespace-nowrap">代理房主</span>
            ) : m.isOwner ? (
              <span
                data-member-owner-badge={m.peerId}
                className="inline-flex items-center gap-0.5 px-1.5 py-[0.5px] rounded-[4px] bg-[#0E283D] border border-[#38BDF8]/70 text-[9.5px] font-semibold text-[#7CE6FC] shrink-0 whitespace-nowrap"
              >
                <Crown className="w-2.5 h-2.5" />房主
              </span>
            ) : m.isAdmin ? (
              <span className="px-1.5 py-[0.5px] rounded-[4px] bg-[#271F45] border border-[#8B5CF6]/70 text-[9.5px] font-semibold text-[#C4B5FD] shrink-0 whitespace-nowrap">管理员</span>
            ) : null}
            {showAuthoritySection && (
              <NatBadge peerId={m.peerId} type={isSelf ? localNat ?? m.natType : m.natType} />
            )}
            {isSelf && (
              <span
                className="inline-flex items-center rounded-[4px] px-1.5 py-[0.5px] text-[9.6px] font-semibold border border-[#2ECC71]/60 bg-[#2ECC71]/16 text-[#6EE7A8] shrink-0 whitespace-nowrap"
                data-member-local-badge={m.peerId}
                data-member-link-badge={m.peerId}
              >
                本机
              </span>
            )}
          </div>

          {((!isSelf && badge) || canToggleAdmin || canTransfer || canKick || showDisabledSelfOrHostAdminBtn || showDisabledSelfOrHostKickBtn) && (
            <div className="flex items-center gap-1 shrink-0" onClick={(e) => e.stopPropagation()}>
              {!isSelf && badge && (
                <span
                  className="inline-flex items-center rounded-[4px] px-1 py-[0.5px] text-[9.6px] font-semibold font-mono whitespace-nowrap"
                  style={{ color: badge.color, backgroundColor: badge.bg, border: `1px solid ${badge.border}` }}
                  data-member-link-badge={m.peerId}
                >
                  <span className="max-w-[90px] truncate" title={badge.label}>{badge.label}</span>
                </span>
              )}
              {canToggleAdmin ? (
                <button
                  type="button"
                  data-member-admin-btn={m.peerId}
                  onClick={() => onToggleAdmin(m.peerId, !m.isAdmin)}
                  title={m.isAdmin ? '撤销管理员' : '设为管理员'}
                  className="px-1.5 py-0.5 rounded-[4px] bg-[#1A2B40] border border-[#355275] text-[9.8px] font-semibold text-[#A8D0F5] hover:border-[#38BDF8] hover:text-white cursor-pointer whitespace-nowrap"
                >
                  {m.isAdmin ? '撤销管理员' : '设为管理员'}
                </button>
              ) : showDisabledSelfOrHostAdminBtn ? (
                <button
                  type="button"
                  disabled
                  data-member-admin-btn={m.peerId}
                  title={isSelf ? '不可修改自己的管理员状态' : '不可修改房主的管理员状态'}
                  aria-label={isSelf ? '不可修改自己的管理员状态' : '不可修改房主的管理员状态'}
                  className="px-1.5 py-0.5 rounded-[4px] bg-[#141D2A] border border-[#29384D] text-[9.8px] font-semibold text-[#6B7E96] opacity-50 cursor-not-allowed whitespace-nowrap"
                >
                  设为管理员
                </button>
              ) : null}
              {canTransfer && (
                <button
                  type="button"
                  onClick={() => onTransferHost(m.peerId)}
                  title="移交房主"
                  aria-label={`移交房主给 ${m.displayName}`}
                  className="p-1 rounded-[4px] bg-[#10263B] border border-[#38BDF8]/65 text-[#7CE6FC] hover:brightness-125 cursor-pointer"
                >
                  <ArrowRightLeft className="w-3 h-3" />
                </button>
              )}
              {canKick ? (
                <button
                  type="button"
                  data-member-kick-btn={m.peerId}
                  onClick={() => onKickMember(m.peerId)}
                  title="移出房间"
                  aria-label={`将 ${m.displayName} 移出房间`}
                  className="p-1 rounded-[4px] bg-[#2D171D] border border-[#A83842] text-[#FF9BA4] hover:brightness-125 cursor-pointer"
                >
                  <UserMinus className="w-3 h-3" />
                </button>
              ) : showDisabledSelfOrHostKickBtn ? (
                <button
                  type="button"
                  disabled
                  data-member-kick-btn={m.peerId}
                  title={isSelf ? '不可将自己移出房间' : '不可将房主移出房间'}
                  aria-label={isSelf ? '不可将自己移出房间' : '不可将房主移出房间'}
                  className="p-1 rounded-[4px] bg-[#141D2A] border border-[#29384D] text-[#6B7E96] opacity-50 cursor-not-allowed"
                >
                  <UserMinus className="w-3 h-3" />
                </button>
              ) : null}
            </div>
          )}
        </div>
      </div>
    );
  };

  const floatingUidPopover =
    uidPopoverState && activeUidMember ? (() => {
      const formattedUid = formatMemberDisplayUid(activeUidMember);
      const isUidCopied = copiedKey === `uid:${activeUidMember.peerId}`;
      const pill = (
        <div
          data-member-uid-popover={activeUidMember.peerId}
          data-uid-popover-floating="true"
          style={{
            position: 'fixed',
            left: uidPopoverState.left,
            top: uidPopoverState.top,
            transform: 'translateY(-100%)',
          }}
          className="z-[47] pb-1.5 pointer-events-auto select-none"
          onMouseEnter={() => cancelHideUidTimer()}
          onMouseLeave={() => scheduleHideMemberUid(activeUidMember.peerId)}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="inline-flex items-center gap-2 px-2.5 py-1 rounded-[5px] bg-[#091524]/98 border border-[#00B4D8]/75 shadow-[0_6px_18px_rgba(2,8,18,0.72)] text-[10px] whitespace-nowrap">
            <div className="flex items-baseline gap-1.5 leading-none">
              <span className="font-mono text-[10.5px] leading-none font-semibold uppercase tracking-wider text-[#8FB5D4] shrink-0">
                UID
              </span>
              <span
                data-member-uid-value={activeUidMember.peerId}
                className="font-mono text-[10.5px] leading-none font-semibold text-[#7CE6FC] select-all"
              >
                {formattedUid}
              </span>
            </div>
            <button
              type="button"
              data-copy-member-uid={activeUidMember.peerId}
              onClick={(e) => {
                e.stopPropagation();
                onCopyMemberUid?.(activeUidMember.peerId, formattedUid);
              }}
              className="inline-flex items-center gap-1 h-[20px] px-1.5 rounded-[3px] border border-[#00B4D8]/70 bg-[#0E253B] text-[9.8px] leading-none font-semibold text-[#7CE6FC] hover:border-[#38C8E8] hover:text-white cursor-pointer whitespace-nowrap shrink-0 transition-colors"
            >
              {isUidCopied ? <Check className="w-2.5 h-2.5 text-[#36D97C]" /> : <Copy className="w-2.5 h-2.5" />}
              <span>{isUidCopied ? '已复制' : '复制 UID'}</span>
            </button>
          </div>
        </div>
      );
      return typeof document !== 'undefined' && document.body ? createPortal(pill, document.body) : pill;
    })() : null;

  return (
    <div className="flex flex-col gap-2 text-xs" data-room-members-section>
      <div className="flex items-center gap-1.5 p-2 rounded-md border border-[#2C415C] bg-[#0B1422]/90">
        <span className="text-[11px] font-semibold text-[#B4C6DC] shrink-0">我的昵称</span>
        <input
          type="text"
          value={remarkDraft}
          onChange={(e) => onRemarkDraftChange(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') onSaveRemark(); }}
          placeholder="输入局内昵称"
          className="flex-1 h-[27px] px-2 rounded-[4px] bg-[#08101C] border border-[#2D425C] text-[11.2px] text-[#F1F6FC] focus:outline-none focus:border-[#38BDF8]"
        />
        <button type="button" onClick={onSaveRemark} className="h-[27px] px-2.5 rounded-[4px] bg-[#102236] border border-[#355478] text-[10.8px] font-semibold text-[#DCE8F5] hover:border-[#38BDF8] hover:text-white cursor-pointer">
          保存
        </button>
      </div>

      <div className="flex items-center justify-between text-[11px]">
        <span className="font-semibold text-[#95ABC6]">成员列表</span>
        <span className="text-[#7CE6FC] font-mono text-[10.5px]">共 {members.length} 人 · 参赛 {players.length} / 观众 {spectators.length}</span>
      </div>

      <div className="relative">
        <Search className="w-3.5 h-3.5 text-[#5F7591] absolute left-2.5 top-1/2 -translate-y-1/2" />
        <input
          type="text"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder="按昵称、席位或选手 ID 筛选成员..."
          className="w-full h-[28px] pl-8 pr-2 rounded-md bg-[#08101C] border border-[#2C415C] text-[11.2px] text-[#F1F6FC] focus:outline-none focus:border-[#38BDF8]"
        />
      </div>

      <div className="max-h-[268px] overflow-y-auto rounded-md bg-[#0B1422]/90 border border-[#2C415C] p-1.5 space-y-2">
        {totalFiltered === 0 ? (
          <div className="py-4 text-center text-[11px] text-[#7A92AD]">未找到匹配成员</div>
        ) : (
          <>
            {filteredPlayers.length > 0 && (
              <div className="space-y-1" data-member-group="players">
                <div className="flex items-center justify-between px-1.5 pt-0.5" data-member-group-header="players">
                  <span className="inline-flex items-center gap-1.5 text-[10.4px] font-bold tracking-wider text-[#B8D0E8]">
                    <span className="w-1.5 h-1.5 rounded-full bg-[#38BDF8]" />
                    <span>参赛</span>
                  </span>
                  <span className="text-[10px] font-mono text-[#7C97B4]">{filteredPlayers.length}</span>
                </div>
                <div className="space-y-1">
                  {filteredPlayers.map(renderMemberRow)}
                </div>
              </div>
            )}

            {filteredSpectators.length > 0 && (
              <div
                className={`space-y-1 ${filteredPlayers.length > 0 ? 'pt-1.5 border-t border-[#1D3048]' : ''}`}
                data-member-group="spectators"
              >
                <div className="flex items-center justify-between px-1.5 pt-0.5" data-member-group-header="spectators">
                  <span className="inline-flex items-center gap-1.5 text-[10.4px] font-bold tracking-wider text-[#9BB0C9]">
                    <span className="w-1.5 h-1.5 rounded-full bg-[#7A92AD]" />
                    <span>观众</span>
                  </span>
                  <span className="text-[10px] font-mono text-[#7C97B4]">{filteredSpectators.length}</span>
                </div>
                <div className="space-y-1">
                  {filteredSpectators.map(renderMemberRow)}
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {showBatchToolbar && (
        <div
          data-member-batch-toolbar
          className={`grid ${isLocalHost ? 'grid-cols-3' : 'grid-cols-2'} gap-1.5 p-1.5 rounded-md bg-[#0A1320]/95 border border-[#243952]`}
        >
          {isLocalHost && (
            <button
              type="button"
              data-batch-action="revoke-all-admins"
              disabled={revocableAdminIds.length === 0 || !onRevokeAllAdmins}
              onClick={() => onRevokeAllAdmins?.()}
              title="撤销所有非房主管理员权限"
              className="inline-flex items-center justify-center gap-1 h-[27px] px-1.5 rounded-[4px] border border-[#F4A261]/75 bg-[#F4A261]/14 text-[10.2px] font-semibold text-[#FFD09B] hover:bg-[#F4A261]/24 transition-colors cursor-pointer whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-[#F4A261]/14"
            >
              <ShieldOff className="w-3 h-3 shrink-0 text-[#F4A261]" />
              <span className="truncate">撤销全部管理</span>
              <span className="font-mono text-[9.6px] opacity-85">({revocableAdminIds.length})</span>
            </button>
          )}
          <button
            type="button"
            data-batch-action="kick-regular-spectators"
            disabled={removableSpectatorIds.length === 0 || !onKickSpectators}
            onClick={() => onKickSpectators?.()}
            title="仅移除普通观众"
            className="inline-flex items-center justify-center gap-1 h-[27px] px-1.5 rounded-[4px] border border-[#F07148]/75 bg-[#F07148]/14 text-[10.2px] font-semibold text-[#FFB59A] hover:bg-[#F07148]/24 transition-colors cursor-pointer whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-[#F07148]/14"
          >
            <UserMinus className="w-3 h-3 shrink-0 text-[#F07148]" />
            <span className="truncate">移除普通观众</span>
            <span className="font-mono text-[9.6px] opacity-85">({removableSpectatorIds.length})</span>
          </button>
          <button
            type="button"
            data-batch-action="kick-regular-members"
            disabled={removableRegularIds.length === 0 || !onKickRegularMembers}
            onClick={() => onKickRegularMembers?.()}
            title="仅移除普通成员"
            className="inline-flex items-center justify-center gap-1 h-[27px] px-1.5 rounded-[4px] border border-[#E63946]/80 bg-[#E63946]/16 text-[10.2px] font-semibold text-[#FF9AA3] hover:bg-[#E63946]/26 transition-colors cursor-pointer whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-[#E63946]/16"
          >
            <Users className="w-3 h-3 shrink-0 text-[#E63946]" />
            <span className="truncate">移除普通成员</span>
            <span className="font-mono text-[9.6px] opacity-85">({removableRegularIds.length})</span>
          </button>
        </div>
      )}
      {floatingUidPopover}
    </div>
  );
}
