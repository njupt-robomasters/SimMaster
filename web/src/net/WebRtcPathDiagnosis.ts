import type { PeerConnectionPath, RoomMemberView } from '@/contracts';
import {
  classifyCandidatePair,
  inspectPeerConnectionPath,
  isGlobalIpv6,
  isIpv4Address,
  isMdnsHostname,
  isPrivateOrLinkLocalIpv4,
  isPrivateOrLinkLocalIpv6,
  type CandidatePairStatsLike,
  type IceCandidateStatsLike,
  type PeerPathDiagnosis,
} from './WebRtcRoomTransport';

export {
  classifyCandidatePair,
  inspectPeerConnectionPath,
  isGlobalIpv6,
  isIpv4Address,
  isMdnsHostname,
  isPrivateOrLinkLocalIpv4,
  isPrivateOrLinkLocalIpv6,
  type CandidatePairStatsLike,
  type IceCandidateStatsLike,
  type PeerPathDiagnosis,
};

export interface PeerConnectionPathLabelSpec {
  zh: string;
  en: string;
}

/**
 * Canonical localized member-roster path labels matching `UnifiedMultiplayerLobby.tsx`
 * and SimMaster's 6 connection transport classes (`局域网直连` / `IPv6` / `IPv4打洞` / `TURN` / `离线LAN`).
 */
export const PEER_CONNECTION_PATH_LABELS: Readonly<
  Record<PeerConnectionPath, PeerConnectionPathLabelSpec>
> = Object.freeze({
  'local-host': { zh: '本机房主', en: 'Local Host' },
  'lan-direct': { zh: '局域网直连', en: 'LAN Direct' },
  'ipv6-direct': { zh: 'IPv6', en: 'IPv6 Direct' },
  'ipv4-stun': { zh: 'IPv4打洞', en: 'IPv4 STUN' },
  'turn-relay': { zh: 'TURN', en: 'TURN Relay' },
  'offline-lan': { zh: '离线LAN', en: 'Offline LAN' },
  connecting: { zh: '连接中', en: 'Connecting' },
});

export interface MemberPathBadgeSummary {
  peerId: string;
  path: PeerConnectionPath;
  labelZh: string;
  labelEn: string;
  /** Non-negative finite RTT in milliseconds, or `null` when unavailable/not applicable. */
  rttMs: number | null;
  formattedZh: string;
  formattedEn: string;
}

/**
 * Returns the canonical display label for a `PeerConnectionPath`.
 */
export function getPeerConnectionPathLabel(
  path: PeerConnectionPath,
  locale: 'zh-CN' | 'en-US' = 'zh-CN'
): string {
  const spec = PEER_CONNECTION_PATH_LABELS[path] ?? PEER_CONNECTION_PATH_LABELS.connecting;
  return locale === 'en-US' ? spec.en : spec.zh;
}

/**
 * Formats a member roster connection path badge including latency in milliseconds when valid
 * (e.g. `局域网直连 2.4ms`, `IPv6 18.5ms`, `IPv4打洞 32ms`, `TURN 68ms`, `离线LAN 1.5ms`).
 */
export function formatMemberPathBadge(
  path: PeerConnectionPath,
  rttMs?: number | null,
  locale: 'zh-CN' | 'en-US' = 'zh-CN'
): string {
  const label = getPeerConnectionPathLabel(path, locale);
  if (path === 'local-host' || path === 'connecting') {
    return label;
  }
  if (typeof rttMs === 'number' && Number.isFinite(rttMs) && rttMs >= 0) {
    const rounded = Math.round(rttMs * 100) / 100;
    return `${label} ${rounded}ms`;
  }
  return label;
}

/**
 * Builds a structured member-roster path diagnosis badge summary from a `RoomMemberView`.
 */
export function diagnoseMemberConnectionPath(
  member: Pick<RoomMemberView, 'peerId' | 'connectionPath' | 'rttMs'>
): MemberPathBadgeSummary {
  const path: PeerConnectionPath =
    member.connectionPath in PEER_CONNECTION_PATH_LABELS ? member.connectionPath : 'connecting';
  const validRtt =
    path !== 'local-host' &&
    path !== 'connecting' &&
    typeof member.rttMs === 'number' &&
    Number.isFinite(member.rttMs) &&
    member.rttMs >= 0
      ? Math.round(member.rttMs * 100) / 100
      : null;

  const spec = PEER_CONNECTION_PATH_LABELS[path];
  return {
    peerId: member.peerId,
    path,
    labelZh: spec.zh,
    labelEn: spec.en,
    rttMs: validRtt,
    formattedZh: formatMemberPathBadge(path, validRtt, 'zh-CN'),
    formattedEn: formatMemberPathBadge(path, validRtt, 'en-US'),
  };
}
