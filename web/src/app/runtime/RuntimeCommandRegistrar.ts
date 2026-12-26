import type { ArenaId, CameraMode, VenueId } from '@/contracts';
import type { AssetManager } from '@/assets';
import { audioManager } from '@/audio';
import { identityService } from '@/identity';
import { offlineLogger } from '@/logging';
import {
  probeRelay,
  saveRelayPool,
  type RelayPool,
  type TurnCredentialResolver,
  type UnifiedMultiplayerManager,
} from '@/net';
import {
  loadRobotZipPackage,
  type ArenaPropLocateTarget,
  type LoadedRobotZipPackage,
  type WebLocalSession,
} from '@/sim';
import { useAppStore } from '@/store';
import type { AppCommandBus, RobotCatalogEntry } from '@/store/types';
import { getFormatForArena } from './bundleCatalogResolver';
import type { LocalEngineBridge } from './LocalEngineBridge';

export interface StartSoloCommandParams {
  arenaId: ArenaId;
  venueId: VenueId;
  profileId: string;
  robotId: number;
  team: 'red' | 'blue' | 'spectator';
  controlSource: 'direct' | 'mcu';
  silentRestore?: boolean;
  initialCameraMode?: CameraMode;
}

export interface RuntimeCommandRegistrarDeps {
  session: WebLocalSession;
  assets: AssetManager;
  multiplayer: UnifiedMultiplayerManager;
  relayPool?: RelayPool;
  turnResolver: TurnCredentialResolver;
  engineBridge: LocalEngineBridge;
  registerCustomPackage: (pkg: LoadedRobotZipPackage) => void;
  switchArenaPreview: (arenaId: ArenaId, venueId: VenueId) => Promise<void>;
  startSoloSession: (params: StartSoloCommandParams) => Promise<void>;
  joinRoomByCode: (roomCode: string, password?: string) => Promise<void>;
}

function buildEngineAndHardwareCommands(
  deps: RuntimeCommandRegistrarDeps,
): Partial<AppCommandBus> {
  return {
    wakeupLocalEngine: () => deps.engineBridge.wakeupLocalEngine(),
    openDesktopDownload: () => deps.engineBridge.openDesktopDownload(),
    requestControlTakeover: () => deps.engineBridge.requestControlTakeover(),
    switchRenderBackend: (backendId) => deps.engineBridge.switchRenderBackend(backendId),
    applyRenderQuality: (quality) => {
      deps.session.setRenderQuality(quality);
      deps.engineBridge.applyGpuPreference(quality);
    },
    toggleLanWebServer: (enabled) => deps.engineBridge.toggleLanWebServer(enabled),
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

  return {
    previewArena: (arenaId, venueId) => deps.switchArenaPreview(arenaId, venueId),
    // Official UX: enter arena in Spectator Broadcast overview (Mode 3) by default
    // until the player logs into a robot seat via the P-key Login & Settings modal.
    startSoloSession: (params) =>
      deps.startSoloSession({
        ...params,
        team: 'spectator',
        robotId: 0,
        initialCameraMode: 3,
      }),
    leaveToMenu: async () => {
      const st = useAppStore.getState();
      const mpSnap = deps.multiplayer.getSnapshot();
      if (st.currentRoom || (mpSnap.roomId && mpSnap.status !== 'idle')) {
        try {
          await deps.multiplayer.leaveRoom();
        } catch {
          // Ensure returning to menu never stalls on transport cleanup errors
        }
        useAppStore.getState().setCurrentRoom(null);
      }
      useAppStore.getState().setScreen('menu');
      audioManager.stopBgm();
    },

    importRobotZip: async (file) => {
      try {
        const result = await loadRobotZipPackage(file);
        if (!result.valid || !result.package) {
          const firstErr = result.errors[0]?.message ?? '无效的战车压缩包结构';
          useAppStore.getState().pushToast('error', `战车包校验失败: ${firstErr}`);
          offlineLogger.error('ROBOT', `Robot zip validation failed: ${firstErr}`);
          return;
        }
        const pkg = result.package;
        deps.registerCustomPackage(pkg);
        const entry: RobotCatalogEntry = {
          profileId: pkg.profileId,
          displayNameKey: pkg.manifest.displayNameKey || pkg.profileId,
          displayNameOverride: `${pkg.profileId} (自定义导入)`,
          chassisSummaryKey: pkg.manifest.chassisSummaryKey || 'Custom Robot Package',
          chassisSummaryOverride: `Custom ZIP · ${pkg.manifest.capabilitySlots.join(', ')}`,
          roles: pkg.manifest.roles,
          capabilitySlots: pkg.manifest.capabilitySlots,
          canStrafe: Boolean(pkg.manifest.kinematics?.canStrafe),
          canJump: Boolean(pkg.manifest.kinematics?.canJump),
          hasFold: Boolean(pkg.manifest.kinematics?.fold),
          hasLegs: Boolean(
            pkg.manifest.transmissions && Object.keys(pkg.manifest.transmissions).length > 0,
          ),
          isCustomImported: true,
          boardCount: pkg.ecuJson ? 2 : 1,
        };
        const st = useAppStore.getState();
        st.registerCustomRobot(entry);
        st.setSelectedProfileId(pkg.profileId);
        st.pushToast('success', `已导入战车包：${pkg.profileId}`);
        offlineLogger.info('ROBOT', `Imported custom robot package: ${pkg.profileId}`);
        return entry;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        useAppStore.getState().pushToast('error', `战车包校验失败: ${msg}`);
        offlineLogger.error('ROBOT', `Robot zip import failed: ${msg}`);
      }
    },

    updateRobotParams: async (patch) => {
      deps.session.setRobotParameters({
        projectileMuzzleSpeedMps: patch.muzzleSpeedMps,
      });
    },

    selectCameraMode: (mode) => {
      deps.session.setCameraMode(mode);
      useAppStore.getState().setCameraMode(mode);
    },

    applyRefereeCommand: (action, targetId, value) => {
      deps.session.applyRefereeCommand(action, targetId, value);
      useAppStore.getState().setMatchSnapshot(deps.session.getLatestMatchSnapshot());
    },

    applyPropOverride: (patch) => {
      deps.session.applyPropOverride(patch);
      useAppStore.getState().setMatchSnapshot(deps.session.getLatestMatchSnapshot());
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
      const st = useAppStore.getState();
      st.setCameraMode(5);
      const arenaId = deps.session.getLatestMatchSnapshot().arenaId;
      if (arenaId === 'rmuc2027_7v7') {
        st.pushToast(
          'info',
          `视角已定位：${team === 'red' ? '红方' : '蓝方'}${propLabels[normalizedProp]}`,
        );
      } else {
        st.pushToast('info', '当前赛场无 7V7 场地道具，已定位至赛场全景');
      }
    },

    launchDartTest: (team, target) => {
      const opponent = team === 'red' ? 'blue' : 'red';
      const normalizedTarget: 'outpost' | 'base-fixed' | 'base-random' =
        target === 'outpost' || target === 'base-fixed' || target === 'base-random'
          ? target
          : 'outpost';
      const targetLabels: Readonly<Record<'outpost' | 'base-fixed' | 'base-random', string>> = {
        outpost: '前哨站',
        'base-fixed': '基地固定目标',
        'base-random': '基地随机目标',
      };
      deps.session.launchDartTest(team, normalizedTarget);
      useAppStore.getState().setMatchSnapshot(deps.session.getLatestMatchSnapshot());
      useAppStore
        .getState()
        .pushToast(
          'warning',
          `已发射${team === 'red' ? '红方' : '蓝方'}测试飞镖 -> ${opponent === 'red' ? '红方' : '蓝方'}${targetLabels[normalizedTarget]}`,
        );
    },

    editScoreboardField: (fieldOrTarget: string, teamOrValue: string | number, maybeValue?: number) => {
      // Support both `(target: ScoreboardEditTarget, value: number, extra?: number)` from ArenaViewport
      // and legacy `(field: 'base-hp' | 'outpost-hp' | ..., team: 'red' | 'blue', value: number)`.
      if (typeof teamOrValue === 'number') {
        const target = fieldOrTarget;
        const val = teamOrValue;
        const extra = maybeValue;
        if (target === 'red-outpost-hp') {
          deps.session.applyRefereeCommand('set-red-outpost-hp', undefined, val);
          deps.session.applyPropOverride({ redOutpostHp: val });
        } else if (target === 'blue-outpost-hp') {
          deps.session.applyRefereeCommand('set-blue-outpost-hp', undefined, val);
          deps.session.applyPropOverride({ blueOutpostHp: val });
        } else if (target === 'red-base-hp') {
          deps.session.applyRefereeCommand('set-red-base-hp', undefined, val);
          deps.session.applyPropOverride({ redBaseHp: val });
        } else if (target === 'blue-base-hp') {
          deps.session.applyRefereeCommand('set-blue-base-hp', undefined, val);
          deps.session.applyPropOverride({ blueBaseHp: val });
        } else if (target === 'rounds') {
          deps.session.applyRefereeCommand('set-rounds', val, extra);
        } else if (target === 'red-gold') {
          const cur = deps.session.getLatestMatchSnapshot().redGold ?? 0;
          deps.session.applyRefereeCommand('add-gold', 1, val - cur);
        } else if (target === 'blue-gold') {
          const cur = deps.session.getLatestMatchSnapshot().blueGold ?? 0;
          deps.session.applyRefereeCommand('add-gold', 2, val - cur);
        } else {
          deps.session.applyRefereeCommand(`set-${target}`, undefined, val);
        }
        useAppStore.getState().setMatchSnapshot(deps.session.getLatestMatchSnapshot());
        return;
      }
      const field = fieldOrTarget;
      const team = teamOrValue;
      const value = maybeValue ?? 0;
      if (field === 'outpost-hp') {
        deps.session.applyRefereeCommand(team === 'blue' ? 'set-blue-outpost-hp' : 'set-red-outpost-hp', undefined, value);
        deps.session.applyPropOverride(team === 'blue' ? { blueOutpostHp: value } : { redOutpostHp: value });
      } else if (field === 'base-hp') {
        deps.session.applyRefereeCommand(team === 'blue' ? 'set-blue-base-hp' : 'set-red-base-hp', undefined, value);
        deps.session.applyPropOverride(team === 'blue' ? { blueBaseHp: value } : { redBaseHp: value });
      } else {
        deps.session.applyRefereeCommand(`set-${team}-${field}`, undefined, value);
      }
      useAppStore.getState().setMatchSnapshot(deps.session.getLatestMatchSnapshot());
    },

    selectSeat: async (robotId, role) => {
      await runSerializedSeatSwitch(async () => {
        const s = useAppStore.getState();
        const isSpec = role === 1 || robotId <= 0;
        const nextTeam = isSpec ? 'spectator' : robotId >= 100 ? 'blue' : 'red';
        const nextRobotId = isSpec ? 0 : robotId;

        const mpSnap = deps.multiplayer.getSnapshot();
        if (mpSnap.roomId && mpSnap.status !== 'idle') {
          if (!isSpec && !mpSnap.seatEligibility.canJoinCombatSeat) {
            s.pushToast(
              'warning',
              mpSnap.seatEligibility.guidanceMessage ??
                '该房间已关闭游戏直控，仅允许使用桌面端运行单片机控制参战。',
            );
            return;
          }
          const seatRes = deps.multiplayer.selectSeat(nextRobotId, isSpec ? 1 : 0);
          if (!seatRes.ok) {
            s.pushToast('warning', seatRes.reason ?? '无法切换至该席位');
            return;
          }
        }

        s.setSelectedTeam(nextTeam);
        s.setSelectedRobotId(nextRobotId);
        if (s.screen === 'arena') {
          await deps.startSoloSession({
            arenaId: s.arenaId,
            venueId: s.venueId,
            profileId: s.selectedProfileId,
            robotId: nextRobotId,
            team: nextTeam,
            controlSource: s.controlSource,
            silentRestore: true,
            initialCameraMode: isSpec ? 3 : 1,
          });
        }
      });
    },

    switchPlayerRobot: async (cfg) => {
      await runSerializedSeatSwitch(async () => {
        const s = useAppStore.getState();
        const isSpec = cfg.team === 'spectator' || cfg.robotId <= 0;
        const nextRobotId = isSpec ? 0 : cfg.robotId;
        const nextTeam = isSpec ? 'spectator' : cfg.team;
        const nextCamMode: CameraMode = isSpec ? 3 : 1;

        const mpSnap = deps.multiplayer.getSnapshot();
        if (mpSnap.roomId && mpSnap.status !== 'idle') {
          if (!isSpec && !mpSnap.seatEligibility.canJoinCombatSeat) {
            s.pushToast(
              'warning',
              mpSnap.seatEligibility.guidanceMessage ??
                '该房间已关闭游戏直控，仅允许通过桌面端运行单片机控制参战。',
            );
            return;
          }
          const seatRes = deps.multiplayer.selectSeat(nextRobotId, isSpec ? 1 : 0);
          if (!seatRes.ok) {
            s.pushToast('warning', seatRes.reason ?? '无法切换至该席位');
            return;
          }
        }

        s.setSelectedTeam(nextTeam);
        s.setSelectedRobotId(nextRobotId);
        s.setSelectedProfileId(cfg.profileId);
        s.setControlSource(cfg.controlSource);
        await deps.startSoloSession({
          arenaId: s.arenaId,
          venueId: s.venueId,
          profileId: cfg.profileId,
          robotId: nextRobotId,
          team: nextTeam,
          controlSource: cfg.controlSource,
          silentRestore: true,
          initialCameraMode: nextCamMode,
        });
      });
    },
  };
}

function buildMultiplayerCommands(
  deps: RuntimeCommandRegistrarDeps,
): Partial<AppCommandBus> {
  return {
    refreshRooms: async () => {
      await deps.multiplayer.startLobbyDiscovery();
    },

    createRoom: async (params) => {
      try {
        const arenas = useAppStore.getState().arenaCatalog;
        const snap = await deps.multiplayer.hostRoom({
          roomName: params.roomName,
          arenaId: params.arenaId,
          venueId: params.venueId,
          format: getFormatForArena(params.arenaId, arenas),
          password: params.password,
          rules: params.rules,
        });
        const st = useAppStore.getState();
        st.setArenaId(params.arenaId);
        st.setVenueId(params.venueId);
        st.setLobbyRules(snap.rules);
        if (snap.roomId) {
          st.setCurrentRoom({
            roomId: snap.roomId,
            roomCode: snap.roomCode ?? '000000',
            roomName: snap.roomName,
            hostName: snap.members.find((m) => m.isOwner)?.displayName ?? 'Host',
            arenaId: snap.arenaId,
            venueId: snap.venueId,
            format: snap.format,
            memberCount: snap.members.length,
            maxMembers: snap.format === '7V7' ? 14 : snap.format === '3V3' ? 6 : 2,
            hasPassword: Boolean(params.password),
            allowDirectControl: snap.rules.allowDirectControl,
            source: snap.transportKind === 'lan-ws' ? 'lan-ws' : 'webrtc-public',
            lastSeenMs: Date.now(),
          });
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
        }
        st.pushToast('success', `房间已开启 [${snap.roomCode}] ${snap.roomName}`);
      } catch (err) {
        useAppStore
          .getState()
          .pushToast('error', `开房失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    },

    joinRoom: async (entry, password) => {
      try {
        const snap = await deps.multiplayer.joinDirectoryRoom(entry, { password });
        const st = useAppStore.getState();
        st.setArenaId(snap.arenaId);
        st.setVenueId(snap.venueId);
        st.setScreen('room');
        void deps.switchArenaPreview(snap.arenaId, snap.venueId);
        if (!snap.seatEligibility.canJoinCombatSeat && snap.seatEligibility.guidanceMessage) {
          st.pushToast('warning', snap.seatEligibility.guidanceMessage);
        }
      } catch (err) {
        useAppStore
          .getState()
          .pushToast('error', `加入房间失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    },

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

    leaveRoom: async () => {
      await deps.multiplayer.leaveRoom();
      const st = useAppStore.getState();
      st.setCurrentRoom(null);
      st.setScreen('lobby');
    },

    setReady: async (ready) => {
      deps.multiplayer.setReady(ready);
    },

    kickMember: async (peerId) => {
      deps.multiplayer.kickMember(peerId);
    },

    updateLobbyRules: async (rules) => {
      const elig = deps.multiplayer.applyLobbyRules(rules);
      if (!elig.canJoinCombatSeat && elig.guidanceMessage) {
        useAppStore.getState().pushToast('warning', elig.guidanceMessage);
      }
    },

    startMatch: async () => {
      const s = useAppStore.getState();
      await deps.startSoloSession({
        arenaId: s.arenaId,
        venueId: s.venueId,
        profileId: s.selectedProfileId,
        robotId: 0,
        team: 'spectator',
        controlSource: s.controlSource,
        initialCameraMode: 3,
      });
    },

    probeRelay: async (relayId, url) => {
      const existing = useAppStore.getState().relays.find((r) => r.id === relayId);
      const res = await probeRelay(
        existing ?? {
          id: relayId,
          kind: url.includes('mqtt') ? 'mqtt' : 'nostr',
          url,
          enabled: true,
          latencyMs: null,
          status: 'checking',
        },
      );
      useAppStore.getState().updateRelayProbe(relayId, res.status, res.latencyMs);
      return { ok: res.status === 'online', latencyMs: res.latencyMs };
    },

    saveRelays: (relays) => {
      if (deps.relayPool) {
        const updated = deps.relayPool.replaceRelays(relays);
        useAppStore.getState().setRelays(updated);
      } else {
        saveRelayPool(relays);
        useAppStore.getState().setRelays(relays);
      }
    },

    saveTurnConfig: (cfg) => {
      deps.turnResolver.setConfig(cfg);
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
      const rec = await identityService.importIdentityCode(identityCode, displayNameOverride);
      useAppStore.getState().setIdentity(rec);
      offlineLogger.info('IDENTITY', `Imported identity ${rec.publicPlayerId}`);
      return rec;
    },

    renameIdentity: async (displayName) => {
      const current = identityService.getIdentity();
      if (!current) return;
      const rec = await identityService.importIdentityCode(current.identityCode, displayName);
      useAppStore.getState().setIdentity(rec);
      deps.multiplayer.renameSelf(rec.displayName);
      return rec;
    },

    refreshAssetManifest: async () => {
      await deps.assets.loadManifest(true);
      const summary = await deps.assets.getCacheSummary();
      const st = useAppStore.getState();
      st.setAssetCacheSummary(summary);
      st.pushToast('success', '已刷新资产清单哈希');
    },

    clearAssetCache: async () => {
      await deps.assets.clearCache();
      const summary = await deps.assets.getCacheSummary();
      const st = useAppStore.getState();
      st.setAssetCacheSummary(summary);
      st.pushToast('info', '已清空本地资产缓存');
    },

    setLogLevel: (level) => {
      offlineLogger.setLevel(level);
      void deps.engineBridge.refreshLogStats();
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

export async function joinRoomByCodeAndSync(
  multiplayer: UnifiedMultiplayerManager,
  switchArenaPreview: (arenaId: ArenaId, venueId: VenueId) => Promise<void>,
  roomCode: string,
  password?: string,
): Promise<void> {
  try {
    const snap = await multiplayer.joinRoomByCode(roomCode, { password });
    const st = useAppStore.getState();
    st.setArenaId(snap.arenaId);
    st.setVenueId(snap.venueId);
    st.setScreen('room');
    void switchArenaPreview(snap.arenaId, snap.venueId);
  } catch (err) {
    useAppStore
      .getState()
      .pushToast('error', `加入房间失败: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function formatMultiplayerErrorToast(rawError: string): {
  kind: 'error' | 'warning';
  message: string;
} {
  if (rawError.startsWith('VERSION_LOCAL_OUTDATED')) {
    return {
      kind: 'error',
      message: `本地客户端版本过低，请刷新或升级至与房主一致的版本后再加入（${rawError}）`,
    };
  }
  if (rawError.startsWith('VERSION_REMOTE_OUTDATED')) {
    return {
      kind: 'error',
      message: `对方客户端版本过低，请提醒对方升级至最新版本后再联机（${rawError}）`,
    };
  }
  if (rawError.startsWith('APP_VERSION_MISMATCH')) {
    return { kind: 'error', message: `版本不一致，无法联机（${rawError}）` };
  }
  if (rawError === 'JOIN_REJECTED_WRONG_PASSWORD') {
    return { kind: 'error', message: '房间密码错误，请核对后重试' };
  }
  if (rawError === 'JOIN_REJECTED_ROOM_LOCKED') {
    return { kind: 'warning', message: '该房间已关闭加入或人数已满' };
  }
  if (rawError === 'MEMBERSHIP_ENDED_HOST_CLOSED') {
    return { kind: 'warning', message: '房主已关闭该房间' };
  }
  if (rawError === 'MEMBERSHIP_ENDED_KICKED' || rawError === 'MEMBERSHIP_ENDED_KICKED_SPECTATOR') {
    return { kind: 'warning', message: '您已被移出该房间' };
  }
  if (rawError === 'LAN_TRANSPORT_DISCONNECTED') {
    return { kind: 'warning', message: '局域网连接已中断，请检查网络或重新加入' };
  }
  if (rawError.includes('DUPLICATE_IDENTITY') || rawError.includes('code=2')) {
    return { kind: 'error', message: '检测到相同选手身份已在房间中在线，拒绝重复加入' };
  }
  if (rawError.includes('ROOM_CODE_MISMATCH') || rawError.includes('code=3')) {
    return { kind: 'error', message: '房间号不匹配，请核对 6 位房间号' };
  }
  if (rawError.startsWith('SEAT_REJECTED_OCCUPIED:')) {
    return { kind: 'warning', message: `目标席位 ${rawError.slice('SEAT_REJECTED_OCCUPIED:'.length)} 已被其他选手占用` };
  }
  if (rawError === 'SEAT_REJECTED_UNAVAILABLE') {
    return { kind: 'warning', message: '当前房间已关闭直控，无法进入参战席位' };
  }
  return { kind: 'error', message: `联机异常：${rawError}` };
}

/** Active session bound by `registerRuntimeCommands` for multiplayer map-switch sync. */
let activeRegisteredSession: WebLocalSession | null = null;

/**
 * Binds `UnifiedMultiplayerManager` directory/member/rule/host-migration updates to `useAppStore`.
 */
export function bindMultiplayerStoreSync(
  multiplayer: UnifiedMultiplayerManager,
  switchArenaPreview?: (arenaId: ArenaId, venueId: VenueId) => Promise<void>,
  session?: WebLocalSession,
): void {
  if (session) activeRegisteredSession = session;
  let lastSurfacedError: string | null = null;
  let lastSyncedRoomArenaKey: string | null = null;

  multiplayer.subscribe((mpSnap) => {
    const s = useAppStore.getState();
    s.setRooms(mpSnap.directory);
    s.setRoomMembers(mpSnap.members);
    s.setLobbyRules(mpSnap.rules);
    s.setHostMigration(mpSnap.hostMigration ?? null);

    if (mpSnap.roomId && mpSnap.status !== 'idle') {
      const nextArenaKey = `${mpSnap.roomId}:${mpSnap.arenaId}:${mpSnap.venueId}`;
      if (lastSyncedRoomArenaKey !== nextArenaKey) {
        lastSyncedRoomArenaKey = nextArenaKey;
        const arenaChanged = s.arenaId !== mpSnap.arenaId || s.venueId !== mpSnap.venueId;
        if (s.arenaId !== mpSnap.arenaId) s.setArenaId(mpSnap.arenaId);
        if (s.venueId !== mpSnap.venueId) s.setVenueId(mpSnap.venueId);
        if (arenaChanged && switchArenaPreview) {
          void switchArenaPreview(mpSnap.arenaId, mpSnap.venueId);
        }
        const activeSession = session ?? activeRegisteredSession;
        if (arenaChanged && s.screen === 'arena' && activeSession) {
          const stNow = useAppStore.getState();
          const robotId = stNow.selectedTeam === 'spectator' ? 0 : stNow.selectedRobotId;
          void activeSession
            .startArena(mpSnap.arenaId, mpSnap.venueId, stNow.selectedProfileId, robotId)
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

      s.setCurrentRoom({
        roomId: mpSnap.roomId,
        roomCode: mpSnap.roomCode ?? '000000',
        roomName: mpSnap.roomName,
        hostName: mpSnap.members.find((m) => m.isOwner)?.displayName ?? 'Host',
        arenaId: mpSnap.arenaId,
        venueId: mpSnap.venueId,
        format: mpSnap.format,
        memberCount: mpSnap.members.length,
        maxMembers: mpSnap.maxMembers || (mpSnap.format === '7V7' ? 14 : mpSnap.format === '3V3' ? 6 : 2),
        hasPassword: mpSnap.hasPassword,
        allowDirectControl: mpSnap.rules.allowDirectControl,
        source: mpSnap.transportKind === 'lan-ws' ? 'lan-ws' : 'webrtc-public',
        lastSeenMs: Date.now(),
      });
    } else if (mpSnap.status === 'idle') {
      lastSyncedRoomArenaKey = null;
      s.setCurrentRoom(null);
    }

    if (mpSnap.lastError && mpSnap.lastError !== lastSurfacedError) {
      lastSurfacedError = mpSnap.lastError;
      const toast = formatMultiplayerErrorToast(mpSnap.lastError);
      s.pushToast(toast.kind, toast.message, 6000);
    } else if (!mpSnap.lastError) {
      lastSurfacedError = null;
    }

    offlineLogger.updateEnvironment({ webrtcPath: mpSnap.localConnectionPath });
  });

  multiplayer.onHostMigrationEvent((evt) => {
    const s = useAppStore.getState();
    if (evt.kind === 'degraded-partial-mesh' || evt.kind === 'owner-return-rejected') {
      s.pushToast('warning', evt.message, 6000);
    } else if (evt.kind === 'owner-return-completed') {
      s.pushToast('success', evt.message, 4500);
    } else if (evt.kind === 'host-migrated' || evt.kind === 'election-started') {
      s.pushToast('info', evt.message, 4500);
    }
    offlineLogger.info('NET', `HostMigration[${evt.kind}]: ${evt.message}`);
  });
}

/**
 * Registers all domain-grouped UI commands onto `useAppStore.commands`.
 */
export function registerRuntimeCommands(deps: RuntimeCommandRegistrarDeps): void {
  activeRegisteredSession = deps.session;
  useAppStore.getState().registerCommands({
    ...buildEngineAndHardwareCommands(deps),
    ...buildSessionAndArenaCommands(deps),
    ...buildMultiplayerCommands(deps),
    ...buildIdentityAndSystemCommands(deps),
  });
}
