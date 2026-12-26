import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MatchStage, type ArenaId, type CameraMode, type HostMigrationSnapshot, type MatchSnapshot, type PlayerActionKind, type RoomMemberView } from '@/contracts';
import {
  ArenaViewportController, CAMERA_MODE_NAMES, deriveCanManageRoom,
  derivePenaltyScreenState, resolveRobotInputCapabilities,
  type ExtendedPenaltyRobotSnapshot,
} from '@/app/ArenaViewportController';
import { togglePlatformFullscreen } from '@/app/PlatformShellAdapter';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import { audioManager } from '@/audio';
import { InputAdapter, isTouchEnvironment, type MouseButtonState } from '@/input';
import { computeNextFreeFlySpeedMps, FREE_FLY_DEFAULT_SPEED_MPS } from '@/sim/CameraStateMachine';
import { DEFAULT_VT13_STATE, useAppStore } from '@/store';
import { ControlHintStrip } from '@/ui/common';
import {
  ArenaHudRoot, getRobotFullLabel, yawFromQuatZUp,
  type ArenaHudMemberInfo, type HitMarkerState, type HudNoticeEntry,
  type LargeRuneScoreState, type MinimapPing, type MinimapRobotPose, type PendingDeliveryState,
  type ScoreboardEditTarget, type SupplyModalMode,
} from '@/ui/hud';
import {
  formatMatchNoticeClock,
  formatOfficialRefereeEvent,
  shouldClearNoticesOnStageTransition,
} from '@/ui/hud/utils/officialBattleMessageFormatter';
import { GlobalTopChromeView } from '@/ui/arena/GlobalTopChromeView';
import { HudConsole } from '@/ui/arena/HudConsole';
import { HudRoomPanel, type HostMigrationStatus } from '@/ui/arena/HudRoomPanel';
import { OfficialMouseInputStrip } from '@/ui/arena/OfficialMouseInputStrip';
import type {
  OfficialHudUiPrefs,
  PlayerVehicleConfig,
} from '@/ui/arena/PlayerSettingsPanelView';

const PlayerSettingsPanelView = lazy(() =>
  import('@/ui/arena/PlayerSettingsPanelView').then((m) => ({
    default: m.PlayerSettingsPanelView,
  })),
);
const MobileTouchControls = lazy(() =>
  import('@/ui/mobile/MobileTouchControls').then((m) => ({
    default: m.MobileTouchControls,
  })),
);
const Robot3dMarkerOverlay = lazy(() =>
  import('@/ui/hud/Robot3dMarkerOverlay').then((m) => ({
    default: m.Robot3dMarkerOverlay,
  })),
);

export { deriveCanManageRoom, derivePenaltyScreenState, resolveRobotInputCapabilities };

const VT13_DISPLAY_LABELS: ReadonlyArray<readonly [string, string]> = [
  ['KeyW', 'W'], ['KeyS', 'S'], ['KeyA', 'A'], ['KeyD', 'D'],
  ['ShiftLeft', 'SHIFT'], ['ShiftRight', 'SHIFT'],
  ['ControlLeft', 'CTRL'], ['ControlRight', 'CTRL'],
  ['KeyQ', 'Q'], ['KeyE', 'E'], ['KeyR', 'R'], ['KeyF', 'F'],
  ['KeyG', 'G'], ['KeyZ', 'Z'], ['KeyX', 'X'], ['KeyC', 'C'],
  ['KeyV', 'V'], ['KeyB', 'B'],
];

const REFEREE_ACTION_LABELS_ZH: Readonly<Record<string, string>> = {
  start: '开始比赛',
  'start-match': '开始比赛',
  'self-check': '进入自检阶段',
  'countdown-5s': '进入 5 秒倒计时',
  'start-running': '直接进入正式比赛',
  'skip-to-match': '直接进入正式比赛',
  pause: '暂停比赛',
  resume: '继续比赛',
  reset: '重置比赛',
  'reset-match': '重置比赛',
  reset_match: '重置比赛',
  abort: '中止并结算比赛',
  'yellow-card': '判罚黄牌',
  'red-card': '判罚红牌',
  'yellow-both': '全员黄牌',
  'eject-all': '全员红牌罚下',
  revive: '裁判复活',
  'revive-all': '全员复活',
  overpower: '触发底盘超功率',
  damage: '施加测试伤害',
  'full-hp': '恢复满血',
  full_hp: '恢复满血',
  'set-hp': '调整血量',
  set_hp: '调整血量',
  'adjust-hp': '调整血量',
  adjust_hp: '调整血量',
  'set-max-hp': '调整血量上限',
  set_max_hp: '调整血量上限',
  'adjust-max-hp': '调整血量上限',
  adjust_max_hp: '调整血量上限',
  'set-power-limit': '调整功率上限',
  set_power_limit: '调整功率上限',
  'adjust-power-limit': '调整功率上限',
  adjust_power_limit: '调整功率上限',
  'set-level': '调整等级',
  set_level: '调整等级',
  'reset-robot': '重置战车状态',
  reset_robot: '重置战车状态',
  'teleport-spawn': '传回出生点',
  teleport_spawn: '传回出生点',
  'force-login-robot': '强制上线',
  force_login_robot: '强制上线',
  'add-gold': '调整队伍金币',
  'trigger-rune': '触发能量机关',
  'set-base-shield': '切换基地无敌护盾',
  'destroy-outpost': '摧毁前哨站',
  'set-red-base-hp': '调整红方基地血量',
  'set-blue-base-hp': '调整蓝方基地血量',
  'set-red-outpost-hp': '调整红方前哨站血量',
  'set-blue-outpost-hp': '调整蓝方前哨站血量',
  'set-red-gold': '调整红方金币',
  'set-blue-gold': '调整蓝方金币',
  'set-red-control': '调整红方控制度',
  'set-blue-control': '调整蓝方控制度',
  'set-red-score': '调整红方比分',
  'set-blue-score': '调整蓝方比分',
  'set-rounds': '调整比赛局数',
  'set-match-time': '调整比赛倒计时',
};

function formatRefereeActionToastZh(action: string, targetRobotId?: number): string {
  const label = REFEREE_ACTION_LABELS_ZH[action] ?? '执行裁判操作';
  if (
    targetRobotId !== undefined &&
    targetRobotId > 0 &&
    action !== 'add-gold' &&
    action !== 'set-base-shield' &&
    action !== 'destroy-outpost' &&
    action !== 'set-rounds' &&
    action !== 'set-match-time' &&
    !action.startsWith('set-red-') &&
    !action.startsWith('set-blue-')
  ) {
    return `裁判指令：${getRobotFullLabel(targetRobotId)} · ${label}`;
  }
  return `裁判指令：${label}`;
}

function formatActiveControlText(activeKeys: Record<string, boolean>): string {
  const keys: string[] = [];
  for (const [code, label] of VT13_DISPLAY_LABELS) {
    if (activeKeys[code] && !keys.includes(label)) keys.push(label);
  }
  return keys.join(' ');
}

function deriveHudHostMigration(
  hostMigration: HostMigrationSnapshot | null,
  roomMembers: readonly RoomMemberView[],
): HostMigrationStatus | undefined {
  if (!hostMigration) return undefined;
  const owner = roomMembers.find((m) => m.isOriginalOwner || m.isOwner);
  const acting = roomMembers.find((m) => m.peerId === hostMigration.actingHostPeerId);
  return {
    isMigrated: hostMigration.status === 'migrated' || hostMigration.status === 'degraded-partial-mesh',
    originalHostName: owner?.displayName ?? null,
    originalHostOnline: Boolean(
      (hostMigration.originalHostPublicId && hostMigration.actingHostPublicId === hostMigration.originalHostPublicId) || owner?.isOnline,
    ),
    actingHostName: acting?.displayName ?? null,
    reason:
      hostMigration.status === 'degraded-partial-mesh'
        ? `部分节点 P2P 不互通（${hostMigration.unreachablePeerIds.length} 个孤岛节点正在尝试重连）`
        : hostMigration.status === 'migrated'
          ? '原房主离线，当前由代理房主暂管；原房主重连后恢复权限'
          : undefined,
  };
}

/**
 * Persistent Layer 0 3D Render Viewport & 1:1 Native In-Arena HUD Shell.
 * Delegates render backend lifecycle, 60-120 FPS stepping, `maxFps` pacing,
 * and industrial camera streaming to headless `ArenaViewportController`.
 */
export function ArenaViewport() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const freezeCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const inputRef = useRef<InputAdapter | null>(null);
  const controllerRef = useRef<ArenaViewportController | null>(null);
  const hasShownAnyFrameRef = useRef(false);
  const [freezeVisible, setFreezeVisible] = useState(false);

  const screen = useAppStore((s) => s.screen);
  const arenaId = useAppStore((s) => s.arenaId);
  const venueId = useAppStore((s) => s.venueId);
  const robotCatalog = useAppStore((s) => s.robotCatalog);
  const selectedProfileId = useAppStore((s) => s.selectedProfileId);
  const selectedRobotId = useAppStore((s) => s.selectedRobotId);
  const selectedTeam = useAppStore((s) => s.selectedTeam);
  const controlSource = useAppStore((s) => s.controlSource);
  const cameraMode = useAppStore((s) => s.cameraMode);
  const activeRenderBackendId = useAppStore((s) => s.activeRenderBackendId);
  const renderQuality = useAppStore((s) => s.renderQuality);
  const renderStats = useAppStore((s) => s.renderStats);
  const perfStats = useAppStore((s) => s.perfStats);
  const matchSnapshot = useAppStore((s) => s.matchSnapshot);
  const lobbyRules = useAppStore((s) => s.lobbyRules);
  const keyBindings = useAppStore((s) => s.keyBindings);
  const capabilities = useAppStore((s) => s.capabilities);
  const lease = useAppStore((s) => s.lease);
  const sensorsStatus = useAppStore((s) => s.sensorsStatus);
  const openOverlays = useAppStore((s) => s.openOverlays);
  const currentRoom = useAppStore((s) => s.currentRoom);
  const identity = useAppStore((s) => s.identity);
  const hostMigration = useAppStore((s) => s.hostMigration);
  const roomMembers = useAppStore((s) => s.roomMembers);

  const isArenaScreen = screen === 'arena';
  const isSpectator = selectedTeam === 'spectator' || selectedRobotId <= 0;
  const isMcuMode = controlSource === 'mcu';

  const [visualReadyKey, setVisualReadyKey] = useState<string | null>(() => simMasterRuntime.getActiveVisualReadyKey());
  const arenaVisualReady = visualReadyKey === `${arenaId}|${venueId}`;
  const keepCanvasOpaque = arenaVisualReady || hasShownAnyFrameRef.current;

  useEffect(() => {
    if (arenaVisualReady) {
      hasShownAnyFrameRef.current = true;
      setFreezeVisible(false);
    }
  }, [arenaVisualReady]);

  const canManageRoom = useMemo(
    () => deriveCanManageRoom({ currentRoom, roomMembers, hostMigration, localPublicPlayerId: identity?.publicPlayerId }),
    [currentRoom, roomMembers, hostMigration, identity?.publicPlayerId],
  );
  const activeRobotCapabilities = useMemo(
    () => resolveRobotInputCapabilities(robotCatalog, selectedProfileId),
    [robotCatalog, selectedProfileId],
  );

  const [mouseInput, setMouseInput] = useState<MouseButtonState>({ left: false, middle: false, right: false });
  const [pointerCaptured, setPointerCaptured] = useState(false);
  const [runeHoldProgress, setRuneHoldProgress] = useState(0);
  const [supplyModal, setSupplyModal] = useState<SupplyModalMode>('none');
  const [bigMapOpen, setBigMapOpen] = useState(false);
  const [minimapRobots, setMinimapRobots] = useState<MinimapRobotPose[]>([]);
  const [observerPose, setObserverPose] = useState<{ x: number; y: number; yawRad: number }>({ x: 0, y: 0, yawRad: 0 });
  const [minimapPings, setMinimapPings] = useState<MinimapPing[]>([]);
  const [hitMarker, setHitMarker] = useState<HitMarkerState | null>(null);
  // Official parity: bottom-left `系统` box records official referee / seat-login events ONLY.
  const [notices, setNotices] = useState<HudNoticeEntry[]>([]);
  // Official parity (Native OfficialArenaHudView.BottomLeft.cs): `机器人` box ONLY displays
  // genuine robot-to-robot inter-comm packets (0x0301); NEVER write local UI messages into it.
  const [robotNotices] = useState<HudNoticeEntry[]>([]);
  const [showTouchControls] = useState<boolean>(() => isTouchEnvironment());
  const [activeKeys, setActiveKeys] = useState<Record<string, boolean>>({});
  const [hudUiPrefs, setHudUiPrefs] = useState<OfficialHudUiPrefs>({
    showCrosshair: true,
    showMinimap: true,
    showCustomUi: true,
    keyboardControlSource: 'official',
    videoOrientation: 'normal',
  });
  const [customUiCleared, setCustomUiCleared] = useState(false);
  const freeFlySpeedRef = useRef<number>(FREE_FLY_DEFAULT_SPEED_MPS);
  const freeFlyToastIdRef = useRef<string | null>(null);

  const pushNotice = useCallback(
    (message: string, tone: HudNoticeEntry['tone'] = 'info', includeClock = false) => {
      const clock = includeClock ? formatMatchNoticeClock(useAppStore.getState().matchSnapshot) : '';
      setNotices((prev) => [
        ...prev.slice(-11),
        { id: Date.now() + Math.random(), timestamp24h: clock, message, tone },
      ]);
    },
    [],
  );

  const handlePlayerAction = useCallback(
    (action: PlayerActionKind, amount?: number) => {
      const st = useAppStore.getState();
      if (st.commands.sendPlayerAction) {
        st.commands.sendPlayerAction(action, amount);
      } else {
        simMasterRuntime.session.sendPlayerAction(action, amount);
        st.setMatchSnapshot(simMasterRuntime.session.getLatestMatchSnapshot());
      }
      audioManager.playSfx('ui-confirm');
      if (action === 'upright-robot' && st.lobbyRules.allowRobotUpright) {
        st.pushToast('success', '已执行战车扶正');
      } else if (action === 'trigger-power-rune') {
        pushNotice('已触发能量机关激活', 'success', true);
      }
    },
    [pushNotice],
  );

  const handleSelectCameraMode = useCallback((mode: CameraMode) => {
    inputRef.current?.setCameraMode(mode);
    simMasterRuntime.session.setCameraMode(mode);
    const st = useAppStore.getState();
    st.setCameraMode(mode);
    st.pushToast('info', `视角已切换至 ${CAMERA_MODE_NAMES[mode]}`);
  }, []);

  const inputAdapter = useMemo(() => {
    const init = useAppStore.getState();
    const adapter = new InputAdapter({
      keyBindings,
      initialCameraMode: init.cameraMode,
      isLoggedInPlayer: !isSpectator,
      robotActiveOnline: !isSpectator,
      allowDirectDrive: true,
      robotCapabilities: resolveRobotInputCapabilities(init.robotCatalog, init.selectedProfileId),
      callbacks: {
        onCameraModeChange: (mode) => {
          simMasterRuntime.session.setCameraMode(mode);
          const st = useAppStore.getState();
          st.setCameraMode(mode);
          st.pushToast('info', `视角已切换至 ${CAMERA_MODE_NAMES[mode]}`);
        },
        onCycleSpectatorTarget: () => {
          const st = useAppStore.getState();
          const curSpectator = st.selectedTeam === 'spectator' || st.selectedRobotId <= 0;
          if (!curSpectator) return; // Official client: Tab never cycles targets when logged in
          if (simMasterRuntime.session.cycleSpectatorTarget()) {
            const obs = simMasterRuntime.session.getObservedRobotId();
            st.setCameraMode(simMasterRuntime.session.getCameraStateMachine().currentMode as CameraMode);
            st.pushToast('info', `导播已切换观察目标至 #${obs}`);
          }
        },
        onAction: handlePlayerAction,
        onOpenSettings: () => {
          const st = useAppStore.getState();
          if (st.openOverlays.playerSettings) { st.closeOverlay('playerSettings'); return; }
          setSupplyModal((cur) => { if (cur !== 'none') return 'none'; st.toggleOverlay('settings'); return 'none'; });
        },
        onOpenPlayerSettings: () => useAppStore.getState().toggleOverlay('playerSettings'),
        onOpenSupply: () => setSupplyModal((m) => (m === 'ammo' ? 'none' : 'ammo')),
        onOpenRemoteExchange: () => setSupplyModal((m) => (m === 'hp' ? 'none' : 'hp')),
        onOpenBuyRespawn: () => setSupplyModal((m) => (m === 'respawn' ? 'none' : 'respawn')),
        onOpenOscilloscope: () => useAppStore.getState().toggleOverlay('oscilloscope'),
        onOpenVt13: () => {
          const st = useAppStore.getState();
          if (st.screen !== 'arena' || st.controlSource !== 'mcu' || st.selectedTeam === 'spectator' || st.selectedRobotId <= 0) {
            if (st.openOverlays.vt13) st.closeOverlay('vt13');
            return;
          }
          st.toggleOverlay('vt13');
        },
        onToggleFullscreen: togglePlatformFullscreen,
        onMouseButtonsChange: setMouseInput,
        onPointerLockChange: setPointerCaptured,
        onWheelZoom: (deltaNotches) => {
          const st = useAppStore.getState();
          if (st.screen !== 'arena' || inputRef.current?.getCameraMode() !== 5) return;
          const nextSpeed = computeNextFreeFlySpeedMps(freeFlySpeedRef.current, deltaNotches);
          freeFlySpeedRef.current = nextSpeed;
          if (freeFlyToastIdRef.current) st.dismissToast(freeFlyToastIdRef.current);
          freeFlyToastIdRef.current = st.pushToast('info', `自由视角速度：${nextSpeed} m/s`, 1600);
        },
        onRuneHoldProgress: (p) => { setRuneHoldProgress(p); simMasterRuntime.session.setPowerRuneKeyHeld(p > 0.01); },
        onVt13KeysChange: (_keyMask, pressed) => {
          // Official binary parity: KeyF (bit 9 = 0x0200) & all 16 VT13 keys dual-dispatch cleanly
          // without ever swallowing KeyF before the Power Rune hold handler.
          const st = useAppStore.getState();
          if (st.screen !== 'arena' || st.controlSource !== 'mcu') return;
          if (st.selectedTeam === 'spectator' || st.selectedRobotId <= 0) return;
          const pressedKeys: Record<string, boolean> = {};
          for (const code of pressed) pressedKeys[code] = true;
          st.patchVt13State({ pressedKeys });
        },
        // Leg stance & fold transitions do not write into the `机器人` 0x0301 comm log box.
        onLegStanceChange: () => {},
        onFoldChange: () => {},
      },
    });
    inputRef.current = adapter;
    return adapter;
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const snapshot = matchSnapshot ?? simMasterRuntime.session.getLatestMatchSnapshot();
  const localMatchRobot = !isSpectator ? snapshot.robots.find((r) => r.robotId === selectedRobotId) : undefined;
  const isDeadRespawnOverlayOpen = Boolean(
    isArenaScreen &&
      localMatchRobot &&
      !localMatchRobot.isAlive &&
      localMatchRobot.isOnline &&
      !localMatchRobot.isRedCardEjected &&
      snapshot.stage !== MatchStage.Settlement,
  );
  const anyModalOpen =
    !isArenaScreen || openOverlays.settings || openOverlays.playerSettings ||
    openOverlays.identityModal || openOverlays.touchEditor || supplyModal !== 'none' ||
    bigMapOpen || isDeadRespawnOverlayOpen;
  const localOutOfCombatSeconds = localMatchRobot?.outOfCombatSeconds ?? 0;
  const pendingDelivery = useMemo<PendingDeliveryState | null>(() => {
    if (!localMatchRobot) return null;
    const ammoDelay = localMatchRobot.pendingAmmoDelaySeconds ?? 0;
    const healDelay = localMatchRobot.pendingHealDelaySeconds ?? 0;
    if (ammoDelay > 0.05 && ammoDelay >= healDelay) {
      const defaultAmt = localMatchRobot.robotId % 100 === 1 ? 10 : 100;
      return {
        kind: 'ammo',
        remainingSeconds: ammoDelay,
        totalSeconds: 6,
        amount:
          localMatchRobot.pendingAmmoAmount && localMatchRobot.pendingAmmoAmount > 0
            ? localMatchRobot.pendingAmmoAmount
            : defaultAmt,
      };
    }
    if (healDelay > 0.05) {
      return {
        kind: 'hp',
        remainingSeconds: healDelay,
        totalSeconds: 6,
        amount:
          localMatchRobot.pendingHealAmount && localMatchRobot.pendingHealAmount > 0
            ? localMatchRobot.pendingHealAmount
            : Math.round(localMatchRobot.maxHp * 0.6),
      };
    }
    return null;
  }, [localMatchRobot]);

  const lastRefereeEngineRef = useRef(simMasterRuntime.session.getRefereeEngine());
  const lastRefereeResetSeqRef = useRef(snapshot.resetSequence);
  const lastRefereeEventSeqRef = useRef(0);
  const lastMatchStageRef = useRef<MatchStage>(snapshot.stage);

  useEffect(() => {
    const engine = simMasterRuntime.session.getRefereeEngine();
    if (
      engine !== lastRefereeEngineRef.current ||
      snapshot.resetSequence !== lastRefereeResetSeqRef.current
    ) {
      lastRefereeEngineRef.current = engine;
      lastRefereeResetSeqRef.current = snapshot.resetSequence;
      lastRefereeEventSeqRef.current = 0;
    }

    const stageChangedToClear = shouldClearNoticesOnStageTransition(
      lastMatchStageRef.current,
      snapshot.stage,
    );
    lastMatchStageRef.current = snapshot.stage;

    const drained = simMasterRuntime.session.drainRefereeEvents();
    const candidates =
      drained.length > 0
        ? drained.map((e) => ({
            seq: e.seq,
            timestampSec: e.timestampSec,
            code: e.code,
            message: e.message,
            tone: (e.severity === 'warn' ? 'warning' : e.severity) as HudNoticeEntry['tone'],
            targetTeam: e.targetTeam,
          }))
        : (snapshot.recentEvents ?? []).map((e) => ({
            seq: e.seq,
            timestampSec: e.timestampSec,
            code: e.code,
            message: e.message,
            tone: (e.tone ?? 'info') as HudNoticeEntry['tone'],
            targetTeam: e.targetTeam ?? (0 as 0 | 1 | 2),
          }));

    const fresh: HudNoticeEntry[] = [];
    for (const evt of candidates) {
      if (evt.seq <= lastRefereeEventSeqRef.current) continue;
      lastRefereeEventSeqRef.current = evt.seq;
      const formatted = formatOfficialRefereeEvent(evt, {
        stage: snapshot.stage,
        matchRemainingSeconds: snapshot.phaseRemainingSeconds,
        resetSequence: snapshot.resetSequence,
        viewerTeam: selectedTeam,
        localRobotId: isSpectator ? null : selectedRobotId,
      });
      if (formatted.length > 0) fresh.push(...formatted);
    }

    if (stageChangedToClear) {
      setNotices(fresh.slice(-12));
    } else if (fresh.length > 0) {
      setNotices((prev) => [...prev, ...fresh].slice(-12));
    }
  }, [snapshot, selectedTeam, isSpectator, selectedRobotId]);
  const runeSides = simMasterRuntime.session.getRefereeEngine().getRuneSides();
  const teamRuneSide = localMatchRobot?.team === 'blue' ? runeSides[1] : runeSides[0];
  const localSlotNum = selectedRobotId % 100;
  const isInfantrySeat = !isSpectator && (localSlotNum === 3 || localSlotNum === 4 || localSlotNum === 5);

  // Official BigRuneStatus gate (`GameAssembly.dll` RVA 0x3DA70B):
  // Logged-in Infantry, online, alive, no modal open, 7V7 idle rune with opportunities >= 1.
  const canActivatePowerRune = Boolean(
    isArenaScreen &&
      !anyModalOpen &&
      isInfantrySeat &&
      snapshot.arenaId === 'rmuc2027_7v7' &&
      (snapshot.stage === MatchStage.NotStarted || snapshot.stage === MatchStage.InProgress) &&
      localMatchRobot?.isOnline &&
      localMatchRobot.isAlive &&
      !localMatchRobot.isRedCardEjected &&
      teamRuneSide.stage === 0 &&
      teamRuneSide.opportunities >= 1,
  );

  const largeRuneDetails: LargeRuneScoreState | null =
    !isSpectator && snapshot.arenaId === 'rmuc2027_7v7'
      ? {
          rings: teamRuneSide.rings,
          groups: teamRuneSide.groups,
          minimumRing: teamRuneSide.large ? 1 + 3 * Math.min(2, teamRuneSide.completedLarge) : 1,
          opportunities: teamRuneSide.opportunities,
          blanking: teamRuneSide.blanking > 0,
          noTimeout: teamRuneSide.noTimeout,
        }
      : null;

  useEffect(() => {
    inputAdapter.setKeyBindings(keyBindings);
    inputAdapter.setCameraMode(cameraMode);
    inputAdapter.setSuspended(anyModalOpen || !keepCanvasOpaque);
    inputAdapter.setDriverContext({
      isLoggedInPlayer: isArenaScreen && !isSpectator,
      robotActiveOnline: isArenaScreen && !isSpectator && Boolean(localMatchRobot?.isOnline ?? true),
      allowDirectDrive: (isMcuMode || lobbyRules.allowDirectControl) && hudUiPrefs.keyboardControlSource === 'official',
      allowExtraCameras: lobbyRules.allowExtraCameras,
      allowRobotUpright: lobbyRules.allowRobotUpright,
      canActivatePowerRune,
      robotCapabilities: activeRobotCapabilities,
    });
  }, [
    inputAdapter, keyBindings, cameraMode, anyModalOpen, keepCanvasOpaque, isArenaScreen, isSpectator,
    localMatchRobot?.isOnline, isMcuMode, lobbyRules.allowDirectControl, lobbyRules.allowExtraCameras,
    lobbyRules.allowRobotUpright, hudUiPrefs.keyboardControlSource,
    canActivatePowerRune, activeRobotCapabilities,
  ]);

  // Expose deterministic `selectRobot` / `loginRobot` hooks on `window.__SIMMASTER_DIAG__`
  // so automated verification can test Spectator default OR log directly into any robot seat.
  useEffect(() => {
    if (typeof window === 'undefined' || !window.__SIMMASTER_DIAG__) return;
    const diag = window.__SIMMASTER_DIAG__ as Record<string, unknown>;
    const loginSeat = async (robotId: number, profileId?: string) => {
      const st = useAppStore.getState();
      const isSpec = robotId <= 0;
      await st.commands.switchPlayerRobot?.({
        team: isSpec ? 'spectator' : robotId >= 100 ? 'blue' : 'red',
        robotId: isSpec ? 0 : robotId,
        profileId: profileId ?? st.selectedProfileId,
        controlSource: st.controlSource,
      });
    };
    diag.selectRobot = loginSeat;
    diag.loginRobot = loginSeat;
  }, []);

  useEffect(() => {
    inputAdapter.setRobotCapabilities(activeRobotCapabilities);
    inputAdapter.setWantFold(false);
    inputAdapter.setLegStance('middle');
    inputAdapter.clearTransientInputs();
  }, [inputAdapter, selectedProfileId, selectedRobotId, activeRobotCapabilities]);

  const mcuRemoteTargetRef = useRef<string>('');
  const isMcuDriver = isArenaScreen && isMcuMode && !isSpectator && selectedRobotId > 0;
  useEffect(() => {
    const st = useAppStore.getState();
    if (!isMcuDriver) {
      mcuRemoteTargetRef.current = '';
      if (st.openOverlays.vt13) {
        st.closeOverlay('vt13');
      }
      return;
    }

    const targetKey = `${arenaId}|${selectedRobotId}|${selectedProfileId}`;
    if (mcuRemoteTargetRef.current !== targetKey) {
      mcuRemoteTargetRef.current = targetKey;
      st.setVt13State({
        ...DEFAULT_VT13_STATE,
        leds: [...DEFAULT_VT13_STATE.leds] as [boolean, boolean, boolean, boolean],
        pressedKeys: {},
      });
      st.openOverlay('vt13');
    }
  }, [isMcuDriver, arenaId, selectedRobotId, selectedProfileId]);

  useEffect(() => {
    if (!isArenaScreen || anyModalOpen || !keepCanvasOpaque) { setActiveKeys({}); return; }
    const onDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLElement) {
        if (e.target.isContentEditable || e.target.tagName === 'TEXTAREA') return;
        if (
          e.target.tagName === 'INPUT' &&
          !['range', 'checkbox', 'radio', 'button'].includes((e.target as HTMLInputElement).type?.toLowerCase() ?? 'text')
        ) {
          return;
        }
      }
      setActiveKeys((p) => (p[e.code] ? p : { ...p, [e.code]: true }));
    };
    const onUp = (e: KeyboardEvent) => setActiveKeys((p) => { if (!p[e.code]) return p; const n = { ...p }; delete n[e.code]; return n; });
    window.addEventListener('keydown', onDown);
    window.addEventListener('keyup', onUp);
    return () => { window.removeEventListener('keydown', onDown); window.removeEventListener('keyup', onUp); };
  }, [isArenaScreen, anyModalOpen, keepCanvasOpaque]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    inputAdapter.attach(canvas);
    return () => inputAdapter.detach();
  }, [inputAdapter, activeRenderBackendId]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctrl = new ArenaViewportController({
      onVisualReadyKeyChange: setVisualReadyKey,
      onHudFrameSync: ({ minimapRobots: poses, observerPose: obs }) => { setMinimapRobots(poses); if (obs) setObserverPose(obs); },
      onArmorHit: setHitMarker,
    });
    controllerRef.current = ctrl;
    ctrl.mount(canvas, activeRenderBackendId, inputAdapter);
    return () => {
      if (hasShownAnyFrameRef.current && freezeCanvasRef.current && ctrl.drawLastFrameToCanvas(freezeCanvasRef.current)) {
        setFreezeVisible(true);
        const stNow = useAppStore.getState();
        simMasterRuntime.beginBackendSwitch(stNow.arenaId, stNow.venueId);
      }
      ctrl.dispose();
      if (controllerRef.current === ctrl) controllerRef.current = null;
    };
  }, [activeRenderBackendId, inputAdapter]);

  useEffect(() => { if (!isArenaScreen) { setSupplyModal('none'); setBigMapOpen(false); } controllerRef.current?.syncOrbitMenuMode(isArenaScreen); }, [isArenaScreen]);
  useEffect(() => {
    if (isSpectator || snapshot.stage === MatchStage.Settlement || isDeadRespawnOverlayOpen) {
      setSupplyModal('none');
    } else {
      setSupplyModal((cur) => (cur === 'respawn' ? 'none' : cur));
    }
  }, [isSpectator, snapshot.stage, snapshot.resetSequence, isDeadRespawnOverlayOpen]);
  useEffect(() => controllerRef.current?.bindArmorHitFeedback(selectedRobotId), [selectedRobotId]);
  const prevArenaIdRef = useRef(arenaId);
  useEffect(() => {
    const arenaChanged = prevArenaIdRef.current !== arenaId;
    prevArenaIdRef.current = arenaId;
    if (arenaChanged) {
      setSupplyModal('none');
      setBigMapOpen(false);
      setMinimapPings([]);
      setNotices([]);
      setHitMarker(null);
    }
    if (
      arenaChanged &&
      hasShownAnyFrameRef.current &&
      freezeCanvasRef.current &&
      controllerRef.current?.drawLastFrameToCanvas(freezeCanvasRef.current)
    ) {
      setFreezeVisible(true);
    }
    controllerRef.current?.requestArenaSwitch(arenaId, venueId);
  }, [arenaId, venueId]);
  useEffect(() => { controllerRef.current?.ensureRobotModelIfInArena(isArenaScreen, selectedProfileId); }, [isArenaScreen, selectedProfileId]);
  useEffect(() => {
    controllerRef.current?.applyRenderQuality({
      ...renderQuality,
      showOverheadHealthBars: renderQuality.showOverheadHealthBars && lobbyRules.allowOverheadHealthBars,
    });
  }, [renderQuality, lobbyRules.allowOverheadHealthBars]);
  useEffect(() => {
    controllerRef.current?.configureIndustrialCamera({
      enabled: capabilities.localEngineConnected && sensorsStatus.enabled,
      width: sensorsStatus.cameraWidth || 640, height: sensorsStatus.cameraHeight || 480,
      targetFps: Math.min(60, sensorsStatus.cameraFps || 30), exposureEv: renderQuality.aimbotImaging.exposureEv,
    });
  }, [activeRenderBackendId, capabilities.localEngineConnected, sensorsStatus.enabled, sensorsStatus.cameraWidth, sensorsStatus.cameraHeight, sensorsStatus.cameraFps, renderQuality.aimbotImaging.exposureEv]);

  useEffect(() => {
    controllerRef.current?.setVideoOrientation(hudUiPrefs.videoOrientation);
  }, [hudUiPrefs.videoOrientation, activeRenderBackendId]);

  const handleMinimapPing = useCallback(
    (worldX: number, worldY: number, _arenaId: ArenaId) => {
      setMinimapPings((p) => [...p.slice(-4), { id: Date.now(), x: worldX, y: worldY, team: selectedTeam, label: '标记', createdAtMs: Date.now(), ttlMs: 5000 }]);
      audioManager.playSfx('ui-click');
    },
    [selectedTeam],
  );

  const handleToggleAimbotPreview = useCallback(() => {
    const st = useAppStore.getState();
    const cur = st.renderQuality.previewAimbotCamera;
    st.patchRenderQuality({ previewAimbotCamera: !cur });
    st.pushToast('info', !cur ? '已切换主视口至自瞄工业相机预览（海康低曝光）' : '已切回主视角画面');
  }, []);

  const handleApplyPlayerConfig = useCallback(
    (cfg: PlayerVehicleConfig) => {
      const isSpec = cfg.team === 'spectator' || cfg.robotId <= 0;
      if (isSpec) {
        inputRef.current?.exitPointerLock();
        inputRef.current?.setCameraMode(3);
      } else {
        inputRef.current?.setCameraMode(1);
      }
      setCustomUiCleared(false);
      void controllerRef.current?.applyPlayerVehicleConfig(cfg, inputRef.current);
      useAppStore.getState().closeOverlay('playerSettings');
      pushNotice(
        isSpec
          ? '已登出战车 · 返回观战席'
          : `${useAppStore.getState().identity?.displayName || '选手'} 已登录 ${getRobotFullLabel(cfg.robotId)}`,
        'success',
      );
    },
    [pushNotice],
  );

  const penaltyState = useMemo(() => derivePenaltyScreenState(localMatchRobot as ExtendedPenaltyRobotSnapshot | undefined), [localMatchRobot]);
  const hudHostMigration = useMemo(() => deriveHudHostMigration(hostMigration, roomMembers), [hostMigration, roomMembers]);
  const membersByRobotId = useMemo(() => {
    const map = new Map<number, ArenaHudMemberInfo>();
    for (const m of roomMembers) {
      if (m.role !== 0 || m.robotId <= 0) continue;
      const existing = map.get(m.robotId);
      if (existing && existing.isOnline && !m.isOnline) continue;
      map.set(m.robotId, {
        robotId: m.robotId,
        displayName: m.displayName,
        isOnline: m.isOnline,
        isHost: Boolean(m.isActingHost || m.isOwner),
        isAdmin: Boolean(m.isAdmin),
        rttMs: Number.isFinite(m.rttMs) ? m.rttMs : undefined,
      });
    }
    return map;
  }, [roomMembers]);

  const handleScoreEdit = useCallback(
    (target: ScoreboardEditTarget, value: number, extra?: number) => {
      const st = useAppStore.getState();
      const cmds = st.commands as unknown as {
        editScoreboardField?: (
          target: ScoreboardEditTarget,
          value: number,
          extra?: number,
        ) => void;
      };
      if (cmds.editScoreboardField) {
        cmds.editScoreboardField(target, value, extra);
      } else if (target === 'rounds') {
        st.commands.applyRefereeCommand?.('set-rounds', value, extra);
      } else if (target === 'red-gold') {
        st.commands.applyRefereeCommand?.('add-gold', 1, value - (st.matchSnapshot?.redGold ?? 0));
      } else if (target === 'blue-gold') {
        st.commands.applyRefereeCommand?.('add-gold', 2, value - (st.matchSnapshot?.blueGold ?? 0));
      } else {
        st.commands.applyRefereeCommand?.(`set-${target}`, undefined, value);
      }
      st.pushToast('info', formatRefereeActionToastZh(`set-${target}`));
    },
    [],
  );

  const handleMemberAction = useCallback(
    (action: 'toggle-admin' | 'set-admin' | 'revoke-admin' | 'kick', robotId: number) => {
      const st = useAppStore.getState();
      const member =
        st.roomMembers.find((m) => m.role === 0 && m.robotId === robotId && m.isOnline) ??
        st.roomMembers.find((m) => m.role === 0 && m.robotId === robotId);
      if (!member) {
        st.pushToast('warning', '该席位暂无在线联机成员');
        return;
      }
      const cmds = st.commands as unknown as {
        setRoomMemberAdmin?: (peerId: string, isAdmin: boolean) => Promise<boolean | void> | boolean | void;
        kickRoomMember?: (peerId: string) => Promise<boolean | void> | boolean | void;
        kickMember?: (peerId: string) => Promise<boolean | void> | boolean | void;
      };
      if (action === 'kick') {
        if (cmds.kickRoomMember) {
          void cmds.kickRoomMember(member.peerId);
        } else if (cmds.kickMember) {
          void cmds.kickMember(member.peerId);
        } else {
          simMasterRuntime.multiplayer.kickMember(member.peerId);
        }
        st.pushToast('warning', `已请求移出成员：${member.displayName}`);
        return;
      }
      const nextAdmin =
        action === 'set-admin'
          ? true
          : action === 'revoke-admin'
            ? false
            : !member.isAdmin;
      if (cmds.setRoomMemberAdmin) {
        void cmds.setRoomMemberAdmin(member.peerId, nextAdmin);
      } else {
        simMasterRuntime.multiplayer.setMemberAdmin(member.peerId, nextAdmin);
      }
      st.pushToast(
        'info',
        nextAdmin
          ? `已设为管理员：${member.displayName}`
          : `已撤销管理员：${member.displayName}`,
      );
    },
    [],
  );
  const activeControlText = useMemo(() => formatActiveControlText(activeKeys), [activeKeys]);
  const activeTriggerText = useMemo(() => {
    const raw = Object.keys(activeKeys).map((c) => c.replace(/^Key|^Digit/, ''));
    return raw.join(' ');
  }, [activeKeys]);
  const autoAimTelemetry = simMasterRuntime.session.getAutoAimTelemetry();
  const autoAimLocked = Boolean(autoAimTelemetry?.locked);
  const spectatorAttachedRobotId =
    isSpectator && (cameraMode === 1 || cameraMode === 2)
      ? simMasterRuntime.session.getObservedRobotId() || null
      : null;

  const latestRenderFrame = isArenaScreen && openOverlays.oscilloscope
    ? simMasterRuntime.session.getLatestRenderFrame()
    : null;
  const markerTargetRobot = useMemo(() => {
    if (!latestRenderFrame || latestRenderFrame.robots.length === 0) return null;
    const targetId = !isSpectator
      ? selectedRobotId
      : (spectatorAttachedRobotId ?? latestRenderFrame.robots[0]?.robotId ?? 0);
    return latestRenderFrame.robots.find((r) => r.robotId === targetId) ?? latestRenderFrame.robots[0] ?? null;
  }, [latestRenderFrame, isSpectator, selectedRobotId, spectatorAttachedRobotId]);

  const isReversedOnboardView =
    hudUiPrefs.videoOrientation === 'reversed' &&
    (cameraMode === 1 || renderQuality.previewAimbotCamera);
  const markerCameraUp = useMemo(() => {
    const up = latestRenderFrame?.mainCamera.up;
    if (!up) return { x: 0, y: 0, z: 1 };
    return isReversedOnboardView ? { x: -up.x, y: -up.y, z: -up.z } : up;
  }, [latestRenderFrame?.mainCamera.up, isReversedOnboardView]);

  return (
    <div className="fixed inset-0 z-0 bg-[#05080d] overflow-hidden select-none">
      <canvas
        key={activeRenderBackendId}
        ref={canvasRef}
        data-arena-visual-ready={arenaVisualReady ? 'true' : 'false'}
        data-video-orientation={hudUiPrefs.videoOrientation}
        data-pointer-captured={pointerCaptured ? 'true' : undefined}
        className={`block w-full h-full transition-opacity duration-300 ease-out ${
          keepCanvasOpaque ? 'opacity-100' : 'opacity-0'
        } ${
          !isArenaScreen || !keepCanvasOpaque
            ? 'pointer-events-none'
            : pointerCaptured
              ? 'cursor-none'
              : 'cursor-default'
        }`}
      />
      <canvas
        ref={freezeCanvasRef}
        aria-hidden="true"
        className={`pointer-events-none fixed inset-0 z-[1] block w-full h-full transition-opacity duration-200 ease-out ${
          freezeVisible ? 'opacity-100' : 'opacity-0'
        }`}
      />
      {isArenaScreen && openOverlays.oscilloscope && latestRenderFrame && markerTargetRobot && (
        <Suspense fallback={null}>
          <Robot3dMarkerOverlay
            cameraPos={latestRenderFrame.mainCamera.position}
            cameraLookAt={latestRenderFrame.mainCamera.target}
            cameraUp={markerCameraUp}
            fovDeg={latestRenderFrame.mainCamera.fovDeg}
            viewportWidth={typeof window !== 'undefined' ? window.innerWidth : 1280}
            viewportHeight={typeof window !== 'undefined' ? window.innerHeight : 720}
            robotWorldPos={markerTargetRobot.position}
            robotYaw={yawFromQuatZUp(markerTargetRobot.orientation)}
            profileId={markerTargetRobot.profileId || selectedProfileId}
          />
        </Suspense>
      )}

      {isArenaScreen && (
        <div
          data-arena-hud-ready={snapshot.arenaId === arenaId ? 'true' : 'false'}
          className="relative z-10 opacity-100"
        >
          <ArenaHudRoot
            snapshot={snapshot}
            viewerTeam={selectedTeam}
            isSpectator={isSpectator}
            localRobotId={isSpectator ? null : selectedRobotId}
            attachedRobotId={spectatorAttachedRobotId}
            cameraMode={cameraMode}
            renderStats={renderStats}
            perf={perfStats}
            minimapVisibility={lobbyRules.minimapVisibility}
            minimapRobots={minimapRobots}
            observerPose={observerPose}
            minimapPings={minimapPings}
            showCrosshair={keepCanvasOpaque && cameraMode === 1 && hudUiPrefs.showCrosshair}
            showMinimap={hudUiPrefs.showMinimap}
            showCustomUi={hudUiPrefs.showCustomUi && !customUiCleared}
            showTopRightStats={false}
            showMouseStrip={false}
            previewAimbotCamera={renderQuality.previewAimbotCamera}
            aimbotExposureEv={renderQuality.aimbotImaging.exposureEv}
            aimbotExposureMs={renderQuality.aimbotExposureMs ?? renderQuality.aimbotImaging.exposureMs}
            hitMarker={hitMarker}
            activeKeys={activeKeys}
            mouseInput={mouseInput}
            notices={notices}
            robotNotices={robotNotices}
            membersByRobotId={membersByRobotId}
            powerRuneHoldProgress={canActivatePowerRune ? runeHoldProgress : 0}
            largeRuneDetails={largeRuneDetails}
            pendingDelivery={pendingDelivery}
            outOfCombatSeconds={localOutOfCombatSeconds}
            redOutpostRebuilds={snapshot.redOutpostRebuilds ?? 0}
            blueOutpostRebuilds={snapshot.blueOutpostRebuilds ?? 0}
            activeSupplyModal={supplyModal}
            penaltyState={penaltyState}
            canManageRoom={canManageRoom}
            isLocalController={lease.isSelfActiveController || !capabilities.localEngineConnected}
            onPlayerAction={handlePlayerAction}
            onOpenPlayerSettings={() => useAppStore.getState().openOverlay('playerSettings')}
            onRefereeAction={
              canManageRoom
                ? (a, t, v) => {
                    const st = useAppStore.getState();
                    st.commands.applyRefereeCommand?.(a, t, v);
                    st.pushToast('info', formatRefereeActionToastZh(a, t));
                  }
                : undefined
            }
            onScoreEdit={canManageRoom ? handleScoreEdit : undefined}
            onMemberAction={canManageRoom ? handleMemberAction : undefined}
            onSelectPracticeRune={(large) => {
              const st = useAppStore.getState();
              if (st.commands.selectPracticeRune) {
                st.commands.selectPracticeRune(large);
              } else {
                simMasterRuntime.session.selectPracticeRune(large);
              }
              st.pushToast('info', `能量机关练习模式切换为 ${large ? '大能量机关' : '小能量机关'}`);
            }}
            onAttachRobot={
              isSpectator
                ? (id) => {
                    simMasterRuntime.session.setObservedRobotId(id);
                    if (cameraMode !== 1 && cameraMode !== 2) handleSelectCameraMode(2);
                    useAppStore.getState().pushToast('info', `已切换观战视角至 #${id}`);
                  }
                : undefined
            }
            onMinimapPing={handleMinimapPing}
            onSupplyModalChange={setSupplyModal}
            onBigMapOpenChange={setBigMapOpen}
            onToggleAimbotPreview={handleToggleAimbotPreview}
            onRematch={() => {
              const st = useAppStore.getState();
              if (st.currentRoom && !canManageRoom) {
                st.pushToast('warning', '仅房主或管理员可重置联机对局');
                return;
              }
              if (st.commands.applyRefereeCommand) {
                st.commands.applyRefereeCommand('reset');
              } else {
                simMasterRuntime.session.applyRefereeCommand('reset');
                st.setMatchSnapshot(simMasterRuntime.session.getLatestMatchSnapshot());
              }
              setSupplyModal('none');
              st.pushToast('success', st.currentRoom ? '已重置房间对局' : '已重新开始本局仿真');
            }}
            onReturnToLobby={() => useAppStore.getState().commands.leaveToMenu?.()}
            topLeftSlot={<HudRoomPanel inline hostMigration={hudHostMigration} localConnectionPath={simMasterRuntime.multiplayer.getSnapshot().localConnectionPath} />}
            rightDockSlot={
              canManageRoom ? (
                <HudConsole
                  defaultCollapsed={false}
                  onRefereeCommand={(a, t, v) => { useAppStore.getState().commands.applyRefereeCommand?.(a, t, v); }}
                  onPropsPatch={(p) => useAppStore.getState().commands.applyPropOverride?.(p)}
                  onLocateProp={(prop, team) => useAppStore.getState().commands.locatePropCamera?.(prop, team)}
                />
              ) : undefined
            }
            rightDockBottomSlot={
              <OfficialMouseInputStrip
                width={400}
                leftHeld={mouseInput.left} rightHeld={mouseInput.right} middleHeld={mouseInput.middle}
                pointerCaptured={pointerCaptured} autoAimLocked={autoAimLocked}
                autoAimTargetLabel={autoAimLocked && autoAimTelemetry?.lockedTargetId ? `#${autoAimTelemetry.lockedTargetId}` : undefined}
                triggerText={activeTriggerText}
                controlText={activeControlText}
              />
            }
          />

          <GlobalTopChromeView
            showRobotPill={!isSpectator}
            onOpenPlayerSettings={() => useAppStore.getState().toggleOverlay('playerSettings')}
            onRobotAction={handlePlayerAction}
            onDirectParamsChange={(patch) => {
              const cmds = useAppStore.getState().commands;
              if (cmds.updateRobotParams) {
                void cmds.updateRobotParams(patch);
              } else {
                simMasterRuntime.session.setRobotParameters(patch);
              }
            }}
            onToggleAimbotPreview={handleToggleAimbotPreview}
          />

          <div className="fixed inset-x-0 bottom-0 z-30 pointer-events-auto">
            <ControlHintStrip
              context="arena" cameraMode={cameraMode} isSpectator={isSpectator}
              canJump={activeRobotCapabilities.canJump} hasFold={activeRobotCapabilities.hasFold} hasLegs={activeRobotCapabilities.hasLegs}
              showCameraPills allowExtraCameras={lobbyRules.allowExtraCameras} isMcuMode={isMcuMode}
              oscilloscopeOpen={openOverlays.oscilloscope} vt13Open={openOverlays.vt13}
              onSelectCameraMode={handleSelectCameraMode}
              onOpenOscilloscope={() => useAppStore.getState().toggleOverlay('oscilloscope')}
              onOpenVt13={() => {
                const st = useAppStore.getState();
                if (st.controlSource === 'mcu' && st.selectedTeam !== 'spectator' && st.selectedRobotId > 0) {
                  st.toggleOverlay('vt13');
                }
              }}
              onToggleFullscreen={togglePlatformFullscreen}
              onOpenMenu={() => useAppStore.getState().toggleOverlay('settings')}
            />
          </div>

          {openOverlays.playerSettings && (
            <Suspense fallback={null}>
              <PlayerSettingsPanelView
                isOpen={openOverlays.playerSettings}
                onClose={() => useAppStore.getState().closeOverlay('playerSettings')}
                onApply={handleApplyPlayerConfig}
                onSensitivityChange={(sens) => inputRef.current?.setOfficialMouseSensitivity(sens)}
                onPerformanceChange={(robotId, chassis, weapon) => {
                  controllerRef.current?.applyRobotPerformance(robotId, chassis, weapon);
                }}
                uiPrefs={hudUiPrefs}
                onUiPrefsChange={(patch) => setHudUiPrefs((prev) => ({ ...prev, ...patch }))}
                onClearCustomUi={() => setCustomUiCleared(true)}
              />
            </Suspense>
          )}

          {showTouchControls && !openOverlays.touchEditor && (
            <Suspense fallback={null}>
              <MobileTouchControls
                inputAdapter={inputAdapter}
                visible
                onOpenEditor={() => useAppStore.getState().openOverlay('touchEditor')}
              />
            </Suspense>
          )}
        </div>
      )}
    </div>
  );
}
