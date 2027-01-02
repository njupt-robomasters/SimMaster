import { PlayerNameUidPopover } from '@/ui/common/PlayerNameUidPopover';
import { useMemo, useState } from 'react';
import { ArrowRightLeft, Crown, Search, ShieldOff, UserMinus, Users } from 'lucide-react';
import { canReceiveHostTransfer, type RoomMemberView } from '@/contracts';
import { NAT_LABELS } from '@/i18n/networkLabels';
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
  const { t } = useI18n();
  const [searchQuery, setSearchQuery] = useState('');
  const { players, spectators } = useMemo(
    () => partitionAndSortRoomMembers(members, { hostUid }),
    [members, hostUid],
  );

  const { filteredPlayers, filteredSpectators } = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return { filteredPlayers: players, filteredSpectators: spectators };
    const matches = (m: RoomMemberView) => {
      const seat = formatSeatBadge(m.robotId, m.role, t);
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
  }, [players, spectators, searchQuery, t]);

  const selectorOpts = { selfUid, hostUid, ownerUid };
  const revocableAdminIds = selectRevocableAdminUids(members, selectorOpts);
  const removableSpectatorIds = selectRemovableRegularUids(members, selectorOpts, true);
  const removableRegularIds = selectRemovableRegularUids(members, selectorOpts);

  const showBatchToolbar = showAuthoritySection && (isLocalHost || isLocalAdmin);
  const totalFiltered = filteredPlayers.length + filteredSpectators.length;

  const renderMemberRow = (m: RoomMemberView) => {
    const seat = formatSeatBadge(m.robotId, m.role, t);
    const isSelf = m.uid === selfUid;
    const host = m.uid === hostUid;
    const isActing = host && !!ownerUid && ownerUid !== hostUid;
    const roleLabel = isActing
      ? t('web.roomMembers.actingHost')
      : host
        ? t('web.roomMembers.host')
        : m.isAdmin
          ? t('web.roomMembers.admin')
          : null;
    const badge = resolveHoverMemberLinkInfo(m, isSelf, t);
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
          <PlayerNameUidPopover uid={m.uid} copied={copiedKey === `uid:${m.uid}`} onCopy={onCopyMemberUid}
            className={handheld ? "truncate px-1 py-2 font-semibold" : "truncate text-[11.5px] font-semibold text-[#F1F6FC] hover:text-[#7CE6FC]"}>
            {m.displayName}
          </PlayerNameUidPopover>
          {roleLabel && (
            <RoomAuthorityBadge
              data-member-owner-badge={host && !isActing ? m.uid : undefined}
              data-member-acting-badge={isActing ? m.uid : undefined}
              data-member-admin-badge={!host && !isActing && m.isAdmin ? m.uid : undefined}
            >
              {host && !isActing && <Crown className="w-2.5 h-2.5" />}{roleLabel}
            </RoomAuthorityBadge>
          )}
          {m.natType && (
            <span data-member-nat={m.natType} className="shrink-0 text-[10px] text-[#9BB0C9] whitespace-nowrap">
              {t(NAT_LABELS[m.natType])}
            </span>
          )}
          {isSelf && (
            <span
              className="inline-flex items-center rounded-[4px] px-1.5 py-[0.5px] text-[9.6px] font-semibold border border-[#2ECC71]/60 bg-[#2ECC71]/16 text-[#6EE7A8] shrink-0 whitespace-nowrap"
              data-member-local-badge={m.uid}
              data-member-link-badge={m.uid}
            >
              {badge.label}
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
                title={m.isAdmin ? t('web.roomMembers.revokeAdmin') : t('web.roomMembers.grantAdmin')}
                className="px-1 py-0.5 rounded-[4px] bg-[#1A2B40] border border-[#355275] text-[9.8px] font-semibold text-[#A8D0F5] hover:border-[#38BDF8] hover:text-white cursor-pointer whitespace-nowrap"
              >
                {m.isAdmin ? t('web.roomMembers.revokeAdmin') : t('web.roomMembers.grantAdmin')}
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
                title={t('web.roomMembers.kickMember')}
                aria-label={t('web.roomMembers.kickMemberAria', m.displayName)}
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

  return (
    <div className="flex flex-col gap-2 text-xs" data-room-members-section>
      <div data-member-editor className="flex items-center gap-1.5 p-2 rounded-md border border-[#2C415C] bg-[#0B1422]/90">
        <span className="text-[11px] font-semibold text-[#B4C6DC] shrink-0">{t('web.roomMembers.myNickname')}</span>
        <PlayerNameUidPopover embedded uid={selfUid} className="flex min-w-0 flex-1"
          copied={copiedKey === `uid:${selfUid}`} onCopy={onCopyMemberUid}>
          <input
            type="text"
            maxLength={32}
            aria-label={t('web.roomMembers.myNickname')}
            value={remarkDraft}
            onChange={(e) => onRemarkDraftChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && remarkDraft.trim()) onSaveRemark();
            }}
            placeholder={t('web.roomMembers.nicknamePlaceholder')}
            className="min-w-0 flex-1 h-[27px] px-2 rounded-[4px] bg-[#08101C] border border-[#2D425C] text-[11.2px] text-[#F1F6FC] focus:outline-none focus:border-[#38BDF8]"
          />
        </PlayerNameUidPopover>
        <button
          type="button"
          disabled={!remarkDraft.trim()}
          onClick={() => { if (remarkDraft.trim()) onSaveRemark(); }}
          className="h-[27px] px-2.5 rounded-[4px] bg-[#102236] border border-[#355478] text-[10.8px] font-semibold text-[#DCE8F5] hover:border-[#38BDF8] hover:text-white cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
        >
          {t('common.Save')}
        </button>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-[11px]">
        <span className="font-semibold text-[#95ABC6]">{t('web.roomMembers.memberList')}</span>
        <span className="text-[#7CE6FC] font-mono text-[10.5px]">{t('hud.TotalPlayersWatching', members.length, players.length, spectators.length)}</span>
      </div>

      <div data-member-filter className="relative">
        <Search className="w-3.5 h-3.5 text-[#5F7591] absolute left-2.5 top-1/2 -translate-y-1/2" />
        <input
          type="text"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder={t('web.roomMembers.filterPlaceholder')}
          className="w-full h-[28px] pl-8 pr-2 rounded-md bg-[#08101C] border border-[#2C415C] text-[11.2px] text-[#F1F6FC] focus:outline-none focus:border-[#38BDF8]"
        />
      </div>

      <div data-room-members-list className="max-h-[268px] overflow-y-auto rounded-md bg-[#0B1422]/90 border border-[#2C415C] p-1.5 space-y-2">
        {totalFiltered === 0 ? (
          <div className="py-4 text-center text-[11px] text-[#7A92AD]">{t('web.roomMembers.noMatches')}</div>
        ) : (
          <>
            {filteredPlayers.length > 0 && (
              <div className="space-y-1" data-member-group="players">
                <div className="flex items-center justify-between px-1.5 pt-0.5" data-member-group-header="players">
                  <span className="inline-flex items-center gap-1.5 text-[10.4px] font-bold tracking-wider text-[#B8D0E8]">
                    <span className="w-1.5 h-1.5 rounded-full bg-[#38BDF8]" />
                    <span>{t('web.roomMembers.playersGroup')}</span>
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
                    <span>{t('web.roomMembers.spectator')}</span>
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
              title={t('web.roomMembers.revokeAllAdminsTooltip')}
              className="inline-flex items-center justify-center gap-1 h-[27px] px-1.5 rounded-[4px] border border-[#F4A261]/75 bg-[#F4A261]/14 text-[10.2px] font-semibold text-[#FFD09B] hover:bg-[#F4A261]/24 transition-colors cursor-pointer whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-[#F4A261]/14"
            >
              <ShieldOff className="w-3 h-3 shrink-0 text-[#F4A261]" />
              <span className="truncate">{t('web.roomMembers.revokeAllAdmins')}</span>
              <span className="font-mono text-[9.6px] opacity-85">({revocableAdminIds.length})</span>
            </button>
          )}
          <button
            type="button"
            data-batch-action="kick-regular-spectators"
            disabled={removableSpectatorIds.length === 0 || !onKickSpectators}
            onClick={() => onKickSpectators?.()}
            title={t('web.roomMembers.kickSpectatorsTooltip')}
            className="inline-flex items-center justify-center gap-1 h-[27px] px-1.5 rounded-[4px] border border-[#F07148]/75 bg-[#F07148]/14 text-[10.2px] font-semibold text-[#FFB59A] hover:bg-[#F07148]/24 transition-colors cursor-pointer whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-[#F07148]/14"
          >
            <UserMinus className="w-3 h-3 shrink-0 text-[#F07148]" />
            <span className="truncate">{t('web.roomMembers.kickSpectators')}</span>
            <span className="font-mono text-[9.6px] opacity-85">({removableSpectatorIds.length})</span>
          </button>
          <button
            type="button"
            data-batch-action="kick-regular-members"
            disabled={removableRegularIds.length === 0 || !onKickRegularMembers}
            onClick={() => onKickRegularMembers?.()}
            title={t('web.roomMembers.kickMembersTooltip')}
            className="inline-flex items-center justify-center gap-1 h-[27px] px-1.5 rounded-[4px] border border-[#E63946]/80 bg-[#E63946]/16 text-[10.2px] font-semibold text-[#FF9AA3] hover:bg-[#E63946]/26 transition-colors cursor-pointer whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-[#E63946]/16"
          >
            <Users className="w-3 h-3 shrink-0 text-[#E63946]" />
            <span className="truncate">{t('web.roomMembers.kickMembers')}</span>
            <span className="font-mono text-[9.6px] opacity-85">({removableRegularIds.length})</span>
          </button>
        </div>
      )}
    </div>
  );
}
