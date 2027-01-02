import { Suspense, lazy, useCallback, useMemo } from 'react';
import { MatchStage, MinimapVisibilityMode } from '@/contracts';
import { MobileRotationPrompt, useMobileArenaSession } from '@/mobileArena';
import { togglePlatformFullscreen } from '@/app/PlatformShellAdapter';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import { useAppStore } from '@/store';
import { ControlHintStrip } from '@/ui/common';
import { ArenaHudRoot } from '@/ui/hud';
import { RenderProgressOverlay } from './arena/RenderProgressOverlay';
import { GlobalTopChromeView } from '@/ui/arena/GlobalTopChromeView';
import { HudConsole } from '@/ui/arena/HudConsole';
import { HudRoomPanel } from '@/ui/arena/HudRoomPanel';
import { OfficialMouseInputStrip } from '@/ui/arena/OfficialMouseInputStrip';
import { isDrawer } from './handheld/handheldAccess';
import { useHandheldNavigation } from './handheld/useHandheldNavigation';
import {
  clearCustomUi, handleMemberAction, handlePlayerAction, handleRefereeAction, handleRematch,
  handleScoreEdit, handleSelectPracticeRune, handleToggleAimbotPreview, toggleArenaSettings,
  toggleArenaVt13, updateDirectParams,
} from './viewport/arenaCommands';
import { ArenaMarkers } from './viewport/ArenaMarkers';
import { CollisionDebugOverlay } from './viewport/CollisionDebugOverlay';
import { EjectedPlayerFrame } from './viewport/EjectedPlayerFrame';
import { derivePlayerView, deriveRuneView, pendingDeliveryFor } from './viewport/playerView';
import { useArenaMinimap, useHudMembers } from './viewport/useArenaHud';
import { useArenaInput } from './viewport/useArenaInput';
import { useArenaPanels } from './viewport/useArenaPanels';
import { robotNotices, useBattleNotices } from './viewport/useBattleNotices';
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
const MobileTouchControls = lazy(() =>
  import('@/ui/mobile/MobileTouchControls').then((m) => ({
    default: m.MobileTouchControls,
  })),
);
const HandheldDrawer = lazy(() =>
  import('./arena/HandheldDrawers').then((m) => ({ default: m.HandheldDrawer })),
);

/**
 * Persistent Layer 0 3D Render Viewport & 1:1 Native In-Arena HUD Shell.
 * Delegates render backend lifecycle, 60-120 FPS stepping, `maxFps` pacing,
 * and industrial camera streaming to headless `ArenaViewportController`.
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
  const renderStats = useAppStore((s) => s.renderStats);
  const perfStats = useAppStore((s) => s.perfStats);
  const matchSnapshot = useAppStore((s) => s.matchSnapshot);
  const lobbyRules = useAppStore((s) => s.lobbyRules);
  const visibility = useViewportVisibility();
  const { arenaId, keepCanvasOpaque } = visibility;
  const snapshot = matchSnapshot ?? simMasterRuntime.session.getLatestMatchSnapshot();
  const player = derivePlayerView(snapshot, isArenaScreen, selectedTeam, selectedRobotId);
  const { localMatchRobot, isSpectator, competitionBlocked, penaltyState } = player;
  const pendingDelivery = useMemo(() => pendingDeliveryFor(localMatchRobot), [localMatchRobot]);
  const { canManageRoom, membersByRobotId, isMultiplayer } = useHudMembers();
  const { hudUiPrefs, handleHudUiPrefsChange } = useHudPreferences();
  const { notices, pushNotice, clearNotices } = useBattleNotices(snapshot, player);
  const { minimapRobots, observerPose, minimapPings, handleMinimapPing, clearPings } = useArenaMinimap(player);
  const panels = useArenaPanels(snapshot, player, roomDialogOpen || portrait, handheld);
  const { openOverlays, supplyModal, setSupplyModal, setBigMapOpen, closePanels } = panels;
  const phone = useHandheldNavigation(
    handheld, panels.overlayOpen || supplyModal !== 'none',
    snapshot, player, lobbyRules, canManageRoom,
  );
  const anyModalOpen = panels.anyModalOpen || Boolean(phone?.page) ||
    (handheld && snapshot.stage === MatchStage.Settlement);
  const { canActivatePowerRune, largeRuneDetails } = deriveRuneView(
    snapshot, player, anyModalOpen, simMasterRuntime.session.getRefereeEngine().getRuneSides(),
  );
  const camera = useSpectatorCamera(snapshot, isSpectator, membersByRobotId);
  const { cameraMode, handleSelectCameraMode, hasValidSpectatorTarget, spectatorAttachedRobotId } = camera;
  const {
    inputAdapter, activeRobotCapabilities, isMcuMode, mouseInput, pointerCaptured,
    activeKeys, activeControlText, activeTriggerText, runeHoldProgress, showTouchControls,
  } = useArenaInput({
    player, camera, shortcuts: panels.shortcuts, anyModalOpen, keepCanvasOpaque,
    keyboardControlSource: hudUiPrefs.keyboardControlSource, canActivatePowerRune,
  });

  const resetArenaUi = useCallback(() => {
    closePanels();
    clearPings();
    clearNotices();
  }, [closePanels, clearPings, clearNotices]);
  const {
    viewportRef, freezeCanvasRef, freezeVisible, controllerRef, hitMarker, renderProgress,
    renderQuality, isLocalController,
  } = useViewportRenderer(visibility, inputAdapter, hudUiPrefs.videoOrientation, resetArenaUi);
  const handleApplyPlayerConfig = useApplyPlayerConfig(controllerRef, camera, pushNotice);

  const roomPanel = useMemo(() => <HudRoomPanel inline competitionBlocked={competitionBlocked} />, [competitionBlocked]);
  const refereeConsole = useMemo(() => canManageRoom ? (
    <HudConsole refereeOnly={competitionBlocked} onLocateProp={(prop, team) => useAppStore.getState().commands.locatePropCamera?.(prop, team)} />
  ) : undefined, [canManageRoom, competitionBlocked]);
  const autoAimTelemetry = simMasterRuntime.session.getAutoAimTelemetry();
  const autoAimLocked = Boolean(autoAimTelemetry?.locked);
  const nativePointerLocked =
    pointerCaptured &&
    typeof document !== 'undefined' &&
    document.pointerLockElement !== null;
  const canDriveKbMouse =
    !isSpectator &&
    (cameraMode === 1 || cameraMode === 2) &&
    hudUiPrefs.keyboardControlSource === 'official' &&
    !anyModalOpen &&
    keepCanvasOpaque &&
    player.robotActiveOnline &&
    (isMcuMode || lobbyRules.allowDirectControl);

  return (
    <div className="fixed inset-0 z-0 bg-[#05080d] overflow-hidden select-none">
      <div
        ref={viewportRef}
        data-arena-viewport
        data-render-phase={renderProgress?.phase}
        data-render-target={renderProgress?.id}
        data-video-orientation={hudUiPrefs.videoOrientation}
        data-pointer-captured={pointerCaptured ? 'true' : undefined}
        className={`relative block w-full h-full touch-none ${blockingSplash ? 'transition-none' : 'transition-opacity duration-300 ease-out'} ${
          keepCanvasOpaque ? 'opacity-100' : 'opacity-0'
        } ${
          !isArenaScreen || !keepCanvasOpaque
            ? 'pointer-events-none'
            : nativePointerLocked
              ? 'cursor-none'
              : pointerCaptured
                ? 'cursor-grab active:cursor-grabbing'
                : 'cursor-default'
        }`}
      />
      {renderProgress && !blockingSplash && !assetProgressVisible && <RenderProgressOverlay progress={renderProgress} />}
      <canvas
        ref={freezeCanvasRef}
        aria-hidden="true"
        className={`pointer-events-none fixed inset-0 z-[1] block w-full h-full ${
          freezeVisible ? 'opacity-100' : 'opacity-0'
        }`}
      />
      {isArenaScreen && !isSpectator && localMatchRobot && (
        <EjectedPlayerFrame
          key={`${arenaId}:${selectedRobotId}:${snapshot.resetSequence}`}
          source={controllerRef}
          ready={visibility.arenaVisualReady && snapshot.arenaId === arenaId}
          ejected={competitionBlocked && penaltyState?.kind === 'red'}
        />
      )}
      {isArenaScreen && !competitionBlocked && (!isMultiplayer || lobbyRules.allowDebugMode) && <CollisionDebugOverlay />}
      {isArenaScreen && !handheld && !competitionBlocked && !isSpectator && selectedRobotId > 0 && openOverlays.positionIndicators && (
        <ArenaMarkers
          selectedRobotId={selectedRobotId}
          cameraMode={cameraMode}
          reversed={hudUiPrefs.videoOrientation === 'reversed'}
        />
      )}

      {isArenaScreen && (
        <div
          data-arena-hud-ready={snapshot.arenaId === arenaId ? 'true' : 'false'}
          className="relative z-10 opacity-100"
        >
          <ArenaHudRoot
            handheld={phone}
            snapshot={snapshot}
            viewerTeam={selectedTeam}
            isSpectator={isSpectator}
            localRobotId={isSpectator ? null : selectedRobotId}
            attachedRobotId={spectatorAttachedRobotId}
            cameraMode={cameraMode}
            renderStats={renderStats}
            perf={perfStats}
            minimapVisibility={lobbyRules.minimapVisibility}
            showEnemyInfo={lobbyRules.showEnemyInfo}
            minimapRobots={minimapRobots}
            observerPose={observerPose}
            minimapPings={minimapPings}
            showCrosshair={keepCanvasOpaque && cameraMode === 1 && hudUiPrefs.showCrosshair}
            showMinimap={hudUiPrefs.showMinimap}
            onShowMinimapChange={(show) => handleHudUiPrefsChange({ showMinimap: show })}
            showCustomUi={hudUiPrefs.showCustomUi}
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
            outOfCombatSeconds={localMatchRobot?.outOfCombatSeconds ?? 0}
            redOutpostRebuilds={snapshot.redOutpostRebuilds ?? 0}
            blueOutpostRebuilds={snapshot.blueOutpostRebuilds ?? 0}
            activeSupplyModal={supplyModal}
            penaltyState={penaltyState}
            canManageRoom={canManageRoom}
            isMultiplayer={isMultiplayer}
            isLocalController={isLocalController}
            onPlayerAction={handlePlayerAction}
            onOpenPlayerSettings={panels.openPlayerSettings}
            onRefereeAction={canManageRoom || (!isSpectator && snapshot.stage === MatchStage.NotStarted) ? handleRefereeAction : undefined}
            onScoreEdit={canManageRoom ? handleScoreEdit : undefined}
            onMemberAction={canManageRoom ? handleMemberAction : undefined}
            onSelectPracticeRune={handleSelectPracticeRune}
            onAttachRobot={isSpectator ? camera.attachRobot : undefined}
            onMinimapPing={handleMinimapPing}
            onSupplyModalChange={setSupplyModal}
            onBigMapOpenChange={setBigMapOpen}
            onToggleAimbotPreview={handleToggleAimbotPreview}
            onRematch={() => handleRematch(canManageRoom, () => setSupplyModal('none'))}
            onReturnToLobby={() => useAppStore.getState().commands.leaveToMenu?.()}
            topLeftSlot={roomPanel}
            rightDockSlot={refereeConsole}
            rightDockBottomSlot={
              <OfficialMouseInputStrip
                width={400}
                leftHeld={canDriveKbMouse && mouseInput.left}
                rightHeld={canDriveKbMouse && mouseInput.right}
                middleHeld={canDriveKbMouse && mouseInput.middle}
                pointerCaptured={pointerCaptured} autoAimLocked={autoAimLocked}
                autoAimTargetLabel={autoAimLocked && autoAimTelemetry?.lockedTargetId ? `#${autoAimTelemetry.lockedTargetId}` : undefined}
                triggerText={activeTriggerText}
                controlText={canDriveKbMouse ? activeControlText : ''}
              />
            }
          />

          {phone && isDrawer(phone.page) && (
            <Suspense fallback={null}>
              <HandheldDrawer panel={phone.page} onClose={phone.close} competitionBlocked={competitionBlocked}
                onOpenPlayerSettings={panels.openPlayerSettings} onRobotAction={handlePlayerAction}
                onDirectParamsChange={updateDirectParams} onToggleAimbotPreview={handleToggleAimbotPreview} />
            </Suspense>
          )}

          {!handheld && !roomDialogOpen && (
            <GlobalTopChromeView
              showRobotPill={!isSpectator && !competitionBlocked}
              onOpenPlayerSettings={panels.togglePlayerSettings}
              onRobotAction={handlePlayerAction}
              onDirectParamsChange={updateDirectParams}
              onToggleAimbotPreview={handleToggleAimbotPreview}
            />
          )}

          {!handheld && !competitionBlocked && <div className="fixed inset-x-0 bottom-0 z-30 pointer-events-auto">
            <ControlHintStrip
              context="arena" cameraMode={cameraMode} isSpectator={isSpectator}
              hasSpectatorTarget={hasValidSpectatorTarget}
              canJump={activeRobotCapabilities.canJump} hasFold={activeRobotCapabilities.hasFold} hasLegs={activeRobotCapabilities.hasLegs}
              allowBigMap={lobbyRules.minimapVisibility !== MinimapVisibilityMode.Off}
              showCameraPills allowExtraCameras={lobbyRules.allowExtraCameras} isMcuMode={isMcuMode}
              vt13Open={openOverlays.vt13}
              onSelectCameraMode={handleSelectCameraMode}
              onOpenVt13={toggleArenaVt13}
              onToggleFullscreen={togglePlatformFullscreen}
              onOpenMenu={toggleArenaSettings}
            />
          </div>}

          {!competitionBlocked && openOverlays.playerSettings && (
            <Suspense fallback={null}>
              <PlayerSettingsPanelView
                isOpen={openOverlays.playerSettings}
                onClose={() => useAppStore.getState().closeOverlay('playerSettings')}
                onApply={handleApplyPlayerConfig}
                onSensitivityChange={(sens) => inputAdapter.setOfficialMouseSensitivity(sens)}
                onPerformanceChange={(robotId, chassis, weapon) => {
                  controllerRef.current?.applyRobotPerformance(robotId, chassis, weapon);
                }}
                uiPrefs={hudUiPrefs}
                onUiPrefsChange={handleHudUiPrefsChange}
                onClearCustomUi={clearCustomUi}
              />
            </Suspense>
          )}

          {!competitionBlocked && !openOverlays.touchEditor && (handheld ? !anyModalOpen && keepCanvasOpaque : showTouchControls) && (
            <Suspense fallback={null}>
              <MobileTouchControls
                inputAdapter={inputAdapter}
                visible
                handheld={handheld}
                robotCapabilities={handheld ? activeRobotCapabilities : undefined}
                canActivatePowerRune={canActivatePowerRune}
                runeHoldProgress={runeHoldProgress}
                onOpenEditor={() => useAppStore.getState().openOverlay('touchEditor')}
              />
            </Suspense>
          )}
        </div>
      )}
      {portrait && <MobileRotationPrompt />}
    </div>
  );
}
