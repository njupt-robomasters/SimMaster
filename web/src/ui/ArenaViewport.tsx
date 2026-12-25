import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ArenaId,
  CameraMode,
  HostMigrationSnapshot,
  IRenderBackend,
  MatchRobotSnapshot,
  PlayerActionKind,
  RenderFrameState,
  RoomDirectoryEntry,
  RoomMemberView,
  VenueId,
} from '@/contracts';
import { InputAdapter, isTouchEnvironment, type MouseButtonState, type RobotInputCapabilities } from '@/input';
import { audioManager } from '@/audio';
import { offlineLogger } from '@/logging';
import {
  createRenderBackend,
  packSmicFrame,
} from '@/render';
import { computeMenuOrbitPose } from '@/sim';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import { useAppStore, type RobotCatalogEntry } from '@/store';
import { ControlHintStrip } from '@/ui/common';
import {
  ArenaHudRoot,
  getRobotFullLabel,
  getRobotShortCode,
  type HitMarkerState,
  type HudNoticeEntry,
  type MinimapPing,
  type MinimapRobotPose,
  type PenaltyScreenState,
  type SupplyModalMode,
} from '@/ui/hud';
import {
  GlobalTopChromeView,
  HudConsole,
  HudRoomPanel,
  OfficialMouseInputStrip,
  PlayerSettingsPanelView,
  type HostMigrationStatus,
  type PlayerVehicleConfig,
} from '@/ui/arena';
import { MobileTouchControls } from '@/ui/mobile';

function formatClock24h(date: Date): string {
  return date.toTimeString().slice(0, 8);
}

const CAMERA_MODE_NAMES: Record<CameraMode, string> = {
  1: '1 第一人称 (FPV)',
  2: '2 第三人称 (TPV)',
  3: '3 导播视角',
  4: '4 俯视视角',
  5: '5 自由飞行',
};

type ExtendedPenaltyRobotSnapshot = MatchRobotSnapshot & {
  screenBlockSeconds?: number;
  isEjected?: boolean;
};

/**
 * Resolves data-driven robot input capabilities (canJump / hasFold / hasLegs)
 * from the active `robotCatalog` entry (never hardcoding vehicle IDs in input logic).
 */
export function resolveRobotInputCapabilities(
  catalog: readonly RobotCatalogEntry[],
  profileId: string,
): RobotInputCapabilities {
  const entry = catalog.find((r) => r.profileId === profileId);
  if (!entry) {
    return { canJump: false, hasFold: false, hasLegs: false };
  }
  return {
    canJump: Boolean(entry.canJump),
    hasFold: Boolean(entry.hasFold),
    hasLegs: Boolean(entry.hasLegs),
  };
}

/**
 * Derives the official Yellow Card 5s screen-block or Red Card ejection overlay state
 * from the local robot's `MatchRobotSnapshot`.
 */
export function derivePenaltyScreenState(
  robot: ExtendedPenaltyRobotSnapshot | undefined,
): PenaltyScreenState | null {
  if (!robot) return null;
  if (robot.isRedCardEjected || robot.isEjected) {
    return {
      kind: 'red',
      offenderLabel: getRobotShortCode(robot.robotId),
      robotName: getRobotFullLabel(robot.robotId),
      penaltyPercent: 100,
      remainingSeconds: 0,
      yellowCards: robot.yellowCards,
    };
  }
  const blockSec =
    typeof robot.screenBlockSeconds === 'number' && Number.isFinite(robot.screenBlockSeconds)
      ? robot.screenBlockSeconds
      : 0;
  if (blockSec > 0) {
    return {
      kind: 'yellow',
      offenderLabel: getRobotShortCode(robot.robotId),
      robotName: getRobotFullLabel(robot.robotId),
      penaltyPercent: 15,
      remainingSeconds: blockSec,
      yellowCards: robot.yellowCards,
    };
  }
  return null;
}

/**
 * Derives whether the local player holds room/referee management authority:
 * - Solo / local practice (`!currentRoom`): always `true`.
 * - Multiplayer room: `true` only if the local identity is the current acting host
 *   or room owner (`hostMigration.actingHostPublicId` or `roomMembers` owner/actingHost).
 */
export function deriveCanManageRoom(params: {
  currentRoom: RoomDirectoryEntry | null;
  roomMembers: readonly RoomMemberView[];
  hostMigration: HostMigrationSnapshot | null;
  localPublicPlayerId: string | null | undefined;
}): boolean {
  if (!params.currentRoom) return true;
  const selfId = params.localPublicPlayerId?.trim();
  if (!selfId) return false;
  if (params.hostMigration?.actingHostPublicId) {
    return params.hostMigration.actingHostPublicId === selfId;
  }
  const selfMember = params.roomMembers.find((m) => m.publicPlayerId === selfId);
  if (!selfMember) return false;
  return Boolean(selfMember.isActingHost || selfMember.isOwner);
}

/**
 * Persistent Layer 0 3D Render Viewport & 1:1 Native In-Arena HUD Composer.
 * - Mounted persistently behind Splash, Main Menu, Create Room, and Join Match running
 *   native `OrbitMenu` elliptical arena camera choreography (zero showcase robots).
 * - In `screen === 'arena'`, runs full 60-120 FPS physics/input/auto-aim and mounts
 *   the exact 1:1 2027 Official Referee HUD, Top Chrome 3-pill popovers, Room Panel,
 *   5-Prop Console, Minimap + Mouse Strip, P-Key 4-Column Vehicle Panel, and Bottom Hint Strip.
 */
export function ArenaViewport() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const backendRef = useRef<IRenderBackend | null>(null);
  const backendReadyRef = useRef(false);
  const arenaLoadEpochRef = useRef(0);
  const loadedArenaKeyRef = useRef<string | null>(null);
  const renderedArenaRef = useRef<{ arenaId: ArenaId; venueId: VenueId }>({
    arenaId: useAppStore.getState().arenaId,
    venueId: useAppStore.getState().venueId,
  });
  const pendingVisualNotifyRef = useRef<{ arenaId: ArenaId; venueId: VenueId } | null>(null);
  const inputRef = useRef<InputAdapter | null>(null);
  const orbitStartPerfRef = useRef<number>(typeof performance !== 'undefined' ? performance.now() : 0);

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

  const [visualReadyKey, setVisualReadyKey] = useState<string | null>(() =>
    simMasterRuntime.getActiveVisualReadyKey(),
  );
  const activeArenaVisualKey = `${arenaId}|${venueId}`;
  const arenaVisualReady = visualReadyKey === activeArenaVisualKey;

  const canManageRoom = useMemo(
    () =>
      deriveCanManageRoom({
        currentRoom,
        roomMembers,
        hostMigration,
        localPublicPlayerId: identity?.publicPlayerId,
      }),
    [currentRoom, roomMembers, hostMigration, identity?.publicPlayerId],
  );

  const [mouseInput, setMouseInput] = useState<MouseButtonState>({ left: false, middle: false, right: false });
  const [pointerCaptured, setPointerCaptured] = useState(false);
  const [runeHoldProgress, setRuneHoldProgress] = useState(0);
  const [supplyModal, setSupplyModal] = useState<SupplyModalMode>('none');
  const [minimapRobots, setMinimapRobots] = useState<MinimapRobotPose[]>([]);
  const [observerPose, setObserverPose] = useState<{ x: number; y: number; yawRad: number }>({ x: 0, y: 0, yawRad: 0 });
  const [minimapPings, setMinimapPings] = useState<MinimapPing[]>([]);
  const [hitMarker, setHitMarker] = useState<HitMarkerState | null>(null);
  const [notices, setNotices] = useState<HudNoticeEntry[]>([
    { id: 1, timestamp24h: formatClock24h(new Date()), message: 'SimMaster 2027 实时仿真就绪 · 点击画面锁定视角，按 P 切换战车/席位', tone: 'info' },
  ]);
  const [robotNotices, setRobotNotices] = useState<HudNoticeEntry[]>([]);
  const [showTouchControls, setShowTouchControls] = useState<boolean>(() => isTouchEnvironment());
  const [activeKeys, setActiveKeys] = useState<Record<string, boolean>>({});

  const pushNotice = useCallback((message: string, tone: HudNoticeEntry['tone'] = 'info') => {
    setNotices((prev) => [
      ...prev.slice(-11),
      { id: Date.now() + Math.random(), timestamp24h: formatClock24h(new Date()), message, tone },
    ]);
  }, []);

  const pushRobotNotice = useCallback((message: string, tone: HudNoticeEntry['tone'] = 'info') => {
    setRobotNotices((prev) => [
      ...prev.slice(-9),
      { id: Date.now() + Math.random(), timestamp24h: formatClock24h(new Date()), message, tone },
    ]);
  }, []);

  const handlePlayerAction = useCallback(
    (action: PlayerActionKind, amount?: number) => {
      simMasterRuntime.session.sendPlayerAction(action, amount);
      audioManager.playSfx('ui-confirm');
      if (action === 'upright-robot') pushRobotNotice('已执行战车扶正', 'success');
      if (action === 'trigger-power-rune') pushNotice('已触发能量机关激活', 'success');
      if (action === 'buy-ammo') pushRobotNotice(`请求补给弹丸 +${amount ?? 50}`, 'info');
      if (action === 'buy-hp') pushRobotNotice('请求远程恢复 60% 血量（6s 送达）', 'info');
      if (action === 'buy-respawn' || action === 'confirm-respawn') pushRobotNotice('已确认复活指令', 'info');
    },
    [pushNotice, pushRobotNotice]
  );

  const handleSelectCameraMode = useCallback(
    (mode: CameraMode) => {
      inputRef.current?.setCameraMode(mode);
      simMasterRuntime.session.setCameraMode(mode);
      useAppStore.getState().setCameraMode(mode);
      pushNotice(`视角已切换至 ${CAMERA_MODE_NAMES[mode]}`, 'info');
    },
    [pushNotice]
  );

  const handleToggleFullscreen = useCallback(() => {
    if (window.simmasterDesktop?.isElectron) {
      void window.simmasterDesktop.toggleFullscreen?.();
    } else if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => {});
    } else {
      void document.documentElement.requestFullscreen?.().catch(() => {});
    }
  }, []);

  // Initialize single-source native InputAdapter once (zero duplicate key handlers!)
  const inputAdapter = useMemo(() => {
    const initialStore = useAppStore.getState();
    const initialCaps = resolveRobotInputCapabilities(
      initialStore.robotCatalog,
      initialStore.selectedProfileId,
    );
    const adapter = new InputAdapter({
      keyBindings,
      initialCameraMode: initialStore.cameraMode,
      isLoggedInPlayer: !isSpectator,
      robotActiveOnline: !isSpectator,
      allowDirectDrive: true,
      robotCapabilities: initialCaps,
      callbacks: {
        onCameraModeChange: (mode) => {
          simMasterRuntime.session.setCameraMode(mode);
          useAppStore.getState().setCameraMode(mode);
          pushNotice(`视角已切换至 ${CAMERA_MODE_NAMES[mode]}`, 'info');
        },
        onCycleSpectatorTarget: () => {
          if (simMasterRuntime.session.cycleSpectatorTarget()) {
            const obs = simMasterRuntime.session.getObservedRobotId();
            const mode = simMasterRuntime.session.getCameraStateMachine().currentMode as CameraMode;
            useAppStore.getState().setCameraMode(mode);
            pushNotice(`导播已切换观察目标至 #${obs}`, 'info');
          }
        },
        onAction: (action) => handlePlayerAction(action),
        onOpenSettings: () => {
          const st = useAppStore.getState();
          if (st.openOverlays.playerSettings) {
            st.closeOverlay('playerSettings');
            return;
          }
          setSupplyModal((cur) => {
            if (cur !== 'none') return 'none';
            st.toggleOverlay('settings');
            return 'none';
          });
        },
        onOpenPlayerSettings: () => {
          useAppStore.getState().toggleOverlay('playerSettings');
        },
        onOpenSupply: () => {
          setSupplyModal((m) => (m === 'ammo' ? 'none' : 'ammo'));
        },
        onOpenRemoteExchange: () => {
          setSupplyModal((m) => (m === 'hp' ? 'none' : 'hp'));
        },
        onOpenBuyRespawn: () => {
          setSupplyModal((m) => (m === 'respawn' ? 'none' : 'respawn'));
        },
        onOpenOscilloscope: () => useAppStore.getState().toggleOverlay('oscilloscope'),
        onOpenVt13: () => {
          const st = useAppStore.getState();
          if (st.screen !== 'arena' || st.controlSource !== 'mcu') {
            if (st.openOverlays.vt13) st.closeOverlay('vt13');
            return;
          }
          st.toggleOverlay('vt13');
        },
        onToggleFullscreen: () => handleToggleFullscreen(),
        onMouseButtonsChange: (btns) => setMouseInput(btns),
        onPointerLockChange: (locked) => setPointerCaptured(locked),
        onRuneHoldProgress: (p) => {
          setRuneHoldProgress(p);
          simMasterRuntime.session.setPowerRuneKeyHeld(p > 0.01);
        },
        onLegStanceChange: (stance) => {
          const label = stance === 'high' ? '高腿' : stance === 'middle' ? '中腿' : '低腿';
          pushRobotNotice(`腿部姿态切换为 ${label}`, 'info');
        },
        onFoldChange: (wantFold) => {
          pushRobotNotice(wantFold ? '钻洞模式：折叠云台' : '常规模式：展开云台', 'info');
        },
      },
    });
    inputRef.current = adapter;
    return adapter;
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const activeRobotCapabilities = useMemo(
    () => resolveRobotInputCapabilities(robotCatalog, selectedProfileId),
    [robotCatalog, selectedProfileId],
  );

  // Sync key bindings, camera mode, driving gate, and robot capabilities into InputAdapter
  useEffect(() => {
    inputAdapter.setKeyBindings(keyBindings);
  }, [inputAdapter, keyBindings]);

  useEffect(() => {
    inputAdapter.setCameraMode(cameraMode);
  }, [inputAdapter, cameraMode]);

  useEffect(() => {
    inputAdapter.setDriverContext({
      isLoggedInPlayer: isArenaScreen && !isSpectator,
      robotActiveOnline: isArenaScreen && !isSpectator,
      allowDirectDrive: lobbyRules.allowDirectControl,
      robotCapabilities: activeRobotCapabilities,
    });
  }, [inputAdapter, isArenaScreen, isSpectator, lobbyRules.allowDirectControl, activeRobotCapabilities]);

  // Reset latched fold/stance/transient state whenever switching vehicle profile or seat
  useEffect(() => {
    inputAdapter.setRobotCapabilities(activeRobotCapabilities);
    inputAdapter.setWantFold(false);
    inputAdapter.setLegStance('middle');
    inputAdapter.clearTransientInputs();
  }, [inputAdapter, selectedProfileId, selectedRobotId, activeRobotCapabilities]);

  // Sync OrbitMenu mode on session when moving between pre-arena menus & arena
  useEffect(() => {
    simMasterRuntime.session.setOrbitMenuActive(!isArenaScreen, false);
    if (!isArenaScreen) {
      setSupplyModal('none');
      if (document.pointerLockElement) {
        document.exitPointerLock?.();
      }
    }
  }, [isArenaScreen]);

  // Auto-close VT13 remote controller whenever switching back to direct control or leaving arena
  useEffect(() => {
    if ((!isArenaScreen || !isMcuMode) && useAppStore.getState().openOverlays.vt13) {
      useAppStore.getState().closeOverlay('vt13');
    }
  }, [isArenaScreen, isMcuMode]);

  const anyModalOpen =
    !isArenaScreen ||
    openOverlays.settings ||
    openOverlays.playerSettings ||
    openOverlays.identityModal ||
    openOverlays.touchEditor ||
    supplyModal !== 'none';

  useEffect(() => {
    inputAdapter.setSuspended(anyModalOpen);
  }, [inputAdapter, anyModalOpen]);

  // Lightweight keycap indicator tracking (paused while any modal/supply popup is open!)
  useEffect(() => {
    if (!isArenaScreen || anyModalOpen) {
      setActiveKeys({});
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLElement && ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) return;
      setActiveKeys((prev) => (prev[e.code] ? prev : { ...prev, [e.code]: true }));
    };
    const onKeyUp = (e: KeyboardEvent) => {
      setActiveKeys((prev) => {
        if (!prev[e.code]) return prev;
        const next = { ...prev };
        delete next[e.code];
        return next;
      });
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [isArenaScreen, anyModalOpen]);

  // Attach InputAdapter to canvas
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    inputAdapter.attach(canvas);
    return () => inputAdapter.detach();
  }, [inputAdapter]);

  // Armor hit audio & directional hit feedback
  useEffect(() => {
    simMasterRuntime.session.onArmorHit = (hit) => {
      if (hit.shooterId === selectedRobotId) {
        setHitMarker({ timestampMs: performance.now(), isKill: false });
        audioManager.playSfx('hitmarker');
      } else if (hit.targetId === selectedRobotId) {
        setHitMarker({
          timestampMs: performance.now(),
          isKill: false,
          relativeAngleRad: Math.atan2(hit.hitPosYMm, hit.hitPosXMm),
        });
      }
    };
    return () => {
      simMasterRuntime.session.onArmorHit = undefined;
    };
  }, [selectedRobotId]);

  // Persistent Layer 0 IRenderBackend lifecycle (ONLY tears down on render backend switch!)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    let disposed = false;
    let unsubIndustrial: (() => void) | null = null;
    let rafId = 0;

    const bootBackend = async () => {
      backendReadyRef.current = false;
      loadedArenaKeyRef.current = null;
      pendingVisualNotifyRef.current = null;
      setVisualReadyKey(null);

      const backend = createRenderBackend(activeRenderBackendId, {
        assetBaseUrl: './assets',
        assetUrlResolver: (rel) => simMasterRuntime.resolveAssetUrl(rel),
      });
      backendRef.current = backend;

      try {
        await backend.init(canvas, useAppStore.getState().renderQuality);
        if (disposed) {
          backend.dispose();
          return;
        }
        const rect = canvas.getBoundingClientRect();
        backend.resize(Math.max(1, rect.width), Math.max(1, rect.height), window.devicePixelRatio || 1);

        // Wait until cold-boot Splash finishes downloading core + default arena into IndexedDB
        // (resolves immediately on zero-splash instant-restore; prevents duplicate HTTP downloads)
        await simMasterRuntime.waitForBootAssetsReady();
        if (disposed) {
          backend.dispose();
          return;
        }

        const stInit = useAppStore.getState();
        const initialArenaId = stInit.arenaId;
        const initialVenueId = stInit.venueId;
        const initEpoch = ++arenaLoadEpochRef.current;

        await backend.loadArena(initialArenaId, initialVenueId);
        if (disposed) {
          backend.dispose();
          return;
        }
        if (stInit.screen === 'arena') {
          await backend.ensureRobotModel(stInit.selectedProfileId);
          if (disposed) {
            backend.dispose();
            return;
          }
        }

        if (initEpoch === arenaLoadEpochRef.current) {
          loadedArenaKeyRef.current = `${initialArenaId}|${initialVenueId}`;
          renderedArenaRef.current = { arenaId: initialArenaId, venueId: initialVenueId };
          pendingVisualNotifyRef.current = { arenaId: initialArenaId, venueId: initialVenueId };
        }
        backendReadyRef.current = true;

        // If user switched arena while backend was initializing, immediately catch up
        const stAfter = useAppStore.getState();
        if (stAfter.arenaId !== initialArenaId || stAfter.venueId !== initialVenueId) {
          void simMasterRuntime.switchArenaPreview(stAfter.arenaId, stAfter.venueId);
        }

        const initialStats = backend.getStats();
        useAppStore.getState().setRenderStats(initialStats);
        offlineLogger.updateEnvironment({
          renderBackend: initialStats.backendBadge,
          gpuName: initialStats.gpuName,
        });
        offlineLogger.info('RENDER', `Initialized Layer 0 ${initialStats.backendBadge} (${initialStats.gpuName})`);

        const camSrc = backend.getIndustrialCameraSource();
        if (camSrc) {
          unsubIndustrial = camSrc.subscribe((pkt) => {
            if (simMasterRuntime.localEngine.isConnected()) {
              const smicBytes = packSmicFrame(pkt);
              simMasterRuntime.localEngine.sendSmicFrame(smicBytes);
            }
          });
        }
      } catch (err) {
        offlineLogger.error('RENDER', `Backend init error: ${err instanceof Error ? err.message : String(err)}`);
        useAppStore
          .getState()
          .pushToast('error', `渲染后端初始化失败，正在回退: ${err instanceof Error ? err.message : String(err)}`);
        if (activeRenderBackendId !== 'three-webgl2' && !disposed) {
          useAppStore.getState().setActiveRenderBackendId('three-webgl2');
        } else if (!disposed) {
          const stFail = useAppStore.getState();
          setVisualReadyKey(`${stFail.arenaId}|${stFail.venueId}`);
          simMasterRuntime.notifyArenaVisualReady(stFail.arenaId, stFail.venueId);
        }
        return;
      }

      let lastTimeMs = performance.now();
      let lastRenderMs = 0;
      let lastUiSyncMs = 0;
      let inputSeq = 0;

      const loop = (nowMs: number) => {
        if (disposed) return;
        const dtSec = Math.min(0.05, Math.max(0.001, (nowMs - lastTimeMs) / 1000));
        lastTimeMs = nowMs;

        const st = useAppStore.getState();
        const inArena = st.screen === 'arena';
        const maxFps = st.renderQuality.maxFps;
        const minRenderIntervalMs = maxFps > 0 ? 1000 / maxFps : 0;
        const shouldRender =
          minRenderIntervalMs <= 0 ||
          lastRenderMs === 0 ||
          nowMs - lastRenderMs >= minRenderIntervalMs - 1.2;

        if (!inArena) {
          // Native OrbitMenu elliptical arena background choreography (no showcase robots).
          // Uses `renderedArenaRef` so background stays smooth during new-arena bundle downloads
          // and never triggers an untracked bypass fetch inside ThreeJsRenderBackend.render().
          if (shouldRender) {
            lastRenderMs = nowMs;
            const activeVisual = renderedArenaRef.current;
            const orbitSec = (nowMs - orbitStartPerfRef.current) / 1000;
            const orbitCam = computeMenuOrbitPose(activeVisual.arenaId, orbitSec);
            const orbitFrame: RenderFrameState = {
              timestampMs: Math.round(nowMs),
              arenaId: activeVisual.arenaId,
              venueId: activeVisual.venueId,
              cameraMode: 3,
              mainCamera: orbitCam,
              robots: [],
              projectiles: [],
              props: {
                redBaseOpening: 0,
                blueBaseOpening: 0,
                redBaseHp: 5000,
                blueBaseHp: 5000,
                redOutpostAngleRad: orbitSec * 0.8 * Math.PI,
                blueOutpostAngleRad: orbitSec * 0.8 * Math.PI,
                redOutpostHp: 1500,
                blueOutpostHp: 1500,
                redOutpostOwner: 'red',
                blueOutpostOwner: 'blue',
                powerRuneAngleRad: 0,
                powerRuneLitMask: 0,
                powerRuneLockedMask: 0,
                powerRuneTeam: 'red',
                stationDoorOpenRed: 0,
                stationDoorOpenBlue: 0,
              },
              quality: st.renderQuality,
            };
            backend.render(orbitFrame);

            const pendingNotify = pendingVisualNotifyRef.current;
            if (
              pendingNotify &&
              pendingNotify.arenaId === activeVisual.arenaId &&
              pendingNotify.venueId === activeVisual.venueId
            ) {
              pendingVisualNotifyRef.current = null;
              setVisualReadyKey(`${pendingNotify.arenaId}|${pendingNotify.venueId}`);
              simMasterRuntime.notifyArenaVisualReady(pendingNotify.arenaId, pendingNotify.venueId);
            }
          }

          if (nowMs - lastUiSyncMs >= 250) {
            lastUiSyncMs = nowMs;
            st.setRenderStats(backend.getStats());
          }
          rafId = requestAnimationFrame(loop);
          return;
        }

        // Full simulation loop in Arena; GPU rendering honors configured `maxFps` cap cleanly
        const input = inputAdapter.poll(dtSec, nowMs);
        simMasterRuntime.session.pushInput(input);
        simMasterRuntime.session.stepFrame(
          dtSec,
          simMasterRuntime.isTestSlowdownEnabled() ? { measuredStepMs: 55 } : undefined
        );

        if (simMasterRuntime.localEngine.isConnected() && st.lease.isSelfActiveController) {
          inputSeq += 1;
          simMasterRuntime.localEngine.sendSimInput(input, inputSeq);
        }

        const frame = simMasterRuntime.session.getLatestRenderFrame();
        if (shouldRender) {
          lastRenderMs = nowMs;
          frame.quality = st.renderQuality;
          backend.render(frame);

          const pendingNotify = pendingVisualNotifyRef.current;
          if (
            pendingNotify &&
            loadedArenaKeyRef.current === `${pendingNotify.arenaId}|${pendingNotify.venueId}`
          ) {
            pendingVisualNotifyRef.current = null;
            setVisualReadyKey(`${pendingNotify.arenaId}|${pendingNotify.venueId}`);
            simMasterRuntime.notifyArenaVisualReady(pendingNotify.arenaId, pendingNotify.venueId);
          }
        }

        if (nowMs - lastUiSyncMs >= 40) {
          lastUiSyncMs = nowMs;
          const snap = simMasterRuntime.session.getLatestMatchSnapshot();
          const perf = simMasterRuntime.session.getPerformanceStats();
          const rStats = backend.getStats();

          st.setMatchSnapshot(snap);
          st.setPerfStats(perf);
          st.setRenderStats(rStats);

          const poses: MinimapRobotPose[] = frame.robots.map((r) => ({
            robotId: r.robotId,
            team: r.team,
            x: r.position.x,
            y: r.position.y,
            yawRad: r.gimbalYawRad,
            gimbalYawRad: r.gimbalYawRad,
            isAlive: r.isAlive,
            isLocalPlayer: r.isLocalPlayer,
          }));
          setMinimapRobots(poses);

          const selfPose = poses.find((p) => p.robotId === st.selectedRobotId) ?? poses[0];
          if (selfPose) {
            setObserverPose({ x: selfPose.x, y: selfPose.y, yawRad: selfPose.yawRad });
          }

          const selfMatch = snap.robots.find((r) => r.robotId === st.selectedRobotId);
          if (selfMatch && st.openOverlays.oscilloscope) {
            st.pushOscilloscopeSample({
              timestampS: snap.elapsedSeconds || nowMs / 1000,
              values: {
                'power.chassis_w': selfMatch.chassisPowerWatts,
                'power.supercap_pct': selfMatch.superCapEnergyRatio * 100,
                'referee.heat': selfMatch.currentHeat,
                'referee.hp': selfMatch.hp,
                'motor.gimbal_yaw': (selfPose?.yawRad ?? 0) * (180 / Math.PI),
                'sim.local_scale': perf.localRobotTimeScale * 100,
              },
            });
          }
        }

        rafId = requestAnimationFrame(loop);
      };

      rafId = requestAnimationFrame(loop);
    };

    void bootBackend();

    const resizeObs = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry || !backendRef.current) return;
      const { width, height } = entry.contentRect;
      backendRef.current.resize(Math.max(1, width), Math.max(1, height), window.devicePixelRatio || 1);
    });
    resizeObs.observe(canvas);

    return () => {
      disposed = true;
      backendReadyRef.current = false;
      cancelAnimationFrame(rafId);
      resizeObs.disconnect();
      unsubIndustrial?.();
      backendRef.current?.dispose();
      backendRef.current = null;
    };
  }, [activeRenderBackendId, inputAdapter]);

  // Mount newly cached arena onto persistent Layer 0 renderer once SimMasterRuntime finishes downloading its bundle
  useEffect(() => {
    const loadAndCommitArena = async (nextArenaId: ArenaId, nextVenueId: VenueId) => {
      const backend = backendRef.current;
      if (!backend || !backendReadyRef.current) return;
      const targetKey = `${nextArenaId}|${nextVenueId}`;
      if (
        loadedArenaKeyRef.current === targetKey &&
        renderedArenaRef.current.arenaId === nextArenaId &&
        renderedArenaRef.current.venueId === nextVenueId
      ) {
        setVisualReadyKey(targetKey);
        simMasterRuntime.notifyArenaVisualReady(nextArenaId, nextVenueId);
        return;
      }

      const epoch = ++arenaLoadEpochRef.current;
      try {
        await backend.loadArena(nextArenaId, nextVenueId);
        if (epoch !== arenaLoadEpochRef.current || backendRef.current !== backend) return;
        loadedArenaKeyRef.current = targetKey;
        renderedArenaRef.current = { arenaId: nextArenaId, venueId: nextVenueId };
        pendingVisualNotifyRef.current = { arenaId: nextArenaId, venueId: nextVenueId };
      } catch (err) {
        offlineLogger.warn(
          'RENDER',
          `Arena switch mount error (${nextArenaId}): ${err instanceof Error ? err.message : String(err)}`
        );
        if (epoch === arenaLoadEpochRef.current) {
          setVisualReadyKey(targetKey);
          simMasterRuntime.notifyArenaVisualReady(nextArenaId, nextVenueId);
        }
      }
    };

    return simMasterRuntime.subscribeArenaAssetsReady((nextArenaId, nextVenueId) => {
      void loadAndCommitArena(nextArenaId, nextVenueId);
    });
  }, []);

  // Trigger coordinated asset preload + non-blocking progress bar on arena/venue hot-switching
  useEffect(() => {
    if (!backendReadyRef.current) return;
    const targetKey = `${arenaId}|${venueId}`;
    if (loadedArenaKeyRef.current === targetKey) return;
    void simMasterRuntime.switchArenaPreview(arenaId, venueId);
  }, [arenaId, venueId]);

  // Load robot 3D model only when inside Arena (avoids unnecessary 13 MB robot GLB download on Main Menu)
  useEffect(() => {
    const backend = backendRef.current;
    if (!backend || !backendReadyRef.current || !isArenaScreen) return;
    void backend.ensureRobotModel(selectedProfileId);
  }, [isArenaScreen, selectedProfileId]);

  // Live quality & aimbot preview updates
  useEffect(() => {
    simMasterRuntime.session.setRenderQuality(renderQuality);
    backendRef.current?.setQuality(renderQuality);
  }, [renderQuality]);

  // Configure secondary industrial camera streamer when Sensors bridge toggles
  useEffect(() => {
    const src = backendRef.current?.getIndustrialCameraSource?.();
    if (!src) return;
    src.configure({
      enabled: capabilities.localEngineConnected && sensorsStatus.enabled,
      width: sensorsStatus.cameraWidth || 640,
      height: sensorsStatus.cameraHeight || 480,
      targetFps: Math.min(60, sensorsStatus.cameraFps || 30),
      codec: 'mjpeg',
      jpegQuality: 0.78,
      exposureEv: renderQuality.aimbotImaging.exposureEv,
    });
  }, [
    capabilities.localEngineConnected,
    sensorsStatus.enabled,
    sensorsStatus.cameraWidth,
    sensorsStatus.cameraHeight,
    sensorsStatus.cameraFps,
    renderQuality.aimbotImaging.exposureEv,
  ]);

  const handleMinimapPing = useCallback(
    (worldX: number, worldY: number, _arenaId: ArenaId) => {
      setMinimapPings((prev) => [
        ...prev.slice(-4),
        {
          id: Date.now(),
          x: worldX,
          y: worldY,
          team: selectedTeam,
          label: '标记',
          createdAtMs: Date.now(),
          ttlMs: 5000,
        },
      ]);
      audioManager.playSfx('ui-click');
    },
    [selectedTeam]
  );

  const handleToggleAimbotPreview = useCallback(() => {
    const cur = useAppStore.getState().renderQuality.previewAimbotCamera;
    useAppStore.getState().patchRenderQuality({ previewAimbotCamera: !cur });
    pushNotice(!cur ? '已切换主视口至自瞄工业相机预览（海康低曝光）' : '已切回主视角画面', 'info');
  }, [pushNotice]);

  const handleApplyPlayerConfig = useCallback(
    (cfg: PlayerVehicleConfig) => {
      inputRef.current?.setOfficialMouseSensitivity(cfg.sensitivity);
      simMasterRuntime.session.setRobotParameters({
        projectileMuzzleSpeedMps: cfg.muzzleSpeedMps,
        autoAimMode: cfg.autoAimMode,
      });
      simMasterRuntime.session.setAutoAimToggle(cfg.autoAimMode !== 'off');
      void Promise.resolve(
        useAppStore.getState().commands.switchPlayerRobot?.({
          team: cfg.team,
          robotId: cfg.robotId,
          profileId: cfg.profileId,
          controlSource: cfg.controlSource,
        }),
      ).then(() => {
        if (cfg.team !== 'spectator' && cfg.robotId > 0) {
          simMasterRuntime.session
            .getRefereeEngine()
            .setPerformance(cfg.robotId, cfg.chassisPriority, cfg.weaponPriority);
          useAppStore
            .getState()
            .setMatchSnapshot(simMasterRuntime.session.getLatestMatchSnapshot());
        }
      });
      useAppStore.getState().closeOverlay('playerSettings');
      pushNotice(`已登录战车 ${cfg.team === 'spectator' ? '观战导播' : `#${cfg.robotId} (${cfg.profileId})`}`, 'success');
    },
    [pushNotice]
  );

  const snapshot = matchSnapshot ?? simMasterRuntime.session.getLatestMatchSnapshot();
  const localMatchRobot = !isSpectator
    ? snapshot.robots.find((r) => r.robotId === selectedRobotId)
    : undefined;
  const penaltyState = useMemo(
    () => derivePenaltyScreenState(localMatchRobot as ExtendedPenaltyRobotSnapshot | undefined),
    [localMatchRobot],
  );
  const autoAimTelemetry = simMasterRuntime.session.getAutoAimTelemetry();
  const autoAimLocked = Boolean(autoAimTelemetry?.locked);

  const hudHostMigration: HostMigrationStatus | undefined = useMemo(() => {
    if (!hostMigration) return undefined;
    const ownerMember = roomMembers.find((m) => m.isOriginalOwner || m.isOwner);
    const actingMember = roomMembers.find((m) => m.peerId === hostMigration.actingHostPeerId);
    return {
      isMigrated: hostMigration.status === 'migrated' || hostMigration.status === 'degraded-partial-mesh',
      originalHostName: ownerMember?.displayName ?? null,
      originalHostOnline: Boolean(
        (hostMigration.originalHostPublicId &&
          hostMigration.actingHostPublicId === hostMigration.originalHostPublicId) ||
          ownerMember?.isOnline
      ),
      actingHostName: actingMember?.displayName ?? null,
      reason:
        hostMigration.status === 'degraded-partial-mesh'
          ? `部分节点 P2P 不互通（${hostMigration.unreachablePeerIds.length} 个孤岛节点正在尝试重连）`
          : hostMigration.status === 'migrated'
            ? '原房主暂时离线，已自动切换代理房主；原房主回归后将自动交回权限'
            : undefined,
    };
  }, [hostMigration, roomMembers]);

  const activeControlText = useMemo(() => {
    const keys: string[] = [];
    if (activeKeys.KeyW) keys.push('W');
    if (activeKeys.KeyA) keys.push('A');
    if (activeKeys.KeyS) keys.push('S');
    if (activeKeys.KeyD) keys.push('D');
    if (activeKeys.ShiftLeft || activeKeys.ShiftRight) keys.push('SHIFT 小陀螺');
    if (activeKeys.ControlLeft || activeKeys.ControlRight) keys.push('CTRL 反转');
    return keys.join(' · ');
  }, [activeKeys]);

  return (
    <div className="fixed inset-0 z-0 bg-[#05080d] overflow-hidden select-none">
      {/* Persistent Layer 0 3D Render Canvas (smoothly fades in once Frame 1 of active arena is ready) */}
      <canvas
        ref={canvasRef}
        data-arena-visual-ready={arenaVisualReady ? 'true' : 'false'}
        className={`block w-full h-full transition-opacity duration-300 ease-out ${
          arenaVisualReady ? 'opacity-100' : 'opacity-0'
        } ${isArenaScreen ? 'cursor-crosshair' : 'pointer-events-none'}`}
        onClick={() => {
          if (isArenaScreen && !anyModalOpen && !showTouchControls) {
            inputAdapter.requestPointerLock();
          }
        }}
      />

      {/* Full 1:1 Native In-Arena HUD & Consoles (ONLY when inside Arena) */}
      {isArenaScreen && (
        <>
          <ArenaHudRoot
            snapshot={snapshot}
            viewerTeam={selectedTeam}
            localRobotId={isSpectator ? null : selectedRobotId}
            attachedRobotId={isSpectator ? simMasterRuntime.session.getObservedRobotId() || null : selectedRobotId}
            cameraMode={cameraMode}
            renderStats={renderStats}
            perf={perfStats}
            minimapVisibility={lobbyRules.minimapVisibility}
            minimapRobots={minimapRobots}
            observerPose={observerPose}
            minimapPings={minimapPings}
            showCrosshair={cameraMode === 1}
            showTopRightStats={false}
            showMouseStrip={false}
            previewAimbotCamera={renderQuality.previewAimbotCamera}
            aimbotExposureEv={renderQuality.aimbotImaging.exposureEv}
            autoAimLock={
              autoAimLocked && autoAimTelemetry
                ? {
                    locked: true,
                    targetRobotId: autoAimTelemetry.lockedTargetId ?? undefined,
                    distanceM: autoAimTelemetry.distanceM ?? undefined,
                  }
                : { locked: false }
            }
            hitMarker={hitMarker}
            activeKeys={activeKeys}
            mouseInput={mouseInput}
            notices={notices}
            robotNotices={robotNotices}
            powerRuneHoldProgress={runeHoldProgress}
            activeSupplyModal={supplyModal}
            penaltyState={penaltyState}
            canManageRoom={canManageRoom}
            isLocalController={lease.isSelfActiveController || !capabilities.localEngineConnected}
            onPlayerAction={handlePlayerAction}
            onRefereeAction={
              canManageRoom
                ? (action, targetId, value) => {
                    useAppStore.getState().commands.applyRefereeCommand?.(action, targetId, value);
                    pushNotice(`裁判指令已执行: ${action}`, 'info');
                  }
                : undefined
            }
            onScoreEdit={
              canManageRoom
                ? (target, value) => {
                    const team: 'red' | 'blue' | 'neutral' = target.startsWith('blue')
                      ? 'blue'
                      : target.startsWith('red')
                        ? 'red'
                        : 'neutral';
                    useAppStore.getState().commands.editScoreboardField?.(target, team, value);
                  }
                : undefined
            }
            onSelectPracticeRune={(large) => {
              simMasterRuntime.session.selectPracticeRune(large);
              pushNotice(`能量机关练习模式切换为 ${large ? '大能量机关' : '小能量机关'}`, 'info');
            }}
            onAttachRobot={(robotId) => {
              simMasterRuntime.session.setObservedRobotId(robotId);
              if (cameraMode === 3) {
                handleSelectCameraMode(2);
              }
              pushNotice(`已切换观战视角至 #${robotId}`, 'info');
            }}
            onMinimapPing={handleMinimapPing}
            onSupplyModalChange={setSupplyModal}
            onToggleAimbotPreview={handleToggleAimbotPreview}
            onRematch={() => {
              void simMasterRuntime.session.startArena(
                arenaId,
                venueId,
                selectedProfileId,
                isSpectator ? 0 : selectedRobotId
              );
              pushNotice('已重新开始本局仿真', 'success');
            }}
            onReturnToLobby={() => useAppStore.getState().commands.leaveToMenu?.()}
            topLeftSlot={
              <HudRoomPanel
                inline
                hostMigration={hudHostMigration}
                localConnectionPath={simMasterRuntime.multiplayer.getSnapshot().localConnectionPath}
              />
            }
            rightDockSlot={
              canManageRoom ? (
                <HudConsole
                  defaultCollapsed={false}
                  onRefereeCommand={(action, targetId, value) => {
                    useAppStore.getState().commands.applyRefereeCommand?.(action, targetId, value);
                    pushNotice(`已执行裁判操作：${action}`, 'info');
                  }}
                  onPropsPatch={(patch) => {
                    useAppStore.getState().commands.applyPropOverride?.(patch);
                  }}
                  onLocateProp={(prop, team) => {
                    useAppStore.getState().commands.locatePropCamera?.(prop, team);
                  }}
                  onLaunchDart={(team, target) => {
                    useAppStore.getState().commands.launchDartTest?.(team, target);
                  }}
                />
              ) : undefined
            }
            rightDockBottomSlot={
              <OfficialMouseInputStrip
                leftHeld={mouseInput.left}
                rightHeld={mouseInput.right}
                middleHeld={mouseInput.middle}
                pointerCaptured={pointerCaptured}
                autoAimLocked={autoAimLocked}
                autoAimTargetLabel={
                  autoAimLocked && autoAimTelemetry?.lockedTargetId
                    ? `#${autoAimTelemetry.lockedTargetId}`
                    : undefined
                }
                controlText={activeControlText}
              />
            }
          />

          {/* Top-Right 3 Native Chrome Pills (战车与操控 ▾ | 画质 XX FPS ▾ | 音频/静音) */}
          <GlobalTopChromeView
            showRobotPill
            onOpenPlayerSettings={() => useAppStore.getState().toggleOverlay('playerSettings')}
            onRobotAction={(act) => handlePlayerAction(act)}
            onDirectParamsChange={(patch) => simMasterRuntime.session.setRobotParameters(patch)}
            onToggleAimbotPreview={handleToggleAimbotPreview}
          />

          {/* Bottom Full-Width Native Control Hint Strip + Clickable 1..5 Camera Pills & Tool Chips */}
          <div className="fixed inset-x-0 bottom-0 z-30 pointer-events-auto">
            <ControlHintStrip
              context="arena"
              cameraMode={cameraMode}
              isSpectator={isSpectator}
              canJump={activeRobotCapabilities.canJump}
              hasFold={activeRobotCapabilities.hasFold}
              hasLegs={activeRobotCapabilities.hasLegs}
              showCameraPills
              allowExtraCameras={lobbyRules.allowExtraCameras}
              isMcuMode={isMcuMode}
              oscilloscopeOpen={openOverlays.oscilloscope}
              vt13Open={openOverlays.vt13}
              onSelectCameraMode={handleSelectCameraMode}
              onOpenOscilloscope={() => useAppStore.getState().toggleOverlay('oscilloscope')}
              onOpenVt13={() => {
                const st = useAppStore.getState();
                if (st.controlSource !== 'mcu') return;
                st.toggleOverlay('vt13');
              }}
              onToggleFullscreen={handleToggleFullscreen}
              onOpenMenu={() => useAppStore.getState().toggleOverlay('settings')}
            />
          </div>

          {/* P-Key 1140px 4-Column Official Robot / Team / Profile Login Panel */}
          <PlayerSettingsPanelView
            isOpen={openOverlays.playerSettings}
            onClose={() => useAppStore.getState().closeOverlay('playerSettings')}
            onApply={handleApplyPlayerConfig}
          />

          {/* Mobile Touch Virtual Joysticks & Action Buttons (Mobile / Manual Toggle Only) */}
          <MobileTouchControls
            inputAdapter={inputAdapter}
            visible={showTouchControls && !openOverlays.touchEditor}
            onOpenEditor={() => useAppStore.getState().openOverlay('touchEditor')}
          />
        </>
      )}
    </div>
  );
}
