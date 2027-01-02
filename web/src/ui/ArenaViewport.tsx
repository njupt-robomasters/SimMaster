import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { canUseOperatorRune } from '@/app/runtime/PlayerEligibility';
import { derivePenaltyScreenState, playerScreenMask } from '@/app/runtime/PlayerScreen';
import { isMatchCountdown, MatchStage } from '@/contracts';
import { MobileRotationPrompt, useMobileArenaSession } from '@/mobileArena';
import { togglePlatformFullscreen } from '@/app/PlatformShellAdapter';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import { useAppStore } from '@/store';
import { ControlHintStrip } from '@/ui/common';
import { RenderProgressOverlay } from './arena/RenderProgressOverlay';
import { GlobalTopChromeView } from '@/ui/arena/GlobalTopChromeView';
import { HudConsole } from '@/ui/arena/HudConsole';
import { HudRoomPanel } from '@/ui/arena/HudRoomPanel';
import type { HudNoticeEntry } from '@/ui/hud/hudTypes';
import {
  clearCustomUi,
  handlePlayerAction,
  handleToggleAimbotPreview,
  toggleArenaSettings,
  toggleArenaVt13,
  updateDirectParams,
} from './viewport/arenaCommands';
import { ArenaMarkers } from './viewport/ArenaMarkers';
import { ArenaMouseInputStrip } from './viewport/ArenaMouseInputStrip';
import { CollisionDebugOverlay } from './viewport/CollisionDebugOverlay';
import { EjectedPlayerFrame } from './viewport/EjectedPlayerFrame';
import { LiveArenaHud } from './viewport/LiveArenaHud';
import { useHudMembers } from './viewport/useArenaHud';
import { useArenaInput } from './viewport/useArenaInput';
import { useArenaPanels } from './viewport/useArenaPanels';
import { useApplyPlayerConfig, useHudPreferences } from './viewport/usePlayerSettings';
import { useSpectatorCamera } from './viewport/useSpectatorCamera';
import { useViewportRenderer, useViewportVisibility } from './viewport/useViewportRenderer';

export { deriveCanManageRoom, resolveRobotInputCapabilities } from '@/app/ArenaViewportController';
export { derivePenaltyScreenState } from '@/app/runtime/PlayerScreen';
export { canOpenRespawnModal, isRobotOnlineForSpectator } from './viewport/playerView';

const PlayerSettingsPanelView = lazy(() =>
  import('@/ui/arena/PlayerSettingsPanelView').then((m) => ({
    default: m.PlayerSettingsPanelView,
  })),
);

/**
 * Persistent Layer 0 3D Render Viewport & 1:1 Native In-Arena HUD Shell.
 * Root subscribes ONLY to low-frequency/discrete primitives so 25 Hz match telemetry,
 * minimap poses, FPS stats, and high-frequency mouse/keyboard events produce 0 root re-renders.
 */
export function ArenaViewport({ blockingSplash = false, assetProgressVisible = false, roomDialogOpen = false }: {
  blockingSplash?: boolean;
  assetProgressVisible?: boolean;
  roomDialogOpen?: boolean;
}) {
  const isArenaScreen = useAppStore((s) => s.screen === 'arena');
  const { handheld, portrait } = useMobileArenaSession(isArenaScreen);
  const selectedRobotId = useAppStore((s) => s.selectedRobotId);
  const selectedTeam = useAppStore((s) => s.selectedTeam);
  const allowDirectControl = useAppStore((s) => s.lobbyRules.allowDirectControl);
  const allowDebugMode = useAppStore((s) => s.lobbyRules.allowDebugMode);
  const assistInfoEnhanced = useAppStore((s) => s.lobbyRules.assistInfoEnhanced);
  const visibility = useViewportVisibility();
  const { arenaId, keepCanvasOpaque } = visibility;

  const isSpectator = selectedTeam === 'spectator' || selectedRobotId <= 0;

  // Narrow primitive selectors derived from matchSnapshot -> 0 root re-renders on steady-state 25 Hz ticks.
  const snapshotArenaId = useAppStore(
    (s) => (s.matchSnapshot ?? simMasterRuntime.session.getLatestMatchSnapshot()).arenaId,
  );
  const snapshotResetSequence = useAppStore(
    (s) => (s.matchSnapshot ?? simMasterRuntime.session.getLatestMatchSnapshot()).resetSequence,
  );
  const matchStage = useAppStore(
    (s) => (s.matchSnapshot ?? simMasterRuntime.session.getLatestMatchSnapshot()).stage,
  );
  const hasLocalMatchRobot = useAppStore((s) => {
    if (!isArenaScreen || isSpectator) return false;
    const snap = s.matchSnapshot ?? simMasterRuntime.session.getLatestMatchSnapshot();
    return snap.robots.some((r) => r.robotId === selectedRobotId);
  });
  const penaltyKind = useAppStore((s) => {
    if (!isArenaScreen || isSpectator) return null;
    const snap = s.matchSnapshot ?? simMasterRuntime.session.getLatestMatchSnapshot();
    const local = snap.robots.find((r) => r.robotId === selectedRobotId);
    return derivePenaltyScreenState(local)?.kind ?? null;
  });
  const competitionBlocked = useAppStore((s) => {
    if (!isArenaScreen || isSpectator) return false;
    const snap = s.matchSnapshot ?? simMasterRuntime.session.getLatestMatchSnapshot();
    const local = snap.robots.find((r) => r.robotId === selectedRobotId);
    return playerScreenMask(snap.stage, local) !== null;
  });
  const countdownLocked = useAppStore((s) => {
    if (!isArenaScreen || isSpectator) return false;
    const snap = s.matchSnapshot ?? simMasterRuntime.session.getLatestMatchSnapshot();
    return isMatchCountdown(snap);
  });
  const robotActiveOnline = useAppStore((s) => {
    if (!isArenaScreen || isSpectator) return false;
    const snap = s.matchSnapshot ?? simMasterRuntime.session.getLatestMatchSnapshot();
    if (isMatchCountdown(snap) || snap.stage === MatchStage.Settlement) return false;
    const local = snap.robots.find((r) => r.robotId === selectedRobotId);
    if (!local) return true;
    const blocked = playerScreenMask(snap.stage, local) !== null;
    return Boolean(
      local.isOnline &&
      local.isAlive &&
      !local.isRedCardEjected &&
      !blocked &&
      (local.gimbalPowerOn ?? true),
    );
  });

  const playerContext = useMemo(
    () => ({
      isArenaScreen,
      selectedTeam,
      selectedRobotId,
      isSpectator,
      competitionBlocked,
      countdownLocked,
      robotActiveOnline,
    }),
    [isArenaScreen, selectedTeam, selectedRobotId, isSpectator, competitionBlocked, countdownLocked, robotActiveOnline],
  );
  const snapshotMeta = useMemo(
    () => ({ stage: matchStage, arenaId: snapshotArenaId, resetSequence: snapshotResetSequence }),
    [matchStage, snapshotArenaId, snapshotResetSequence],
  );

  const { canManageRoom, membersByRobotId, isMultiplayer } = useHudMembers();
  const { hudUiPrefs, handleHudUiPrefsChange } = useHudPreferences();
  const panels = useArenaPanels(snapshotMeta, playerContext, roomDialogOpen || portrait, handheld);
  const { openOverlays, supplyModal, setSupplyModal, setBigMapOpen, closePanels } = panels;
  const [handheldModalOpen, setHandheldModalOpen] = useState(false);
  const anyModalOpen =
    panels.anyModalOpen ||
    (handheld && handheldModalOpen) ||
    (handheld && matchStage === MatchStage.Settlement);

  const canActivatePowerRune = useAppStore((s) => {
    if (!isArenaScreen || anyModalOpen || isSpectator) return false;
    const snap = s.matchSnapshot ?? simMasterRuntime.session.getLatestMatchSnapshot();
    const local = snap.robots.find((r) => r.robotId === selectedRobotId);
    const runeSides = simMasterRuntime.session.getRefereeEngine().getRuneSides();
    const teamRuneSide = local?.team === 'blue' ? runeSides[1] : runeSides[0];
    return Boolean(
      canUseOperatorRune(snap, local) &&
      teamRuneSide.stage === 0 &&
      teamRuneSide.opportunities >= 1,
    );
  });

  const camera = useSpectatorCamera(isSpectator, membersByRobotId);
  const { cameraMode, handleSelectCameraMode, hasValidSpectatorTarget, spectatorAttachedRobotId } = camera;
  const {
    inputAdapter, inputDisplay, activeRobotCapabilities, isMcuMode, showTouchControls,
  } = useArenaInput({
    player: playerContext,
    camera,
    shortcuts: panels.shortcuts,
    anyModalOpen,
    keepCanvasOpaque,
    keyboardControlSource: hudUiPrefs.keyboardControlSource,
    canActivatePowerRune,
  });

  const liveHudResetRef = useRef<(() => void) | null>(null);
  const livePushNoticeRef = useRef<((message: string, tone?: HudNoticeEntry['tone']) => void) | null>(null);
  const toggleBigMapRef = useRef<(() => void) | null>(null);
  const handleToggleBigMap = useCallback(() => toggleBigMapRef.current?.(), []);
  const pushNotice = useCallback((message: string, tone?: HudNoticeEntry['tone']) => {
    livePushNoticeRef.current?.(message, tone);
  }, []);
  const resetArenaUi = useCallback(() => {
    closePanels();
    liveHudResetRef.current?.();
  }, [closePanels]);

  const {
    viewportRef, freezeCanvasRef, freezeVisible, controllerRef, hitMarker, renderProgress,
    renderQuality, isLocalController,
  } = useViewportRenderer(visibility, inputAdapter, hudUiPrefs.videoOrientation, resetArenaUi);
  const handleApplyPlayerConfig = useApplyPlayerConfig(controllerRef, camera, pushNotice);

  // Sync pointer-capture attribute & cursor class directly on viewportRef without re-rendering ArenaViewport.
  useEffect(() => {
    const applyCursorState = () => {
      const el = viewportRef?.current;
      if (!el) return;
      const captured = inputDisplay.getPointerCaptured();
      if (captured) el.setAttribute('data-pointer-captured', 'true');
      else el.removeAttribute('data-pointer-captured');
      const nativeLocked =
        captured && typeof document !== 'undefined' && document.pointerLockElement !== null;
      el.classList.remove('pointer-events-none', 'cursor-none', 'cursor-grab', 'active:cursor-grabbing', 'cursor-default');
      if (!isArenaScreen || !keepCanvasOpaque) {
        el.classList.add('pointer-events-none');
      } else if (nativeLocked) {
        el.classList.add('cursor-none');
      } else if (captured) {
        el.classList.add('cursor-grab', 'active:cursor-grabbing');
      } else {
        el.classList.add('cursor-default');
      }
    };
    applyCursorState();
    return inputDisplay.subscribePointerCaptured(applyCursorState);
  }, [viewportRef, inputDisplay, isArenaScreen, keepCanvasOpaque]);

  const roomPanel = useMemo(
    () => <HudRoomPanel inline competitionBlocked={competitionBlocked} />,
    [competitionBlocked],
  );
  const refereeConsole = useMemo(
    () =>
      canManageRoom ? (
        <HudConsole
          refereeOnly={competitionBlocked}
          onLocateProp={(prop, team) => useAppStore.getState().commands.locatePropCamera?.(prop, team)}
        />
      ) : undefined,
    [canManageRoom, competitionBlocked],
  );

  const canDriveKbMouse =
    !isSpectator &&
    (cameraMode === 1 || cameraMode === 2) &&
    hudUiPrefs.keyboardControlSource === 'official' &&
    !anyModalOpen &&
    keepCanvasOpaque &&
    robotActiveOnline &&
    (isMcuMode || allowDirectControl);

  const mouseStripSlot = useMemo(
    () => (
      <ArenaMouseInputStrip
        inputDisplay={inputDisplay}
        isArenaScreen={isArenaScreen}
        anyModalOpen={anyModalOpen}
        keepCanvasOpaque={keepCanvasOpaque}
        canDriveKbMouse={canDriveKbMouse}
      />
    ),
    [inputDisplay, isArenaScreen, anyModalOpen, keepCanvasOpaque, canDriveKbMouse],
  );

  const closePlayerSettings = useCallback(
    () => useAppStore.getState().closeOverlay('playerSettings'),
    [],
  );
  const handleSensitivityChange = useCallback(
    (sens: number) => inputAdapter.setOfficialMouseSensitivity(sens),
    [inputAdapter],
  );
  const handlePerformanceChange = useCallback(
    (robotId: number, chassis: Parameters<NonNullable<typeof controllerRef.current>['applyRobotPerformance']>[1], weapon: Parameters<NonNullable<typeof controllerRef.current>['applyRobotPerformance']>[2]) => {
      controllerRef.current?.applyRobotPerformance(robotId, chassis, weapon);
    },
    [controllerRef],
  );

  return (
    <div className="fixed inset-0 z-0 bg-[#05080d] overflow-hidden select-none">
      <div
        ref={viewportRef}
        data-arena-viewport
        data-render-phase={renderProgress?.phase}
        data-render-target={renderProgress?.id}
        data-video-orientation={hudUiPrefs.videoOrientation}
        className={`relative block w-full h-full touch-none ${blockingSplash ? 'transition-none' : 'transition-opacity duration-300 ease-out'} ${
          keepCanvasOpaque ? 'opacity-100' : 'opacity-0'
        } ${!isArenaScreen || !keepCanvasOpaque ? 'pointer-events-none' : 'cursor-default'}`}
      />
      {renderProgress && !blockingSplash && !assetProgressVisible && <RenderProgressOverlay progress={renderProgress} />}
      <canvas
        ref={freezeCanvasRef}
        aria-hidden="true"
        className={`pointer-events-none fixed inset-0 z-[1] block w-full h-full ${
          freezeVisible ? 'opacity-100' : 'opacity-0'
        }`}
      />
      {isArenaScreen && !isSpectator && hasLocalMatchRobot && (
        <EjectedPlayerFrame
          key={`${arenaId}:${selectedRobotId}:${snapshotResetSequence}`}
          source={controllerRef}
          ready={visibility.arenaVisualReady && snapshotArenaId === arenaId}
          ejected={competitionBlocked && penaltyKind === 'red'}
        />
      )}
      {isArenaScreen && !competitionBlocked && (!isMultiplayer || allowDebugMode) && <CollisionDebugOverlay />}
      {isArenaScreen && !handheld && !competitionBlocked && !isSpectator && selectedRobotId > 0 && openOverlays.positionIndicators && (
        <ArenaMarkers
          selectedRobotId={selectedRobotId}
          cameraMode={cameraMode}
          reversed={hudUiPrefs.videoOrientation === 'reversed'}
        />
      )}

      {isArenaScreen && (
        <>
          <LiveArenaHud
            arenaId={arenaId}
            handheld={handheld}
            keepCanvasOpaque={keepCanvasOpaque}
            selectedTeam={selectedTeam}
            selectedRobotId={selectedRobotId}
            isSpectator={isSpectator}
            cameraMode={cameraMode}
            spectatorAttachedRobotId={spectatorAttachedRobotId}
            hudUiPrefs={hudUiPrefs}
            onHudUiPrefsChange={handleHudUiPrefsChange}
            renderQuality={renderQuality}
            hitMarker={hitMarker}
            canManageRoom={canManageRoom}
            membersByRobotId={membersByRobotId}
            isMultiplayer={isMultiplayer}
            isLocalController={isLocalController}
            overlayOpen={panels.overlayOpen}
            anyModalOpen={anyModalOpen}
            supplyModal={supplyModal}
            onSupplyModalChange={setSupplyModal}
            onBigMapOpenChange={setBigMapOpen}
            toggleBigMapRef={toggleBigMapRef}
            onOpenPlayerSettings={panels.openPlayerSettings}
            onAttachRobot={isSpectator ? camera.attachRobot : undefined}
            roomPanel={roomPanel}
            refereeConsole={refereeConsole}
            mouseStripSlot={mouseStripSlot}
            inputAdapter={inputAdapter}
            inputDisplay={inputDisplay}
            activeRobotCapabilities={activeRobotCapabilities}
            showTouchControls={showTouchControls}
            touchEditorOpen={openOverlays.touchEditor}
            onHandheldModalOpenChange={setHandheldModalOpen}
            resetRef={liveHudResetRef}
            pushNoticeRef={livePushNoticeRef}
          />

          {!handheld && !roomDialogOpen && (
            <GlobalTopChromeView
              showRobotPill={!isSpectator && !competitionBlocked}
              onOpenPlayerSettings={panels.togglePlayerSettings}
              onRobotAction={handlePlayerAction}
              onDirectParamsChange={updateDirectParams}
              onToggleAimbotPreview={handleToggleAimbotPreview}
            />
          )}

          {!handheld && !competitionBlocked && (
            <div className="fixed inset-x-0 bottom-0 z-30 pointer-events-auto">
              <ControlHintStrip
                context="arena"
                cameraMode={cameraMode}
                isSpectator={isSpectator}
                hasSpectatorTarget={hasValidSpectatorTarget}
                canJump={activeRobotCapabilities.canJump}
                hasFold={activeRobotCapabilities.hasFold}
                hasLegs={activeRobotCapabilities.hasLegs}
                allowBigMap
                showCameraPills
                allowExtraCameras={assistInfoEnhanced}
                isMcuMode={isMcuMode}
                vt13Open={openOverlays.vt13}
                onSelectCameraMode={handleSelectCameraMode}
                onOpenSupply={panels.shortcuts.onTouchSupply}
                onOpenExchange={panels.shortcuts.onOpenRemoteExchange}
                onToggleBigMap={handleToggleBigMap}
                onNextSpectatorTarget={camera.cycleSpectatorTarget}
                onOpenVt13={toggleArenaVt13}
                onToggleFullscreen={togglePlatformFullscreen}
                onOpenMenu={toggleArenaSettings}
              />
            </div>
          )}

          {!competitionBlocked && openOverlays.playerSettings && (
            <Suspense fallback={null}>
              <PlayerSettingsPanelView
                isOpen={openOverlays.playerSettings}
                onClose={closePlayerSettings}
                onApply={handleApplyPlayerConfig}
                onSensitivityChange={handleSensitivityChange}
                onPerformanceChange={handlePerformanceChange}
                uiPrefs={hudUiPrefs}
                onUiPrefsChange={handleHudUiPrefsChange}
                onClearCustomUi={clearCustomUi}
              />
            </Suspense>
          )}
        </>
      )}
      {portrait && <MobileRotationPrompt />}
    </div>
  );
}
