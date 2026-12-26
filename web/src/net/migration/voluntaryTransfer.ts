import { canReceiveHostTransfer } from '@/contracts';
import type { AuthorityOps } from './hostElection';
import {
  buildCheckpointSnapshot, cloneCheckpoint, recordKnownVerifiedMembers,
  rewriteMembersForAuthority, snapshotFromState,
  type HostHandoverSnapshotMessage, type MigrationRuntimeState,
} from './migrationFrames';
import { isValidCheckpointShape } from './ownerReturnVerifier';

/** Only the outgoing authority can designate the next host, including on third-party peers. */
export function transferAuthority(
  state: MigrationRuntimeState,
  targetPeerId: string,
  targetPublicId: string,
  ops: AuthorityOps,
  targetDisplayName?: string,
): boolean {
  if (!state.active || state.actingHostPeerId !== state.selfPeerId || state.mutationFrozen) return false;
  if (!state.originalHostPublicId || targetPublicId === state.originalHostPublicId || targetPublicId === state.selfPublicId) return false;
  const live = ops.callbacks.captureCheckpointState();
  const target = live.members.find((m) => m.peerId === targetPeerId);
  if (!target || target.publicPlayerId !== targetPublicId || !canReceiveHostTransfer(target, state.selfPeerId)) return false;

  const epoch = state.authorityEpoch + 1;
  const checkpoint = buildCheckpointSnapshot(state, epoch, ops.nowFn(), live);
  checkpoint.seq++;
  if (state.originalHostPublicId === state.selfPublicId) checkpoint.originalHostPublicId = targetPublicId;
  checkpoint.members = rewriteMembersForAuthority({
    members: checkpoint.members,
    originalHostPublicId: checkpoint.originalHostPublicId,
    selfPeerId: state.selfPeerId,
    localHasEngine: ops.callbacks.getLocalHasEngine(),
    newActingHostPeerId: targetPeerId,
    newActingHostPublicId: targetPublicId,
    newActingHostDisplayName: targetDisplayName,
  });
  if (checkpoint.roomMeta?.members) {
    checkpoint.roomMeta = {
      ...checkpoint.roomMeta,
      members: checkpoint.roomMeta.members.map((m) => ({
        ...m,
        isOwner: m.peerId === targetPeerId,
        isAdmin: m.peerId === targetPeerId || m.peerId === state.selfPeerId || m.isAdmin,
      })),
    };
  }
  const msg: HostHandoverSnapshotMessage = {
    type: 'host_handover_snapshot', transferKind: 'voluntary-transfer',
    authorityEpoch: epoch, targetOwnerPeerId: targetPeerId, targetOwnerPublicId: targetPublicId,
    fromActingHostPeerId: state.selfPeerId, checkpoint,
  };
  // Ch3 is ordered per sender. Send the decision before the legacy step-down notice
  // so old followers can also follow the successor without a heartbeat timeout.
  for (const member of checkpoint.members) {
    if (member.peerId !== state.selfPeerId && member.isOnline && member.isVerifiedIdentity) {
      ops.sendControl(3, msg, member.peerId);
      if (member.peerId !== targetPeerId) {
        ops.sendControl(3, {
          type: 'host_step_down', transferKind: 'voluntary-transfer', fromPeerId: state.selfPeerId,
          newHostPeerId: targetPeerId, newHostPublicId: targetPublicId,
          authorityEpoch: epoch, reason: 'Voluntary host transfer', sentAtMs: checkpoint.capturedAtMs,
        }, member.peerId);
      }
    }
  }
  commitTransfer(state, msg, ops);
  return true;
}

export function acceptHostTransfer(
  state: MigrationRuntimeState,
  fromPeerId: string,
  msg: HostHandoverSnapshotMessage,
  ops: AuthorityOps,
): void {
  if (!fromPeerId || fromPeerId === state.selfPeerId || fromPeerId !== state.actingHostPeerId) return;
  if (msg.fromActingHostPeerId !== fromPeerId || msg.authorityEpoch !== state.authorityEpoch + 1) return;
  const { checkpoint, targetOwnerPeerId: peerId, targetOwnerPublicId: publicId } = msg;
  if (!isValidCheckpointShape(checkpoint) || checkpoint.authorityEpoch !== msg.authorityEpoch) return;
  if (checkpoint.roomCode !== state.roomCode || checkpoint.roomId !== state.roomId) return;
  if (!peerId || !publicId || peerId === fromPeerId || publicId === state.originalHostPublicId) return;
  if (peerId === state.selfPeerId && (publicId !== state.selfPublicId || publicId !== ops.callbacks.getLocalIdentity()?.publicPlayerId)) return;
  if (msg.transferKind === undefined && peerId !== state.selfPeerId) return;
  const knownTarget = state.latestCheckpoint?.members.find((m) => m?.peerId === peerId);
  if (!knownTarget?.isVerifiedIdentity || knownTarget.publicPlayerId !== publicId) return;
  const target = checkpoint.members.find((m) => m?.peerId === peerId);
  if (!target?.isVerifiedIdentity || !target.isOwner || !target.isOnline || target.publicPlayerId !== publicId) return;
  if (checkpoint.members.some((m) => !m || (m.peerId !== peerId && (m.isOwner || m.isActingHost)))) return;
  const previous = state.latestCheckpoint?.members.find((m) => m?.peerId === fromPeerId);
  const currentPublicId = previous?.isVerifiedIdentity ? previous.publicPlayerId : state.actingHostPublicId;
  if (!currentPublicId || !state.originalHostPublicId) return;
  const permanentOwner = currentPublicId === state.originalHostPublicId ? publicId : state.originalHostPublicId;
  if (checkpoint.originalHostPublicId !== permanentOwner) {
    // An earlier acting host rewrote the owner field on every handover. Restore the
    // locally established owner before accepting a legacy transfer addressed to us.
    if (msg.transferKind !== undefined || checkpoint.originalHostPublicId !== publicId) return;
    const restored = cloneCheckpoint(checkpoint);
    restored.originalHostPublicId = permanentOwner;
    restored.members = restored.members.map((m) => ({ ...m, isOriginalOwner: m.publicPlayerId === permanentOwner }));
    return commitTransfer(state, { ...msg, checkpoint: restored }, ops);
  }
  commitTransfer(state, msg, ops);
}

function commitTransfer(state: MigrationRuntimeState, msg: HostHandoverSnapshotMessage, ops: AuthorityOps): void {
  const { checkpoint, targetOwnerPeerId: peerId, targetOwnerPublicId: publicId } = msg;
  const now = ops.nowFn();
  const permanent = publicId === checkpoint.originalHostPublicId;
  const localHost = state.selfPeerId === peerId;
  state.originalHostPublicId = checkpoint.originalHostPublicId;
  if (permanent) state.originalHostPeerId = peerId;
  state.actingHostPeerId = peerId;
  state.actingHostPublicId = publicId;
  state.authorityEpoch = msg.authorityEpoch;
  state.status = permanent ? 'normal' : 'migrated';
  state.unreachablePeerIds = [];
  state.pendingElectionExpectedWinner = null;
  state.ownerReturnRequestedToPeerId = null;
  state.excludedElectionPeerIds.clear();
  state.departedPeerIds.clear();
  state.lastHostHeartbeatMs = now;
  state.lastTransitionAtMs = now;
  state.checkpointSeq = checkpoint.seq;
  state.latestCheckpoint = cloneCheckpoint(checkpoint);
  recordKnownVerifiedMembers(state, checkpoint.members);
  // Rebase the follower's revision fence before applying the new checkpoint. The
  // incoming authority must first have the new roster when it starts advertising.
  if (!localHost) ops.callbacks.onAuthorityChanged?.(snapshotFromState(state), false);
  ops.callbacks.applyCheckpointState(cloneCheckpoint(checkpoint));
  const reason = `Host authority transferred to ${publicId} (epoch ${msg.authorityEpoch}).`;
  ops.emitEvent('host-transferred', reason, msg.fromActingHostPeerId);
  if (!localHost) return;
  ops.sendControl(3, {
    type: 'host_claim', transferKind: 'voluntary-transfer',
    claimedByPeerId: peerId, claimedByPublicId: publicId,
    originalHostPublicId: checkpoint.originalHostPublicId,
    authorityEpoch: msg.authorityEpoch, status: state.status, unreachablePeerIds: [],
    memberCount: checkpoint.members.filter((m) => m.isOnline).length,
    metaRevision: checkpoint.metaRevision ?? checkpoint.roomMeta?.revision ?? 0,
    checkpoint, reason, sentAtMs: now,
  });
  ops.broadcastHeartbeat();
  ops.callbacks.onAuthorityChanged?.(snapshotFromState(state), true);
}
