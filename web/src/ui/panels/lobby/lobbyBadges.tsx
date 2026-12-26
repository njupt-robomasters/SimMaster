import React from 'react';
import type { PeerConnectionPath, RoomSourceKind } from '@/contracts';

export type LobbySourceFilter = 'all' | 'webrtc' | 'lan';

const CRITICAL_TRANSPORT_ERROR_RE =
  /econnrefused|connection\s+refused|econnreset|connection\s+reset|failed\s+to\s+fetch|networkerror|network\s+request\s+failed|err_network|err_internet_disconnected|timeout|timed\s+out|etimedout|disconnected|websocket|socket.*closed|connection\s+closed|not\s+connected|no\s+room\s+transport|datachannel|ice.*fail|网络异常|网络连接|网络请求失败|连接超时|请求超时|连接已断开|无法连接|联机通道初始化失败|服务端暂时不可用/i;

/**
 * Classifies lobby action errors into semantic toast/alert levels:
 * - `'error'` (red) strictly for critical network/transport failures
 * - `'warning'` (yellow) for wrong password, locked/full rooms, validation & join rejections
 */
export function classifyLobbyActionErrorKind(err: unknown): 'warning' | 'error' {
  const raw =
    typeof err === 'string'
      ? err
      : err instanceof Error
        ? err.message
        : err &&
            typeof err === 'object' &&
            'message' in err &&
            typeof (err as { message?: unknown }).message === 'string'
          ? (err as { message: string }).message
          : '';
  return CRITICAL_TRANSPORT_ERROR_RE.test(raw) ? 'error' : 'warning';
}

export function formatArenaBadge(format: string, isEn: boolean): string {
  if (format === 'LAB') return isEn ? 'Flat' : '平地';
  return format;
}

export function RoomSourceBadge({
  source,
  isEn,
}: {
  source: RoomSourceKind;
  isEn: boolean;
}) {
  if (source === 'webrtc-public') {
    return (
      <span className="px-1.5 py-0.5 text-[10px] sm-mono bg-[#00B4D8]/16 text-[#6CE4FC] border border-[#00B4D8]/45">
        {isEn ? 'Public Match' : '公网联机'}
      </span>
    );
  }
  if (source === 'lan-ws') {
    return (
      <span className="px-1.5 py-0.5 text-[10px] sm-mono bg-[#38BDF8]/16 text-[#BAE6FD] border border-[#38BDF8]/45">
        {isEn ? 'LAN Direct' : '局域网直连'}
      </span>
    );
  }
  return (
    <span className="px-1.5 py-0.5 text-[10px] sm-mono bg-[#2ECC71]/16 text-[#7CF0A8] border border-[#2ECC71]/45">
      {isEn ? 'LAN Match' : '局域网联机'}
    </span>
  );
}

const TRANSPORT_BADGE_MAP: Record<
  PeerConnectionPath,
  { zh: string; en: string; cls: string }
> = {
  'local-host': {
    zh: '本机房主',
    en: 'Local Host',
    cls: 'bg-[#162030] text-[#F0F4F8] border-[#4A6A8F]',
  },
  'lan-direct': {
    zh: '局域网直连',
    en: 'LAN Direct',
    cls: 'bg-[#2ECC71]/16 text-[#7CF0A8] border-[#2ECC71]/45',
  },
  'ipv6-direct': {
    zh: 'IPv6 直连',
    en: 'IPv6 Direct',
    cls: 'bg-[#00B4D8]/16 text-[#7CE7FC] border-[#00B4D8]/45',
  },
  'ipv4-stun': {
    zh: '直连',
    en: 'Direct',
    cls: 'bg-[#38BDF8]/16 text-[#BAE6FD] border-[#38BDF8]/45',
  },
  'turn-relay': {
    zh: '中继加速',
    en: 'Relayed',
    cls: 'bg-[#F4A261]/16 text-[#FAD48E] border-[#F4A261]/45',
  },
  'offline-lan': {
    zh: '局域网联机',
    en: 'LAN Match',
    cls: 'bg-[#2ECC71]/16 text-[#7CF0A8] border-[#2ECC71]/45',
  },
  connecting: {
    zh: '连接中',
    en: 'Connecting',
    cls: 'bg-[#131D2D] text-[#9BB0C9] border-[#334964]',
  },
};

export function PeerTransportBadge({
  path,
  isEn,
}: {
  path: PeerConnectionPath;
  isEn: boolean;
}) {
  const info = TRANSPORT_BADGE_MAP[path] ?? TRANSPORT_BADGE_MAP.connecting;
  return (
    <span className={`px-1.5 py-0.5 text-[10px] sm-mono border ${info.cls}`}>
      {isEn ? info.en : info.zh}
    </span>
  );
}
