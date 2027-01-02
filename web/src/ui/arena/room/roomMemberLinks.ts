import { canReceiveHostTransfer, type PeerConnectionPath, type RoomMemberView } from '@/contracts';
import { PATH_LABELS } from '@/i18n/networkLabels';
import { createLanguageTranslator, type I18nContextValue } from '@/i18n';
import type { ArenaHudMemberInfo } from '@/ui/hud/hudTypes';
import { SM_THEME } from '../arenaTheme';

export interface SeatBadgeInfo {
  short: string;
  full: string;
  color: string;
  team: 'red' | 'blue' | 'spectator';
}

const SEAT_ROLE_KEYS: Readonly<Record<number, string>> = {
  1: 'web.robotRole.heavy',
  3: 'web.robotRole.infantry',
  4: 'web.robotRole.infantry',
  6: 'web.robotRole.aerial',
  7: 'web.robotRole.sentry',
};

export function formatSeatBadge(
  robotId: number,
  role: number,
  t: I18nContextValue['t'] = createLanguageTranslator(),
): SeatBadgeInfo {
  if (role !== 0 || robotId <= 0) {
    return {
      short: t('web.roomMembers.spectatingShort'),
      full: t('web.roomMembers.spectator'),
      color: '#7A92AD',
      team: 'spectator',
    };
  }
  const isBlue = robotId >= 100;
  const num = isBlue ? robotId - 100 : robotId;
  const roleName = SEAT_ROLE_KEYS[num] ? t(SEAT_ROLE_KEYS[num]) : t('web.robotRole.robot');
  const teamShort = isBlue ? t('web.team.blueShort') : t('web.team.redShort');
  return isBlue
    ? { short: `${teamShort}${num}`, full: `${teamShort} ${num} ${roleName}`, color: SM_THEME.blue, team: 'blue' }
    : { short: `${teamShort}${num}`, full: `${teamShort} ${num} ${roleName}`, color: SM_THEME.red, team: 'red' };
}

const LINKS: Record<PeerConnectionPath | 'offline', string> = {
  'local-host': '#34D399', lan: '#34D399', ipv4: '#38BDF8', ipv6: '#38BDF8',
  relay: '#FBBF24', 'steam-sdr': '#FBBF24', connecting: '#F4A261', offline: '#FCA5A5',
};

export function getRttColor(ms?: number | null): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return '#8B9AAC';
  if (ms < 80) return '#36D97C';
  if (ms < 200) return '#38BDF8';
  return ms < 600 ? '#F4A261' : '#FF6B77';
}

export function resolveHoverMemberLinkInfo(
  member: { isSelf?: boolean; isOnline?: boolean; connectionPath?: PeerConnectionPath; rttMs?: number | null },
  self = member.isSelf,
  t = createLanguageTranslator('zh-CN'),
) {
  const path = member.connectionPath === 'local-host' ? 'connecting' : member.connectionPath ?? 'connecting';
  const tone = self ? 'local-host' : member.isOnline === false ? 'offline' : path;
  const label = t(PATH_LABELS[tone]);
  const color = LINKS[tone];
  const ms = self ? 0 : tone === 'offline' || tone === 'connecting' ? null : member.rttMs;
  const rtt = typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 ? ms : null;
  return {
    label, color, tone,
    rttLabel: rtt === null ? '--' : rtt < 1 ? '<1 ms' : `${Math.round(rtt)} ms`,
    rttColor: getRttColor(rtt),
  };
}

export function hostTransferKey(hostUid: string, ownerUid: string | null, targetUid: string) {
  return hostUid === ownerUid ? 'web.room.transferHost'
    : targetUid === ownerUid ? 'web.room.returnHost' : 'web.room.transferActingHost';
}

export function buildHudMembersByRobotId({
  members, selfUid, hostUid, ownerUid, t = createLanguageTranslator('zh-CN'),
}: {
  members: readonly RoomMemberView[];
  selfUid?: string | null;
  hostUid: string | null;
  ownerUid: string | null;
  t?: I18nContextValue['t'];
}): Map<number, ArenaHudMemberInfo> {
  const map = new Map<number, ArenaHudMemberInfo>();
  const self = members.find((m) => m.uid === selfUid && m.isOnline && m.isVerifiedIdentity);
  const host = self?.uid === hostUid;
  for (const member of members) {
    const { robotId, uid, displayName, isOnline, isAdmin, connectionPath, rttMs } = member;
    if (member.role !== 0 || robotId <= 0 || (!isOnline && map.get(robotId)?.isOnline)) continue;
    const isHost = uid === hostUid;
    const eligible = !!self && !isHost && canReceiveHostTransfer(member, self.uid);
    map.set(robotId, {
      robotId, uid, displayName, isOnline, isHost, isAdmin, connectionPath,
      isActingHost: isHost && !!ownerUid && hostUid !== ownerUid,
      canTransferHost: host && eligible,
      transferHostLabel: host && eligible ? t(hostTransferKey(self.uid, ownerUid, uid)) : undefined,
      canKick: eligible && uid !== ownerUid && (host || (self.isAdmin && !isAdmin)),
      isSelf: uid === selfUid,
      rttMs: uid === selfUid ? 0 : isOnline && rttMs >= 0 ? rttMs : undefined,
    });
  }
  return map;
}
