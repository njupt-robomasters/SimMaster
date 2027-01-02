import {
  getDefaultLobbyRulesForMode, type ArenaId, type LobbyRules, type MatchStartingFormations, type VenueId,
} from '@/contracts';
import { createLanguageTranslator } from '@/i18n';
import { logUserAction } from '@/logging';
import type { MultiplayerSnapshot, UnifiedMultiplayerManager } from '@/net';
import { isRobotSeatAvailableInArena } from '@/net/sync/ArenaMapCodec';
import { supportsRobotMcu, useAppStore } from '@/store';
import type { AppCommandBus } from '@/store/types';
import { beginRoomEntry } from '../RoomEntry';
import type { RuntimeCommandRegistrarDeps, StartSoloCommandParams } from '../RuntimeCommandRegistrar';
import { currentRoom, formatMultiplayerErrorToast, formatRoomActionErrorZh, localMember } from './RoomView';

export function buildRoomCommands(
  deps: Pick<RuntimeCommandRegistrarDeps,
    'multiplayer' | 'session' | 'relayPool' | 'startSoloSession' | 'switchArenaPreview' | 'joinRoomByCode'>,
): Partial<AppCommandBus> {
  return {
    refreshRooms: async () => {
      await deps.multiplayer.refreshDiscovery();
    },

    createRoom: async (params) => {
      const pre = useAppStore.getState();
      const entry = params.preserveArenaSession ? undefined : beginRoomEntry(deps.multiplayer);
      let createdRoomCode: string | null = null;
      try {
        const effectiveRules: LobbyRules = {
          ...getDefaultLobbyRulesForMode(params.arenaId, true),
          ...params.rules,
        };
        const preserveSeat = Boolean(
          params.preserveArenaSession &&
            pre.screen === 'arena' &&
            pre.selectedTeam !== 'spectator' &&
            pre.selectedRobotId > 0 &&
            (effectiveRules.allowDirectControl ||
              supportsRobotMcu(pre.robotCatalog.find(robot => robot.profileId === pre.selectedProfileId))) &&
            isRobotSeatAvailableInArena(params.arenaId, pre.selectedRobotId, effectiveRules),
        );
        const initialRole: 0 | 1 = preserveSeat ? 0 : 1;
        const initialRobotId = preserveSeat ? pre.selectedRobotId : 0;
        const initialProfileId = pre.selectedProfileId;

        const initialFormations =
          typeof deps.session?.getStartingFormations === 'function'
            ? deps.session.getStartingFormations()
            : undefined;
        const snap = await deps.multiplayer.hostRoom({
          roomName: params.roomName,
          arenaId: params.arenaId,
          venueId: params.venueId,
          password: params.password,
          rules: effectiveRules,
          ...(initialFormations ? { startingFormations: initialFormations } : {}),
          role: initialRole,
          robotId: initialRobotId,
          profileId: initialProfileId,
          slotVehicles: params.preserveArenaSession ? deps.session.getSeatVehicles() : undefined,
        });
        createdRoomCode = snap.roomCode;
        if (!createdRoomCode || (entry && !entry.accept(createdRoomCode))) return;
        const st = useAppStore.getState();
        st.setLobbyRules(snap.rules);
        if (
          params.preserveArenaSession &&
          !preserveSeat &&
          (st.selectedTeam !== 'spectator' || st.selectedRobotId > 0)
        ) {
          st.setSelectedTeam('spectator');
          st.setSelectedRobotId(0);
          st.setCameraMode(3);
          if (typeof deps.session.setLocalPlayerSeat === 'function') {
            await deps.session.setLocalPlayerSeat(0, st.selectedProfileId, 3);
            st.setMatchSnapshot(deps.session.getLatestMatchSnapshot());
          }
        }
        if (snap.roomCode) {
          logUserAction('room.create', {
            roomCode: snap.roomCode,
            arenaId: snap.arenaId,
            format: snap.format,
            hasPassword: Boolean(params.password),
          });
          st.setCurrentRoom(currentRoom(snap));
        }
        if (!params.preserveArenaSession) {
          await deps.startSoloSession({
            joiningRoomCode: createdRoomCode,
            arenaId: params.arenaId,
            venueId: params.venueId,
            profileId: st.selectedProfileId,
            robotId: 0,
            team: 'spectator',
            controlSource: st.controlSource,
            initialCameraMode: 3,
          });
          if (useAppStore.getState().screen !== 'arena') return;
        }
        const t = createLanguageTranslator(st.language);
        st.pushToast('success', t('web.roomToast.created', snap.roomCode, snap.roomName));
      } catch (err) {
        const cur = useAppStore.getState();
        if (!cur.currentRoom) {
          cur.setLobbyRules(getDefaultLobbyRulesForMode(pre.arenaId, false));
        }
        const t = createLanguageTranslator(cur.language);
        cur.pushToast('error', t('web.roomToast.createFailed', formatRoomActionErrorZh(err, cur.language)));
      } finally {
        await entry?.finish();
        const state = useAppStore.getState();
        if (entry && createdRoomCode && state.currentRoom?.roomCode === createdRoomCode &&
            !deps.multiplayer.getSnapshot().roomCode) state.setCurrentRoom(null);
      }
    },

    joinRoom: (entry, password) => enterRoom(
      deps.multiplayer, () => deps.multiplayer.joinDirectoryRoom(entry, { password }),
      deps.switchArenaPreview, deps.startSoloSession,
    ),

    joinRoomByCode: (roomCode, password) => deps.joinRoomByCode(roomCode, password),
    importRoomShareCode: (shareCode) => deps.joinRoomByCode(shareCode),

    copyRoomShareCode: async () => {
      const mp = deps.multiplayer.getSnapshot();
      const code = mp.shareCode ?? mp.roomCode ?? '';
      if (code && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(code).catch(() => {});
      }
      return code;
    },

    retryRoomConnection: () => deps.multiplayer.retryRoomConnection(),
    leaveRoom: async () => {
      const prevRoomCode = useAppStore.getState().currentRoom?.roomCode;
      logUserAction('room.leave', { ...(prevRoomCode ? { roomCode: prevRoomCode } : {}) });
      await deps.multiplayer.leaveRoom();
      const st = useAppStore.getState();
      st.setCurrentRoom(null);
      if (st.desktopHandoffState.status !== 'parked-in-desktop') {
        st.setScreen('lobby');
      }
    },

    setReady: async (ready) => {
      deps.multiplayer.setReady(ready);
    },

    setMemberAdmin: (uid, isAdmin) => { deps.multiplayer.setMemberAdmin(uid, isAdmin); },
    revokeAllAdmins: () => deps.multiplayer.revokeAllAdmins(),
    transferHost: (uid) => deps.multiplayer.transferHost(uid),
    kickMember: (uid) => { deps.multiplayer.kickMember(uid); },

    updateLobbyRules: async (rules: LobbyRules & { startingFormations?: MatchStartingFormations }) => {
      if (rules.startingFormations) {
        deps.multiplayer.updateStartingFormations(rules.startingFormations);
      }
      const elig = deps.multiplayer.applyLobbyRules(rules);
      if (!elig.canJoinCombatSeat && elig.guidanceMessage) {
        useAppStore.getState().pushToast('warning', elig.guidanceMessage);
      }
      if (!rules.allowManualSentryControl) {
        const st = useAppStore.getState();
        if (st.selectedTeam !== 'spectator' && st.selectedRobotId > 0 && st.selectedRobotId % 100 === 7) {
          const t = createLanguageTranslator(st.language);
          st.pushToast('warning', t('web.roomToast.sentryManualDisabled'), 3200, 'room:sentry-manual-disabled');
          void st.commands.selectSeat?.(0, 1);
        }
      }
    },

    startMatch: async () => {
      const s = useAppStore.getState();
      const mpSnap = deps.multiplayer.getSnapshot();
      const inRoom = Boolean(mpSnap.roomCode && mpSnap.status !== 'idle');
      const selfMember = inRoom ? localMember(deps.multiplayer, mpSnap) : undefined;

      const claimedRobotId = selfMember
        ? selfMember.role === 0 && selfMember.robotId > 0
          ? selfMember.robotId
          : 0
        : !inRoom && s.selectedTeam !== 'spectator' && s.selectedRobotId > 0
          ? s.selectedRobotId
          : 0;
      const hasClaimedSeat = claimedRobotId > 0;
      const effectiveProfileId =
        (selfMember?.profileId && selfMember.profileId.trim().length > 0
          ? selfMember.profileId.trim()
          : undefined) ?? s.selectedProfileId;
      const effectiveTeam = hasClaimedSeat
        ? claimedRobotId >= 100
          ? 'blue'
          : 'red'
        : 'spectator';

      if (inRoom) {
        deps.multiplayer.selectSeat(
          hasClaimedSeat ? claimedRobotId : 0,
          hasClaimedSeat ? 0 : 1,
          effectiveProfileId,
        );
      }

      await deps.startSoloSession({
        joiningRoomCode: inRoom ? mpSnap.roomCode ?? undefined : undefined,
        arenaId: s.arenaId,
        venueId: s.venueId,
        profileId: effectiveProfileId,
        robotId: claimedRobotId,
        team: effectiveTeam,
        controlSource: s.controlSource,
        initialCameraMode: hasClaimedSeat ? 1 : 3,
      });
    },

    saveRelays: (relays) => {
      // Mirror normalized URLs without dispatching setRelays recursively.
      if (deps.relayPool) useAppStore.setState({ relays: deps.relayPool.replaceRelays(relays) });
    },
  };
}

export function joinRoomByCodeAndSync(
  multiplayer: UnifiedMultiplayerManager,
  switchArenaPreview: (arenaId: ArenaId, venueId: VenueId) => Promise<void>,
  roomCode: string,
  password?: string,
  startSoloSession?: (params: StartSoloCommandParams) => Promise<void>,
): Promise<void> {
  return enterRoom(multiplayer, () => multiplayer.joinRoomByCode(roomCode, { password }), switchArenaPreview, startSoloSession);
}

/** Both discovery and room-code entry wait for the same WELCOME before loading any assets. */
async function enterRoom(
  multiplayer: UnifiedMultiplayerManager,
  join: () => Promise<MultiplayerSnapshot>,
  switchArenaPreview: (arenaId: ArenaId, venueId: VenueId) => Promise<void>,
  startSoloSession?: (params: StartSoloCommandParams) => Promise<void>,
): Promise<void> {
  const entry = beginRoomEntry(multiplayer);
  try {
    const snap = await join();
    if (!snap.roomCode || !entry.accept(snap.roomCode)) return;
    const st = useAppStore.getState();
    st.setLobbyRules(snap.rules);
    st.setCurrentRoom(currentRoom(snap));
    const { roomCode, arenaId, venueId, hasPassword } = snap;
    logUserAction('room.join', { roomCode, arenaId, hasPassword });
    const member = localMember(multiplayer, snap);
    const robotId = member?.role === 0 ? member.robotId : 0;
    const selection = {
      joiningRoomCode: roomCode, arenaId, venueId, robotId,
      profileId: robotId && member?.profileId ? member.profileId : st.selectedProfileId,
      team: !robotId ? 'spectator' : robotId >= 100 ? 'blue' : 'red',
      controlSource: st.controlSource, initialCameraMode: robotId ? 1 : 3,
    } satisfies StartSoloCommandParams;
    if (startSoloSession) {
      await startSoloSession(selection);
    } else {
      st.setPlayerSelection(selection);
      st.setCameraMode(selection.initialCameraMode);
      st.setScreen('arena');
      void switchArenaPreview(arenaId, venueId);
    }
    if (snap.seatEligibility?.guidanceMessage) st.pushToast('warning', snap.seatEligibility.guidanceMessage);
  } catch (err) {
    const st = useAppStore.getState();
    const toast = formatMultiplayerErrorToast(err instanceof Error ? err.message : String(err), st.language);
    if (!st.roomConnectionNotice?.blocking) st.pushToast(toast.kind, toast.message);
    throw Object.assign(new Error(toast.message), { __toasted: true });
  } finally {
    await entry.finish();
  }
}
