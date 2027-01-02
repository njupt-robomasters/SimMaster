import type { RoomMemberView } from '@/contracts';
import type { RoomConnectionNotice } from '@/contracts/RoomRecovery';
import type { MultiplayerSnapshot } from './multiplayer/roomShareAndDirectory';
import { APP_VERSION, versionLabel } from './ProtoCodec';
import { CONNECT_TIMEOUT_MS, HOST_LOST_MS, SIGNAL_OFFLINE_MS } from './netConstants';

export interface ConnectionSample {
  now: number; signalLostAt: number | null; connectingSince: number | null; lastHostRx: number | null;
  closed: boolean; hostAlive?: boolean; handover?: boolean; rank: number;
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

export function grantsOwnership(host: string, owner: string | null, permanent?: boolean) {
  return host === owner && permanent === true;
}

type Authority = Pick<MultiplayerSnapshot, 'hostUid' | 'ownerUid' | 'epoch' | 'isHost' | 'members'>;

export function decideAnnouncement(
  s: Authority, uid: string, epoch: number, owner: string,
  healthy: boolean, grantedTo?: string, self?: string,
): 'ignore' | 'defend' | 'follow' {
  if (!uid || !owner || !Number.isSafeInteger(epoch) || epoch <= 0) return 'ignore';
  const sameOwner = !s.ownerUid || owner === s.ownerUid;
  if (!sameOwner) {
    const direct = s.hostUid === s.ownerUid && owner === uid;
    const granted = direct && grantedTo === uid;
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

export function followingHost(
  s: Pick<MultiplayerSnapshot, 'status' | 'isHost' | 'connectionNotice' | 'ownerUid'>,
  hostUid: string, ownerUid: string, epoch: number,
) {
  const handover = s.status === 'connected' || s.isHost;
  const reason = !handover ? 'join' : ownerUid !== s.ownerUid ? 'transfer' : hostUid === ownerUid ? 'return' : 'succession';
  const patch = {
    isHost: false, hostUid, ownerUid, epoch, metaRevision: 0, arenaEpoch: 0,
    status: handover ? 'connected' : 'joining', localConnectionPath: 'connecting',
    connectionNotice: handover ? { reason: 'handover', blocking: false } : s.connectionNotice,
  } satisfies Partial<MultiplayerSnapshot>;
  return { reason, patch };
}

export function promotedHost(s: Authority, self: string, reason: Promotion, permanent: boolean) {
  const live = reason === 'transfer' || reason === 'return' || reason === 'replacement';
  const members = s.members.filter(m => reason !== 'leave' || m.uid !== s.hostUid).map(m =>
    m.uid === self
      ? { ...m, connectionPath: 'local-host' as const, rttMs: 0, isOnline: true }
      : { ...m, connectionPath: 'connecting' as const, isOnline: (live || m.uid !== s.hostUid) && m.isOnline });
  const handover = live && members.some(m => m.isOnline && m.uid !== self);
  return {
    status: 'hosting', hostUid: self,
    ownerUid: reason === 'transfer' && permanent && s.hostUid === s.ownerUid ? self : s.ownerUid!,
    epoch: s.epoch + 1, isHost: true, members, localConnectionPath: 'local-host',
    connectionNotice: handover ? { reason: 'handover', blocking: false } : null,
  } satisfies Partial<MultiplayerSnapshot>;
}

export const isPeerOnline = (open: boolean, lastRx: number, now: number) => open && now - lastRx < HOST_LOST_MS;
export const versionMismatch = (version: string) =>
  `房间版本 (${versionLabel(version)}) 与当前客户端 (${versionLabel(APP_VERSION)}) 不一致，无法加入`;

export interface RoomCoreState {
  phase: 'idle' | 'hosting' | 'joining' | 'connected';
  selfId: string; hostUid: string | null; ownerUid: string | null; epoch: number; metaRevision: number;
  members: readonly RoomMemberView[]; connectionNotice: RoomConnectionNotice | null;
  offlineSince: number | null; connectingSince: number | null; hostSeenAt: number | null;
  lastTickAt: number; restoredAt: number; lastProbeAt: number;
  closed: boolean; departedHost: string | null;
  transfer: { target: string; permanent: boolean; at: number } | null;
  pendingTransfer: boolean | null; reclaim: boolean;
}

export type RoomCoreEvent =
  | { type: 'open'; now: number; selfId: string; isHost: boolean; hostUid: string | null; ownerUid: string | null; epoch: number; members: readonly RoomMemberView[] }
  | { type: 'signal-ready'; now: number; ready: boolean; silentMs: number }
  | { type: 'host-announced'; now: number; uid: string; epoch: number; ownerUid: string; healthy: boolean; sessionMatches: boolean }
  | { type: 'welcome-applied'; now: number; fromUid: string; epoch: number; ownerUid: string; metaRevision: number; members: readonly RoomMemberView[] }
  | { type: 'host-left'; now: number; uid: string; voluntary: boolean }
  | { type: 'transport-closed'; now: number; uid: string; graceful: boolean }
  | { type: 'transfer-observed'; now: number; target: string; permanent: boolean }
  | { type: 'transfer-received'; now: number; targetUid: string; permanent: boolean; busy: boolean }
  | { type: 'clear-transfer' } | { type: 'reclaim-sent' } | { type: 'reset' }
  | { type: 'retry-host'; now: number }
  | { type: 'tick'; now: number; busy: boolean; hostRx: number | null }
  | { type: 'sync-snapshot'; status: MultiplayerSnapshot['status']; isHost: boolean; hostUid: string | null; ownerUid: string | null; epoch: number; metaRevision: number; members: readonly RoomMemberView[]; connectionNotice: RoomConnectionNotice | null };

export type RoomCoreEffect =
  | { type: 'host-seen' } | { type: 'query-host' } | { type: 'retry-host' } | { type: 'clear-offline-at' }
  | { type: 'defend-host'; epoch: number; ownerUid: string }
  | { type: 'follow-host'; uid: string; ownerUid: string; epoch: number; reason: string; patch: Partial<MultiplayerSnapshot>; wasHost: boolean; hadMember: boolean }
  | { type: 'promote-host'; fromEpoch: number; reason: Promotion; permanent: boolean; patch: ReturnType<typeof promotedHost> }
  | { type: 'reclaim-host'; epoch: number }
  | { type: 'set-notice'; notice: RoomConnectionNotice | null; unblocked: boolean }
  | { type: 'refresh-online-rx'; now: number }
  | { type: 'mark-host-rx'; uid: string; now: number }
  | { type: 'maintain-links'; now: number; lastHostRx: number | null };

export function createInitialRoomCoreState(): RoomCoreState {
  return {
    phase: 'idle', selfId: '', hostUid: null, ownerUid: null, epoch: 0, metaRevision: 0,
    members: [], connectionNotice: null, offlineSince: null, connectingSince: null,
    hostSeenAt: null, lastTickAt: 0, restoredAt: -Infinity, lastProbeAt: -Infinity,
    closed: false, departedHost: null, transfer: null, pendingTransfer: null, reclaim: false,
  };
}

const authorityOf = (s: RoomCoreState): Authority =>
  ({ hostUid: s.hostUid, ownerUid: s.ownerUid, epoch: s.epoch, isHost: s.phase === 'hosting', members: s.members as RoomMemberView[] });

function applyPromotion(s: RoomCoreState, reason: Promotion, permanent: boolean) {
  const patch = promotedHost(authorityOf(s), s.selfId, reason, permanent);
  return {
    state: {
      ...s, phase: 'hosting' as const, hostUid: s.selfId, ownerUid: patch.ownerUid, epoch: patch.epoch,
      members: patch.members, connectionNotice: patch.connectionNotice, connectingSince: null, hostSeenAt: null,
      departedHost: null, pendingTransfer: null, transfer: null, reclaim: false, closed: false, lastProbeAt: -Infinity,
    },
    effects: [{ type: 'promote-host' as const, fromEpoch: s.epoch, reason, permanent, patch }],
  };
}

/** Pure room authority & fault-tolerance state machine driven exclusively by injected monotonic timestamps. */
export function reduceRoomCore(state: RoomCoreState, event: RoomCoreEvent): { state: RoomCoreState; effects: RoomCoreEffect[] } {
  switch (event.type) {
    case 'reset': return { state: createInitialRoomCoreState(), effects: [] };
    case 'clear-transfer': return { state: { ...state, transfer: null }, effects: [] };
    case 'reclaim-sent': return { state: { ...state, reclaim: false }, effects: [] };
    case 'open':
      return {
        state: {
          ...createInitialRoomCoreState(), phase: event.isHost ? 'hosting' : 'joining', selfId: event.selfId,
          hostUid: event.hostUid, ownerUid: event.ownerUid, epoch: event.epoch, metaRevision: event.isHost ? 1 : 0,
          members: event.members, lastTickAt: event.now, offlineSince: event.now, connectingSince: event.isHost ? null : event.now,
        },
        effects: [],
      };
    case 'sync-snapshot':
      return {
        state: {
          ...state, phase: event.isHost ? 'hosting' : event.status === 'connected' ? 'connected' : event.status === 'joining' ? 'joining' : 'idle',
          hostUid: event.hostUid, ownerUid: event.ownerUid, epoch: event.epoch, metaRevision: event.metaRevision,
          members: event.members, connectionNotice: event.connectionNotice,
        },
        effects: [],
      };
    case 'signal-ready': {
      const effects: RoomCoreEffect[] = [];
      let next = state;
      if (event.ready && !state.closed && state.offlineSince !== null) {
        next = { ...next, restoredAt: event.now, lastProbeAt: -Infinity };
        effects.push({ type: 'clear-offline-at' }, { type: 'refresh-online-rx', now: event.now });
      }
      return { state: { ...next, offlineSince: event.ready ? null : state.offlineSince ?? (event.now - event.silentMs) }, effects };
    }
    case 'host-announced': {
      if (state.hostUid === event.uid && event.epoch === state.epoch) {
        return state.phase === 'hosting' || !event.sessionMatches || event.ownerUid !== state.ownerUid
          ? { state, effects: [] }
          : { state: { ...state, hostSeenAt: event.now }, effects: [{ type: 'host-seen' }] };
      }
      const grant = state.transfer?.permanent && (state.phase !== 'hosting' || event.sessionMatches) ? state.transfer.target : undefined;
      const decision = decideAnnouncement(authorityOf(state), event.uid, event.epoch, event.ownerUid, event.healthy, grant, state.selfId);
      if (decision === 'defend') return { state, effects: [{ type: 'defend-host', epoch: event.epoch, ownerUid: state.ownerUid! }] };
      if (decision !== 'follow') return { state, effects: [] };
      const { reason, patch } = followingHost({ status: state.phase, isHost: state.phase === 'hosting', connectionNotice: state.connectionNotice, ownerUid: state.ownerUid }, event.uid, event.ownerUid, event.epoch);
      return {
        state: {
          ...state, phase: patch.status, hostUid: event.uid, ownerUid: event.ownerUid, epoch: event.epoch, metaRevision: 0,
          connectionNotice: patch.connectionNotice ?? null, connectingSince: state.connectingSince ?? event.now,
          hostSeenAt: event.now, lastProbeAt: event.now, departedHost: null, pendingTransfer: null, transfer: null, reclaim: false, closed: false,
        },
        effects: [{ type: 'follow-host', uid: event.uid, ownerUid: event.ownerUid, epoch: event.epoch, reason, patch, wasHost: state.phase === 'hosting', hadMember: state.members.some(m => m.uid === event.uid) }],
      };
    }
    case 'welcome-applied': {
      const next: RoomCoreState = {
        ...state, phase: 'connected', hostUid: event.fromUid, ownerUid: event.ownerUid, epoch: event.epoch,
        metaRevision: event.metaRevision, members: event.members, connectionNotice: null,
        reclaim: state.connectingSince !== null ? event.ownerUid === state.selfId : state.reclaim,
        connectingSince: null, closed: false,
      };
      return event.fromUid === state.selfId ? applyPromotion(next, 'replacement', false) : { state: next, effects: [] };
    }
    case 'host-left': {
      const departedHost = event.voluntary ? event.uid : state.departedHost;
      if (state.closed) return { state: { ...state, departedHost }, effects: [] };
      return { state: { ...state, departedHost, closed: true, hostSeenAt: null }, effects: [{ type: 'mark-host-rx', uid: event.uid, now: event.now }] };
    }
    case 'transport-closed': {
      const base = { ...state, pendingTransfer: null };
      return event.graceful && state.connectingSince === null
        ? reduceRoomCore(base, { type: 'host-left', now: event.now, uid: event.uid, voluntary: false })
        : { state: { ...base, connectingSince: state.connectingSince ?? event.now }, effects: [{ type: 'query-host' }] };
    }
    case 'transfer-observed': {
      const notice: RoomConnectionNotice = { reason: 'handover', blocking: false };
      return {
        state: { ...state, transfer: { target: event.target, permanent: event.permanent, at: event.now }, connectionNotice: notice },
        effects: [{ type: 'set-notice', notice, unblocked: false }],
      };
    }
    case 'transfer-received':
      if (state.offlineSince !== null || event.busy) {
        return { state: event.targetUid === state.ownerUid ? { ...state, reclaim: true } : { ...state, pendingTransfer: event.permanent }, effects: [] };
      }
      return applyPromotion(state, event.targetUid === state.ownerUid ? 'return' : 'transfer', event.permanent);
    case 'retry-host':
      return {
        state: { ...state, connectingSince: event.now, restoredAt: event.now, lastProbeAt: event.now, connectionNotice: null },
        effects: [
          ...(state.hostUid ? [{ type: 'mark-host-rx' as const, uid: state.hostUid, now: event.now }] : []),
          { type: 'set-notice', notice: null, unblocked: false }, { type: 'retry-host' }, { type: 'query-host' },
        ],
      };
    case 'tick': {
      if (state.phase === 'idle') return { state, effects: [] };
      const effects: RoomCoreEffect[] = [];
      const restoredAt = !state.closed && (event.busy || event.now - state.lastTickAt > HOST_LOST_MS / 6) ? event.now : state.restoredAt;
      const isHost = state.phase === 'hosting';
      const rank = event.busy || isHost || !state.hostUid || !state.members.some(m => m.uid === state.hostUid) ? -1
        : state.members.filter(m => m.isOnline && m.uid !== state.hostUid).findIndex(m => m.uid === state.selfId);
      const lastHostRx = !isHost && state.hostUid && (state.members.length || state.phase === 'connected') ? Math.max(event.hostRx ?? 0, restoredAt) : null;
      const silence = lastHostRx === null ? 0 : event.now - lastHostRx;
      let lastProbeAt = state.lastProbeAt;
      if (!isHost && !state.closed && state.offlineSince === null && (state.members.length || state.phase === 'connected') &&
          (state.connectingSince !== null || silence >= HOST_LOST_MS / 2) && event.now - lastProbeAt >= HOST_LOST_MS / 2) {
        lastProbeAt = event.now;
        effects.push({ type: 'query-host' });
      }
      if (state.offlineSince !== null) effects.push({ type: 'clear-offline-at' });
      const nextBase: RoomCoreState = { ...state, lastTickAt: event.now, restoredAt, lastProbeAt };
      const hostAlive = !state.closed && state.hostSeenAt !== null && event.now - state.hostSeenAt < HOST_LOST_MS;
      const handover = state.transfer ? event.now - state.transfer.at < HOST_LOST_MS
        : isHost ? state.connectionNotice?.reason === 'handover' : state.phase === 'connected' && !state.metaRevision;
      if (state.pendingTransfer !== null && !event.busy && !state.closed && state.offlineSince === null && state.connectingSince === null) {
        const promoted = applyPromotion(nextBase, 'transfer', state.pendingTransfer);
        return { state: promoted.state, effects: [...effects, ...promoted.effects] };
      }
      const { promote, notice } = evaluateConnection({
        now: event.now, rank, lastHostRx, closed: state.closed, hostAlive, handover,
        signalLostAt: state.offlineSince, connectingSince: state.connectingSince,
      });
      if (promote) {
        const reason: Promotion = state.departedHost === state.hostUid ? 'leave' : state.closed ? 'close' : 'timeout';
        const promoted = applyPromotion(nextBase, reason, false);
        return { state: promoted.state, effects: [...effects, ...promoted.effects] };
      }
      let next = nextBase;
      if (state.connectionNotice?.reason !== notice?.reason || state.connectionNotice?.blocking !== notice?.blocking) {
        next = { ...next, connectionNotice: notice };
        effects.push({ type: 'set-notice', notice, unblocked: Boolean(state.connectionNotice?.blocking && !notice?.blocking) });
      }
      if (notice?.blocking || next.connectingSince !== null || (handover && next.closed)) return { state: next, effects };
      if (!isHost && !event.busy && !next.closed && next.offlineSince === null && hostAlive && silence >= HOST_LOST_MS) {
        return { state: { ...next, connectingSince: event.now, lastProbeAt: event.now }, effects: [...effects, { type: 'retry-host' }, { type: 'query-host' }] };
      }
      if (next.reclaim && !event.busy && next.offlineSince === null && !notice && !next.closed && next.ownerUid === next.selfId) {
        effects.push({ type: 'reclaim-host', epoch: next.epoch });
      }
      effects.push({ type: 'maintain-links', now: event.now, lastHostRx });
      return { state: next, effects };
    }
  }
}
