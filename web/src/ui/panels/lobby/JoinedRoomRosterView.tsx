import React, { useState } from 'react';
import {
  Check,
  CheckCircle2,
  Copy,
  Crown,
  Link2,
  Settings2,
  ShieldCheck,
  Users,
  Wifi,
} from 'lucide-react';
import type { RoomDirectoryEntry } from '@/contracts';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import { GlobalTopChromeView } from '@/ui/arena';
import {
  ChamferPanel,
  ControlHintStrip,
  PageBreadcrumbBar,
  TacticalButton,
} from '@/ui/common';
import { JoinedRoomRulesAndLanCards } from './JoinedRoomRulesAndLanCards';
import { PeerTransportBadge, RoomSourceBadge } from './lobbyBadges';

export interface JoinedRoomRosterViewProps {
  room: RoomDirectoryEntry;
  copiedKey: string | null;
  onCopyText: (text: string, key: string) => void;
  onOpenNetworkDrawer: () => void;
}

/**
 * Joined multiplayer room view: seat allocation grid, member connection roster,
 * and host rules / LAN sharing cards.
 */
export function JoinedRoomRosterView({
  room,
  copiedKey,
  onCopyText,
  onOpenNetworkDrawer,
}: JoinedRoomRosterViewProps) {
  const { t, language } = useI18n();
  const isEn = language === 'en-US';

  const roomMembers = useAppStore((s) => s.roomMembers);
  const identity = useAppStore((s) => s.identity);
  const arenaCatalog = useAppStore((s) => s.arenaCatalog);
  const commands = useAppStore((s) => s.commands);
  const setScreen = useAppStore((s) => s.setScreen);

  const selfMember = identity
    ? roomMembers.find((m) => m.publicPlayerId === identity.publicPlayerId)
    : undefined;
  const [selfReadyLocal, setSelfReadyLocal] = useState(false);
  const selfReady = selfMember ? selfMember.isReady : selfReadyLocal;
  const canKickOthers = Boolean(selfMember?.isOwner || selfMember?.isActingHost || selfMember?.isAdmin);

  const arenaMeta = arenaCatalog.find((a) => a.id === room.arenaId) ?? arenaCatalog[0];
  const redSeats = arenaMeta?.redSeatIds ?? [1, 3, 7];
  const blueSeats = arenaMeta?.blueSeatIds ?? [101, 103, 107];
  const spectators = roomMembers.filter((m) => m.role === 1);

  const renderSeatCard = (seatId: number, team: 'red' | 'blue') => {
    const occupant = roomMembers.find((m) => m.role === 0 && m.robotId === seatId);
    const accentHex = team === 'red' ? '#E63946' : '#00B4D8';

    return (
      <div
        key={seatId}
        className="p-2.5 border flex items-center justify-between gap-2"
        style={{
          borderColor: occupant ? `${accentHex}70` : '#24354B',
          backgroundColor: occupant ? `${accentHex}14` : 'rgba(13, 21, 34, 0.65)',
        }}
      >
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <span className="sm-mono text-xs font-bold" style={{ color: accentHex }}>
              #{seatId}
            </span>
            {occupant ? (
              <span className="text-xs font-semibold text-white truncate">
                {occupant.displayName}
              </span>
            ) : (
              <span className="text-[11px] text-[#627893]">{t('web.room.emptySeat')}</span>
            )}
            {occupant?.isVerifiedIdentity && (
              <span title={t('web.room.verifiedIdentity')}>
                <ShieldCheck className="w-3.5 h-3.5 text-[#2ECC71] shrink-0" />
              </span>
            )}
          </div>
          {occupant && (
            <div className="flex items-center gap-1.5 mt-1">
              <PeerTransportBadge path={occupant.connectionPath} isEn={isEn} />
              <span className="text-[10px] sm-mono text-[#9BB0C9]">{occupant.rttMs} ms</span>
            </div>
          )}
        </div>

        {!occupant ? (
          <TacticalButton
            variant="ghost"
            size="xs"
            onClick={() => void commands.selectSeat?.(seatId, 0)}
          >
            {t('web.room.takeSeat')}
          </TacticalButton>
        ) : (
          <span
            className={`px-1.5 py-0.5 text-[10px] sm-mono border ${
              occupant.isReady
                ? 'bg-[#2ECC71]/18 text-[#7CF0A8] border-[#2ECC71]/45'
                : 'bg-[#131D2D] text-[#9BB0C9] border-[#334964]'
            }`}
          >
            {occupant.isReady ? t('web.room.ready') : 'WAIT'}
          </span>
        )}
      </div>
    );
  };

  return (
    <div className="relative w-full h-full flex flex-col justify-between bg-transparent text-[#F0F4F8] overflow-hidden">
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0"
        style={{
          background:
            'linear-gradient(90deg, rgba(6, 10, 17, 0.88) 0%, rgba(7, 12, 20, 0.74) 50%, rgba(7, 12, 20, 0.46) 100%)',
        }}
      />
      <GlobalTopChromeView showRobotPill={false} />
      <div className="relative z-10 flex-1 min-h-0 flex flex-col px-6 sm:px-9 pt-10 pb-3 max-w-[1240px] w-full mx-auto">
        <PageBreadcrumbBar
          breadcrumbTrail={
            isEn ? 'MAIN MENU  /  JOIN MATCH  /  ROOM' : '主菜单  /  加入比赛  /  联机房间'
          }
          pageTitle={room.roomName}
          backLabel={isEn ? 'Leave Room' : '离开房间'}
          onBack={() => {
            void commands.leaveRoom?.();
            setScreen('lobby');
          }}
          rightSlot={
            <div className="flex flex-wrap items-center gap-2">
              <RoomSourceBadge source={room.source} isEn={isEn} />
              <button
                type="button"
                onClick={() => onCopyText(room.roomCode, 'roomCode')}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-[#0F1622]/90 border border-[#334964] hover:border-[#00B4D8] text-xs sm-mono cursor-pointer"
                title={isEn ? 'Copy 6-digit Room Code' : '复制 6 位房间号'}
              >
                <span className="text-[#9BB0C9]">#</span>
                <strong className="text-[#00B4D8] tracking-widest">{room.roomCode}</strong>
                {copiedKey === 'roomCode' ? (
                  <Check className="w-3 h-3 text-[#2ECC71]" />
                ) : (
                  <Copy className="w-3 h-3 text-[#9BB0C9]" />
                )}
              </button>
              <TacticalButton
                variant="ghost"
                size="xs"
                leftIcon={<Link2 className="w-3.5 h-3.5" />}
                onClick={async () => {
                  const code = (await commands.copyRoomShareCode?.()) ?? room.roomCode;
                  if (typeof code === 'string') {
                    onCopyText(code, 'share');
                  }
                }}
              >
                {t('web.room.copyShareCode')}
              </TacticalButton>
              <TacticalButton
                variant="ghost"
                size="xs"
                leftIcon={<Settings2 className="w-3.5 h-3.5" />}
                onClick={onOpenNetworkDrawer}
              >
                {isEn ? 'Network & Relays' : '中继与网络'}
              </TacticalButton>
              <TacticalButton
                variant={selfReady ? 'success' : 'secondary'}
                size="sm"
                onClick={() => {
                  const next = !selfReady;
                  setSelfReadyLocal(next);
                  void commands.setReady?.(next);
                }}
              >
                {selfReady ? t('web.room.ready') : t('web.room.notReady')}
              </TacticalButton>
              <TacticalButton
                variant="amber"
                size="sm"
                onClick={() => void commands.startMatch?.()}
              >
                {isEn ? 'Enter Arena' : '进入赛场'}
              </TacticalButton>
            </div>
          }
          className="mb-4 shrink-0"
        />

        <div className="flex-1 min-h-0 overflow-y-auto sm-scroll grid grid-cols-1 xl:grid-cols-3 gap-4 pr-1">
          <ChamferPanel
            accent="cyan"
            accentEdge="top"
            cutSize={12}
            className="xl:col-span-2"
            header={
              <>
                <Users className="w-4 h-4 text-[#00B4D8]" />
                <span>{t('web.room.seatGrid')}</span>
              </>
            }
          >
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="space-y-2">
                <div className="text-xs font-bold text-[#E63946] uppercase tracking-wider">
                  {t('web.solo.teamRed')}
                </div>
                {redSeats.map((id) => renderSeatCard(id, 'red'))}
              </div>
              <div className="space-y-2">
                <div className="text-xs font-bold text-[#00B4D8] uppercase tracking-wider">
                  {t('web.solo.teamBlue')}
                </div>
                {blueSeats.map((id) => renderSeatCard(id, 'blue'))}
              </div>
            </div>

            {spectators.length > 0 && (
              <div className="mt-4 pt-3 border-t border-[#24354B] space-y-2">
                <div className="text-xs font-semibold text-[#9BB0C9]">
                  {t('web.solo.teamSpectator')} ({spectators.length})
                </div>
                <div className="flex flex-wrap gap-2">
                  {spectators.map((m) => (
                    <span
                      key={m.peerId}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-[#131D2D] border border-[#334964] text-xs"
                    >
                      {m.displayName}
                      {m.isVerifiedIdentity && <ShieldCheck className="w-3 h-3 text-[#2ECC71]" />}
                    </span>
                  ))}
                </div>
              </div>
            )}
          </ChamferPanel>

          <ChamferPanel
            accent="amber"
            showBrackets
            cutSize={12}
            header={
              <>
                <Wifi className="w-4 h-4 text-[#2ECC71]" />
                <span>{t('web.room.membersTitle', roomMembers.length)}</span>
              </>
            }
            bodyClassName="p-3 space-y-2 max-h-[380px] overflow-y-auto sm-scroll"
          >
            {roomMembers.map((member) => (
              <div
                key={member.peerId}
                className="p-2.5 bg-[#101824]/85 border border-[#2C405B] space-y-1.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 min-w-0">
                    {member.isOwner && <Crown className="w-3.5 h-3.5 text-[#F4A261] shrink-0" />}
                    <span className="text-xs font-bold text-white truncate">
                      {member.displayName}
                    </span>
                    {member.isVerifiedIdentity && (
                      <span title={t('web.room.verifiedIdentity')}>
                        <CheckCircle2 className="w-3.5 h-3.5 text-[#2ECC71] shrink-0" />
                      </span>
                    )}
                    {member.isOwner && (
                      <span className="px-1.5 py-[1px] text-[9.5px] bg-[#F4A261]/20 text-[#FAD48E] border border-[#F4A261]/45 shrink-0">
                        {isEn ? 'Original Host' : '原房主'}
                      </span>
                    )}
                    {member.isActingHost && !member.isOwner && (
                      <span className="px-1.5 py-[1px] text-[9.5px] bg-[#F4A261]/18 text-[#FFE0B5] border border-[#F4A261]/50 shrink-0">
                        {isEn ? 'Acting Host' : '代理房主'}
                      </span>
                    )}
                    {member.isAdmin && !member.isOwner && !member.isActingHost && (
                      <span className="px-1.5 py-[1px] text-[9.5px] bg-[#8B5CF6]/20 text-[#C4B5FD] border border-[#8B5CF6]/55 shrink-0">
                        {isEn ? 'Admin' : '管理员'}
                      </span>
                    )}
                    {member.hasLocalEngine && (
                      <span className="px-1 py-[1px] text-[9.5px] bg-[#2ECC71]/16 text-[#7CF0A8] sm-mono shrink-0">
                        MCU
                      </span>
                    )}
                  </div>
                  <span className="text-[11px] sm-mono text-[#9BB0C9] shrink-0">
                    {member.rttMs} ms
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <PeerTransportBadge path={member.connectionPath} isEn={isEn} />
                    <span className="text-[10px] sm-mono text-[#627893] truncate">
                      {member.publicPlayerId}
                    </span>
                  </div>
                  {canKickOthers &&
                    !member.isOwner &&
                    !member.isActingHost &&
                    member.peerId !== selfMember?.peerId &&
                    (selfMember?.isOwner || selfMember?.isActingHost || !member.isAdmin) &&
                    commands.kickMember && (
                    <button
                      type="button"
                      onClick={() => void commands.kickMember?.(member.peerId)}
                      className="text-[10.5px] text-[#E63946] hover:text-[#FF7883] cursor-pointer"
                    >
                      {isEn ? 'Kick' : '移出'}
                    </button>
                  )}
                </div>
              </div>
            ))}
          </ChamferPanel>

          <JoinedRoomRulesAndLanCards copiedKey={copiedKey} onCopyText={onCopyText} />
        </div>
      </div>

      <ControlHintStrip context="join-match" />
    </div>
  );
}
