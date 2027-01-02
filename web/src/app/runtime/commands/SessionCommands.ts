import type { CameraMode } from '@/contracts';
import { isCameraModeAllowed } from '@/contracts/CameraPermissions';
import { createLanguageTranslator } from '@/i18n';
import { logUserAction, offlineLogger } from '@/logging';
import { isRobotSeatAvailableInArena } from '@/net/sync/ArenaMapCodec';
import { supportsRobotMcu, useAppStore } from '@/store';
import type { AppCommandBus } from '@/store/types';
import type { RuntimeCommandRegistrarDeps, EnterArenaParams } from '../RuntimeCommandRegistrar';
import { publishHostMatchTickNow } from './RefereeCommands';
import { formatSeatRejectReasonZh } from './RoomView';

export function buildSessionCommands(
  deps: Pick<RuntimeCommandRegistrarDeps, 'session' | 'assets' | 'multiplayer' | 'startSoloSession' | 'switchArenaPreview'>,
): Partial<AppCommandBus> {
  let seatSwitchChain: Promise<void> = Promise.resolve();
  const runSerializedSeatSwitch = (task: () => Promise<void>): Promise<void> => {
    const next = seatSwitchChain.then(task, task);
    seatSwitchChain = next.catch(() => {});
    return next;
  };
  const publishHostMatchTickIfHost = () => {
    const mpSnap = deps.multiplayer.getSnapshot();
    if (!mpSnap.roomCode || mpSnap.status === 'idle' || !mpSnap.isHost) return;
    publishHostMatchTickNow(deps);
  };

  function changeSeat(robotId: number, source?: EnterArenaParams['controlSource'], vehicle?: string) {
    return runSerializedSeatSwitch(async () => {
      const state = useAppStore.getState();
      const room = deps.multiplayer.getSnapshot();
      const inRoom = Boolean(room.roomCode && room.status !== 'idle');
      const isSpec = robotId <= 0;
      const team = isSpec ? 'spectator' : robotId >= 100 ? 'blue' : 'red';
      const nextId = isSpec ? 0 : robotId;
      const cameraMode: CameraMode = isSpec ? 3 : 1;
      const controlSource = source ?? state.controlSource;
      const t = createLanguageTranslator(state.language);
      if (!isSpec && !isRobotSeatAvailableInArena(inRoom ? room.arenaId : state.arenaId, robotId,
        inRoom ? room.rules : state.lobbyRules)) {
        state.pushToast('warning', t('web.roomToast.seatNotOpen'));
        return;
      }
      const sameSeat = !isSpec && state.selectedTeam !== 'spectator' && state.selectedRobotId === robotId;
      const changingVehicle = sameSeat && vehicle !== undefined && vehicle !== deps.session.getLocalProfileId();
      const roomProfile = inRoom ? deps.multiplayer.getSeatProfile(nextId) : undefined;
      const profileId = changingVehicle ? vehicle : roomProfile ?? deps.session.getSeatProfile(nextId);
      if (!isSpec && !deps.session.hasVehicle(profileId)) {
        state.pushToast('warning', t('web.roomToast.importRobotFirst'));
        return;
      }
      if (inRoom) {
        if (!isSpec && !room.seatEligibility.canJoinCombatSeat) {
          state.pushToast(
            'warning',
            room.seatEligibility.guidanceMessage ?? t('web.roomToast.directControlDisabledDetail'),
            3600,
            'seat:direct-disabled',
          );
          return;
        }
        if (!isSpec && !room.rules.allowDirectControl &&
            !supportsRobotMcu(state.robotCatalog.find(robot => robot.profileId === profileId))) {
          state.pushToast('warning', t('globalTopChrome.DirectControlDisabled'), 3600, 'seat:direct-disabled');
          return;
        }
        if (changingVehicle) {
          if (!deps.multiplayer.selectVehicle(profileId, nextId)) {
            state.pushToast('warning', t('web.roomToast.vehicleSwitchFailed'));
            return;
          }
        } else {
          const result = deps.multiplayer.selectSeat(nextId, isSpec ? 1 : 0, profileId);
          if (!result.ok) {
            state.pushToast('warning', formatSeatRejectReasonZh(result.reason, state.language));
            return;
          }
        }
      }
      const selection = { team, robotId: nextId, profileId, controlSource } as const;
      state.setPlayerSelection(selection);
      logUserAction(isSpec ? 'robot.logout' : 'robot.login', selection);
      if (state.screen === 'arena' && deps.session.getArenaId() === state.arenaId) {
        await deps.session.setLocalPlayerSeat(nextId, profileId, cameraMode, changingVehicle ? undefined : roomProfile);
        const latest = useAppStore.getState();
        if (latest.screen !== 'arena' || latest.selectedRobotId !== nextId || latest.selectedProfileId !== profileId) {
          return;
        }
        latest.setCameraMode(cameraMode);
        latest.setMatchSnapshot(deps.session.getLatestMatchSnapshot());
        publishHostMatchTickIfHost();
      } else if (state.screen === 'arena') {
        await deps.startSoloSession({
          ...selection, arenaId: state.arenaId, venueId: state.venueId,
          silentRestore: true, initialCameraMode: cameraMode,
        });
      }
    });
  }

  return {
    previewArena: (arenaId, venueId) => deps.switchArenaPreview(arenaId, venueId),
    getMinimapUrl: (arenaId) => deps.assets.getObjectUrl(`arenas/${arenaId}/minimap.png`),
    // Official UX: enter arena in Spectator Broadcast overview (Mode 3) by default,
    // while preserving an explicitly requested valid combat seat (e.g. in-arena map switch).
    startSoloSession: (params) => {
      useAppStore.getState().setCurrentRoom(null);
      const rules = useAppStore.getState().lobbyRules;
      const keepSeat =
        params.team !== 'spectator' &&
        params.robotId > 0 &&
        isRobotSeatAvailableInArena(params.arenaId, params.robotId, rules);
      const nextCamMode: CameraMode = keepSeat
        ? (params.initialCameraMode === undefined || params.initialCameraMode === 3 ? 1 : params.initialCameraMode)
        : 3;
      return deps.startSoloSession({
        ...params,
        team: keepSeat ? params.team : 'spectator',
        robotId: keepSeat ? params.robotId : 0,
        initialCameraMode: nextCamMode,
      });
    },
    leaveToMenu: async () => {
      const st = useAppStore.getState();
      const mpSnap = deps.multiplayer.getSnapshot();
      if (st.currentRoom || mpSnap.connectionNotice || (mpSnap.roomCode && mpSnap.status !== 'idle')) {
        logUserAction('room.leave', {
          roomCode: st.currentRoom?.roomCode ?? mpSnap.roomCode ?? undefined,
          reason: 'leave-to-menu',
        });
        try {
          await deps.multiplayer.leaveRoom();
        } catch (err) {
          offlineLogger.warn('room.leave', 'Multiplayer leaveRoom failed during leaveToMenu', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
        useAppStore.getState().setCurrentRoom(null);
      }
      deps.session.stopArena?.();
      useAppStore.getState().setScreen('menu');
    },

    selectCameraMode: (mode) => {
      const st = useAppStore.getState();
      const isSpectator = st.selectedTeam === 'spectator' || st.selectedRobotId <= 0;
      let hasSpectatorTarget = false;
      if (isSpectator && mode <= 2) {
        const obsId = deps.session.getObservedRobotId();
        const snap = st.matchSnapshot ?? deps.session.getLatestMatchSnapshot();
        hasSpectatorTarget = obsId > 0 && snap.robots.some(r => r.robotId === obsId && r.isOnline) &&
          !st.roomMembers.some(m => m.robotId === obsId && !m.isOnline);
      }
      if (!isCameraModeAllowed(mode, { isSpectator, hasSpectatorTarget, allowExtraCameras: st.lobbyRules.assistInfoEnhanced })) return;
      const prevMode = deps.session.getCameraStateMachine().currentMode;
      deps.session.setCameraMode(mode);
      const nextMode = deps.session.getCameraStateMachine().currentMode;
      useAppStore.getState().setCameraMode(nextMode);
      if (nextMode !== prevMode) {
        logUserAction('camera.mode', { from: prevMode, to: nextMode });
      }
    },

    selectSeat: (robotId, role, source) => changeSeat(role === 1 ? 0 : robotId, source),
    switchPlayerRobot: (cfg) => changeSeat(cfg.team === 'spectator' ? 0 : cfg.robotId, cfg.controlSource, cfg.profileId),
  };
}
