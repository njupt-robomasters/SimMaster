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
    if (!session || member.peerId !== mp.getSelfPeerId()) return;
    const { profileId, peerId, joinSeq, role } = member;
    const robotId = role === 0 ? member.robotId : 0;
    // A replaced tab can still be driving a body that the newer session
    // deliberately left. A fresh spectator join has no such body to release.
    const current = useAppStore.getState();
    if (!robotId && (current.screen !== 'arena' || !current.selectedRobotId)) return;
    const pose = robotId ? mp.remoteSync.getLatestRobotPose(robotId) : null;
    const restore = () => {
      const state = useAppStore.getState();
      if (state.screen !== 'arena' || state.currentRoom?.roomId !== snap.roomId || session.getArenaId() !== snap.arenaId) return;
      cancel?.();
      cancel = undefined;
      const live = mp.getSnapshot();
      if (live.roomId !== snap.roomId || live.arenaEpoch !== snap.arenaEpoch ||
          !live.members.some(m => m.peerId === peerId && m.joinSeq === joinSeq && m.robotId === robotId &&
            m.role === role && m.isOnline && m.isVerifiedIdentity)) return;
      const profile = robotId
        ? profileId || mp.getSeatProfile(robotId) || session.getSeatProfile(robotId)
        : state.selectedProfileId;
      const camera = robotId ? 1 : 3;
      state.setPlayerSelection({
        team: !robotId ? 'spectator' : robotId >= 100 ? 'blue' : 'red',
        robotId, profileId: profile, controlSource: robotId ? state.controlSource : 'direct',
      });
      void session.setLocalPlayerSeat(robotId, profile, camera, profile, pose ?? undefined).then(() => {
        const active = useAppStore.getState();
        if (active.screen !== 'arena' || active.currentRoom?.roomId !== snap.roomId || active.selectedRobotId !== robotId) return;
        active.setCameraMode(camera);
        active.setMatchSnapshot(session.getLatestMatchSnapshot());
      }).catch(err => state.pushToast('error', localizeRuntimeError(err, '战车加载失败')));
    };
    cancel = useAppStore.subscribe(restore);
    restore();
  };
}
