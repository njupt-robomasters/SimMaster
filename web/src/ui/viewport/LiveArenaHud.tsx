import React, { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useSyncExternalStore } from 'react';
import {
  MatchStage,
  type ArenaId,
  type CameraMode,
  type RenderQualityConfig,
  type RenderStats,
  type SimPerformanceStats,
  type TeamSide,
} from '@/contracts';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import type { InputAdapter, RobotInputCapabilities } from '@/input';
import { useAppStore } from '@/store';
import { ArenaHudRoot } from '@/ui/hud';
import type { ArenaHudMemberInfo, HitMarkerState, HudNoticeEntry, SupplyModalMode } from '@/ui/hud/hudTypes';
import type { OfficialHudUiPrefs } from '@/ui/arena/PlayerSettingsPanelView';
import { isDrawer } from '../handheld/handheldAccess';
import { useHandheldNavigation } from '../handheld/useHandheldNavigation';
import {
  handleMemberAction,
  handlePlayerAction,
  handleRefereeAction,
  handleRematch,
  handleScoreEdit,
  handleSelectPracticeRune,
  handleToggleAimbotPreview,
  updateDirectParams,
} from './arenaCommands';
import type { ArenaInputDisplayStore } from './arenaInputDisplay';
import { derivePlayerView, deriveRuneView, pendingDeliveryFor } from './playerView';
import { useArenaMinimap } from './useArenaHud';
import { robotNotices, useBattleNotices } from './useBattleNotices';

const MobileTouchControls = lazy(() =>
  import('@/ui/mobile/MobileTouchControls').then((m) => ({
    default: m.MobileTouchControls,
  })),
);
const HandheldDrawer = lazy(() =>
  import('../arena/HandheldDrawers').then((m) => ({ default: m.HandheldDrawer })),
);

const IDLE_RENDER_STATS: RenderStats = Object.freeze({
  backendId: 'three-webgpu',
  backendBadge: 'WebGPU',
  gpuName: 'Auto',
  fps: 0,
  frameTimeMs: 0,
  gpuUtilizationPct: null,
  renderWorkMs: null,
  drawCalls: 0,
  triangles: 0,
  activeArenaId: 'rmuc2027_7v7',
});

const IDLE_PERF_STATS: SimPerformanceStats = Object.freeze({
  worldTimeScale: 1,
  localRobotTimeScale: 1,
  physicsStepMs: 0,
  physicsHz: 500,
  isLocalSlowdownActive: false,
  engineBackend: 'mujoco-wasm',
});

export interface LiveArenaHudProps {
  arenaId: ArenaId;
  handheld: boolean;
  keepCanvasOpaque: boolean;
  selectedTeam: TeamSide;
  selectedRobotId: number;
  isSpectator: boolean;
  cameraMode: CameraMode;
  spectatorAttachedRobotId: number | null;
  hudUiPrefs: OfficialHudUiPrefs;
  onHudUiPrefsChange: (patch: Partial<OfficialHudUiPrefs>) => void;
  renderQuality: RenderQualityConfig;
  hitMarker: HitMarkerState | null;
  canManageRoom: boolean;
  membersByRobotId: ReadonlyMap<number, ArenaHudMemberInfo>;
  isMultiplayer: boolean;
  isLocalController: boolean;
  overlayOpen: boolean;
  anyModalOpen: boolean;
  supplyModal: SupplyModalMode;
  onSupplyModalChange: (mode: SupplyModalMode) => void;
  onBigMapOpenChange: (open: boolean) => void;
  toggleBigMapRef?: React.Ref<() => void>;
  onOpenPlayerSettings: () => void;
  onAttachRobot?: (robotId: number) => void;
  roomPanel: React.ReactNode;
  refereeConsole?: React.ReactNode;
  mouseStripSlot: React.ReactNode;
  inputAdapter: InputAdapter;
  inputDisplay: ArenaInputDisplayStore;
  activeRobotCapabilities: RobotInputCapabilities;
  showTouchControls: boolean;
  touchEditorOpen: boolean;
  onHandheldModalOpenChange: (open: boolean) => void;
  resetRef: React.MutableRefObject<(() => void) | null>;
  pushNoticeRef: React.MutableRefObject<((message: string, tone?: HudNoticeEntry['tone']) => void) | null>;
}

/**
 * Isolated 25 Hz HUD consumer subtree.
 * Owns `matchSnapshot`, `minimapRobots`, `useBattleNotices`, `useHandheldNavigation`, and
 * `runeHoldProgress` subscriptions so `ArenaViewport` root stays completely decoupled from
 * high-frequency telemetry and input churn.
 */
export const LiveArenaHud = React.memo(function LiveArenaHud({
  arenaId,
  handheld,
  keepCanvasOpaque,
  selectedTeam,
  selectedRobotId,
  isSpectator,
  cameraMode,
  spectatorAttachedRobotId,
  hudUiPrefs,
  onHudUiPrefsChange,
  renderQuality,
  hitMarker,
  canManageRoom,
  membersByRobotId,
  isMultiplayer,
  isLocalController,
  overlayOpen,
  anyModalOpen,
  supplyModal,
  onSupplyModalChange,
  onBigMapOpenChange,
  toggleBigMapRef,
  onOpenPlayerSettings,
  onAttachRobot,
  roomPanel,
  refereeConsole,
  mouseStripSlot,
  inputAdapter,
  inputDisplay,
  activeRobotCapabilities,
  showTouchControls,
  touchEditorOpen,
  onHandheldModalOpenChange,
  resetRef,
  pushNoticeRef,
}: LiveArenaHudProps) {
  const matchSnapshot = useAppStore((s) => s.matchSnapshot);
  const lobbyRules = useAppStore((s) => s.lobbyRules);
  const vt13RadioOnline = useAppStore((s) => s.controlSource !== 'mcu' || s.vt13State.power);
  const snapshot = matchSnapshot ?? simMasterRuntime.session.getLatestMatchSnapshot();
  const player = derivePlayerView(snapshot, true, selectedTeam, selectedRobotId);
  const { localMatchRobot, competitionBlocked, penaltyState } = player;
  const pendingDelivery = useMemo(() => pendingDeliveryFor(localMatchRobot), [localMatchRobot]);
  const localOnline = Boolean(localMatchRobot?.isOnline);
  const moduleLinks = useMemo(
    () => ({ radio: localOnline && vt13RadioOnline }),
    [localOnline, vt13RadioOnline],
  );

  const { notices, pushNotice, clearNotices } = useBattleNotices(snapshot, player);
  const { minimapRobots, observerPose, minimapPings, handleMinimapPing, clearPings } = useArenaMinimap(player);
  const phone = useHandheldNavigation(
    handheld,
    overlayOpen || supplyModal !== 'none',
    snapshot,
    player,
    lobbyRules,
    canManageRoom,
  );
  const runeHoldProgress = useSyncExternalStore(
    inputDisplay.subscribeRuneHoldProgress,
    inputDisplay.getRuneHoldProgress,
    inputDisplay.getRuneHoldProgress,
  );

  const handheldModalOpen = Boolean(phone?.page);
  useLayoutEffect(() => {
    onHandheldModalOpenChange(handheldModalOpen);
  }, [handheldModalOpen, onHandheldModalOpenChange]);

  useEffect(() => {
    resetRef.current = () => {
      clearPings();
      clearNotices();
    };
    pushNoticeRef.current = pushNotice;
    return () => {
      resetRef.current = null;
      pushNoticeRef.current = null;
    };
  }, [clearPings, clearNotices, pushNotice, resetRef, pushNoticeRef]);

  const { canActivatePowerRune, largeRuneDetails } = deriveRuneView(
    snapshot,
    player,
    anyModalOpen,
    simMasterRuntime.session.getRefereeEngine().getRuneSides(),
  );

  const handleShowMinimapChange = useCallback(
    (show: boolean) => onHudUiPrefsChange({ showMinimap: show }),
    [onHudUiPrefsChange],
  );
  const handleRematchCb = useCallback(
    () => handleRematch(canManageRoom, () => onSupplyModalChange('none')),
    [canManageRoom, onSupplyModalChange],
  );
  const handleReturnToLobby = useCallback(
    () => useAppStore.getState().commands.leaveToMenu?.(),
    [],
  );
  const handleOpenTouchEditor = useCallback(
    () => useAppStore.getState().openOverlay('touchEditor'),
    [],
  );

  const refereeActionHandler =
    canManageRoom || (!isSpectator && snapshot.stage === MatchStage.NotStarted)
      ? handleRefereeAction
      : undefined;

  return (
    <>
      <div
        data-arena-hud-ready={snapshot.arenaId === arenaId ? 'true' : 'false'}
        className="pointer-events-none absolute inset-0"
      >
        <ArenaHudRoot
          handheld={phone}
          snapshot={snapshot}
          viewerTeam={selectedTeam}
          isSpectator={isSpectator}
          localRobotId={isSpectator ? null : selectedRobotId}
          attachedRobotId={spectatorAttachedRobotId}
          cameraMode={cameraMode}
          renderStats={IDLE_RENDER_STATS}
          perf={IDLE_PERF_STATS}
          assistInfoEnhanced={lobbyRules.assistInfoEnhanced}
          minimapRobots={minimapRobots}
          observerPose={observerPose}
          minimapPings={minimapPings}
          showCrosshair={keepCanvasOpaque && cameraMode === 1 && hudUiPrefs.showCrosshair}
          showMinimap={hudUiPrefs.showMinimap}
          onShowMinimapChange={handleShowMinimapChange}
          showCustomUi={hudUiPrefs.showCustomUi}
          showTopRightStats={false}
          showMouseStrip={false}
          previewAimbotCamera={renderQuality.previewAimbotCamera}
          aimbotExposureEv={renderQuality.aimbotImaging.exposureEv}
          aimbotExposureMs={renderQuality.aimbotExposureMs ?? renderQuality.aimbotImaging.exposureMs}
          hitMarker={hitMarker}
          notices={notices}
          robotNotices={robotNotices}
          membersByRobotId={membersByRobotId}
          powerRuneHoldProgress={canActivatePowerRune ? runeHoldProgress : 0}
          largeRuneDetails={largeRuneDetails}
          pendingDelivery={pendingDelivery}
          outOfCombatSeconds={localMatchRobot?.outOfCombatSeconds ?? 0}
          moduleLinks={moduleLinks}
          activeSupplyModal={supplyModal}
          penaltyState={penaltyState}
          canManageRoom={canManageRoom}
          isMultiplayer={isMultiplayer}
          isLocalController={isLocalController}
          onPlayerAction={handlePlayerAction}
          onOpenPlayerSettings={onOpenPlayerSettings}
          onRefereeAction={refereeActionHandler}
          onScoreEdit={canManageRoom ? handleScoreEdit : undefined}
          onMemberAction={canManageRoom ? handleMemberAction : undefined}
          onSelectPracticeRune={handleSelectPracticeRune}
          onAttachRobot={onAttachRobot}
          onMinimapPing={handleMinimapPing}
          onSupplyModalChange={onSupplyModalChange}
          onBigMapOpenChange={onBigMapOpenChange}
          toggleBigMapRef={toggleBigMapRef}
          onToggleAimbotPreview={handleToggleAimbotPreview}
          onRematch={handleRematchCb}
          onReturnToLobby={handleReturnToLobby}
          topLeftSlot={roomPanel}
          rightDockSlot={refereeConsole}
          rightDockBottomSlot={mouseStripSlot}
        />

        {phone && isDrawer(phone.page) && (
          <Suspense fallback={null}>
            <HandheldDrawer
              panel={phone.page}
              onClose={phone.close}
              competitionBlocked={competitionBlocked}
              onOpenPlayerSettings={onOpenPlayerSettings}
              onRobotAction={handlePlayerAction}
              onDirectParamsChange={updateDirectParams}
              onToggleAimbotPreview={handleToggleAimbotPreview}
            />
          </Suspense>
        )}

        {!competitionBlocked && !touchEditorOpen && (handheld ? !anyModalOpen && keepCanvasOpaque : showTouchControls) && (
          <Suspense fallback={null}>
            <MobileTouchControls
              inputAdapter={inputAdapter}
              visible
              handheld={handheld}
              robotCapabilities={handheld ? activeRobotCapabilities : undefined}
              canActivatePowerRune={canActivatePowerRune}
              runeHoldProgress={runeHoldProgress}
              onOpenEditor={handleOpenTouchEditor}
            />
          </Suspense>
        )}
      </div>
    </>
  );
});
