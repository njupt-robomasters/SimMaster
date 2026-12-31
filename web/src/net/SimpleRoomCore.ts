import type { RoomConnectionNotice } from '@/contracts/RoomRecovery';
import { APP_VERSION } from './ProtoCodec';
import { CONNECT_TIMEOUT_MS, HOST_LOST_MS, SIGNAL_OFFLINE_MS } from './netConstants';

export interface ConnectionSample {
  now: number;
  signalLostAt: number | null; connectingSince: number | null;
  /** Last authenticated host traffic, or the instant a closed PC was observed. */
  lastHostRx: number | null; closed: boolean;
  /** True while the current host is still answering on signaling without a graceful close. */
  hostAlive?: boolean;
  /** Zero-based position among verified successors, -1 when ineligible. */
  rank: number;
}

export function evaluateConnection(s: ConnectionSample): { notice: RoomConnectionNotice | null; promote: boolean } {
  const silence = s.lastHostRx === null ? 0 : s.now - s.lastHostRx;
  const promote = s.signalLostAt === null && s.lastHostRx !== null && s.rank >= 0 && !s.hostAlive &&
    silence >= (s.closed ? 0 : HOST_LOST_MS) + s.rank * HOST_LOST_MS / 2;
  if (s.signalLostAt !== null && s.now - s.signalLostAt >= SIGNAL_OFFLINE_MS / 3) {
    return { notice: { reason: 'signal', blocking: s.now - s.signalLostAt >= SIGNAL_OFFLINE_MS }, promote };
  }
  const timeout = s.connectingSince !== null && s.now - s.connectingSince >= CONNECT_TIMEOUT_MS;
  const warn = !promote && (timeout || silence >= HOST_LOST_MS / 2);
  return { notice: warn ? { reason: 'host', blocking: timeout } : null, promote };
}

export const winsElection = (epoch: number, rank: number, currentEpoch: number, currentRank: number) =>
  epoch > currentEpoch || (epoch === currentEpoch && rank < currentRank);

export const isPeerOnline = (open: boolean, lastRx: number, now: number) => open && now - lastRx < HOST_LOST_MS;

export const versionMismatch = (version: string) => `房间版本 (v${version}) 与当前客户端 (v${APP_VERSION}) 不一致，无法加入`;
