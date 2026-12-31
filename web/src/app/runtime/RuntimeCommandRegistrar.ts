import { transferredSeatHandler } from './TransferredSeat';
import {
  MatchStage,
  getDefaultLobbyRulesForMode,
  type ArenaId,
  type CameraMode,
  type LobbyRules,
  type MatchStartingFormations,
  type PlayerActionKind,
  type RenderPropState,
  type RoomDirectoryEntry,
  type RoomMemberView,
  type VenueId,
} from '@/contracts';
import type { AssetManager } from '@/assets';
import { EngineAssetSyncError } from './EngineAssetBinding';
import { LAUNCHER_FIELDS, selectedLauncherPatch } from '@/sim/launcherSettings';
import { audioManager } from '@/audio';
import { createLanguageTranslator } from '@/i18n';
import { formatParticipantNotice, formatRefereeNotice, formatRefereeRobotLabel } from '@/i18n/formatRefereeNotice';
import { localizeRuntimeError } from '@/i18n/localizeRuntimeError';
import { identityService } from '@/identity';
import { logUserAction, offlineLogger } from '@/logging';
import {
  APP_VERSION,
  FieldDevice,
  FieldOperation,
  PlayerActionType,
  buildMatchTickFromSnapshot,
  type MultiplayerSessionBridge,
  type MultiplayerSnapshot,
  type PlayerActionReqMsg,
  type PropPoseStateMsg,
  type RelayPool,
  type RobotParametersStateMsg,
  type UnifiedMultiplayerManager,
} from '@/net';
import { isRobotSeatAvailableInArena } from '@/net/sync/ArenaMapCodec';
import {
  loadRobotZipPackage,
  type ArenaPropLocateTarget,
  type ChassisPriority,
  type LoadedRobotZipPackage,
  type RobotParameters,
  type WeaponPriority,
  type WebLocalSession,
} from '@/sim';
import { useAppStore } from '@/store';
import type { AppCommandBus, RobotCatalogEntry, RobotPhysicsParamsPatch } from '@/store/types';
import { beginRoomEntry, isRoomEntryPending } from './RoomEntry';
import type { LocalEngineBridge } from './LocalEngineBridge';

export interface StartSoloCommandParams {
  arenaId: ArenaId;
  venueId: VenueId;
  profileId: string;
  robotId: number;
  team: 'red' | 'blue' | 'spectator';
  controlSource: 'direct' | 'mcu';
  silentRestore?: boolean;
  slotVehicles?: Record<string, string>;
  initialCameraMode?: CameraMode;
  /** Keep the entry bound to this room while loading the arena. */
  joiningRoomCode?: string;
}

export interface RuntimeCommandRegistrarDeps {
  session: WebLocalSession;
  assets: AssetManager;
  multiplayer: UnifiedMultiplayerManager;
  sessionBridge?: MultiplayerSessionBridge;
  relayPool?: RelayPool;
  engineBridge: LocalEngineBridge;
  registerCustomPackage: (
    pkg: LoadedRobotZipPackage, archive: File, fileHashes: ReadonlyMap<string, string>,
  ) => void | Promise<void>;
  switchArenaPreview: (arenaId: ArenaId, venueId: VenueId) => Promise<void>;
  startSoloSession: (params: StartSoloCommandParams) => Promise<void>;
  joinRoomByCode: (roomCode: string, password?: string) => Promise<void>;
}

let nextPlayerActionReqId = 0;

function publishHostMatchTickNow(deps: RuntimeCommandRegistrarDeps, resetAudio = false): void {
  const latest = deps.session.getLatestMatchSnapshot();
  const fence = deps.multiplayer.getAuthorityFence();
  const tick = buildMatchTickFromSnapshot(latest, latest.sequence + 1, Date.now(), {
    metaRevision: fence.metaRevision,
    arenaEpoch: Math.max(fence.arenaEpoch, latest.resetSequence),
    referee: deps.session.getRefereeEngine(),
  });
  deps.multiplayer.publishAuthoritativeMatchTick(tick, resetAudio);
}

function resolveActiveLocalRobotId(deps: RuntimeCommandRegistrarDeps): number {
  const sessionRobotId = deps.session.isSpectatorMode() ? 0 : deps.session.getLocalRobotId();
  if (sessionRobotId > 0) return sessionRobotId;
  const st = useAppStore.getState();
  return st.selectedTeam !== 'spectator' && st.selectedRobotId > 0 ? st.selectedRobotId : 0;
}

export function convertRobotParamsPatch(
  input: RobotPhysicsParamsPatch,
  ammoType: keyof typeof LAUNCHER_FIELDS,
): {
  simPatch: Partial<RobotParameters>;
  protoPatch: RobotParametersStateMsg;
} {
  const simPatch: Partial<RobotParameters> = {};
  const protoPatch: RobotParametersStateMsg = {};
  const { muzzleSpeedMps, ...settings } = input;
  if (typeof muzzleSpeedMps === 'number') settings.projectileMuzzleSpeedMps ??= muzzleSpeedMps;
  const patch = selectedLauncherPatch(settings, ammoType);
  for (const { speed, range } of Object.values(LAUNCHER_FIELDS)) {
    if (typeof patch[speed] === 'number') simPatch[speed] = protoPatch[speed] = patch[speed];
    if (typeof patch[range] === 'number') simPatch[range] = protoPatch[range] = patch[range];
  }
  if (typeof patch.directControlMoveSpeedMps === 'number') {
    simPatch.directControlMoveSpeedMps = patch.directControlMoveSpeedMps;
    protoPatch.directControlMoveSpeedMps = patch.directControlMoveSpeedMps;
  }
  if (typeof patch.directControlSpinRateRadS === 'number') {
    simPatch.directControlSpinRateRadS = patch.directControlSpinRateRadS;
    protoPatch.directControlSpinRateRadS = patch.directControlSpinRateRadS;
  }
  if (typeof patch.directControlMoveAccelMps2 === 'number') {
    simPatch.directControlMoveAccelMps2 = patch.directControlMoveAccelMps2;
    protoPatch.directControlMoveAccelMps2 = patch.directControlMoveAccelMps2;
  }
  if (typeof patch.directControlSpinAccelRadS2 === 'number') {
    simPatch.directControlSpinAccelRadS2 = patch.directControlSpinAccelRadS2;
    protoPatch.directControlSpinAccelRadS2 = patch.directControlSpinAccelRadS2;
  }
  if (typeof patch.jumpHeightM === 'number') {
    simPatch.jumpHeightM = patch.jumpHeightM;
    protoPatch.jumpHeightM = patch.jumpHeightM;
  }
  if (typeof patch.wheelFriction === 'number') {
    simPatch.wheelFriction = patch.wheelFriction;
    protoPatch.wheelFriction = patch.wheelFriction;
  }
  if (typeof patch.superCapEnabled === 'boolean') {
    simPatch.superCapEnabled = patch.superCapEnabled;
    protoPatch.superCapEnabled = patch.superCapEnabled;
  }
  if (typeof patch.chassisUnlimitedPower === 'boolean') {
    simPatch.chassisUnlimitedPower = patch.chassisUnlimitedPower;
    protoPatch.chassisUnlimitedPower = patch.chassisUnlimitedPower;
  }
  if (typeof patch.directControlFireRateHz === 'number') {
    simPatch.directControlFireRateHz = patch.directControlFireRateHz;
    protoPatch.directControlFireRateHz = patch.directControlFireRateHz;
  }
  if (typeof patch.dispersionDistanceM === 'number') {
    simPatch.dispersionDistanceM = patch.dispersionDistanceM;
    protoPatch.dispersionDistanceM = patch.dispersionDistanceM;
  }
  if (typeof patch.directControlHeatProtectionEnabled === 'boolean') {
    simPatch.directControlHeatProtectionEnabled = patch.directControlHeatProtectionEnabled;
    protoPatch.directControlHeatProtectionEnabled = patch.directControlHeatProtectionEnabled;
  }
  if (patch.autoAimMode === 'off' || patch.autoAimMode === 'enemy' || patch.autoAimMode === 'both') {
    simPatch.autoAimMode = patch.autoAimMode;
    protoPatch.autoAimMode = patch.autoAimMode === 'off' ? 0 : patch.autoAimMode === 'both' ? 2 : 1;
  }
  if (typeof patch.autoAimFovDeg === 'number') {
    simPatch.autoAimFovDeg = patch.autoAimFovDeg;
    protoPatch.autoAimFovDeg = patch.autoAimFovDeg;
  }
  return { simPatch, protoPatch };
}

function buildEngineAndHardwareCommands(
  deps: RuntimeCommandRegistrarDeps,
): Partial<AppCommandBus> {
  return {
    wakeupLocalEngine: () => deps.engineBridge.wakeupLocalEngine(),
    launchLocalEngine: () => deps.engineBridge.launchLocalEngine(),
    openDesktopDownload: () => deps.engineBridge.openDesktopDownload(),
    checkDesktopUpdates: () => deps.engineBridge.checkDesktopUpdates(),
    downloadAndInstallDesktopUpdate: () => deps.engineBridge.downloadAndInstallDesktopUpdate(),
    openDesktopManualDownload: (url) => deps.engineBridge.openManualDownload(url),
    requestControlTakeover: () => deps.engineBridge.requestControlTakeover(),
    switchRenderBackend: (backendId) => deps.engineBridge.switchRenderBackend(backendId),
    applyRenderQuality: (quality) => {
      deps.session.setRenderQuality(quality);
      deps.engineBridge.applyGpuPreference(quality);
    },
    restartDesktopForGpuChange: () => deps.engineBridge.restartDesktopForGpuChange(),
    toggleMcuGdb: (boardId, enabled) => deps.engineBridge.toggleMcuGdb(boardId, enabled),
    restartMcuBoard: (boardId) => deps.engineBridge.restartMcuBoard(boardId),
    updateSensorsConfig: (patch) => deps.engineBridge.updateSensorsConfig(patch),
    onVt13Input: (vt) => deps.engineBridge.sendVt13Input(vt),
  };
}

function buildSessionAndArenaCommands(
  deps: RuntimeCommandRegistrarDeps,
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

  function changeSeat(robotId: number, source?: StartSoloCommandParams['controlSource'], vehicle?: string) {
    return runSerializedSeatSwitch(async () => {
      const state = useAppStore.getState();
      const room = deps.multiplayer.getSnapshot();
      const inRoom = Boolean(room.roomCode && room.status !== 'idle');
      const isSpec = robotId <= 0;
      const team = isSpec ? 'spectator' : robotId >= 100 ? 'blue' : 'red';
      const nextId = isSpec ? 0 : robotId;
      const cameraMode: CameraMode = isSpec ? 3 : 1;
      const controlSource = source ?? state.controlSource;
      if (!isSpec && !isRobotSeatAvailableInArena(inRoom ? room.arenaId : state.arenaId, robotId,
        inRoom ? room.rules : state.lobbyRules)) {
        state.pushToast('warning', '该席位暂未开放');
        return;
      }
      const sameSeat = !isSpec && state.selectedTeam !== 'spectator' && state.selectedRobotId === robotId;
      const changingVehicle = sameSeat && vehicle !== undefined && vehicle !== deps.session.getLocalProfileId();
      const roomProfile = inRoom ? deps.multiplayer.getSeatProfile(nextId) : undefined;
      const profileId = changingVehicle ? vehicle : roomProfile ?? deps.session.getSeatProfile(nextId);
      if (!isSpec && !deps.session.hasVehicle(profileId)) {
        state.pushToast('warning', '请先导入该席位的战车包');
        return;
      }
      if (inRoom) {
        if (!isSpec && !room.seatEligibility.canJoinCombatSeat) {
          state.pushToast('warning', room.seatEligibility.guidanceMessage ??
            '该房间已关闭游戏直控，仅允许通过桌面端运行单片机控制参战', 3600, 'seat:direct-disabled');
          return;
        }
        if (changingVehicle) {
          if (!deps.multiplayer.selectVehicle(profileId, nextId)) {
            state.pushToast('warning', '未能切换战车，请检查房间连接');
            return;
          }
        } else {
          const result = deps.multiplayer.selectSeat(nextId, isSpec ? 1 : 0, profileId);
          if (!result.ok) {
            state.pushToast('warning', formatSeatRejectReasonZh(result.reason));
            return;
          }
        }
      }
      const selection = { team, robotId: nextId, profileId, controlSource } as const;
      state.setPlayerSelection(selection);
      logUserAction(isSpec ? 'robot.logout' : 'robot.login', selection);
      if (state.screen === 'arena' && deps.session.getArenaId() === state.arenaId) {
        await deps.session.setLocalPlayerSeat(nextId, profileId, cameraMode, changingVehicle ? undefined : roomProfile);
        state.setCameraMode(cameraMode);
        state.setMatchSnapshot(deps.session.getLatestMatchSnapshot());
        publishHostMatchTickIfHost();
      } else if (state.screen === 'arena' || vehicle) {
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
        } catch {
          // Ensure returning to menu never stalls on transport cleanup errors
        }
        useAppStore.getState().setCurrentRoom(null);
      }
      deps.session.stopArena?.();
      useAppStore.getState().setScreen('menu');
    },

    importRobotZip: async (file) => {
      const t = createLanguageTranslator(useAppStore.getState().language);
      try {
        const result = await loadRobotZipPackage(file);
        if (!result.valid || !result.package) {
          const issue = result.errors[0];
          const message = issue?.stage === 'archive' ? t('robotPackage.InvalidArchive')
            : issue?.stage === 'robot.json' ? t('robotPackage.InvalidManifest')
            : t('robotPackage.InvalidContents');
          useAppStore.getState().pushToast('error', message);
          offlineLogger.error('ROBOT', `Robot zip validation failed: ${issue?.message ?? message}`);
          return;
        }
        const pkg = result.package;
        try {
          await deps.registerCustomPackage(pkg, file, result.fileHashes);
        } catch (error) {
          pkg.dispose();
          if (error instanceof EngineAssetSyncError) return;
          throw error;
        }
        const entry: RobotCatalogEntry = {
          profileId: pkg.profileId,
          displayNameKey: pkg.manifest.displayNameKey || pkg.profileId,
          chassisSummaryKey: pkg.manifest.chassisSummaryKey || 'Custom Robot Package',
          roles: pkg.manifest.roles,
          capabilitySlots: pkg.manifest.capabilitySlots,
          canStrafe: Boolean(pkg.manifest.kinematics?.canStrafe),
          canJump: Boolean(pkg.manifest.kinematics?.canJump),
          hasFold: Boolean(pkg.manifest.kinematics?.fold),
          hasLegs: Boolean(
            pkg.manifest.transmissions && Object.keys(pkg.manifest.transmissions).length > 0,
          ),
          isCustomImported: true,
          boardCount: Array.isArray(pkg.ecuJson?.boards) ? pkg.ecuJson.boards.length : 1,
        };
        const st = useAppStore.getState();
        st.registerCustomRobot(entry);
        st.pushToast('success', t('robotPackage.Imported', pkg.profileId));
        offlineLogger.info('ROBOT', `Imported custom robot package: ${pkg.profileId}`);
        return entry;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        useAppStore.getState().pushToast('error', t('robotPackage.ImportFailed'));
        offlineLogger.error('ROBOT', `Robot zip import failed: ${msg}`);
      }
    },

    updateRobotParams: async (patch) => {
      const ammoType = deps.session.getLauncherAmmoType();
      const launcher = LAUNCHER_FIELDS[ammoType];
      const { simPatch, protoPatch } = convertRobotParamsPatch(patch, ammoType);
      const hasSim = Object.keys(simPatch).length > 0;
      const hasProto = Object.keys(protoPatch).length > 0;
      const mpSnap = deps.multiplayer.getSnapshot();
      const inMp = Boolean(mpSnap.roomCode && mpSnap.status !== 'idle');
      if (hasProto) deps.multiplayer.updateRobotParameters(protoPatch);
      // Admin changes on a guest take effect on the returned authoritative snapshot.
      if (inMp && !mpSnap.isHost && mpSnap.rules.followHostRobotParams) return;
      const mcuPatch: {
        wheelFriction?: number;
        chassisUnlimitedPower?: boolean;
        superCapEnabled?: boolean;
        muzzleSpeedRangeMps?: number;
        ballisticDispersionDistM?: number;
      } = {};
      if (simPatch.wheelFriction !== undefined) mcuPatch.wheelFriction = simPatch.wheelFriction;
      if (simPatch.chassisUnlimitedPower !== undefined) {
        mcuPatch.chassisUnlimitedPower = simPatch.chassisUnlimitedPower;
      }
      if (simPatch.superCapEnabled !== undefined) mcuPatch.superCapEnabled = simPatch.superCapEnabled;
      if (simPatch[launcher.range] !== undefined) {
        mcuPatch.muzzleSpeedRangeMps = simPatch[launcher.range];
      }
      if (simPatch.dispersionDistanceM !== undefined) {
        mcuPatch.ballisticDispersionDistM = simPatch.dispersionDistanceM;
      }
      if (Object.keys(mcuPatch).length > 0) {
        deps.engineBridge?.setMcuElectricalConfig?.(mcuPatch);
      }
      if (hasSim) deps.session.setRobotParameters(simPatch);
    },

    sendPlayerAction: (action: PlayerActionKind, amount?: number) => {
      const robotId = resolveActiveLocalRobotId(deps);
      if (robotId <= 0) return;
      logUserAction('player.action', {
        action,
        robotId,
        ...(amount !== undefined ? { amount } : {}),
      });
      const mpSnap = deps.multiplayer.getSnapshot();
      const inMp = Boolean(mpSnap.roomCode && mpSnap.status !== 'idle');

      // Local physical actions (G upright / return-to-spawn) respect room rules and push Ch0 pose immediately.
      if (action === 'upright-robot' || action === 'return-to-spawn') {
        if (inMp && action === 'upright-robot' && !mpSnap.rules.allowRobotUpright) return;
        if (inMp && action === 'return-to-spawn' && !mpSnap.rules.allowReturnToSpawn) return;
        deps.session.sendPlayerAction(action, amount);
        if (deps.engineBridge?.isMcuHilActive?.()) {
          deps.engineBridge.sendPlayerAction?.(action, amount, robotId);
        }
        useAppStore.getState().setMatchSnapshot(deps.session.getLatestMatchSnapshot());
        if (inMp) {
          deps.sessionBridge?.pumpNow(Date.now(), true);
        }
        return;
      }

      // Authoritative gameplay actions on Guest route over Ch3 PlayerActionReq to Host.
      if (inMp && !mpSnap.isHost) {
        let req: PlayerActionReqMsg | null = null;
        switch (action) {
          case 'buy-ammo':
            req = {
              reqId: ++nextPlayerActionReqId,
              robotId,
              action: PlayerActionType.BUY_AMMO,
              ...(typeof amount === 'number' ? { amount } : {}),
            };
            break;
          case 'buy-hp':
            req = {
              reqId: ++nextPlayerActionReqId,
              robotId,
              action: PlayerActionType.BUY_HP,
            };
            break;
          case 'confirm-respawn':
            req = {
              reqId: ++nextPlayerActionReqId,
              robotId,
              action: PlayerActionType.CONFIRM_RESPAWN,
            };
            break;
          case 'buy-respawn':
            req = {
              reqId: ++nextPlayerActionReqId,
              robotId,
              action: PlayerActionType.BUY_RESPAWN,
            };
            break;
          case 'remote-ammo':
            req = {
              reqId: ++nextPlayerActionReqId,
              robotId,
              action: PlayerActionType.REMOTE_AMMO,
              ...(typeof amount === 'number' ? { amount } : {}),
            };
            break;
          case 'trigger-power-rune':
            req = {
              reqId: ++nextPlayerActionReqId,
              robotId,
              action: PlayerActionType.TRIGGER_POWER_RUNE,
            };
            break;
          case 'toggle-chassis-priority':
          case 'toggle-weapon-priority': {
            const refRobot = deps.session.getRefereeEngine().getRobotInternal(robotId);
            const curChassis: ChassisPriority = refRobot?.chassisPriority ?? 'health';
            const curWeapon: WeaponPriority = refRobot?.weaponPriority ?? 'cooling';
            const nextChassis: ChassisPriority =
              action === 'toggle-chassis-priority'
                ? curChassis === 'health'
                  ? 'power'
                  : 'health'
                : curChassis;
            const nextWeapon: WeaponPriority =
              action === 'toggle-weapon-priority'
                ? curWeapon === 'cooling'
                  ? 'burst'
                  : 'cooling'
                : curWeapon;
            req = {
              reqId: ++nextPlayerActionReqId,
              robotId,
              action: PlayerActionType.SELECT_PERFORMANCE,
              chassisPriority: nextChassis === 'power' ? 1 : 0,
              weaponPriority: nextWeapon === 'burst' ? 1 : 0,
            };
            break;
          }
          default:
            break;
        }
        if (req) {
          deps.multiplayer.sendPlayerActionIntent(req);
        }
        return;
      }

      deps.session.sendPlayerAction(action, amount);
      useAppStore.getState().setMatchSnapshot(deps.session.getLatestMatchSnapshot());
      if (inMp && mpSnap.isHost) {
        publishHostMatchTickNow(deps);
      }
    },

    selectPracticeRune: (large: boolean) => {
      const mpSnap = deps.multiplayer.getSnapshot();
      const inMp = Boolean(mpSnap.roomCode && mpSnap.status !== 'idle');
      if (inMp && !mpSnap.isHost) {
        const robotId = resolveActiveLocalRobotId(deps);
        if (robotId <= 0) return;
        deps.multiplayer.sendPlayerActionIntent({
          reqId: ++nextPlayerActionReqId,
          robotId,
          action: PlayerActionType.SELECT_PRACTICE_RUNE,
          amount: large ? 1 : 0,
        });
        return;
      }
      deps.session.selectPracticeRune(large);
      useAppStore.getState().setMatchSnapshot(deps.session.getLatestMatchSnapshot());
      if (inMp && mpSnap.isHost) {
        publishHostMatchTickNow(deps);
      }
    },

    setRobotPerformance: (robotId: number, chassisPriority: ChassisPriority, weaponPriority: WeaponPriority) => {
      if (robotId <= 0) return false;
      const mpSnap = deps.multiplayer.getSnapshot();
      const inMp = Boolean(mpSnap.roomCode && mpSnap.status !== 'idle');
      if (inMp && !mpSnap.isHost) {
        return deps.multiplayer.sendPlayerActionIntent({
          reqId: ++nextPlayerActionReqId,
          robotId,
          action: PlayerActionType.SELECT_PERFORMANCE,
          chassisPriority: chassisPriority === 'power' ? 1 : 0,
          weaponPriority: weaponPriority === 'burst' ? 1 : 0,
        });
      }
      const ok = deps.session.getRefereeEngine().setPerformance(robotId, chassisPriority, weaponPriority);
      if (ok) {
        deps.session.applyAuthoritativeMatchTick(null);
        useAppStore.getState().setMatchSnapshot(deps.session.getLatestMatchSnapshot());
        if (inMp && mpSnap.isHost) {
          publishHostMatchTickNow(deps);
        }
      }
      return ok;
    },

    selectCameraMode: (mode) => {
      const st = useAppStore.getState();
      const isSpectator = st.selectedTeam === 'spectator' || st.selectedRobotId <= 0;
      if (isSpectator && (mode === 1 || mode === 2)) {
        const obsId = deps.session.getObservedRobotId();
        const snap = st.matchSnapshot ?? deps.session.getLatestMatchSnapshot();
        const obsRobot = snap.robots.find((r) => r.robotId === obsId);
        if (!obsRobot || !obsRobot.isOnline) {
          return;
        }
      }
      const prevMode = deps.session.getCameraStateMachine().currentMode as CameraMode;
      deps.session.setCameraMode(mode);
      const nextMode = deps.session.getCameraStateMachine().currentMode as CameraMode;
      useAppStore.getState().setCameraMode(nextMode);
      if (nextMode !== prevMode) {
        logUserAction('camera.mode', { from: prevMode, to: nextMode });
      }
    },

    applyRefereeCommand: (action, targetId, value) => {
      const mpSnap = deps.multiplayer.getSnapshot();
      const inMp = Boolean(mpSnap.roomCode && mpSnap.status !== 'idle');
      const stBefore = useAppStore.getState();
      const fallbackRobotId = stBefore.selectedRobotId > 0 ? stBefore.selectedRobotId : 3;
      if ((action === 'force_login_robot' || action === 'force-login-robot') &&
          !isRobotSeatAvailableInArena(inMp ? mpSnap.arenaId : stBefore.arenaId, targetId ?? fallbackRobotId)) return;
      const preSnapshot = deps.session.getLatestMatchSnapshot();
      let normalizedAction =
        action === 'set-robot-hp' || action === 'set_robot_hp' ? 'set-hp' : action;
      if (normalizedAction === 'pause-toggle') {
        normalizedAction = preSnapshot.stage === MatchStage.Paused ? 'resume' : 'pause';
      }
      logUserAction('referee.command', {
        action: normalizedAction,
        ...(targetId !== undefined ? { targetId } : {}),
        ...(value !== undefined ? { value } : {}),
      });
      if (inMp && !mpSnap.isHost) {
        // Non-host Admin routes referee command over Ch3 to Acting Host without local bypass!
        deps.multiplayer.sendRefereeCommandIntent(normalizedAction, targetId, value);
        const notice = formatRefereeNotice(normalizedAction, targetId, value, {
          preSnapshot,
          language: stBefore.language,
          fallbackRobotId,
        });
        if (notice) {
          stBefore.pushToast(notice.kind, notice.message, notice.durationMs ?? 3000, notice.dedupeKey);
        }
        return;
      }
      deps.session.applyRefereeCommand(normalizedAction, targetId, value);
      if (deps.engineBridge?.isMcuHilActive?.()) {
        const lowerAction = normalizedAction.trim().toLowerCase();
        if (
          lowerAction === 'reset' ||
          lowerAction === 'reset_match' ||
          lowerAction === 'reset-match' ||
          lowerAction === 'reset_robot' ||
          lowerAction === 'reset-robot' ||
          lowerAction === 'teleport_spawn' ||
          lowerAction === 'teleport-spawn'
        ) {
          deps.engineBridge.sendRefereeCommand?.(normalizedAction, targetId, value);
        }
      }
      const latest = deps.session.getLatestMatchSnapshot();
      const stAfter = useAppStore.getState();
      stAfter.setMatchSnapshot(latest);
      if (inMp && mpSnap.isHost) {
        const resetMatch = ['reset', 'reset_match', 'reset-match'].includes(normalizedAction);
        if (resetMatch) {
          if (deps.multiplayer.getArenaEpoch() < latest.resetSequence) {
            deps.multiplayer.bumpArenaEpoch(latest.resetSequence);
          }
        }
        publishHostMatchTickNow(deps, resetMatch);
      }
      const notice = formatRefereeNotice(normalizedAction, targetId, value, {
        snapshot: latest,
        preSnapshot,
        language: stAfter.language,
        fallbackRobotId,
      });
      if (notice) {
        stAfter.pushToast(notice.kind, notice.message, notice.durationMs ?? 3000, notice.dedupeKey);
      }
    },

    applyPropOverride: (patch) => {
      const keys = Object.keys(patch);
      if (keys.length > 0) {
        logUserAction('prop.override', { keys });
      }
      const mpSnap = deps.multiplayer.getSnapshot();
      const inMp = Boolean(mpSnap.roomCode && mpSnap.status !== 'idle');
      const protoStates = renderPropPatchToProtoStates(patch);
      if (inMp && !mpSnap.isHost) {
        for (const ps of protoStates) {
          deps.multiplayer.sendPropOverrideIntent(ps);
        }
        return;
      }
      deps.session.applyPropOverride(patch);
      const latest = deps.session.getLatestMatchSnapshot();
      useAppStore.getState().setMatchSnapshot(latest);
      if (inMp && mpSnap.isHost) {
        for (const ps of protoStates) {
          deps.multiplayer.publishAuthoritativePropOverride(ps);
        }
        const fence = deps.multiplayer.getAuthorityFence();
        const tick = buildMatchTickFromSnapshot(latest, latest.sequence + 1, Date.now(), {
          metaRevision: fence.metaRevision,
          arenaEpoch: Math.max(fence.arenaEpoch, latest.resetSequence),
          referee: deps.session.getRefereeEngine(),
        });
        deps.multiplayer.publishAuthoritativeMatchTick(tick);
      }
    },

    locatePropCamera: (prop, team) => {
      const propLabels: Readonly<Record<ArenaPropLocateTarget, string>> = {
        outpost: '前哨站',
        base: '基地',
        energy: '能量机关',
        core: '科技核心',
        station: '飞镖站',
      };
      const normalizedProp: ArenaPropLocateTarget =
        prop === 'outpost' ||
        prop === 'base' ||
        prop === 'energy' ||
        prop === 'core' ||
        prop === 'station'
          ? prop
          : 'outpost';
      deps.session.locatePropCamera(normalizedProp, team);
      logUserAction('prop.locate', { prop: normalizedProp, team });
      const st = useAppStore.getState();
      st.setCameraMode(5);
      const arenaId = deps.session.getLatestMatchSnapshot().arenaId;
      if (arenaId === 'rmuc2027_7v7') {
        st.pushToast(
          'info',
          `已定位至${team === 'red' ? '红方' : '蓝方'}${propLabels[normalizedProp]}`,
          2400,
          'prop:locate',
        );
      } else {
        st.pushToast('info', '当前赛场无场地道具，已定位至全景', 2400, 'prop:locate');
      }
    },

    launchDartTest: (team, target) => {
      const opponent = team === 'red' ? 'blue' : 'red';
      const normalizedTarget: 'outpost' | 'base-fixed' | 'base-random' =
        target === 'outpost' || target === 'base-fixed' || target === 'base-random'
          ? target
          : 'outpost';
      logUserAction('prop.dartTest', { team, target: normalizedTarget });
      const targetLabels: Readonly<Record<'outpost' | 'base-fixed' | 'base-random', string>> = {
        outpost: '前哨站',
        'base-fixed': '基地固定目标',
        'base-random': '基地随机目标',
      };
      const mpSnap = deps.multiplayer.getSnapshot();
      const inMp = Boolean(mpSnap.roomCode && mpSnap.status !== 'idle');
      if (inMp && !mpSnap.isHost) {
        deps.multiplayer.sendPropOverrideIntent({
          team: team === 'blue' ? 1 : 0,
          device: FieldDevice.STATION,
          operation: FieldOperation.EDIT,
          stationDoor: 1,
        });
        const curSnap = deps.session.getLatestMatchSnapshot();
        if (normalizedTarget === 'outpost') {
          const curHp = opponent === 'blue' ? curSnap.blueOutpostHp : curSnap.redOutpostHp;
          deps.multiplayer.sendRefereeCommandIntent(
            opponent === 'blue' ? 'set-blue-outpost-hp' : 'set-red-outpost-hp',
            undefined,
            Math.max(0, curHp - 250),
          );
        } else {
          const curHp = opponent === 'blue' ? curSnap.blueBaseHp : curSnap.redBaseHp;
          deps.multiplayer.sendRefereeCommandIntent(
            opponent === 'blue' ? 'set-blue-base-hp' : 'set-red-base-hp',
            undefined,
            Math.max(0, curHp - 250),
          );
        }
      } else {
        deps.session.launchDartTest(team, normalizedTarget);
        const latest = deps.session.getLatestMatchSnapshot();
        useAppStore.getState().setMatchSnapshot(latest);
        if (inMp && mpSnap.isHost) {
          deps.multiplayer.publishAuthoritativePropOverride({
            team: team === 'blue' ? 1 : 0,
            device: FieldDevice.STATION,
            operation: FieldOperation.EDIT,
            stationDoor: 1,
          });
          const fence = deps.multiplayer.getAuthorityFence();
          const tick = buildMatchTickFromSnapshot(latest, latest.sequence + 1, Date.now(), {
            metaRevision: fence.metaRevision,
            arenaEpoch: Math.max(fence.arenaEpoch, latest.resetSequence),
            referee: deps.session.getRefereeEngine(),
          });
          deps.multiplayer.publishAuthoritativeMatchTick(tick);
        }
      }
      useAppStore
        .getState()
        .pushToast(
          'warning',
          `已发射${team === 'red' ? '红方' : '蓝方'}测试飞镖，目标：${opponent === 'red' ? '红方' : '蓝方'}${targetLabels[normalizedTarget]}`,
          3000,
          'prop:dart-test',
        );
    },

    editScoreboardField: (fieldOrTarget: string, teamOrValue: string | number, maybeValue?: number) => {
      const dispatchRef = (action: string, targetId?: number, value?: number) => {
        const cmds = useAppStore.getState().commands;
        if (cmds.applyRefereeCommand) {
          cmds.applyRefereeCommand(action, targetId, value);
        } else {
          deps.session.applyRefereeCommand(action, targetId, value);
        }
      };
      const dispatchProp = (patch: Partial<RenderPropState>) => {
        const cmds = useAppStore.getState().commands;
        if (cmds.applyPropOverride) {
          cmds.applyPropOverride(patch);
        } else {
          deps.session.applyPropOverride(patch);
        }
      };

      // Support both `(target: ScoreboardEditTarget, value: number, extra?: number)` from ArenaViewport
      // and legacy `(field: 'base-hp' | 'outpost-hp' | ..., team: 'red' | 'blue', value: number)`.
      if (typeof teamOrValue === 'number') {
        const target = fieldOrTarget;
        const val = teamOrValue;
        const extra = maybeValue;
        if (target === 'red-outpost-hp') {
          dispatchRef('set-red-outpost-hp', undefined, val);
          dispatchProp({ redOutpostHp: val });
        } else if (target === 'blue-outpost-hp') {
          dispatchRef('set-blue-outpost-hp', undefined, val);
          dispatchProp({ blueOutpostHp: val });
        } else if (target === 'red-base-hp') {
          dispatchRef('set-red-base-hp', undefined, val);
          dispatchProp({ redBaseHp: val });
        } else if (target === 'blue-base-hp') {
          dispatchRef('set-blue-base-hp', undefined, val);
          dispatchProp({ blueBaseHp: val });
        } else if (target === 'rounds') {
          dispatchRef('set-rounds', val, extra);
        } else if (target === 'red-gold') {
          const cur = deps.session.getLatestMatchSnapshot().redGold ?? 0;
          dispatchRef('add-gold', 1, val - cur);
        } else if (target === 'blue-gold') {
          const cur = deps.session.getLatestMatchSnapshot().blueGold ?? 0;
          dispatchRef('add-gold', 2, val - cur);
        } else {
          dispatchRef(`set-${target}`, undefined, val);
        }
        return;
      }
      const field = fieldOrTarget;
      const team = teamOrValue;
      const value = maybeValue ?? 0;
      if (field === 'outpost-hp') {
        dispatchRef(team === 'blue' ? 'set-blue-outpost-hp' : 'set-red-outpost-hp', undefined, value);
        dispatchProp(team === 'blue' ? { blueOutpostHp: value } : { redOutpostHp: value });
      } else if (field === 'base-hp') {
        dispatchRef(team === 'blue' ? 'set-blue-base-hp' : 'set-red-base-hp', undefined, value);
        dispatchProp(team === 'blue' ? { blueBaseHp: value } : { redBaseHp: value });
      } else {
        dispatchRef(`set-${team}-${field}`, undefined, value);
      }
    },

    selectSeat: (robotId, role, source) => changeSeat(role === 1 ? 0 : robotId, source),
    switchPlayerRobot: (cfg) => changeSeat(cfg.team === 'spectator' ? 0 : cfg.robotId, cfg.controlSource, cfg.profileId),
  };
}

function buildMultiplayerCommands(
  deps: RuntimeCommandRegistrarDeps,
): Partial<AppCommandBus> {
  return {
    refreshRooms: async () => {
      await deps.multiplayer.refreshDiscovery();
    },

    createRoom: async (params) => {
      const pre = useAppStore.getState();
      const entry = params.preserveArenaSession ? undefined : beginRoomEntry(deps.multiplayer);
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
        if (entry && !entry.accept(snap.roomCode)) return;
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
        st.pushToast('success', `房间已开启 [${snap.roomCode}] ${snap.roomName}`);
      } catch (err) {
        const cur = useAppStore.getState();
        if (!cur.currentRoom) {
          cur.setLobbyRules(getDefaultLobbyRulesForMode(pre.arenaId, false));
        }
        cur.pushToast('error', `创建房间失败：${formatRoomActionErrorZh(err)}`);
      } finally {
        await entry?.finish();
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

    updateLobbyRules: async (rules) => {
      const maybeFormations = (rules as { startingFormations?: MatchStartingFormations }).startingFormations;
      if (maybeFormations) {
        deps.multiplayer.updateStartingFormations(maybeFormations);
      }
      const elig = deps.multiplayer.applyLobbyRules(rules);
      if (!elig.canJoinCombatSeat && elig.guidanceMessage) {
        useAppStore.getState().pushToast('warning', elig.guidanceMessage);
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

function buildIdentityAndSystemCommands(
  deps: RuntimeCommandRegistrarDeps,
): Partial<AppCommandBus> {
  return {
    createIdentity: async (displayName) => {
      const rec = await identityService.createIdentity(displayName);
      useAppStore.getState().setIdentity(rec);
      offlineLogger.info('IDENTITY', `Created identity ${rec.publicPlayerId} (${rec.algorithm})`);
      return rec;
    },

    importIdentity: async (identityCode, displayNameOverride) => {
      const rec = await identityService.importIdentityPem(identityCode, displayNameOverride);
      useAppStore.getState().setIdentity(rec);
      offlineLogger.info('IDENTITY', `Imported identity ${rec.publicPlayerId}`);
      return rec;
    },

    renameIdentity: async (displayName) => {
      const rec = identityService.updateDisplayName(displayName);
      if (!rec) return;
      useAppStore.getState().setIdentity(rec);
      deps.multiplayer.renameSelf(rec.displayName);
      return rec;
    },

    refreshAssetManifest: async () => {
      await deps.assets.loadManifest(true);
      const summary = await deps.assets.getCacheSummary();
      const st = useAppStore.getState();
      st.setAssetCacheSummary(summary);
      st.pushToast('success', '已刷新资源清单', 2600, 'asset:manifest');
    },

    clearAssetCache: async () => {
      logUserAction('cache.clear', { scope: 'assets' });
      await deps.assets.clearCache();
      const summary = await deps.assets.getCacheSummary();
      const st = useAppStore.getState();
      st.setAssetCacheSummary(summary);
      st.pushToast('info', '已清空本地资源缓存', 2600, 'asset:cache');
    },

    setLogLevel: (level) => {
      offlineLogger.setLevel(level);
      deps.engineBridge.syncLogPolicyToEngine({ level });
      void deps.engineBridge.refreshLogStats();
    },

    syncLogPolicy: (policy) => {
      deps.engineBridge.syncLogPolicyToEngine(policy);
    },

    exportDiagnosticLogsZip: async () => {
      await deps.engineBridge.exportDiagnosticLogs({ autoDownload: true, notifyToast: true });
    },

    syncAudioConfig: (cfg) => {
      audioManager.setBgmVolume(cfg.bgmVolume);
      audioManager.setSfxVolume(cfg.sfxVolume);
      audioManager.setMuted(!cfg.enabled);
    },
  };
}

function currentRoom(snap: MultiplayerSnapshot): RoomDirectoryEntry {
  return {
    protocolVersion: APP_VERSION, roomCode: snap.roomCode!, roomName: snap.roomName,
    format: snap.format, hasPassword: snap.hasPassword, memberCount: snap.members.filter(m => m.isOnline).length,
  };
}

function localMember(multiplayer: UnifiedMultiplayerManager, snap: MultiplayerSnapshot) {
  const uid = multiplayer.getSelfPeerId?.() ?? useAppStore.getState().identity?.publicPlayerId;
  return snap.members.find(m => m.uid === uid && m.isOnline && m.isVerifiedIdentity);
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
    const selection: StartSoloCommandParams = {
      joiningRoomCode: roomCode, arenaId, venueId, robotId,
      profileId: robotId && member?.profileId ? member.profileId : st.selectedProfileId,
      team: !robotId ? 'spectator' : robotId >= 100 ? 'blue' : 'red',
      controlSource: st.controlSource, initialCameraMode: robotId ? 1 : 3,
    };
    if (startSoloSession) {
      await startSoloSession(selection);
    } else {
      st.setPlayerSelection(selection);
      st.setCameraMode(selection.initialCameraMode!);
      st.setScreen('arena');
      void switchArenaPreview(arenaId, venueId);
    }
    if (snap.seatEligibility?.guidanceMessage) st.pushToast('warning', snap.seatEligibility.guidanceMessage);
  } catch (err) {
    const st = useAppStore.getState();
    const toast = formatMultiplayerErrorToast(err instanceof Error ? err.message : String(err));
    if (!st.roomConnectionNotice?.blocking) st.pushToast(toast.kind, toast.message);
    throw Object.assign(new Error(toast.message), { __toasted: true });
  } finally {
    await entry.finish();
  }
}

function formatSeatRejectReasonZh(reason?: string): string {
  if (!reason) return '无法切换至该席位';
  if (reason === 'DIRECT_CONTROL_DISABLED') {
    return '该房间已关闭游戏直控，仅允许通过桌面端运行单片机控制参战。';
  }
  if (/[\u4e00-\u9fff]/.test(reason)) return reason;
  return '无法切换至该席位';
}

function formatRoomActionErrorZh(err: unknown): string {
  return localizeRuntimeError(err, '网络连接异常，请稍后重试');
}

export function formatMultiplayerErrorToast(rawError: string): {
  kind: 'error' | 'warning';
  message: string;
} {
  if (rawError === '房间密码错误' || rawError.includes('关闭加入') || rawError.includes('不一致，无法加入')) {
    return { kind: 'warning', message: rawError };
  }
  if (rawError.startsWith('SEAT_REJECTED_OCCUPIED:')) {
    const rawSeat = rawError.slice('SEAT_REJECTED_OCCUPIED:'.length).trim();
    const normalizedSeat = rawSeat.replace(/^#/, '');
    const parsedId = Number(normalizedSeat);
    const seatDisplay =
      Number.isInteger(parsedId) && parsedId > 0
        ? formatRefereeRobotLabel(parsedId, false)
        : rawSeat;
    return { kind: 'warning', message: `${seatDisplay} 席位已被其他选手占用` };
  }
  if (rawError === 'SEAT_REJECTED_UNAVAILABLE') {
    return { kind: 'warning', message: '当前房间已关闭直控，无法进入参战席位' };
  }
  if (rawError === 'SEAT_REJECTED') {
    return { kind: 'warning', message: '席位切换请求被拒绝' };
  }
  return { kind: 'error', message: formatRoomActionErrorZh(rawError) };
}

function renderPropPatchToProtoStates(patch: Partial<RenderPropState>): PropPoseStateMsg[] {
  const out: PropPoseStateMsg[] = [];
  if (
    typeof patch.redBaseHp === 'number' ||
    typeof patch.redBaseOpening === 'number' ||
    typeof patch.redBaseCrownOffsetMm === 'number'
  ) {
    out.push({
      team: 0,
      device: FieldDevice.BASE,
      operation: FieldOperation.EDIT,
      ...(typeof patch.redBaseHp === 'number' ? { baseHp: Math.round(patch.redBaseHp) } : {}),
      ...(typeof patch.redBaseOpening === 'number' ? { baseOpening: patch.redBaseOpening } : {}),
      ...(typeof patch.redBaseCrownOffsetMm === 'number' ? { baseOffsetMm: patch.redBaseCrownOffsetMm } : {}),
    });
  }
  if (
    typeof patch.blueBaseHp === 'number' ||
    typeof patch.blueBaseOpening === 'number' ||
    typeof patch.blueBaseCrownOffsetMm === 'number'
  ) {
    out.push({
      team: 1,
      device: FieldDevice.BASE,
      operation: FieldOperation.EDIT,
      ...(typeof patch.blueBaseHp === 'number' ? { baseHp: Math.round(patch.blueBaseHp) } : {}),
      ...(typeof patch.blueBaseOpening === 'number' ? { baseOpening: patch.blueBaseOpening } : {}),
      ...(typeof patch.blueBaseCrownOffsetMm === 'number' ? { baseOffsetMm: patch.blueBaseCrownOffsetMm } : {}),
    });
  }
  if (typeof patch.redOutpostHp === 'number' || patch.redOutpostOwner !== undefined) {
    out.push({
      team: 0,
      device: FieldDevice.OUTPOST,
      operation: FieldOperation.EDIT,
      ...(typeof patch.redOutpostHp === 'number' ? { outpostHp: Math.round(patch.redOutpostHp) } : {}),
      ...(patch.redOutpostOwner ? { outpostColor: patch.redOutpostOwner === 'blue' ? 1 : 0 } : {}),
    });
  }
  if (typeof patch.blueOutpostHp === 'number' || patch.blueOutpostOwner !== undefined) {
    out.push({
      team: 1,
      device: FieldDevice.OUTPOST,
      operation: FieldOperation.EDIT,
      ...(typeof patch.blueOutpostHp === 'number' ? { outpostHp: Math.round(patch.blueOutpostHp) } : {}),
      ...(patch.blueOutpostOwner ? { outpostColor: patch.blueOutpostOwner === 'blue' ? 1 : 0 } : {}),
    });
  }
  if (typeof patch.stationDoorOpenRed === 'number') {
    out.push({ team: 0, device: FieldDevice.STATION, operation: FieldOperation.EDIT, stationDoor: patch.stationDoorOpenRed });
  }
  if (typeof patch.stationDoorOpenBlue === 'number') {
    out.push({ team: 1, device: FieldDevice.STATION, operation: FieldOperation.EDIT, stationDoor: patch.stationDoorOpenBlue });
  }
  if (typeof patch.redCoreTargetDeg === 'number') {
    out.push({ team: 0, device: FieldDevice.CORE, operation: FieldOperation.EDIT, coreTarget: patch.redCoreTargetDeg });
  }
  if (typeof patch.blueCoreTargetDeg === 'number') {
    out.push({ team: 1, device: FieldDevice.CORE, operation: FieldOperation.EDIT, coreTarget: patch.blueCoreTargetDeg });
  }
  return out;
}

/** Active session bound by `registerRuntimeCommands` for multiplayer map-switch sync. */
let activeRegisteredSession: WebLocalSession | null = null;

/**
 * Project room membership, authority and settings into the UI.
 */
export function bindMultiplayerStoreSync(
  multiplayer: UnifiedMultiplayerManager,
  switchArenaPreview?: (arenaId: ArenaId, venueId: VenueId) => Promise<void>,
  session?: WebLocalSession,
): void {
  if (session) activeRegisteredSession = session;
  let lastSurfacedError: string | null = null;
  let lastSyncedRoomArenaKey: string | null = null;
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

  multiplayer.onParticipantPresence?.(event => {
    const state = useAppStore.getState();
    state.pushToast(event.kind === 'lost' ? 'warning' : 'success', formatParticipantNotice(event, state.language),
      undefined, 'room:presence:' + event.uid);
  });

  multiplayer.subscribe((mpSnap) => {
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
    if (previousHost && hostUid && previousHost !== hostUid && inActiveRoom) {
      const host = mpSnap.members.find(m => m.uid === hostUid);
      const name = hostUid === selfMember?.uid ? '你' : host?.displayName;
      const role = hostUid === ownerUid ? '房主' : '代理房主';
      s.pushToast('info', name ? name + '已接任' + role : role + '已切换', undefined, 'room:authority');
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
      s.pushToast(
        currentAdmin.isAdmin ? 'success' : 'info',
        currentAdmin.isAdmin ? '房主已将你设为管理员' : '你的管理员权限已被撤销',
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
      const activeSession = session ?? activeRegisteredSession;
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

        if (arenaChanged && switchArenaPreview) {
          void switchArenaPreview(mpSnap.arenaId, mpSnap.venueId);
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
          void activeSession
            .startArena(mpSnap.arenaId, mpSnap.venueId, stNow.selectedProfileId, robotId, camMode, {
              minResetSequence: mpSnap.arenaEpoch,
            })
            .then(() => {
              const latestStore = useAppStore.getState();
              if (latestStore.screen === 'arena') {
                latestStore.setMatchSnapshot(activeSession.getLatestMatchSnapshot());
              }
            })
            .catch((err) => {
              offlineLogger.warn(
                'ARENA',
                `Remote arena sync failed (${mpSnap.arenaId}): ${err instanceof Error ? err.message : String(err)}`,
              );
            });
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
          .catch((err) => stForSeat.pushToast('error', localizeRuntimeError(err, '战车加载失败')));
      }
      if (!isRoomEntryPending(multiplayer)) transferSeat(mpSnap, selfMember, activeSession ?? undefined, freshSeatReject);
    } else {
      transferSeat(mpSnap);
      lastSyncedRoomArenaKey = null;
      if (s.currentRoom || s.hostUid || s.ownerUid || s.roomMembers.length) s.setCurrentRoom(null);
    }

    if (mpSnap.lastError && mpSnap.lastError !== lastSurfacedError &&
        !mpSnap.connectionNotice?.blocking && !isRoomEntryPending(multiplayer)) {
      const toast = formatMultiplayerErrorToast(mpSnap.lastError);
      s.pushToast(toast.kind, toast.message);
    }
    lastSurfacedError = mpSnap.lastError;

    offlineLogger.updateEnvironment({ connectionPath: mpSnap.roomCode ? mpSnap.localConnectionPath : 'n/a' });
  });

}

/**
 * Builds the domain-grouped UI command handlers bound to a runtime's session/multiplayer stack.
 */
export function createRuntimeCommandBus(deps: RuntimeCommandRegistrarDeps): Partial<AppCommandBus> {
  return {
    ...buildEngineAndHardwareCommands(deps),
    ...buildSessionAndArenaCommands(deps),
    ...buildMultiplayerCommands(deps),
    ...buildIdentityAndSystemCommands(deps),
  };
}

/**
 * Registers all domain-grouped UI commands onto `useAppStore.commands`.
 */
export function registerRuntimeCommands(deps: RuntimeCommandRegistrarDeps): void {
  activeRegisteredSession = deps.session;
  useAppStore.getState().registerCommands(createRuntimeCommandBus(deps));
}
