import type { RoomMemberView, SignedIdentityResponse } from '@/contracts';
import type { IdentityService } from '@/identity/IdentityService';
import { bytesToHex, sha256Sync, utf8ToBytes } from '@/identity/cryptoPrimitives';
import type { AuthorityOps } from './hostElection';
import {
  buildCheckpointSnapshot,
  type AuthoritativeRoomCheckpoint, type HostHandoverSnapshotMessage, type MigrationRuntimeState,
} from './migrationFrames';
import { isValidCheckpointShape } from './ownerReturnVerifier';
import { commitTransfer } from './voluntaryTransfer';

export interface SessionReceipt {
  type: 'session_receipt';
  signature: SignedIdentityResponse;
}

function sessionNonce(from: string, to: string, checkpoint: AuthoritativeRoomCheckpoint): string {
  return 'room-session-transfer:' + bytesToHex(sha256Sync(utf8ToBytes(JSON.stringify([from, to, checkpoint]))));
}

function receiptNonce(nonce: string): string {
  return 'room-session-receipt:' + nonce.slice(nonce.lastIndexOf(':') + 1);
}

function replaceAuthority(
  state: MigrationRuntimeState, member: RoomMemberView, ops: AuthorityOps,
): HostHandoverSnapshotMessage {
  const prior = state.selfPeerId, next = member.peerId, epoch = state.authorityEpoch + 1;
  const cp = buildCheckpointSnapshot(state, epoch, ops.nowFn(), ops.callbacks.captureCheckpointState());
  cp.seq++;
  const roster = state.electorate!;
  cp.electorate = {
    ...roster, version: roster.version + 1,
    voters: roster.voters.map(([uid, peer]) => [uid, peer === prior ? next : peer]),
    previous: roster.previous?.map(([uid, peer]) => [uid, peer === prior ? next : peer]),
  };
  cp.members = cp.members.filter(m => m.peerId !== next).map(m => m.peerId === prior
    ? { ...member, connectionPath: 'local-host', rttMs: 0 } : m);
  if (cp.roomMeta?.members) {
    cp.roomMeta = {
      ...cp.roomMeta,
      members: cp.roomMeta.members.filter(m => m.peerId !== next).map(m => m.peerId === prior
        ? { ...m, peerId: next, displayName: member.displayName, hasLocalEngine: member.hasLocalEngine, natType: member.natType }
        : m),
    };
  }
  const membership = cp.membership ?? { departed: [], kicked: [] };
  const replaced = (membership.replaced ?? []).filter(([peer]) => peer !== next && peer !== prior);
  cp.membership = { ...membership, replaced: [...replaced.slice(-127), [prior, state.selfPublicId]] };
  return {
    type: 'host_handover_snapshot', transferKind: 'session-transfer', authorityEpoch: epoch,
    fromActingHostPeerId: prior, targetOwnerPeerId: next, targetOwnerPublicId: state.selfPublicId, checkpoint: cp,
  };
}

/** Same identity, different transport. Relinquish the writer before the ordered
 * handover leaves this peer. A missing receipt can never reactivate the old writer. */
export class SessionTransfer {
  private outgoing?: MigrationRuntimeState;
  private pending?: { peer: string; nonce: string; finish: () => void };
  private receipt?: { from: string; signature: SignedIdentityResponse; nonce: string };

  constructor(private readonly identity: IdentityService) {}

  get sending() { return this.outgoing !== undefined; }

  clear(): void {
    this.outgoing = this.receipt = undefined;
    this.pending?.finish();
  }

  async send(
    s: MigrationRuntimeState, member: RoomMemberView, ops: AuthorityOps, relinquish: () => boolean,
  ): Promise<boolean> {
    const id = this.identity.getIdentity();
    if (!id || this.sending || !s.active || s.mutationFrozen || s.actingHostPeerId !== s.selfPeerId ||
        s.selfPublicId !== id.publicPlayerId || member.publicPlayerId !== s.selfPublicId || member.peerId === s.selfPeerId ||
        !s.electorate?.voters.some(([uid, peer]) => uid === id.publicPlayerId && peer === s.selfPeerId)) return false;
    this.outgoing = s;
    try {
      const msg = replaceAuthority(s, member, ops);
      const nonce = sessionNonce(s.selfPeerId, member.peerId, msg.checkpoint);
      msg.ownerProof = await this.identity.signChallenge(id, { roomId: s.roomId, nonce, issuedAtMs: ops.nowFn() });
      if (this.outgoing !== s || !s.active || s.authorityEpoch + 1 !== msg.authorityEpoch ||
          s.mutationFrozen || s.actingHostPeerId !== s.selfPeerId || !relinquish()) return false;
      await new Promise<void>(resolve => {
        let timer: ReturnType<typeof setTimeout>;
        const finish = () => { clearTimeout(timer); this.pending = undefined; resolve(); };
        this.pending = { peer: member.peerId, nonce: receiptNonce(nonce), finish };
        const delays = [180, 400, 900];
        const send = (attempt: number) => {
          if (attempt === delays.length) return finish();
          timer = setTimeout(() => send(attempt + 1), delays[attempt]);
          for (const m of msg.checkpoint.members) {
            if (m.isOnline && m.isVerifiedIdentity) ops.sendControl(3, msg, m.peerId);
          }
        };
        send(0);
      });
      return this.outgoing === s && s.active;
    } finally {
      if (this.outgoing === s) this.outgoing = undefined;
    }
  }

  async acknowledge(s: MigrationRuntimeState, from: string, msg: SessionReceipt): Promise<void> {
    const pending = this.pending;
    if (!pending || pending.peer !== from || msg.signature?.proof?.publicPlayerId !== s.selfPublicId) return;
    if (await this.identity.verifyChallengeSignature(msg.signature, pending.nonce) && this.pending === pending) pending.finish();
  }

  async accept(
    s: MigrationRuntimeState, from: string, msg: HostHandoverSnapshotMessage, ops: AuthorityOps,
    mayTransfer: () => boolean,
  ): Promise<void> {
    const { checkpoint: cp, targetOwnerPeerId: next, targetOwnerPublicId: uid, ownerProof: proof } = msg;
    if (!from || from === next || msg.fromActingHostPeerId !== from || !uid || proof?.proof?.publicPlayerId !== uid ||
        !isValidCheckpointShape(cp) || cp.roomCode !== s.roomCode || cp.authorityEpoch !== msg.authorityEpoch ||
        (s.roomId !== 'room_' + s.roomCode && s.roomId !== cp.roomId)) return;
    const local = next === s.selfPeerId;
    const nonce = sessionNonce(from, next, cp);
    if (local && this.receipt?.from === from && this.receipt.nonce === nonce && s.authorityEpoch === msg.authorityEpoch) {
      ops.sendControl(3, { type: 'session_receipt', signature: this.receipt.signature }, from);
      return;
    }
    const current = () => s.active && (s.roomId === 'room_' + s.roomCode || s.roomId === cp.roomId) &&
      s.actingHostPeerId === from && (!s.actingHostPublicId || s.actingHostPublicId === uid) &&
      s.authorityEpoch + 1 === msg.authorityEpoch && (!s.originalHostPublicId || s.originalHostPublicId === cp.originalHostPublicId) &&
      (!s.electorate || cp.electorate!.version > s.electorate.version) && mayTransfer();
    if (!cp.electorate?.voters.some(([id, peer]) => id === uid && peer === next) || !current()) return;
    if (local) {
      if (uid !== s.selfPublicId || !ops.callbacks.canVoteOnRejoin?.(from, cp.roomId)) return;
    } else if (!s.electorate?.voters.some(([id, peer]) => id === uid && peer === from)) return;
    const member = cp.members.find(m => m?.peerId === next);
    if (!member?.isVerifiedIdentity || !member.isOnline || !member.isOwner || !member.isActingHost ||
        member.publicPlayerId !== uid || cp.members.some(m => !m || m.peerId === from ||
          (m.peerId !== next && (m.publicPlayerId === uid || m.isOwner || m.isActingHost)))) return;
    if (!await this.identity.verifyChallengeSignature(proof, nonce) || !current()) return;
    s.roomId = cp.roomId;
    s.knownVerifiedPeers?.delete(from);
    commitTransfer(s, msg, ops);
    if (!local) return;
    const id = this.identity.getIdentity();
    if (!id || id.publicPlayerId !== uid) return;
    const signature = await this.identity.signChallenge(id, {
      roomId: s.roomId, nonce: receiptNonce(nonce), issuedAtMs: ops.nowFn(),
    });
    if (!s.active || s.actingHostPeerId !== next || s.authorityEpoch !== msg.authorityEpoch) return;
    this.receipt = { from, nonce, signature };
    ops.sendControl(3, { type: 'session_receipt', signature }, from);
  }
}
