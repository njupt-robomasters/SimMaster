import type { RoomConnectionNotice } from '@/contracts/RoomRecovery';
import type { MultiplayerSnapshot } from './multiplayer/roomShareAndDirectory';
import { APP_VERSION, versionLabel } from './ProtoCodec';
import { CONNECT_TIMEOUT_MS, HOST_LOST_MS, SIGNAL_OFFLINE_MS } from './netConstants';

export interface ConnectionSample {
  now: number;
  signalLostAt: number | null; connectingSince: number | null;
  /** Last authenticated host traffic, or the instant a closed PC was observed. */
  lastHostRx: number | null; closed: boolean;
  /** True while the current host is still answering on signaling without a graceful close. */
  hostAlive?: boolean;
  /** A new authority was announced but its roster has not been verified yet. */
  handover?: boolean;
  /** Zero-based position among verified successors, -1 when ineligible. */
  rank: number;
}

export function evaluateConnection(s: ConnectionSample): { notice: RoomConnectionNotice | null; promote: boolean } {
  const silence = s.lastHostRx === null ? 0 : s.now - s.lastHostRx;
  const promote = !s.handover && s.signalLostAt === null && s.lastHostRx !== null && s.rank >= 0 && !s.hostAlive &&
    silence >= (s.closed ? 0 : HOST_LOST_MS) + s.rank * HOST_LOST_MS / 2;
  if (s.signalLostAt !== null && s.now - s.signalLostAt >= SIGNAL_OFFLINE_MS / 3) {
    return { notice: { reason: 'signal', blocking: s.now - s.signalLostAt >= SIGNAL_OFFLINE_MS }, promote };
  }
  const timeout = s.connectingSince !== null && s.now - s.connectingSince >= CONNECT_TIMEOUT_MS;
  if (s.handover && !timeout) return { notice: { reason: 'handover', blocking: false }, promote };
  const warn = !promote && (timeout || silence >= HOST_LOST_MS / 2);
  return { notice: warn ? { reason: 'host', blocking: timeout } : null, promote };
}

export const winsElection = (epoch: number, rank: number, currentEpoch: number, currentRank: number) =>
  epoch > currentEpoch || (epoch === currentEpoch && rank < currentRank);

/** A deputy can pass on the active role. Only the permanent owner can pass on ownership. */
export function grantsOwnership(host: string, owner: string | null, permanent?: boolean) {
  return host === owner && permanent === true;
}

type Authority = Pick<MultiplayerSnapshot, 'hostUid' | 'ownerUid' | 'epoch' | 'isHost' | 'members'>;

/** Both same-epoch split resolution and ordinary succession preserve ownership. */
export function decideAnnouncement(s: Authority, uid: string, epoch: number, owner: string,
  healthy: boolean, grantedTo?: string, self?: string): 'ignore' | 'defend' | 'follow' {
  if (!uid || !owner || !Number.isSafeInteger(epoch) || epoch <= 0) return 'ignore';
  const sameOwner = !s.ownerUid || owner === s.ownerUid;
  if (!sameOwner) {
    const direct = s.hostUid === s.ownerUid && owner === uid;
    const granted = direct && grantedTo === uid;
    // A disconnected observer may have missed both the owner's return and a later transfer.
    // The permanent owner never surrenders ownership to an unsolicited announcement.
    const localOwner = s.ownerUid === self || (s.isHost && s.hostUid === s.ownerUid);
    const catchUp = !healthy && !localOwner && uid !== s.hostUid && (direct || epoch > s.epoch + 1);
    if (epoch <= s.epoch || (!granted && !catchUp)) return 'ignore';
  }
  const candidate = s.members.find(m => m.uid === uid);
  if (s.members.length && !candidate && (!s.isHost || !sameOwner) && (epoch <= s.epoch || healthy)) return 'ignore';
  const incumbent = s.members.find(m => m.uid === s.hostUid)?.joinSeq ?? Infinity;
  const split = s.isHost && sameOwner && epoch === s.epoch && !candidate;
  if (split && s.hostUid !== owner && (uid === owner || uid < s.hostUid!)) return 'follow';
  if (winsElection(epoch, candidate?.joinSeq ?? Infinity, s.epoch, incumbent)) return 'follow';
  return split || (s.isHost && epoch === s.epoch && !!candidate && incumbent < candidate.joinSeq) ? 'defend' : 'ignore';
}

export type Promotion = 'transfer' | 'return' | 'replacement' | 'leave' | 'close' | 'timeout';

/** The displayed roster stays intact until WELCOME. A zero revision disallows election and sends. */
export function followingHost(s: Pick<MultiplayerSnapshot, 'status' | 'isHost' | 'connectionNotice' | 'ownerUid'>,
  hostUid: string, ownerUid: string, epoch: number) {
  const handover = s.status === 'connected' || s.isHost;
  const reason = !handover ? 'join' : ownerUid !== s.ownerUid ? 'transfer' : hostUid === ownerUid ? 'return' : 'succession';
  const patch = {
    isHost: false, hostUid, ownerUid, epoch, metaRevision: 0, arenaEpoch: 0,
    status: handover ? 'connected' : 'joining', localConnectionPath: 'connecting',
    connectionNotice: handover ? { reason: 'handover', blocking: false } : s.connectionNotice,
  } satisfies Partial<MultiplayerSnapshot>;
  return { reason, patch };
}

/** A live predecessor has the same reconnect grace as every other confirmed peer. */
export function promotedHost(s: Authority, self: string, reason: Promotion, permanent: boolean) {
  const live = reason === 'transfer' || reason === 'return' || reason === 'replacement';
  const members = s.members.filter(m => reason !== 'leave' || m.uid !== s.hostUid).map(m => {
    if (m.uid === self) return { ...m, connectionPath: 'local-host' as const, rttMs: 0, isOnline: true };
    return { ...m, connectionPath: 'connecting' as const, isOnline: (live || m.uid !== s.hostUid) && m.isOnline };
  });
  const handover = live && members.some(m => m.isOnline && m.uid !== self);
  return {
    status: 'hosting', hostUid: self, ownerUid: reason === 'transfer' && permanent && s.hostUid === s.ownerUid ? self : s.ownerUid!,
    epoch: s.epoch + 1, isHost: true, members, localConnectionPath: 'local-host',
    connectionNotice: handover ? { reason: 'handover', blocking: false } : null,
  } satisfies Partial<MultiplayerSnapshot>;
}

export const isPeerOnline = (open: boolean, lastRx: number, now: number) => open && now - lastRx < HOST_LOST_MS;

export const versionMismatch = (version: string) => `房间版本 (${versionLabel(version)}) 与当前客户端 (${versionLabel(APP_VERSION)}) 不一致，无法加入`;
