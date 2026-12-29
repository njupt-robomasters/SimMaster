import type { RoomMemberView } from '@/contracts';
import { localizeRuntimeError } from '@/i18n/localizeRuntimeError';
import type { MultiplayerSnapshot, UnifiedMultiplayerManager } from '@/net/UnifiedMultiplayerManager';
import type { WebLocalSession } from '@/sim/WebLocalSession';
import { useAppStore } from '@/store';

/** A newly authenticated tab may already own a seat. Attach the local body
 * once the arena is ready, without issuing a seat change back to the host. */
export function transferredSeatHandler(mp: UnifiedMultiplayerManager) {
  let joining = false;
  let cancel: (() => void) | undefined;
  return (snap: MultiplayerSnapshot, member?: RoomMemberView, session?: WebLocalSession) => {
    if (!snap.roomId || snap.status === 'idle' || snap.status === 'joining') {
      cancel?.();
      cancel = undefined;
      joining = snap.status === 'joining';
      return;
    }
    if (!joining || snap.status !== 'connected' || !member?.isVerifiedIdentity || !member.isOnline) return;
    joining = false;
    if (!session || member.peerId !== mp.getSelfPeerId() || member.role !== 0 || !member.robotId) return;
    const { robotId, profileId, peerId, joinSeq } = member;
    const pose = mp.remoteSync.getLatestRobotPose(robotId);
    const restore = () => {
      const state = useAppStore.getState();
      if (state.screen !== 'arena' || state.currentRoom?.roomId !== snap.roomId || session.getArenaId() !== snap.arenaId) return;
      cancel?.();
      cancel = undefined;
      const live = mp.getSnapshot();
      if (live.roomId !== snap.roomId || live.arenaEpoch !== snap.arenaEpoch ||
          !live.members.some(m => m.peerId === peerId && m.joinSeq === joinSeq && m.robotId === robotId &&
            m.role === 0 && m.isOnline && m.isVerifiedIdentity)) return;
      const profile = profileId || mp.getSeatProfile(robotId) || session.getSeatProfile(robotId);
      state.setPlayerSelection({
        team: robotId >= 100 ? 'blue' : 'red', robotId, profileId: profile, controlSource: state.controlSource,
      });
      void session.setLocalPlayerSeat(robotId, profile, 1, profile, pose ?? undefined).then(() => {
        const active = useAppStore.getState();
        if (active.screen !== 'arena' || active.currentRoom?.roomId !== snap.roomId || active.selectedRobotId !== robotId) return;
        active.setCameraMode(1);
        active.setMatchSnapshot(session.getLatestMatchSnapshot());
      }).catch(err => state.pushToast('error', localizeRuntimeError(err, '战车加载失败')));
    };
    cancel = useAppStore.subscribe(restore);
    restore();
  };
}
