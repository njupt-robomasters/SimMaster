import React, { useEffect, useState } from 'react';
import { MatchStage } from '@/contracts';
import type { ArenaHudRootProps, PenaltyScreenState, SupplyModalMode } from './hudTypes';
import { computeHudScale, getRobotFullLabel, getRobotShortCode } from './hudUtils';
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

function useHudScale(): number {
  const [scale, setScale] = useState<number>(() => {
    if (typeof window === 'undefined') return 1;
    return computeHudScale(window.innerWidth, window.innerHeight);
  });

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const update = () => setScale(computeHudScale(window.innerWidth, window.innerHeight));
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);

  return scale;
}

export type ExtendedArenaHudRootProps = ArenaHudRootProps & {
  /** Explicitly indicates Spectator mode (hides local robot HP/module bar, enables roster card selection box). */
  isSpectator?: boolean;
  /** Toggle official 0x0301 Custom UI layer visibility from the P-key Settings modal. */
  showCustomUi?: boolean;
  /** Opens the P-key Login & Settings modal from the Spectator login prompt. */
  onOpenPlayerSettings?: () => void;
};

/**
 * Composite 2027 Official Arena HUD shell mounted cleanly over the 3D viewport.
 * Uses continuous 1920x1080 uniform scaling (`clamp(min(w/1920, h/1080), 0.5, 2.0)`)
 * across all HUD clusters so 1280x720 and 1920x1080 match native proportions with zero overlap.
 */
export function ArenaHudRoot({
  snapshot,
  viewerTeam,
  localRobotId,
  attachedRobotId = null,
  isSpectator,
  showCustomUi: allowCustomUi = true,
  onOpenPlayerSettings,
  cameraMode,
  renderStats,
  perf,
  rttMs,
  minimapVisibility,
  spottedRobotIds,
  minimapRobots = [],
  observerPose,
  minimapPings = [],
  showCrosshair = true,
  previewAimbotCamera = false,
  aimbotExposureEv = -3.2,
  autoAimLock,
  hitMarker = null,
  activeKeys,
  mouseInput,
  notices = [],
  robotNotices = [],
  membersByRobotId,
  powerRuneHoldProgress,
  largeRuneDetails,
  pendingDelivery = null,
  activeSupplyModal: controlledSupplyModal,
  teamAmmoQuotaTotal = 1000,
  teamAmmoQuotaUsed,
  outOfCombatSeconds = 0,
  bufferEnergyJ,
  superCapCapacityJ,
  moduleLinks,
  canManageRoom = true,
  showMinimap = true,
  showMouseStrip = true,
  showTopRightStats = true,
  defaultMinimapCollapsed = false,
  defaultTopBarCollapsed = false,
  penaltyState,
  controlZones,
  redOutpostRebuilds = 0,
  blueOutpostRebuilds = 0,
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
  onQuickKeyAction,
  onRematch,
  onReturnToLobby,
  onCloseSettlement,
  topLeftSlot,
  rightDockSlot,
  rightDockBottomSlot,
  resolveRobotSnapshot,
}: ExtendedArenaHudRootProps) {
  const hudScale = useHudScale();
  const [topBarCollapsed, setTopBarCollapsed] = useState(defaultTopBarCollapsed);
  const [internalSupplyModal, setInternalSupplyModal] = useState<SupplyModalMode>('none');

  const activeSupplyModal = controlledSupplyModal ?? internalSupplyModal;
  const setSupplyModal = (next: SupplyModalMode) => {
    if (controlledSupplyModal === undefined) setInternalSupplyModal(next);
    onSupplyModalChange?.(next);
  };

  const resolvedIsSpectator = isSpectator ?? (localRobotId === null || viewerTeam === 'spectator');
  const possessedRobotId = resolvedIsSpectator ? attachedRobotId : localRobotId;
  const lookupRobot = (id: number | null) => {
    if (id === null) return undefined;
    return resolveRobotSnapshot?.(id) ?? snapshot.robots.find((r) => r.robotId === id);
  };
  const possessedRobot = lookupRobot(possessedRobotId);
  const localRobot = resolvedIsSpectator ? undefined : lookupRobot(localRobotId);

  const isFpv = cameraMode === 1;
  const isPossessedBlue =
    possessedRobot !== undefined
      ? possessedRobot.team === 'blue'
      : viewerTeam === 'blue';

  // Derive active PenaltyScreen (explicit override OR local robot red-card ejection)
  const resolvedPenalty: PenaltyScreenState | null =
    penaltyState !== undefined
      ? penaltyState
      : localRobot?.isRedCardEjected
        ? {
            kind: 'red',
            offenderLabel: getRobotShortCode(localRobot.robotId),
            robotName: getRobotFullLabel(localRobot.robotId),
            penaltyPercent: 100,
            remainingSeconds: 0,
            yellowCards: localRobot.yellowCards,
          }
        : null;

  const isYellowScreenBlocked = Boolean(
    resolvedPenalty && resolvedPenalty.kind === 'yellow' && resolvedPenalty.remainingSeconds > 0,
  );
  const suppressPlayerHud = isYellowScreenBlocked && !canManageRoom;

  // Official 0x0301 Custom UI is rendered strictly in FPV for the possessed local robot
  const showCustomUi = Boolean(
    allowCustomUi &&
      !resolvedIsSpectator &&
      !isYellowScreenBlocked &&
      isFpv &&
      localRobotId !== null &&
      localRobot !== undefined &&
      snapshot.customUiGraphics.length > 0,
  );

  // FPV Heat Reticle (also renders low-exposure aimbot frame badge when previewing)
  const showReticle = Boolean(
    !isYellowScreenBlocked &&
      isFpv &&
      possessedRobot !== undefined &&
      (showCrosshair || possessedRobot.isHeatLocked),
  );

  // Forward `isSpectator` safely into TopScoreboardBar while guaranteeing logged-in players
  // NEVER display a spectator selection box (`attachedRobotId = null`, click attach disabled).
  const scoreboardSpectatorProp = {
    isSpectator: resolvedIsSpectator,
  } as Partial<React.ComponentProps<typeof TopScoreboardBar>>;

  const handleQuickKey = (code: string) => {
    if (code === 'KeyO') {
      setSupplyModal(activeSupplyModal === 'ammo' ? 'none' : 'ammo');
    } else if (code === 'KeyH') {
      setSupplyModal(activeSupplyModal === 'hp' ? 'none' : 'hp');
    } else if (code === 'F1') {
      setSupplyModal(activeSupplyModal === 'respawn' ? 'none' : 'respawn');
    } else if (code === 'KeyR') {
      onPlayerAction?.('upright-robot');
    }
    onQuickKeyAction?.(code);
  };

  return (
    <div
      className="pointer-events-none fixed inset-0 z-20 select-none overflow-hidden text-slate-100"
      data-arena-hud-root
      data-hud-scale={hudScale.toFixed(3)}
    >
      {/* Official Directional Hit Feedback Overlay (crimson crescent + chevron + edge vignette) */}
      <OfficialHitFeedbackOverlay
        hitMarker={hitMarker}
        blocked={isYellowScreenBlocked}
      />

      {/* FPV Heat Reticle + Auto-aim Diamond/Bracket + Outgoing Hitmarker + Aimbot Preview */}
      <HeatReticleCanvas
        robot={possessedRobot}
        muzzleSpeedMps={snapshot.muzzleSpeedMps}
        visible={showReticle}
        autoAimLock={autoAimLock}
        hitMarker={hitMarker}
        previewAimbotCamera={previewAimbotCamera}
        aimbotExposureEv={aimbotExposureEv}
        isMatchFinished={snapshot.stage === MatchStage.Settlement}
      />

      {/* Official 0x0301 MCU Custom UI Layer (FPV + possessed robot only) */}
      <CustomUiCanvas
        graphics={snapshot.customUiGraphics}
        visible={showCustomUi}
        isBlueTeam={isPossessedBlue}
      />

      {/* Full-Screen Yellow Card 5s Block / Red Card Ejection Screen */}
      <PenaltyScreen penalty={resolvedPenalty} />

      {/* 15s Self-Check & 5-4-3-2-1-Start Overlay */}
      <MatchStartOverlay snapshot={snapshot} viewerTeam={viewerTeam} />

      {!suppressPlayerHud && (
        <>
          {/* Top Official 2027 Scoreboard + Roster Strips + Hover/Context/Value Editors + 3V3 ControlZones */}
          <TopScoreboardBar
            {...scoreboardSpectatorProp}
            snapshot={snapshot}
            viewerTeam={viewerTeam}
            attachedRobotId={resolvedIsSpectator ? attachedRobotId : null}
            renderStats={renderStats}
            perf={perf}
            rttMs={rttMs}
            notices={notices}
            membersByRobotId={membersByRobotId}
            collapsed={topBarCollapsed}
            onToggleCollapse={() => setTopBarCollapsed((v) => !v)}
            onAttachRobot={resolvedIsSpectator ? onAttachRobot : undefined}
            onRefereeAction={onRefereeAction}
            onScoreEdit={onScoreEdit}
            onMemberAction={onMemberAction}
            canManageRoom={canManageRoom}
            topLeftSlot={topLeftSlot}
            showEnemyInfo={minimapVisibility === 2}
            showTopRightStats={showTopRightStats}
            hudScale={hudScale}
            controlZones={controlZones}
            redOutpostRebuilds={redOutpostRebuilds}
            blueOutpostRebuilds={blueOutpostRebuilds}
          />

          {/* Bottom-Left SYS/BOT Feeds + Circular Buffs + Portrait/EXP Badge + Connector + Energy + 11-Item LEDs */}
          <BottomLeftStatusPanel
            robot={resolvedIsSpectator ? undefined : possessedRobot}
            snapshot={snapshot}
            isSpectator={resolvedIsSpectator}
            attachedRobotId={resolvedIsSpectator ? attachedRobotId : null}
            notices={notices}
            robotNotices={robotNotices}
            outOfCombatSeconds={outOfCombatSeconds}
            bufferEnergyJ={bufferEnergyJ}
            superCapCapacityJ={superCapCapacityJ}
            activeKeys={activeKeys}
            mouseInput={mouseInput}
            moduleLinks={moduleLinks}
            onQuickKeyAction={handleQuickKey}
            onOpenLoginPanel={onOpenPlayerSettings}
            hudScale={hudScale}
          />

          {/* Bottom-Right Official Frameless 400x214 Minimap + Optional HudConsole & Mouse Strip */}
          {showMinimap && (
            <MinimapOverlay
              snapshot={snapshot}
              viewerTeam={viewerTeam}
              minimapVisibility={minimapVisibility}
              robots={minimapRobots}
              spottedRobotIds={spottedRobotIds}
              observerPose={observerPose}
              pings={minimapPings}
              defaultCollapsed={defaultMinimapCollapsed}
              onPing={onMinimapPing}
              onTacticalMove={onTacticalMove}
              controlZones={controlZones}
              rightDockSlot={rightDockSlot}
              bottomDockSlot={rightDockBottomSlot}
              mouseInput={mouseInput}
              showMouseStrip={showMouseStrip}
              hudScale={hudScale}
            />
          )}

          {/* Power Rune F-key Hold & 5-Group Large Rune Table + O/H/Respawn Modals + 6s Delivery Banner */}
          <PowerRuneAndSupplyOverlays
            snapshot={snapshot}
            robot={resolvedIsSpectator ? undefined : (localRobot ?? possessedRobot)}
            viewerTeam={resolvedIsSpectator ? 'spectator' : viewerTeam}
            externalHoldProgress={powerRuneHoldProgress}
            largeRuneDetails={largeRuneDetails}
            activeModal={isYellowScreenBlocked ? 'none' : activeSupplyModal}
            onModalChange={setSupplyModal}
            pendingDelivery={pendingDelivery}
            teamAmmoQuotaTotal={teamAmmoQuotaTotal}
            teamAmmoQuotaUsed={teamAmmoQuotaUsed}
            outOfCombatSeconds={outOfCombatSeconds}
            onPlayerAction={onPlayerAction}
            onSelectPracticeRune={onSelectPracticeRune}
            hudScale={hudScale}
          />
        </>
      )}

      {/* Official 2-Stage Match Settlement Burst & Stats Breakdown Card */}
      <SettlementOverlay
        snapshot={snapshot}
        viewerTeam={viewerTeam}
        stageOverride={settlementStageOverride}
        onRematch={onRematch}
        onClose={onCloseSettlement}
        onReturnToLobby={onReturnToLobby}
      />
    </div>
  );
}
