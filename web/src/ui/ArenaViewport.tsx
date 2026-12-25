import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ArenaId, CameraMode, HostMigrationSnapshot, PlayerActionKind, RoomMemberView } from '@/contracts';
import {
  ArenaViewportController, CAMERA_MODE_NAMES, deriveCanManageRoom,
  derivePenaltyScreenState, resolveRobotInputCapabilities,
  type ExtendedPenaltyRobotSnapshot,
} from '@/app/ArenaViewportController';
import { togglePlatformFullscreen } from '@/app/PlatformShellAdapter';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import { audioManager } from '@/audio';
import { InputAdapter, isTouchEnvironment, type MouseButtonState } from '@/input';
import { useAppStore } from '@/store';
import { ControlHintStrip } from '@/ui/common';
import {
  ArenaHudRoot, type HitMarkerState, type HudNoticeEntry, type MinimapPing,
  type MinimapRobotPose, type SupplyModalMode,
} from '@/ui/hud';
import {
  GlobalTopChromeView, HudConsole, HudRoomPanel, OfficialMouseInputStrip,
  PlayerSettingsPanelView, type HostMigrationStatus, type PlayerVehicleConfig,
} from '@/ui/arena';
import { MobileTouchControls } from '@/ui/mobile';

export { deriveCanManageRoom, derivePenaltyScreenState, resolveRobotInputCapabilities };

const formatClock24h = (date: Date): string => date.toTimeString().slice(0, 8);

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
          ? '原房主暂时离线，已自动切换代理房主；原房主回归后将自动交回权限'
          : undefined,
  };
}

function formatActiveControlText(activeKeys: Record<string, boolean>): string {
  const keys: string[] = [];
  if (activeKeys.KeyW) keys.push('W');
  if (activeKeys.KeyA) keys.push('A');
  if (activeKeys.KeyS) keys.push('S');
  if (activeKeys.KeyD) keys.push('D');
  if (activeKeys.ShiftLeft || activeKeys.ShiftRight) keys.push('SHIFT 小陀螺');
  if (activeKeys.ControlLeft || activeKeys.ControlRight) keys.push('CTRL 反转');
  return keys.join(' · ');
}

/**
 * Persistent Layer 0 3D Render Viewport & 1:1 Native In-Arena HUD Shell.
 * Delegates render backend lifecycle, 60-120 FPS stepping, `maxFps` pacing,
 * and industrial camera streaming to headless `ArenaViewportController`.
 */
export function ArenaViewport() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const inputRef = useRef<InputAdapter | null>(null);
  const controllerRef = useRef<ArenaViewportController | null>(null);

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
  const [minimapRobots, setMinimapRobots] = useState<MinimapRobotPose[]>([]);
  const [observerPose, setObserverPose] = useState<{ x: number; y: number; yawRad: number }>({ x: 0, y: 0, yawRad: 0 });
  const [minimapPings, setMinimapPings] = useState<MinimapPing[]>([]);
  const [hitMarker, setHitMarker] = useState<HitMarkerState | null>(null);
  const [notices, setNotices] = useState<HudNoticeEntry[]>([
    { id: 1, timestamp24h: formatClock24h(new Date()), message: 'SimMaster 2027 实时仿真就绪 · 点击画面锁定视角，按 P 切换战车/席位', tone: 'info' },
  ]);
  const [robotNotices, setRobotNotices] = useState<HudNoticeEntry[]>([]);
  const [showTouchControls] = useState<boolean>(() => isTouchEnvironment());
  const [activeKeys, setActiveKeys] = useState<Record<string, boolean>>({});

  const pushNotice = useCallback((message: string, tone: HudNoticeEntry['tone'] = 'info') => {
    setNotices((prev) => [...prev.slice(-11), { id: Date.now() + Math.random(), timestamp24h: formatClock24h(new Date()), message, tone }]);
  }, []);

  const pushRobotNotice = useCallback((message: string, tone: HudNoticeEntry['tone'] = 'info') => {
    setRobotNotices((prev) => [...prev.slice(-9), { id: Date.now() + Math.random(), timestamp24h: formatClock24h(new Date()), message, tone }]);
  }, []);

  const handlePlayerAction = useCallback(
    (action: PlayerActionKind, amount?: number) => {
      simMasterRuntime.session.sendPlayerAction(action, amount);
      audioManager.playSfx('ui-confirm');
      if (action === 'upright-robot') pushRobotNotice('已执行战车扶正', 'success');
      else if (action === 'trigger-power-rune') pushNotice('已触发能量机关激活', 'success');
      else if (action === 'buy-ammo') pushRobotNotice(`请求补给弹丸 +${amount ?? 50}`, 'info');
      else if (action === 'buy-hp') pushRobotNotice('请求远程恢复 60% 血量（6s 送达）', 'info');
      else if (action === 'buy-respawn' || action === 'confirm-respawn') pushRobotNotice('已确认复活指令', 'info');
    },
    [pushNotice, pushRobotNotice],
  );

  const handleSelectCameraMode = useCallback(
    (mode: CameraMode) => {
      inputRef.current?.setCameraMode(mode);
      simMasterRuntime.session.setCameraMode(mode);
      useAppStore.getState().setCameraMode(mode);
      pushNotice(`视角已切换至 ${CAMERA_MODE_NAMES[mode]}`, 'info');
    },
    [pushNotice],
  );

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
          useAppStore.getState().setCameraMode(mode);
          pushNotice(`视角已切换至 ${CAMERA_MODE_NAMES[mode]}`, 'info');
        },
        onCycleSpectatorTarget: () => {
          if (simMasterRuntime.session.cycleSpectatorTarget()) {
            const obs = simMasterRuntime.session.getObservedRobotId();
            useAppStore.getState().setCameraMode(simMasterRuntime.session.getCameraStateMachine().currentMode as CameraMode);
            pushNotice(`导播已切换观察目标至 #${obs}`, 'info');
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
          if (st.screen !== 'arena' || st.controlSource !== 'mcu') { if (st.openOverlays.vt13) st.closeOverlay('vt13'); return; }
          st.toggleOverlay('vt13');
        },
        onToggleFullscreen: togglePlatformFullscreen,
        onMouseButtonsChange: setMouseInput,
        onPointerLockChange: setPointerCaptured,
        onRuneHoldProgress: (p) => { setRuneHoldProgress(p); simMasterRuntime.session.setPowerRuneKeyHeld(p > 0.01); },
        onLegStanceChange: (s) => pushRobotNotice(`腿部姿态切换为 ${s === 'high' ? '高腿' : s === 'middle' ? '中腿' : '低腿'}`, 'info'),
        onFoldChange: (f) => pushRobotNotice(f ? '钻洞模式：折叠云台' : '常规模式：展开云台', 'info'),
      },
    });
    inputRef.current = adapter;
    return adapter;
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const anyModalOpen =
    !isArenaScreen || openOverlays.settings || openOverlays.playerSettings ||
    openOverlays.identityModal || openOverlays.touchEditor || supplyModal !== 'none';

  useEffect(() => {
    inputAdapter.setKeyBindings(keyBindings);
    inputAdapter.setCameraMode(cameraMode);
    inputAdapter.setSuspended(anyModalOpen);
    inputAdapter.setDriverContext({
      isLoggedInPlayer: isArenaScreen && !isSpectator,
      robotActiveOnline: isArenaScreen && !isSpectator,
      allowDirectDrive: lobbyRules.allowDirectControl,
      robotCapabilities: activeRobotCapabilities,
    });
  }, [inputAdapter, keyBindings, cameraMode, anyModalOpen, isArenaScreen, isSpectator, lobbyRules.allowDirectControl, activeRobotCapabilities]);

  useEffect(() => {
    inputAdapter.setRobotCapabilities(activeRobotCapabilities);
    inputAdapter.setWantFold(false);
    inputAdapter.setLegStance('middle');
    inputAdapter.clearTransientInputs();
  }, [inputAdapter, selectedProfileId, selectedRobotId, activeRobotCapabilities]);

  useEffect(() => {
    if ((!isArenaScreen || !isMcuMode) && useAppStore.getState().openOverlays.vt13) useAppStore.getState().closeOverlay('vt13');
  }, [isArenaScreen, isMcuMode]);

  useEffect(() => {
    if (!isArenaScreen || anyModalOpen) { setActiveKeys({}); return; }
    const onDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLElement && ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) return;
      setActiveKeys((p) => (p[e.code] ? p : { ...p, [e.code]: true }));
    };
    const onUp = (e: KeyboardEvent) => setActiveKeys((p) => { if (!p[e.code]) return p; const n = { ...p }; delete n[e.code]; return n; });
    window.addEventListener('keydown', onDown);
    window.addEventListener('keyup', onUp);
    return () => { window.removeEventListener('keydown', onDown); window.removeEventListener('keyup', onUp); };
  }, [isArenaScreen, anyModalOpen]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    inputAdapter.attach(canvas);
    return () => inputAdapter.detach();
  }, [inputAdapter]);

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
    return () => { ctrl.dispose(); if (controllerRef.current === ctrl) controllerRef.current = null; };
  }, [activeRenderBackendId, inputAdapter]);

  useEffect(() => { if (!isArenaScreen) setSupplyModal('none'); controllerRef.current?.syncOrbitMenuMode(isArenaScreen); }, [isArenaScreen]);
  useEffect(() => controllerRef.current?.bindArmorHitFeedback(selectedRobotId), [selectedRobotId]);
  useEffect(() => { controllerRef.current?.requestArenaSwitch(arenaId, venueId); }, [arenaId, venueId]);
  useEffect(() => { controllerRef.current?.ensureRobotModelIfInArena(isArenaScreen, selectedProfileId); }, [isArenaScreen, selectedProfileId]);
  useEffect(() => { controllerRef.current?.applyRenderQuality(renderQuality); }, [renderQuality]);
  useEffect(() => {
    controllerRef.current?.configureIndustrialCamera({
      enabled: capabilities.localEngineConnected && sensorsStatus.enabled,
      width: sensorsStatus.cameraWidth || 640, height: sensorsStatus.cameraHeight || 480,
      targetFps: Math.min(60, sensorsStatus.cameraFps || 30), exposureEv: renderQuality.aimbotImaging.exposureEv,
    });
  }, [capabilities.localEngineConnected, sensorsStatus.enabled, sensorsStatus.cameraWidth, sensorsStatus.cameraHeight, sensorsStatus.cameraFps, renderQuality.aimbotImaging.exposureEv]);

  const handleMinimapPing = useCallback(
    (worldX: number, worldY: number, _arenaId: ArenaId) => {
      setMinimapPings((p) => [...p.slice(-4), { id: Date.now(), x: worldX, y: worldY, team: selectedTeam, label: '标记', createdAtMs: Date.now(), ttlMs: 5000 }]);
      audioManager.playSfx('ui-click');
    },
    [selectedTeam],
  );

  const handleToggleAimbotPreview = useCallback(() => {
    const cur = useAppStore.getState().renderQuality.previewAimbotCamera;
    useAppStore.getState().patchRenderQuality({ previewAimbotCamera: !cur });
    pushNotice(!cur ? '已切换主视口至自瞄工业相机预览（海康低曝光）' : '已切回主视角画面', 'info');
  }, [pushNotice]);

  const handleApplyPlayerConfig = useCallback(
    (cfg: PlayerVehicleConfig) => {
      void controllerRef.current?.applyPlayerVehicleConfig(cfg, inputRef.current);
      useAppStore.getState().closeOverlay('playerSettings');
      pushNotice(`已登录战车 ${cfg.team === 'spectator' ? '观战导播' : `#${cfg.robotId} (${cfg.profileId})`}`, 'success');
    },
    [pushNotice],
  );

  const snapshot = matchSnapshot ?? simMasterRuntime.session.getLatestMatchSnapshot();
  const localMatchRobot = !isSpectator ? snapshot.robots.find((r) => r.robotId === selectedRobotId) : undefined;
  const penaltyState = useMemo(() => derivePenaltyScreenState(localMatchRobot as ExtendedPenaltyRobotSnapshot | undefined), [localMatchRobot]);
  const hudHostMigration = useMemo(() => deriveHudHostMigration(hostMigration, roomMembers), [hostMigration, roomMembers]);
  const activeControlText = useMemo(() => formatActiveControlText(activeKeys), [activeKeys]);
  const autoAimTelemetry = simMasterRuntime.session.getAutoAimTelemetry();
  const autoAimLocked = Boolean(autoAimTelemetry?.locked);

  return (
    <div className="fixed inset-0 z-0 bg-[#05080d] overflow-hidden select-none">
      <canvas
        ref={canvasRef}
        data-arena-visual-ready={arenaVisualReady ? 'true' : 'false'}
        className={`block w-full h-full transition-opacity duration-300 ease-out ${
          arenaVisualReady ? 'opacity-100' : 'opacity-0'
        } ${isArenaScreen ? 'cursor-crosshair' : 'pointer-events-none'}`}
        onClick={() => { if (isArenaScreen && !anyModalOpen && !showTouchControls) inputAdapter.requestPointerLock(); }}
      />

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
                ? { locked: true, targetRobotId: autoAimTelemetry.lockedTargetId ?? undefined, distanceM: autoAimTelemetry.distanceM ?? undefined }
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
            onRefereeAction={canManageRoom ? (a, t, v) => { useAppStore.getState().commands.applyRefereeCommand?.(a, t, v); pushNotice(`裁判指令已执行: ${a}`, 'info'); } : undefined}
            onScoreEdit={canManageRoom ? (t, v) => { useAppStore.getState().commands.editScoreboardField?.(t, t.startsWith('blue') ? 'blue' : t.startsWith('red') ? 'red' : 'neutral', v); } : undefined}
            onSelectPracticeRune={(large) => { simMasterRuntime.session.selectPracticeRune(large); pushNotice(`能量机关练习模式切换为 ${large ? '大能量机关' : '小能量机关'}`, 'info'); }}
            onAttachRobot={(id) => { simMasterRuntime.session.setObservedRobotId(id); if (cameraMode === 3) handleSelectCameraMode(2); pushNotice(`已切换观战视角至 #${id}`, 'info'); }}
            onMinimapPing={handleMinimapPing}
            onSupplyModalChange={setSupplyModal}
            onToggleAimbotPreview={handleToggleAimbotPreview}
            onRematch={() => { void simMasterRuntime.session.startArena(arenaId, venueId, selectedProfileId, isSpectator ? 0 : selectedRobotId); pushNotice('已重新开始本局仿真', 'success'); }}
            onReturnToLobby={() => useAppStore.getState().commands.leaveToMenu?.()}
            topLeftSlot={<HudRoomPanel inline hostMigration={hudHostMigration} localConnectionPath={simMasterRuntime.multiplayer.getSnapshot().localConnectionPath} />}
            rightDockSlot={
              canManageRoom ? (
                <HudConsole
                  defaultCollapsed={false}
                  onRefereeCommand={(a, t, v) => { useAppStore.getState().commands.applyRefereeCommand?.(a, t, v); pushNotice(`已执行裁判操作：${a}`, 'info'); }}
                  onPropsPatch={(p) => useAppStore.getState().commands.applyPropOverride?.(p)}
                  onLocateProp={(prop, team) => useAppStore.getState().commands.locatePropCamera?.(prop, team)}
                  onLaunchDart={(team, target) => useAppStore.getState().commands.launchDartTest?.(team, target)}
                />
              ) : undefined
            }
            rightDockBottomSlot={
              <OfficialMouseInputStrip
                leftHeld={mouseInput.left} rightHeld={mouseInput.right} middleHeld={mouseInput.middle}
                pointerCaptured={pointerCaptured} autoAimLocked={autoAimLocked}
                autoAimTargetLabel={autoAimLocked && autoAimTelemetry?.lockedTargetId ? `#${autoAimTelemetry.lockedTargetId}` : undefined}
                controlText={activeControlText}
              />
            }
          />

          <GlobalTopChromeView
            showRobotPill
            onOpenPlayerSettings={() => useAppStore.getState().toggleOverlay('playerSettings')}
            onRobotAction={handlePlayerAction}
            onDirectParamsChange={(patch) => simMasterRuntime.session.setRobotParameters(patch)}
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
              onOpenVt13={() => { const st = useAppStore.getState(); if (st.controlSource === 'mcu') st.toggleOverlay('vt13'); }}
              onToggleFullscreen={togglePlatformFullscreen}
              onOpenMenu={() => useAppStore.getState().toggleOverlay('settings')}
            />
          </div>

          <PlayerSettingsPanelView
            isOpen={openOverlays.playerSettings}
            onClose={() => useAppStore.getState().closeOverlay('playerSettings')}
            onApply={handleApplyPlayerConfig}
          />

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
