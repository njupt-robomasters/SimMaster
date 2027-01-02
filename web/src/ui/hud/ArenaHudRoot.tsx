import { useCallback, useRef, useState, type CSSProperties, type Ref } from 'react';
import { MatchStage } from '@/contracts';
import { isHeavyId } from '@/sim/launcherSettings';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import { HandheldToolbar } from '@/ui/handheld/HandheldToolbar';
import { HandheldExitConfirm, HandheldReferee } from '@/ui/handheld/HandheldPanels';
import { HandheldScoreSheet } from '@/ui/handheld/HandheldScoreSheet';
import type { HandheldNavigation } from '@/ui/handheld/useHandheldNavigation';
import { useLiveAutoAimFovPreview } from './reticle/useLiveAutoAimFovPreview';
import type { ArenaHudRootProps } from './hudTypes';
import { resolveHudPenalty, resolveHudSeat } from './arena/arenaHudState';
import { useHudViewport, useMinimapCollapse } from './arena/useHudLayout';
import { useHudSupply } from './arena/useHudSupply';
import { TopScoreboardBar } from './TopScoreboardBar';
import { BottomLeftStatusPanel } from './BottomLeftStatusPanel';
import { HeatReticleCanvas } from './HeatReticleCanvas';
import { CustomUiCanvas } from './CustomUiCanvas';
import { MinimapOverlay } from './MinimapOverlay';
import { PowerRuneAndSupplyOverlays } from './PowerRuneAndSupplyOverlays';
import { SettlementOverlay } from './SettlementOverlay';
import { OfficialHitFeedbackOverlay } from './OfficialHitFeedbackOverlay';
import { MatchStartOverlay } from './MatchStartOverlay';
import { PenaltyScreen } from './PenaltyScreen';
import { OfficialAuxPanelsHost } from './overlays/OfficialAuxPanelsHost';
import { BigMapOverlay } from './overlays/BigMapOverlay';
import { UnderGoldCaptureBanners } from './overlays/UnderGoldCaptureBanners';
import { DeliveryCountdownBanner } from './overlays/DeliveryCountdownBanner';
import { UnderGoldToastHost } from './overlays/UnderGoldToastHost';

export type ExtendedArenaHudRootProps = ArenaHudRootProps & {
  /** Phone controls are laid out in viewport pixels. The renderer and referee data remain shared. */
  handheld?: HandheldNavigation | null;
  /** Explicitly indicates Spectator mode (hides local robot HP/module bar, enables roster card selection box). */
  isSpectator?: boolean;
  /** Toggle official 0x0301 Custom UI layer visibility from the P-key Settings modal. */
  showCustomUi?: boolean;
  /** Whether the local robot supercapacitor bar & joule readout are enabled. */
  superCapEnabled?: boolean;
  /** Whether chassis power limiting is active (false when unlimited power is enabled). */
  powerLimitEnabled?: boolean;
  /** Opens the P-key Login & Settings modal from the Spectator login prompt. */
  onOpenPlayerSettings?: () => void;
  /** Notifies parent viewport whenever the interactive `M` Big Map opens or closes. */
  onBigMapOpenChange?: (open: boolean) => void;
  /** Optional imperative handle to toggle the `M` tactical big map (used by ControlHintStrip without synthetic DOM events). */
  toggleBigMapRef?: Ref<() => void>;
};

/**
 * Composite 2027 Official Arena HUD shell mounted cleanly over the 3D viewport.
 * Uses continuous 1920x1080 uniform scaling (`clamp(min(w/1920, h/1080), 0.5, 2.0)`)
 * across all HUD clusters so 1280x720 and 1920x1080 match native proportions with zero overlap.
 */
export function ArenaHudRoot({
  handheld,
  snapshot,
  viewerTeam,
  localRobotId,
  attachedRobotId = null,
  isSpectator,
  showCustomUi: allowCustomUi = true,
  onOpenPlayerSettings,
  onBigMapOpenChange,
  toggleBigMapRef: externalToggleBigMapRef,
  cameraMode,
  renderStats,
  perf,
  rttMs,
  assistInfoEnhanced = true,
  minimapRobots = [],
  observerPose,
  minimapPings = [],
  showCrosshair = true,
  previewAimbotCamera = false,
  aimbotExposureEv = -3.0,
  aimbotExposureMs,
  hitMarker = null,
  mouseInput,
  notices = [],
  robotNotices = [],
  membersByRobotId,
  powerRuneHoldProgress,
  largeRuneDetails,
  pendingDelivery = null,
  activeSupplyModal: controlledSupplyModal,
  outOfCombatSeconds = 0,
  bufferEnergyJ,
  superCapCapacityJ,
  superCapEnabled,
  powerLimitEnabled,
  moduleLinks,
  canManageRoom = true,
  isMultiplayer = false,
  showMinimap = true,
  onShowMinimapChange,
  showMouseStrip = true,
  showTopRightStats = true,
  defaultMinimapCollapsed = false,
  defaultTopBarCollapsed = false,
  penaltyState,
  controlZones,
  settlementStageOverride,
  onPlayerAction,
  onRefereeAction,
  onScoreEdit,
  onMemberAction,
  onSelectPracticeRune,
  onAttachRobot,
  onMinimapPing,
  onTacticalMove,
  onSupplyModalChange,
  onRematch,
  onReturnToLobby,
  onCloseSettlement,
  topLeftSlot,
  rightDockSlot,
  rightDockBottomSlot,
  resolveRobotSnapshot,
}: ExtendedArenaHudRootProps) {
  const { t, language } = useI18n();
  const { hudScale, maskScale } = useHudViewport();
  const liveFovPreview = useLiveAutoAimFovPreview();
  const hideInlineArenaToasts = useAppStore(
    (s) => s.openOverlays.settings || s.openOverlays.identityModal,
  );
  const [topBarCollapsed, setTopBarCollapsed] = useState(defaultTopBarCollapsed);
  const [rightColumnCollapsed, setRightColumnCollapsed] = useState(false);
  const internalToggleBigMapRef = useRef<(() => void) | null>(null);
  const resolvedToggleBigMapRef = externalToggleBigMapRef ?? internalToggleBigMapRef;
  const handleToggleTopBar = useCallback(() => setTopBarCollapsed((v) => !v), []);
  const handleToggleBigMap = useCallback(() => {
    if (typeof resolvedToggleBigMapRef === 'function') return;
    resolvedToggleBigMapRef.current?.();
  }, [resolvedToggleBigMapRef]);
  const { isMinimapCollapsed, handleMinimapCollapsedChange } =
    useMinimapCollapse(showMinimap, defaultMinimapCollapsed, onShowMinimapChange);

  const {
    resolvedIsSpectator, mapTeam, possessedRobot, localRobot, activePlayerRobot, isPossessedBlue, focusRobotId,
  } = resolveHudSeat(snapshot, { viewerTeam, isSpectator, localRobotId, attachedRobotId }, resolveRobotSnapshot);
  const { resolvedPenalty, mask, competitionBlocked } =
    resolveHudPenalty(snapshot.stage, localRobot, resolvedIsSpectator, penaltyState);
  const showBothTeams = resolvedIsSpectator || assistInfoEnhanced;
  const showRightDock = !handheld && (!competitionBlocked || (canManageRoom && Boolean(rightDockSlot)));
  const dockLabel = competitionBlocked
    ? (language === 'en-US' ? 'Toggle side panel' : '展开 / 收起右侧面板')
    : t('hud.ToggleMatchPanelAndMinimap');

  const isLocalHeavy = Boolean(activePlayerRobot && isHeavyId(activePlayerRobot.robotId));
  const { activeSupplyModal, setSupplyModal } = useHudSupply(
    snapshot,
    localRobot,
    isLocalHeavy,
    competitionBlocked,
    { activeSupplyModal: controlledSupplyModal, onSupplyModalChange },
  );
  const isFpv = cameraMode === 1;
  const showCustomUi = Boolean(
    allowCustomUi &&
      isFpv &&
      possessedRobot !== undefined &&
      snapshot.customUiGraphics.length > 0,
  );

  const showReticle = Boolean(
    isFpv &&
      possessedRobot !== undefined &&
      (showCrosshair || possessedRobot.isHeatLocked),
  );
  return (
    <div
      className={`pointer-events-none fixed inset-0 select-none overflow-hidden text-slate-100 ${
        handheld && liveFovPreview !== null ? 'z-[75]' : handheld ? 'z-30' : 'z-20'
      }`}
      data-arena-hud-root
      data-handheld-hud={Boolean(handheld) || undefined}
      style={competitionBlocked && showRightDock ? { '--player-mask-scale': maskScale } as CSSProperties : undefined}
      data-competition-mask={mask ?? undefined}
      data-hud-scale={hudScale.toFixed(3)}
    >
      <PenaltyScreen penalty={resolvedPenalty} language={language} />
      {/* Keep mounted across yellow-card/respawn transitions so damageBreakdown baseline never resets and causes a ghost flash */}
      <OfficialHitFeedbackOverlay
        hitMarker={hitMarker}
        robotId={activePlayerRobot?.robotId ?? null}
        hp={activePlayerRobot?.hp}
        maxHp={activePlayerRobot?.maxHp}
        isAlive={activePlayerRobot?.isAlive}
        damageBreakdown={activePlayerRobot?.damageBreakdown}
        isSpectator={resolvedIsSpectator}
        isSettlement={snapshot.stage === MatchStage.Settlement}
        blocked={competitionBlocked}
      />
      {!competitionBlocked && (
        <>
          {/* FPV Heat Reticle + Aimbot Preview */}
          <HeatReticleCanvas
            robot={possessedRobot}
            muzzleSpeedMps={snapshot.muzzleSpeedMps}
            visible={showReticle}
            previewAimbotCamera={previewAimbotCamera}
            aimbotExposureEv={aimbotExposureEv}
            aimbotExposureMs={aimbotExposureMs}
            isMatchFinished={snapshot.stage === MatchStage.Settlement}
          />

          {/* Official 0x0301 MCU Custom UI Layer (FPV + possessed robot only) */}
          <CustomUiCanvas
            graphics={snapshot.customUiGraphics}
            visible={showCustomUi}
            isBlueTeam={isPossessedBlue}
          />

          {/* 15s Self-Check & 5-4-3-2-1-Start Overlay */}
          <MatchStartOverlay snapshot={snapshot} viewerTeam={viewerTeam} />
        </>
      )}

      {handheld?.visible && !handheld.page && (
        <HandheldToolbar
          navigation={handheld}
          snapshot={snapshot}
          viewerTeam={mapTeam}
          robot={activePlayerRobot?.team === mapTeam ? activePlayerRobot : undefined}
          showBothTeams={showBothTeams}
          onOpenPlayerSettings={onOpenPlayerSettings}
          onSupplyModalChange={setSupplyModal}
        />
      )}
      {handheld?.page === 'exit' && (
        <HandheldExitConfirm onClose={handheld.close} onReturnToLobby={onReturnToLobby} />
      )}
      {handheld?.page === 'referee' && canManageRoom && (
        <HandheldReferee onClose={handheld.close}>{rightDockSlot}</HandheldReferee>
      )}
      {handheld?.page === 'score' && !competitionBlocked && (
        <HandheldScoreSheet snapshot={snapshot} viewerTeam={mapTeam} localRobotId={localRobotId}
          attachedRobotId={attachedRobotId} membersByRobotId={membersByRobotId} showBothTeams={showBothTeams}
          notices={notices} onAttachRobot={resolvedIsSpectator ? onAttachRobot : undefined} onClose={handheld.close} />
      )}
      {handheld?.page === 'map' && !competitionBlocked && (
        <BigMapOverlay handheld snapshot={snapshot} viewerTeam={mapTeam} assistInfoEnhanced={assistInfoEnhanced}
          robots={minimapRobots} observerPose={observerPose} pings={minimapPings} controlZones={controlZones}
          onMinimapPing={onMinimapPing} onTacticalMove={onTacticalMove} onClose={handheld.close} />
      )}

      {/* Top Official 2027 Scoreboard + Roster Strips + Hover/Context/Value Editors + 3V3 ControlZones */}
      {!handheld && <TopScoreboardBar
        isSpectator={resolvedIsSpectator}
        controlsOnly={competitionBlocked}
        snapshot={snapshot}
        viewerTeam={viewerTeam}
        localRobotId={resolvedIsSpectator ? null : localRobotId}
        attachedRobotId={resolvedIsSpectator ? attachedRobotId : null}
        renderStats={renderStats}
        perf={perf}
        rttMs={rttMs}
        membersByRobotId={membersByRobotId}
        collapsed={topBarCollapsed}
        onToggleCollapse={handleToggleTopBar}
        onAttachRobot={resolvedIsSpectator ? onAttachRobot : undefined}
        onRefereeAction={onRefereeAction}
        onScoreEdit={onScoreEdit}
        onMemberAction={onMemberAction}
        canManageRoom={canManageRoom}
        topLeftSlot={topLeftSlot}
        assistInfoEnhanced={assistInfoEnhanced}
        showTopRightStats={showTopRightStats}
        hudScale={hudScale}
        controlZones={controlZones}
      />}

      {/* Bottom-Left SYS/BOT Feeds + Circular Buffs + Portrait/EXP Badge + Connector + Energy + 11-Item LEDs */}
      {!handheld && !competitionBlocked && (
        <BottomLeftStatusPanel
          robot={resolvedIsSpectator ? undefined : possessedRobot}
          snapshot={snapshot}
          isSpectator={resolvedIsSpectator}
          notices={notices}
          robotNotices={robotNotices}
          outOfCombatSeconds={outOfCombatSeconds}
          bufferEnergyJ={bufferEnergyJ}
          superCapCapacityJ={superCapCapacityJ}
          superCapEnabled={superCapEnabled}
          powerLimitEnabled={powerLimitEnabled}
          moduleLinks={moduleLinks}
          hudScale={hudScale}
        />
      )}

      {/* Official Right-Edge Centered Collapse/Expand Tab (native OfficialArenaHudView.axaml:73-86 parity) */}
      {showRightDock && (
        <button
          type="button"
          onClick={() => setRightColumnCollapsed((prev) => !prev)}
          title={dockLabel}
          aria-label={dockLabel}
          aria-expanded={!rightColumnCollapsed}
          data-right-edge-collapse-tab
          style={{
            position: 'fixed',
            right: 2,
            top: '50%',
            transform: `translateY(-50%) scale(${hudScale})`,
            transformOrigin: 'right center',
            zIndex: 25,
          }}
          className="pointer-events-auto flex h-[46px] w-[22px] items-center justify-center rounded-l-[4px] rounded-r-none border border-r-0 border-[#7D94AE]/35 bg-[#141A24]/60 p-0 text-[13px] font-bold text-[#DCE8F5] transition-colors hover:border-[#00DBFF]/70 hover:bg-[#141A24]/90 hover:text-white cursor-pointer"
        >
          {rightColumnCollapsed ? '«' : '»'}
        </button>
      )}

      {/* Bottom-Right Dock: keep mounted when right column collapses so decoded minimap bitmaps & console state persist. */}
      {showRightDock && (
        <MinimapOverlay
          snapshot={snapshot}
          viewerTeam={mapTeam}
          assistInfoEnhanced={assistInfoEnhanced}
          controlsOnly={competitionBlocked}
          dockHidden={rightColumnCollapsed}
          robots={minimapRobots}
          observerPose={observerPose}
          pings={minimapPings}
          collapsed={isMinimapCollapsed}
          defaultCollapsed={defaultMinimapCollapsed}
          onCollapsedChange={handleMinimapCollapsedChange}
          onPing={onMinimapPing}
          onToggleBigMap={handleToggleBigMap}
          onTacticalMove={onTacticalMove}
          controlZones={controlZones}
          rightDockSlot={rightDockSlot}
          bottomDockSlot={rightDockBottomSlot}
          mouseInput={mouseInput}
          showMouseStrip={showMouseStrip}
          hudScale={hudScale}
        />
      )}

      {/* Unified Zero-Overlap Under-Gold Vertical Stack: Capture Banners -> 6s Delivery Countdown -> 4-Color Toasts */}
      {!competitionBlocked && (!handheld || (handheld.visible && !handheld.page)) && (
        <div
          className={`pointer-events-none fixed left-1/2 z-[25] flex flex-col items-center gap-2 ${handheld ? 'hh-feed' : 'max-[960px]:mt-12'}`}
          style={{
            top: handheld ? 'calc(env(safe-area-inset-top, 0px) + 54px)' : Math.round((topBarCollapsed ? 52 : 192) * hudScale),
            transform: `translateX(-50%) scale(${handheld ? 0.8 : hudScale})`,
            transformOrigin: 'top center',
          }}
          data-under-gold-stack="true"
        >
          <UnderGoldCaptureBanners
            snapshot={snapshot}
            focusRobotId={focusRobotId}
            hudScale={hudScale}
            topBarCollapsed={topBarCollapsed}
            showControlZones={Boolean(handheld) || topBarCollapsed}
            embeddedInStack
          />
          {pendingDelivery && pendingDelivery.remainingSeconds > 0 && (
            <DeliveryCountdownBanner
              delivery={pendingDelivery}
              compactLanguage={handheld ? language : undefined}
              hudScale={hudScale}
              embeddedInStack
            />
          )}
          {!hideInlineArenaToasts && <UnderGoldToastHost embeddedInStack hudScale={hudScale} />}
        </div>
      )}

      {/* Power Rune F-key Hold & 5-Group Large Rune Table + O/H/Respawn Modals */}
      {(mask === null || mask === 'respawn') && (
        <PowerRuneAndSupplyOverlays
          key={handheld && mask === 'respawn' && (!handheld.visible || handheld.page) ? 'covered' : 'arena'}
          handheld={Boolean(handheld)}
          runePanelOpen={handheld?.page === 'rune'}
          onCloseRunePanel={handheld?.close}
          snapshot={snapshot}
          robot={activePlayerRobot}
          viewerTeam={mapTeam}
          externalHoldProgress={powerRuneHoldProgress}
          largeRuneDetails={largeRuneDetails}
          activeModal={competitionBlocked ? 'none' : activeSupplyModal}
          onModalChange={setSupplyModal}
          pendingDelivery={pendingDelivery}
          renderDeliveryBanner={false}
          outOfCombatSeconds={outOfCombatSeconds}
          onPlayerAction={onPlayerAction}
          onSelectPracticeRune={onSelectPracticeRune}
          hudScale={hudScale}
        />
      )}

      {/* Official Auxiliary Panels Host (Hold Tab / ~ / F12 & Toggle/Hold M Big Map) */}
      {!handheld && <OfficialAuxPanelsHost
        snapshot={snapshot}
        localRobot={activePlayerRobot}
        isSpectator={resolvedIsSpectator}
        disabled={competitionBlocked || activeSupplyModal !== 'none'}
        hudScale={hudScale}
        viewerTeam={mapTeam}
        assistInfoEnhanced={assistInfoEnhanced}
        minimapRobots={minimapRobots}
        observerPose={observerPose}
        minimapPings={minimapPings}
        controlZones={controlZones}
        onMinimapPing={onMinimapPing}
        onTacticalMove={onTacticalMove}
        onBigMapOpenChange={onBigMapOpenChange}
        toggleBigMapRef={resolvedToggleBigMapRef}
      />}

      {/* Official 2-Stage Match Settlement Burst & Stats Breakdown Card */}
      <SettlementOverlay
        handheld={Boolean(handheld)}
        snapshot={snapshot}
        viewerTeam={viewerTeam}
        stageOverride={settlementStageOverride}
        canManageRoom={canManageRoom}
        isMultiplayer={isMultiplayer}
        onRematch={canManageRoom ? onRematch : undefined}
        onClose={onCloseSettlement}
        onReturnToLobby={onReturnToLobby}
      />
    </div>
  );
}
