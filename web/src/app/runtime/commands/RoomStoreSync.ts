import { getDefaultLobbyRulesForMode, type ArenaId, type CameraMode, type RoomMemberView, type VenueId } from '@/contracts';
import { createLanguageTranslator } from '@/i18n';
import { formatParticipantNotice } from '@/i18n/formatRefereeNotice';
import { localizeRuntimeError } from '@/i18n/localizeRuntimeError';
import { offlineLogger } from '@/logging';
import type { MultiplayerSnapshot, UnifiedMultiplayerManager } from '@/net';
import { isRobotSeatAvailableInArena } from '@/net/sync/ArenaMapCodec';
import type { WebLocalSession } from '@/sim';
import { useAppStore } from '@/store';
import { isRoomEntryPending } from '../RoomEntry';
import { transferredSeatHandler } from '../TransferredSeat';
import { currentRoom, formatMultiplayerErrorToast, localMember } from './RoomView';

export function observeRoomStore(
  multiplayer: UnifiedMultiplayerManager,
  getSession: () => WebLocalSession | null,
  switchArenaPreview?: (arenaId: ArenaId, venueId: VenueId) => Promise<void>,
  options?: {
    signal?: AbortSignal;
    syncRoomArena?: (params: {
      arenaId: ArenaId;
      venueId: VenueId;
      profileId: string;
      robotId: number;
      cameraMode: CameraMode;
      minResetSequence: number;
    }) => Promise<void>;
  },
): () => void {
  let lastSurfacedError: string | null = null;
  let lastSyncedRoomArenaKey: string | null = null;
  let fallbackArenaSyncSeq = 0;
  let disposed = false;
  const transferSeat = transferredSeatHandler(multiplayer);

  const adminState = (snap: MultiplayerSnapshot, member?: RoomMemberView) => {
    // A handover changes the host's implicit privileges in the same roster update.
    if (snap.status !== 'connected' || !snap.roomCode || snap.isHost || !member?.isOnline ||
        !member.isVerifiedIdentity) return null;
    return { roomCode: snap.roomCode, uid: member.uid, isAdmin: member.isAdmin };
  };
  const initialSnap = multiplayer.getSnapshot?.();
  let directory = initialSnap?.directory;
  let previousHost = initialSnap?.hostUid;
  let previousRoomCode = initialSnap?.roomCode ?? null;
  let previousMembers: readonly RoomMemberView[] = initialSnap?.members ?? [];
  let previousAdmin = initialSnap?.roomCode ? adminState(initialSnap, localMember(multiplayer, initialSnap)) : null;
  let wasInActiveRoom = Boolean(initialSnap?.roomCode && initialSnap.status !== 'idle');
  if (Array.isArray(initialSnap?.directory) && initialSnap.directory.length > 0) {
    useAppStore.getState().setRooms(initialSnap.directory);
  }

  const unsubPresence = multiplayer.onParticipantPresence?.(event => {
    if (disposed) return;
    const state = useAppStore.getState();
    state.pushToast(event.kind === 'lost' ? 'warning' : 'success', formatParticipantNotice(event, state.language),
      undefined, 'room:presence:' + event.uid);
  });

  const unsubSubscribe = multiplayer.subscribe((mpSnap) => {
    if (disposed) return;
    const s = useAppStore.getState();
    const inActiveRoom = Boolean(mpSnap.roomCode && (mpSnap.status === 'connected' || mpSnap.status === 'hosting'));
    if (s.roomConnectionNotice !== (mpSnap.connectionNotice ?? null)) {
      useAppStore.setState({ roomConnectionNotice: mpSnap.connectionNotice ?? null });
    }
    if (mpSnap.directory !== directory) {
      directory = mpSnap.directory;
      s.setRooms(directory);
    }
    if (mpSnap.status === 'joining') {
      if (!isRoomEntryPending(multiplayer)) transferSeat(mpSnap);
      return;
    }
    const selfMember = inActiveRoom ? localMember(multiplayer, mpSnap) : undefined;
    const { hostUid, ownerUid } = mpSnap;
    // Authority changes immediately. Diff membership only after the successor confirms its roster.
    if (inActiveRoom && (mpSnap.connectionNotice?.reason === 'handover' ||
        (mpSnap.status === 'connected' && mpSnap.epoch > 0 && mpSnap.metaRevision === 0))) {
      const roomMembers = mpSnap.members.length ? mpSnap.members : s.roomMembers;
      if (s.hostUid !== hostUid || s.ownerUid !== ownerUid || s.roomMembers !== roomMembers) {
        useAppStore.setState({ hostUid, ownerUid, roomMembers });
      }
      return;
    }
    if (previousHost && hostUid && previousHost !== hostUid && inActiveRoom) {
      const host = mpSnap.members.find(m => m.uid === hostUid);
      const t = createLanguageTranslator(s.language);
      const name = hostUid === selfMember?.uid ? t('web.roomToast.you') : host?.displayName;
      const role = hostUid === ownerUid ? t('web.roomToast.roleHost') : t('web.roomToast.roleActingHost');
      s.pushToast(
        'info',
        name ? t('web.roomToast.authorityTookOver', name, role) : t('web.roomToast.authoritySwitched', role),
        undefined,
        'room:authority',
      );
    }
    if (wasInActiveRoom && inActiveRoom && previousRoomCode === mpSnap.roomCode && mpSnap.members !== previousMembers) {
      const selfUid = multiplayer.getSelfPeerId?.() ?? s.identity?.publicPlayerId;
      const remaining = new Set(mpSnap.members.map(m => m.uid));
      for (const prev of previousMembers) {
        if (prev.uid !== selfUid && prev.isOnline && !remaining.has(prev.uid)) {
          s.pushToast('info', formatParticipantNotice({
            robotId: prev.role === 0 ? prev.robotId : 0, displayName: prev.displayName, kind: 'left',
          }, s.language), undefined, 'room:leave:' + prev.uid);
        }
      }
    }
    previousHost = inActiveRoom ? hostUid : null;
    previousRoomCode = inActiveRoom ? mpSnap.roomCode : null;
    previousMembers = inActiveRoom ? mpSnap.members : [];
    const currentAdmin = adminState(mpSnap, selfMember);
    const previous = previousAdmin;
    previousAdmin = currentAdmin;
    if (currentAdmin && previous?.roomCode === currentAdmin.roomCode && previous.uid === currentAdmin.uid &&
        previous.isAdmin !== currentAdmin.isAdmin) {
      const t = createLanguageTranslator(s.language);
      s.pushToast(
        currentAdmin.isAdmin ? 'success' : 'info',
        currentAdmin.isAdmin ? t('web.roomToast.adminGranted') : t('web.roomToast.adminRevoked'),
        undefined,
        'room:self-admin',
      );
    }
    if (inActiveRoom) {
      // Don't re-sort the directory or invalidate room selectors on prop-only updates.
      if (s.hostUid !== hostUid || s.ownerUid !== ownerUid || s.roomMembers !== mpSnap.members ||
          s.lobbyRules !== mpSnap.rules || s.currentRoom?.roomCode !== mpSnap.roomCode ||
          s.currentRoom?.roomName !== mpSnap.roomName || s.currentRoom?.format !== mpSnap.format ||
          s.currentRoom?.hasPassword !== mpSnap.hasPassword) {
        useAppStore.setState({ hostUid, ownerUid, roomMembers: mpSnap.members,
          lobbyRules: mpSnap.rules, currentRoom: currentRoom(mpSnap) });
      }
    } else if (wasInActiveRoom) {
      // Transitioned from an active multiplayer room back to solo/idle -> restore target arena solo defaults.
      s.setLobbyRules(getDefaultLobbyRulesForMode(s.arenaId, false));
    }
    wasInActiveRoom = inActiveRoom;

    if (inActiveRoom) {
      const activeSession = getSession();
      const nextArenaKey = `${mpSnap.roomCode}:${mpSnap.arenaId}:${mpSnap.venueId}`;
      if (lastSyncedRoomArenaKey !== nextArenaKey && !isRoomEntryPending(multiplayer)) {
        lastSyncedRoomArenaKey = nextArenaKey;
        const arenaChanged = s.arenaId !== mpSnap.arenaId || s.venueId !== mpSnap.venueId;
        // Preserve valid local combat seat across arena switches; evict ONLY when invalid for
        // the new arena/rules or explicitly evicted to spectator by authoritative Host.
        if (arenaChanged) {
          const seated = s.selectedTeam !== 'spectator' && s.selectedRobotId > 0;
          const keepSeat = seated && isRobotSeatAvailableInArena(mpSnap.arenaId, s.selectedRobotId, mpSnap.rules) &&
            (!selfMember || (selfMember.role === 0 && selfMember.robotId > 0));
          s.setPlayerSelection({
            arenaId: mpSnap.arenaId, venueId: mpSnap.venueId,
            team: keepSeat ? s.selectedTeam : 'spectator', robotId: keepSeat ? s.selectedRobotId : 0,
          });
          if (seated && !keepSeat) s.setCameraMode(3);
          else if (keepSeat && s.cameraMode === 3) s.setCameraMode(1);
        }

        const sessionNeedsSwitch = Boolean(
          activeSession &&
            s.screen === 'arena' &&
            (arenaChanged || activeSession.getArenaId() !== mpSnap.arenaId),
        );
        if (sessionNeedsSwitch && activeSession) {
          const stNow = useAppStore.getState();
          const canKeepSeat =
            stNow.selectedTeam !== 'spectator' &&
            stNow.selectedRobotId > 0 &&
            isRobotSeatAvailableInArena(mpSnap.arenaId, stNow.selectedRobotId, mpSnap.rules);
          const robotId = canKeepSeat ? stNow.selectedRobotId : 0;
          const camMode: CameraMode =
            robotId > 0 ? (stNow.cameraMode === 3 ? 1 : stNow.cameraMode) : 3;
          if (!canKeepSeat && (stNow.selectedTeam !== 'spectator' || stNow.selectedRobotId > 0)) {
            stNow.setSelectedTeam('spectator');
            stNow.setSelectedRobotId(0);
            stNow.setCameraMode(3);
          } else if (canKeepSeat && stNow.cameraMode !== camMode) {
            stNow.setCameraMode(camMode);
          }
          if (options?.syncRoomArena) {
            // Single generational queue inside ArenaTransitions: downloads assets BEFORE startArena
            // and discards superseded switches cleanly.
            void options.syncRoomArena({
              arenaId: mpSnap.arenaId,
              venueId: mpSnap.venueId,
              profileId: stNow.selectedProfileId,
              robotId,
              cameraMode: camMode,
              minResetSequence: mpSnap.arenaEpoch,
            });
          } else {
            const syncSeq = ++fallbackArenaSyncSeq;
            const loadFirst = arenaChanged && switchArenaPreview
              ? switchArenaPreview(mpSnap.arenaId, mpSnap.venueId).catch(() => {})
              : Promise.resolve();
            void loadFirst
              .then(() => {
                if (disposed || syncSeq !== fallbackArenaSyncSeq) return;
                return activeSession.startArena(
                  mpSnap.arenaId,
                  mpSnap.venueId,
                  useAppStore.getState().selectedProfileId,
                  robotId,
                  camMode,
                  { minResetSequence: mpSnap.arenaEpoch },
                );
              })
              .then(() => {
                if (disposed || syncSeq !== fallbackArenaSyncSeq) return;
                const latestStore = useAppStore.getState();
                if (latestStore.screen === 'arena') {
                  latestStore.setMatchSnapshot(activeSession.getLatestMatchSnapshot());
                }
              })
              .catch((err) => {
                if (disposed || syncSeq !== fallbackArenaSyncSeq) return;
                offlineLogger.warn(
                  'ARENA',
                  `Remote arena sync failed (${mpSnap.arenaId}): ${err instanceof Error ? err.message : String(err)}`,
                );
              });
          }
        } else if (arenaChanged && switchArenaPreview) {
          void switchArenaPreview(mpSnap.arenaId, mpSnap.venueId);
        }
      }

      if (activeSession && typeof mpSnap.arenaEpoch === 'number' && mpSnap.arenaEpoch > 0) {
        activeSession.syncResetSequence(mpSnap.arenaEpoch);
      }

      // Evict local combat seat if Host rejected the seat, disabled direct control, or disallowed the seat mid-room.
      const stForSeat = useAppStore.getState();
      const freshSeatReject = Boolean(
        mpSnap.lastError &&
          mpSnap.lastError !== lastSurfacedError &&
          mpSnap.lastError.startsWith('SEAT_REJECTED'),
      );
      const directControlRevoked = Boolean(
        mpSnap.seatEligibility &&
          !mpSnap.seatEligibility.canJoinCombatSeat &&
          stForSeat.controlSource !== 'mcu' &&
          stForSeat.selectedTeam !== 'spectator' &&
          stForSeat.selectedRobotId > 0,
      );
      const seatDisallowedInRoom = Boolean(
        stForSeat.selectedTeam !== 'spectator' &&
          stForSeat.selectedRobotId > 0 &&
          !isRobotSeatAvailableInArena(mpSnap.arenaId, stForSeat.selectedRobotId, mpSnap.rules),
      );
      // The seat may have been reassigned while our previous connection was offline.
      const reassignedSeat = selfMember?.isVerifiedIdentity &&
        (selfMember.role === 1 || !selfMember.robotId) &&
        stForSeat.selectedRobotId > 0 && mpSnap.members.some((member) => member.isOnline && member.isVerifiedIdentity &&
          member.role === 0 && member.robotId === stForSeat.selectedRobotId);
      if (freshSeatReject || directControlRevoked || seatDisallowedInRoom || reassignedSeat) {
        const authoritativeSpectator = !selfMember || selfMember.role !== 0 || selfMember.robotId <= 0;
        if (authoritativeSpectator && (stForSeat.selectedTeam !== 'spectator' || stForSeat.selectedRobotId > 0)) {
          stForSeat.setSelectedTeam('spectator');
          stForSeat.setSelectedRobotId(0);
          stForSeat.setCameraMode(3);
          if (
            activeSession &&
            stForSeat.screen === 'arena' &&
            typeof activeSession.setLocalPlayerSeat === 'function'
          ) {
            void activeSession.setLocalPlayerSeat(0, stForSeat.selectedProfileId, 3).then(() => {
              const latestStore = useAppStore.getState();
              if (latestStore.screen === 'arena') {
                latestStore.setMatchSnapshot(activeSession.getLatestMatchSnapshot());
              }
            });
          }
        }
      }

      // A seat may have changed vehicle between the local selection and the host's reply.
      const hostProfile = selfMember?.profileId;
      if (!mpSnap.isHost && selfMember?.isOnline && selfMember.role === 0 && hostProfile &&
          stForSeat.screen === 'arena' && stForSeat.selectedRobotId === selfMember.robotId &&
          stForSeat.selectedProfileId !== hostProfile && activeSession?.hasVehicle(hostProfile) &&
          activeSession.getLocalRobotId() === selfMember.robotId) {
        stForSeat.setSelectedProfileId(hostProfile);
        void activeSession.setLocalPlayerSeat(selfMember.robotId, hostProfile, stForSeat.cameraMode, hostProfile)
          .then(() => useAppStore.getState().setMatchSnapshot(activeSession.getLatestMatchSnapshot()))
          .catch((err) => stForSeat.pushToast('error', localizeRuntimeError(err, '战车加载失败', stForSeat.language)));
      }
      if (!isRoomEntryPending(multiplayer)) transferSeat(mpSnap, selfMember, activeSession ?? undefined, freshSeatReject);
    } else {
      transferSeat(mpSnap);
      lastSyncedRoomArenaKey = null;
      if (s.currentRoom || s.hostUid || s.ownerUid || s.roomMembers.length) s.setCurrentRoom(null);
    }

    if (mpSnap.lastError && mpSnap.lastError !== lastSurfacedError &&
        !mpSnap.connectionNotice?.blocking && !isRoomEntryPending(multiplayer)) {
      const toast = formatMultiplayerErrorToast(mpSnap.lastError, s.language);
      s.pushToast(toast.kind, toast.message);
    }
    lastSurfacedError = mpSnap.lastError;

    offlineLogger.updateEnvironment({ connectionPath: mpSnap.roomCode ? mpSnap.localConnectionPath : 'n/a' });
  });

  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    fallbackArenaSyncSeq += 1;
    unsubPresence?.();
    unsubSubscribe?.();
  };
  if (options?.signal) {
    if (options.signal.aborted) {
      cleanup();
    } else {
      options.signal.addEventListener('abort', cleanup, { once: true });
    }
  }
  return cleanup;
}
