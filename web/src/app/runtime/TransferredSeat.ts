import type { RoomMemberView } from '@/contracts';
import { localizeRuntimeError } from '@/i18n/localizeRuntimeError';
import type { MultiplayerSnapshot, UnifiedMultiplayerManager } from '@/net/UnifiedMultiplayerManager';
import type { WebLocalSession } from '@/sim/WebLocalSession';
import { useAppStore } from '@/store';

/** Restore a verified seat after joining or losing a race for another slot.
 * Attach the local body once, without issuing another seat change to the host. */
export function transferredSeatHandler(mp: UnifiedMultiplayerManager) {
  let joining = false;
  let cancel: (() => void) | undefined;
  return (snap: MultiplayerSnapshot, member?: RoomMemberView, session?: WebLocalSession, rejected = false) => {
    if (!snap.roomCode || snap.status === 'idle' || snap.status === 'joining') {
      cancel?.();
      cancel = undefined;
      joining = snap.status === 'joining';
      return;
    }
    if (!joining && !rejected) return;
    if ((snap.status !== 'connected' && snap.status !== 'hosting') || !member?.isVerifiedIdentity || !member.isOnline) return;
    joining = false;
    if (!session || member.uid !== mp.getSelfPeerId()) return;
    const { profileId, uid, joinSeq, role } = member;
    const robotId = role === 0 ? member.robotId : 0;
    // A replaced tab can still be driving a body that the newer session
    // deliberately left. A fresh spectator join has no such body to release.
    const current = useAppStore.getState();
    if (!robotId && (current.screen !== 'arena' || !current.selectedRobotId)) return;
    const restore = () => {
      const state = useAppStore.getState();
      if (state.screen !== 'arena' || state.currentRoom?.roomCode !== snap.roomCode || session.getArenaId() !== snap.arenaId) return;
      cancel?.();
      cancel = undefined;
      const live = mp.getSnapshot();
      if (live.roomCode !== snap.roomCode || live.arenaEpoch !== snap.arenaEpoch ||
          !live.members.some(m => m.uid === uid && m.joinSeq === joinSeq && m.robotId === robotId &&
            m.role === role && m.isOnline && m.isVerifiedIdentity)) return;
      const profile = robotId
        ? profileId || mp.getSeatProfile(robotId) || session.getSeatProfile(robotId)
        : state.selectedProfileId;
      // A reconnect can keep the existing body. Loading it again resets local control.
      if (robotId && state.selectedRobotId === robotId && session.getLocalRobotId() === robotId &&
          session.getLocalProfileId() === profile) return;
      const pose = robotId ? mp.remoteSync.getLatestRobotPose(robotId) : null;
      const camera = robotId ? (state.cameraMode === 3 ? 1 : state.cameraMode) : 3;
      state.setPlayerSelection({
        team: !robotId ? 'spectator' : robotId >= 100 ? 'blue' : 'red',
        robotId, profileId: profile, controlSource: robotId ? state.controlSource : 'direct',
      });
      state.setCameraMode(camera);
      void session.setLocalPlayerSeat(robotId, profile, camera, profile, pose ?? undefined).then(() => {
        const active = useAppStore.getState();
        if (active.screen !== 'arena' || active.currentRoom?.roomCode !== snap.roomCode || active.selectedRobotId !== robotId) return;
        // Loading the body sets its initial camera. Preserve any newer user or reload choice.
        if (active.cameraMode !== camera) session.setCameraMode(active.cameraMode);
        active.setMatchSnapshot(session.getLatestMatchSnapshot());
      }).catch(err => state.pushToast('error', localizeRuntimeError(err, '战车加载失败', state.language)));
    };
    cancel = useAppStore.subscribe(restore);
    restore();
  };
}
