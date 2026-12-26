import React, { useMemo, useState } from 'react';
import { ArrowRightLeft, Crown, Search, Shield, ShieldCheck, ShieldOff, UserMinus } from 'lucide-react';
import type { RoomMemberView } from '@/contracts';
import { formatSeatBadge, type PeerLinkBadge } from './meshTopologyAdapter';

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
  onKickRegularMembers?: () => void;
  onKickSpectators?: () => void;
  onRevokeAllAdmins?: () => void;
}

/**
 * Unified Room Member Roster + Dedicated `房主与管理员` Association List.
 * Mirrors native permission tiers and links selection/hover bidirectionally with `MeshTopologyWindow`.
 */
export function RoomMembersAndAdminsSection({
  members, selfPeerId, actingHostPeerId, isLocalHost, isLocalAdmin, showAuthoritySection = true, linkBadges,
  remarkDraft, onRemarkDraftChange, onSaveRemark,
  selectedPeerId, hoveredPeerId, onSelectPeer, onHoverPeer,
  onToggleAdmin, onTransferHost, onKickMember,
  onKickRegularMembers, onKickSpectators, onRevokeAllAdmins,
}: RoomMembersAndAdminsSectionProps) {
  const [searchQuery, setSearchQuery] = useState('');

  const { hostMember, actingMember, adminMembers, orderedMembers, playerCount, specCount } = useMemo(() => {
    const host = members.find((m) => m.isOwner) ?? null;
    const acting = actingHostPeerId && host?.peerId !== actingHostPeerId
      ? members.find((m) => m.peerId === actingHostPeerId) ?? null : null;
    const admins = members.filter((m) => m.isAdmin && !m.isOwner && m.peerId !== acting?.peerId);
    const players = members.filter((m) => m.role === 0);
    const specs = members.filter((m) => m.role !== 0);
    const sortGroup = (list: RoomMemberView[]) =>
      [...list].sort((a, b) =>
        Number(b.isOwner) - Number(a.isOwner) || Number(b.isAdmin) - Number(a.isAdmin) ||
        a.robotId - b.robotId || a.displayName.localeCompare(b.displayName)
      );
    return {
      hostMember: host, actingMember: acting, adminMembers: admins,
      orderedMembers: [...sortGroup(players), ...sortGroup(specs)],
      playerCount: players.length, specCount: specs.length,
    };
  }, [members, actingHostPeerId]);

  const filteredMembers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return orderedMembers;
    return orderedMembers.filter((m) => {
      const seat = formatSeatBadge(m.robotId, m.role);
      return m.displayName.toLowerCase().includes(q) || m.publicPlayerId.toLowerCase().includes(q) || seat.full.toLowerCase().includes(q);
    });
  }, [orderedMembers, searchQuery]);

  const canManageBatch = (isLocalHost || isLocalAdmin) && members.length > 1;
  const isProtectedAuthority = (m: RoomMemberView) => m.isOwner || Boolean(m.isActingHost) || m.peerId === actingHostPeerId;
  const hasRegularTargets = members.some((m) => !isProtectedAuthority(m) && !m.isAdmin && m.peerId !== selfPeerId);
  const hasSpecTargets = members.some((m) => !isProtectedAuthority(m) && !m.isAdmin && m.role !== 0 && m.peerId !== selfPeerId);

  const renderAuthorityChip = (member: RoomMemberView, kind: 'host' | 'acting' | 'admin') => {
    const seat = formatSeatBadge(member.robotId, member.role);
    const isSelf = member.peerId === selfPeerId;
    const isHighlighted = selectedPeerId === member.peerId || hoveredPeerId === member.peerId;
    return (
      <div
        key={`${kind}-${member.peerId}`}
        data-admin-list-item={member.peerId}
        onClick={() => onSelectPeer(selectedPeerId === member.peerId ? null : member.peerId)}
        onMouseEnter={() => onHoverPeer(member.peerId)}
        onMouseLeave={() => onHoverPeer(null)}
        className={`flex items-center justify-between gap-2 px-2 py-1 rounded-[3px] border cursor-pointer transition-colors ${
          isHighlighted ? 'bg-[#17324B] border-[#00D4FF]' : 'bg-[#0F1B2B]/90 border-[#243A54] hover:border-[#3D6088]'
        }`}
      >
        <div className="flex items-center gap-1.5 min-w-0">
          {kind === 'host' ? (
            <span className="inline-flex items-center gap-0.5 px-1.5 py-[1px] rounded bg-[#3B2E1A] border border-[#C6923A] text-[9.5px] font-semibold text-[#F4C461] shrink-0">
              <Crown className="w-2.5 h-2.5" />房主
            </span>
          ) : kind === 'acting' ? (
            <span className="inline-flex items-center gap-0.5 px-1.5 py-[1px] rounded bg-[#3B2613] border border-[#F4A261] text-[9.5px] font-semibold text-[#FFE0B5] shrink-0">
              <Crown className="w-2.5 h-2.5" />代理房主
            </span>
          ) : (
            <span className="inline-flex items-center gap-0.5 px-1.5 py-[1px] rounded bg-[#271F45] border border-[#8B5CF6]/70 text-[9.5px] font-semibold text-[#C4B5FD] shrink-0">
              <Shield className="w-2.5 h-2.5" />管理员
            </span>
          )}
          <span className="px-1 py-[1px] rounded-[2px] text-[9.5px] font-semibold shrink-0" style={{ backgroundColor: `${seat.color}28`, color: '#EBF4FF', border: `1px solid ${seat.color}66` }}>
            {seat.short}
          </span>
          <span className="text-[11px] font-semibold text-[#F1F6FC] truncate">
            {member.displayName}
          </span>
          {isSelf && (
            <span className="inline-flex items-center rounded-[4px] px-1.5 py-[0.5px] text-[9.5px] font-semibold border border-[#2ECC71]/60 bg-[#2ECC71]/16 text-[#6EE7A8] shrink-0 whitespace-nowrap">
              本机
            </span>
          )}
        </div>

        {isLocalHost && kind === 'admin' && !isSelf && (
          <div className="flex items-center gap-1 shrink-0" onClick={(e) => e.stopPropagation()}>
            {member.isOnline && (
              <button type="button" onClick={() => onTransferHost(member.peerId)} title="移交房主"
                className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-[3px] bg-[#2D2212] border border-[#B58234] text-[9.8px] font-semibold text-[#F4C461] hover:brightness-125 cursor-pointer">
                <ArrowRightLeft className="w-2.5 h-2.5" />移交房主
              </button>
            )}
            <button type="button" onClick={() => onToggleAdmin(member.peerId, false)} title="撤销管理员"
              className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-[3px] bg-[#1F2C40] border border-[#425F82] text-[9.8px] font-semibold text-[#C8DAEE] hover:text-white cursor-pointer">
              <ShieldOff className="w-2.5 h-2.5" />撤销
            </button>
          </div>
        )}
      </div>
    );
  };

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

      {/* Dedicated Host & Admin Association List (multiplayer only, zero empty-state filler copy) */}
      {showAuthoritySection && (hostMember || actingMember || adminMembers.length > 0) && (
        <div className="p-2.5 rounded-md bg-[#0B1422]/90 border border-[#2C415C] space-y-1.5" data-admin-association-list>
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-bold text-[#DCE8F5]">房主与管理员</span>
            <span className="text-[10px] font-mono text-[#95ABC6]">房主 {hostMember ? 1 : 0} · 管理员 {adminMembers.length}</span>
          </div>
          <div className="space-y-1">
            {hostMember && renderAuthorityChip(hostMember, 'host')}
            {actingMember && renderAuthorityChip(actingMember, 'acting')}
            {adminMembers.map((adm) => renderAuthorityChip(adm, 'admin'))}
          </div>
        </div>
      )}

      <div className="flex items-center justify-between text-[11px]">
        <span className="font-semibold text-[#95ABC6]">成员列表</span>
        <span className="text-[#7CE6FC] font-mono text-[10.5px]">共 {members.length} 人 · 参战 {playerCount} / 观战 {specCount}</span>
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

      <div className="max-h-[248px] overflow-y-auto rounded-md bg-[#0B1422]/90 border border-[#2C415C] p-1.5 space-y-1.5">
        {filteredMembers.length === 0 ? (
          <div className="py-4 text-center text-[11px] text-[#7A92AD]">未找到匹配成员</div>
        ) : (
          filteredMembers.map((m) => {
            const seat = formatSeatBadge(m.robotId, m.role);
            const isSelf = m.peerId === selfPeerId;
            const isActing = Boolean((actingHostPeerId === m.peerId || m.isActingHost) && !m.isOwner);
            const isAuthorityTarget = isProtectedAuthority(m);
            const badge = linkBadges[m.peerId];
            const isSelected = selectedPeerId === m.peerId;
            const isHovered = hoveredPeerId === m.peerId;
            const canToggleAdmin = isLocalHost && !isAuthorityTarget && !isSelf;
            const canTransfer = isLocalHost && !isAuthorityTarget && !isSelf && m.isOnline;
            const canKick = (isLocalHost || isLocalAdmin) && !isAuthorityTarget && !isSelf && (isLocalHost || !m.isAdmin);

            return (
              <div
                key={m.peerId}
                data-member-row={m.peerId}
                data-member-selected={isSelected ? 'true' : 'false'}
                data-member-hovered={isHovered ? 'true' : 'false'}
                onClick={() => onSelectPeer(isSelected ? null : m.peerId)}
                onMouseEnter={() => onHoverPeer(m.peerId)}
                onMouseLeave={() => onHoverPeer(null)}
                className={`flex items-center justify-between gap-1.5 px-2 py-1.5 rounded-[5px] border cursor-pointer transition-colors flex-nowrap ${
                  isSelected ? 'bg-[#14324C] border-[#38BDF8] shadow-[0_0_0_1px_rgba(56,189,248,0.28)]'
                    : isHovered ? 'bg-[#16273D] border-[#4A80B0]'
                      : isSelf ? 'bg-[#112236]/95 border-[#2C4E73]' : 'bg-[#111C2D]/90 border-[#253A54]'
                }`}
              >
                <div className="flex items-center gap-1.5 min-w-0 flex-1 flex-nowrap">
                  <span className="w-[3px] h-[20px] rounded-[1px] shrink-0" style={{ backgroundColor: seat.color }} />
                  <span className="px-1.5 py-[1px] rounded-[3px] text-[9.8px] font-bold text-white shrink-0 whitespace-nowrap" style={{ backgroundColor: `${seat.color}33`, border: `1px solid ${seat.color}88` }}>
                    {seat.full}
                  </span>
                  <span className="text-[11.5px] font-semibold text-[#F1F6FC] truncate min-w-0" data-member-name={m.peerId}>
                    {m.displayName}
                  </span>
                  {m.isVerifiedIdentity && <span title="已通过身份验证" className="shrink-0"><ShieldCheck className="w-3 h-3 text-[#2ECC71]" /></span>}
                  {m.isOwner ? (
                    <span className="inline-flex items-center gap-0.5 px-1.5 py-[0.5px] rounded-[4px] bg-[#3B2E1A] border border-[#8F6A2E] text-[9.5px] font-semibold text-[#F4C461] shrink-0 whitespace-nowrap"><Crown className="w-2.5 h-2.5" />房主</span>
                  ) : isActing ? (
                    <span className="px-1.5 py-[0.5px] rounded-[4px] bg-[#3B2613] border border-[#F4A261] text-[9.5px] font-semibold text-[#FFE0B5] shrink-0 whitespace-nowrap">代理房主</span>
                  ) : m.isAdmin ? (
                    <span className="px-1.5 py-[0.5px] rounded-[4px] bg-[#271F45] border border-[#8B5CF6]/70 text-[9.5px] font-semibold text-[#C4B5FD] shrink-0 whitespace-nowrap">管理员</span>
                  ) : null}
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

                {((!isSelf && badge) || canToggleAdmin || canTransfer || canKick) && (
                  <div className="flex items-center gap-1 shrink-0" onClick={(e) => e.stopPropagation()}>
                    {!isSelf && badge && (
                      <span
                        className="inline-flex items-center rounded-[4px] px-1.5 py-[0.5px] text-[9.6px] font-semibold font-mono whitespace-nowrap"
                        style={{ color: badge.color, backgroundColor: badge.bg, border: `1px solid ${badge.border}` }}
                        data-member-link-badge={m.peerId}
                      >
                        {badge.label}
                      </span>
                    )}
                    {canToggleAdmin && (
                      <button type="button" onClick={() => onToggleAdmin(m.peerId, !m.isAdmin)} title={m.isAdmin ? '撤销管理员' : '设为管理员'}
                        className="px-1.5 py-0.5 rounded-[4px] bg-[#1A2B40] border border-[#355275] text-[9.8px] font-semibold text-[#A8D0F5] hover:border-[#38BDF8] hover:text-white cursor-pointer whitespace-nowrap">
                        {m.isAdmin ? '撤销管理员' : '设为管理员'}
                      </button>
                    )}
                    {canTransfer && (
                      <button type="button" onClick={() => onTransferHost(m.peerId)} title="移交房主" aria-label={`移交房主给 ${m.displayName}`}
                        className="p-1 rounded-[4px] bg-[#2D2212] border border-[#9E712C] text-[#F4C461] hover:brightness-125 cursor-pointer">
                        <ArrowRightLeft className="w-3 h-3" />
                      </button>
                    )}
                    {canKick && (
                      <button type="button" onClick={() => onKickMember(m.peerId)} title="移出房间" aria-label={`将 ${m.displayName} 移出房间`}
                        className="p-1 rounded-[4px] bg-[#2D171D] border border-[#A83842] text-[#FF9BA4] hover:brightness-125 cursor-pointer">
                        <UserMinus className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {canManageBatch && (hasRegularTargets || hasSpecTargets || (isLocalHost && adminMembers.length > 0)) && (
        <div className="grid grid-cols-3 gap-1.5 pt-0.5">
          {hasRegularTargets && onKickRegularMembers && (
            <button type="button" onClick={onKickRegularMembers} className="py-1 px-1.5 rounded-[3px] bg-[#251A22] border border-[#A83842]/80 text-[10px] font-semibold text-[#F4D2D6] hover:brightness-125 cursor-pointer truncate">
              移出普通成员
            </button>
          )}
          {hasSpecTargets && onKickSpectators && (
            <button type="button" onClick={onKickSpectators} className="py-1 px-1.5 rounded-[3px] bg-[#251A22] border border-[#A83842]/80 text-[10px] font-semibold text-[#F4D2D6] hover:brightness-125 cursor-pointer truncate">
              移出观众
            </button>
          )}
          {isLocalHost && adminMembers.length > 0 && onRevokeAllAdmins && (
            <button type="button" onClick={onRevokeAllAdmins} className="py-1 px-1.5 rounded-[3px] bg-[#362917] border border-[#9E712C] text-[10px] font-semibold text-[#F4C461] hover:brightness-125 cursor-pointer truncate">
              撤销全部管理
            </button>
          )}
        </div>
      )}
    </div>
  );
}
