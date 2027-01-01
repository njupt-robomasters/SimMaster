import React, { useLayoutEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowRightLeft, Check, Copy, Crown, Search, ShieldOff, UserMinus, Users } from 'lucide-react';
import { canReceiveHostTransfer, type RoomMemberView } from '@/contracts';
import { useI18n } from '@/i18n';
import { RoomAuthorityBadge } from './RoomAuthorityBadge';
import { formatSeatBadge, hostTransferKey, resolveHoverMemberLinkInfo } from './roomMemberLinks';
import {
  formatMemberDisplayUid,
  partitionAndSortRoomMembers,
  selectRemovableRegularUids,
  selectRevocableAdminUids,
} from './roomMemberHelpers';

export interface RoomMembersAndAdminsSectionProps {
  handheld?: boolean;
  members: readonly RoomMemberView[];
  selfUid: string;
  hostUid: string | null;
  ownerUid: string | null;
  isLocalHost: boolean;
  isLocalAdmin: boolean;
  showAuthoritySection?: boolean;
  remarkDraft: string;
  onRemarkDraftChange: (value: string) => void;
  onSaveRemark: () => void;
  onToggleAdmin: (uid: string, nextAdmin: boolean) => void;
  onTransferHost: (uid: string) => void;
  onKickMember: (uid: string) => void;
  onCopyMemberUid?: (uid: string, formattedUid: string) => void;
  copiedKey?: string | null;
  onKickRegularMembers?: () => void;
  onKickSpectators?: () => void;
  onRevokeAllAdmins?: () => void;
}

export function RoomMembersAndAdminsSection({
  handheld = false, members, selfUid, hostUid, ownerUid, isLocalHost, isLocalAdmin, showAuthoritySection = true,
  remarkDraft, onRemarkDraftChange, onSaveRemark,
  onToggleAdmin, onTransferHost, onKickMember,
  onCopyMemberUid, copiedKey,
  onKickRegularMembers, onKickSpectators, onRevokeAllAdmins,
}: RoomMembersAndAdminsSectionProps) {
  const { t, language } = useI18n();
  const [searchQuery, setSearchQuery] = useState('');
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [pos, setPos] = useState({ left: 0, top: 0 });
  const activeUidMember = anchor && members.find(m => m.uid === anchor.dataset.memberName);
  const hideUid = (e: React.MouseEvent | React.FocusEvent) => {
    const next = e.relatedTarget;
    if (next instanceof Element && next.closest('[data-member-name], [data-member-uid-popover]')) return;
    setAnchor(null);
  };

  useLayoutEffect(() => {
    if (!anchor) return;
    if (!anchor.isConnected) {
      setAnchor(null);
      return;
    }
    const update = () => {
      const rect = anchor.getBoundingClientRect();
      const left = Math.max(8, Math.min(Math.round(rect.left), window.innerWidth - 220));
      setPos({ left, top: Math.ceil(rect.top) });
    };
    update();
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
    };
  }, [anchor, members, searchQuery]);

  const { players, spectators } = useMemo(
    () => partitionAndSortRoomMembers(members, { hostUid }),
    [members, hostUid],
  );

  const { filteredPlayers, filteredSpectators } = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return { filteredPlayers: players, filteredSpectators: spectators };
    const matches = (m: RoomMemberView) => {
      const seat = formatSeatBadge(m.robotId, m.role);
      return (
        m.displayName.toLowerCase().includes(q) ||
        m.uid.includes(q) || formatMemberDisplayUid(m).includes(q) ||
        seat.full.toLowerCase().includes(q)
      );
    };
    return {
      filteredPlayers: players.filter(matches),
      filteredSpectators: spectators.filter(matches),
    };
  }, [players, spectators, searchQuery]);

  const selectorOpts = { selfUid, hostUid, ownerUid };
  const revocableAdminIds = selectRevocableAdminUids(members, selectorOpts);
  const removableSpectatorIds = selectRemovableRegularUids(members, selectorOpts, true);
  const removableRegularIds = selectRemovableRegularUids(members, selectorOpts);

  const showBatchToolbar = showAuthoritySection && (isLocalHost || isLocalAdmin);
  const totalFiltered = filteredPlayers.length + filteredSpectators.length;

  const renderMemberRow = (m: RoomMemberView) => {
    const seat = formatSeatBadge(m.robotId, m.role);
    const isSelf = m.uid === selfUid;
    const host = m.uid === hostUid;
    const isActing = host && !!ownerUid && ownerUid !== hostUid;
    const roleLabel = isActing ? '代理房主' : host ? '房主' : m.isAdmin ? '管理员' : null;
    const badge = resolveHoverMemberLinkInfo(m, isSelf);
    const uid = handheld ? formatMemberDisplayUid(m) : null;
    const canManageTarget = showAuthoritySection && !isSelf && !host && m.isVerifiedIdentity;
    const canToggleAdmin = canManageTarget && isLocalHost;
    const canTransfer = canManageTarget && isLocalHost && canReceiveHostTransfer(m, selfUid);
    const transferLabel = canTransfer ? t(hostTransferKey(selfUid, ownerUid, m.uid)) : '';
    const canKick = canManageTarget && m.uid !== ownerUid && (isLocalHost || (isLocalAdmin && !m.isAdmin));

    return (
      <div
        key={m.uid}
        data-member-row={m.uid}
        className={`flex flex-nowrap items-center justify-between gap-1 px-1.5 py-1.5 rounded-[5px] border transition-colors hover:bg-[#16273D] hover:border-[#4A80B0] ${
          isSelf ? 'bg-[#112236]/95 border-[#2C4E73]' : 'bg-[#111C2D]/90 border-[#253A54]'
        }`}
      >
        <div className="flex items-center gap-1 min-w-0 flex-1 flex-nowrap">
          <span className="w-[3px] h-[20px] rounded-[1px] shrink-0" style={{ backgroundColor: seat.color }} />
          <span className="px-1 py-[1px] rounded-[3px] text-[9.8px] font-bold text-white shrink-0 whitespace-nowrap" style={{ backgroundColor: `${seat.color}33`, border: `1px solid ${seat.color}88` }}>
            {seat.full}
          </span>
          {handheld ? (
            <button type="button" className="flex min-w-0 flex-col justify-center px-1 text-left"
              aria-label={uid ? `${language === 'en-US' ? 'Copy UID' : '复制 UID'} · ${m.displayName} · ${uid}` : undefined}
              data-member-name={m.uid} data-copy-member-uid={uid ? m.uid : undefined}
              disabled={!uid || !onCopyMemberUid} onClick={() => uid && onCopyMemberUid?.(m.uid, uid)}>
              <span className="max-w-full truncate font-semibold text-[#F1F6FC]">{m.displayName}</span>
              {uid && (
                <span className="inline-flex max-w-full items-center gap-1 font-mono text-xs text-[#7CE6FC]">
                  <span className="truncate" data-member-uid-value={m.uid}>{uid}</span>
                  {copiedKey === `uid:${m.uid}` ? <Check size={14} /> : <Copy size={13} />}
                </span>
              )}
            </button>
          ) : <span
            tabIndex={0}
            data-member-name={m.uid}
            onMouseEnter={(e) => setAnchor(e.currentTarget)}
            onMouseLeave={hideUid}
            onFocus={(e) => setAnchor(e.currentTarget)}
            onBlur={hideUid}
            className="text-[11.5px] font-semibold text-[#F1F6FC] hover:text-[#7CE6FC] transition-colors truncate min-w-0 focus:outline-none"
          >
            {m.displayName}
          </span>}
          {roleLabel && (
            <RoomAuthorityBadge
              data-member-owner-badge={host && !isActing ? m.uid : undefined}
              data-member-acting-badge={isActing ? m.uid : undefined}
              data-member-admin-badge={!host && !isActing && m.isAdmin ? m.uid : undefined}
            >
              {host && !isActing && <Crown className="w-2.5 h-2.5" />}{roleLabel}
            </RoomAuthorityBadge>
          )}
          {isSelf && (
            <span
              className="inline-flex items-center rounded-[4px] px-1.5 py-[0.5px] text-[9.6px] font-semibold border border-[#2ECC71]/60 bg-[#2ECC71]/16 text-[#6EE7A8] shrink-0 whitespace-nowrap"
              data-member-local-badge={m.uid}
              data-member-link-badge={m.uid}
            >
              本机
            </span>
          )}
          {!isSelf && (
            <span
              className="inline-flex shrink-0 items-center gap-1 rounded-[4px] px-1 py-[0.5px] text-[9.6px] font-semibold font-mono whitespace-nowrap border"
              style={{ color: badge.color, borderColor: badge.color + '80' }}
              data-member-link-badge={m.uid}
            >
              {badge.label}
              {m.isOnline && <span style={{ color: badge.rttColor }}>{badge.rttLabel}</span>}
            </span>
          )}
        </div>

        {(canToggleAdmin || canTransfer || canKick) && (
          <div className="flex items-center gap-0.5 shrink-0">
            {canToggleAdmin && (
              <button
                type="button"
                data-member-admin-btn={m.uid}
                onClick={() => onToggleAdmin(m.uid, !m.isAdmin)}
                title={m.isAdmin ? '撤销管理员' : '设为管理员'}
                className="px-1 py-0.5 rounded-[4px] bg-[#1A2B40] border border-[#355275] text-[9.8px] font-semibold text-[#A8D0F5] hover:border-[#38BDF8] hover:text-white cursor-pointer whitespace-nowrap"
              >
                {m.isAdmin ? '撤销管理员' : '设为管理员'}
              </button>
            )}
            {canTransfer && (
              <button
                type="button"
                onClick={() => onTransferHost(m.uid)}
                data-member-transfer-btn={m.uid}
                title={transferLabel}
                aria-label={`${transferLabel} · ${m.displayName}`}
                className="p-[3px] rounded-[4px] bg-[#10263B] border border-[#38BDF8]/65 text-[#7CE6FC] hover:brightness-125 cursor-pointer"
              >
                <ArrowRightLeft className="w-3 h-3" />
              </button>
            )}
            {canKick && (
              <button
                type="button"
                data-member-kick-btn={m.uid}
                onClick={() => onKickMember(m.uid)}
                title="移出房间"
                aria-label={`将 ${m.displayName} 移出房间`}
                className="p-[3px] rounded-[4px] bg-[#2D171D] border border-[#A83842] text-[#FF9BA4] hover:brightness-125 cursor-pointer"
              >
                <UserMinus className="w-3 h-3" />
              </button>
            )}
          </div>
        )}
      </div>
    );
  };

  const floatingUidPopover =
    activeUidMember ? (() => {
      const formattedUid = formatMemberDisplayUid(activeUidMember);
      if (!formattedUid) return null;
      const isUidCopied = copiedKey === `uid:${activeUidMember.uid}`;
      const pill = (
        <div
          data-member-uid-popover={activeUidMember.uid}
          data-uid-popover-floating="true"
          style={{
            position: 'fixed',
            left: pos.left,
            top: pos.top,
            transform: 'translateY(-100%)',
          }}
          className="z-[47] pb-1.5 pointer-events-auto select-none"
          onBlur={hideUid}
          onMouseLeave={hideUid}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="inline-flex items-center gap-2 px-2.5 py-1 rounded-[5px] bg-[#091524]/98 border border-[#00B4D8]/75 shadow-[0_6px_18px_rgba(2,8,18,0.72)] text-[10px] whitespace-nowrap">
            <div className="flex items-baseline gap-1.5 leading-none">
              <span className="font-mono text-[10.5px] leading-none font-semibold uppercase tracking-wider text-[#8FB5D4] shrink-0">
                UID
              </span>
              <span
                data-member-uid-value={activeUidMember.uid}
                className="font-mono text-[10.5px] leading-none font-semibold text-[#7CE6FC] select-all"
              >
                {formattedUid}
              </span>
            </div>
            <button
              type="button"
              data-copy-member-uid={activeUidMember.uid}
              onClick={(e) => {
                e.stopPropagation();
                onCopyMemberUid?.(activeUidMember.uid, formattedUid);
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
      <div data-member-editor className="flex items-center gap-1.5 p-2 rounded-md border border-[#2C415C] bg-[#0B1422]/90">
        <span className="text-[11px] font-semibold text-[#B4C6DC] shrink-0">我的昵称</span>
        <input
          type="text"
          value={remarkDraft}
          onChange={(e) => onRemarkDraftChange(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') onSaveRemark(); }}
          placeholder="输入联机显示的昵称"
          className="flex-1 h-[27px] px-2 rounded-[4px] bg-[#08101C] border border-[#2D425C] text-[11.2px] text-[#F1F6FC] focus:outline-none focus:border-[#38BDF8]"
        />
        <button type="button" onClick={onSaveRemark} className="h-[27px] px-2.5 rounded-[4px] bg-[#102236] border border-[#355478] text-[10.8px] font-semibold text-[#DCE8F5] hover:border-[#38BDF8] hover:text-white cursor-pointer">
          保存
        </button>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-[11px]">
        <span className="font-semibold text-[#95ABC6]">成员列表</span>
        <span className="text-[#7CE6FC] font-mono text-[10.5px]">共 {members.length} 人 · 参赛 {players.length} / 观众 {spectators.length}</span>
      </div>

      <div data-member-filter className="relative">
        <Search className="w-3.5 h-3.5 text-[#5F7591] absolute left-2.5 top-1/2 -translate-y-1/2" />
        <input
          type="text"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder="按昵称、席位或选手 ID 筛选成员..."
          className="w-full h-[28px] pl-8 pr-2 rounded-md bg-[#08101C] border border-[#2C415C] text-[11.2px] text-[#F1F6FC] focus:outline-none focus:border-[#38BDF8]"
        />
      </div>

      <div data-room-members-list className="max-h-[268px] overflow-y-auto rounded-md bg-[#0B1422]/90 border border-[#2C415C] p-1.5 space-y-2">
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
