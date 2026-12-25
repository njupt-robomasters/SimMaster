import React, { useState } from 'react';
import { MatchStage } from '@/contracts';
import type { ArenaHudRootProps, SupplyModalMode } from './hudTypes';
import { TopScoreboardBar } from './TopScoreboardBar';
import { BottomLeftStatusPanel } from './BottomLeftStatusPanel';
import { HeatReticleCanvas } from './HeatReticleCanvas';
import { CustomUiCanvas } from './CustomUiCanvas';
import { OfficialMinimapCanvas } from './OfficialMinimapCanvas';
import { PowerRuneAndSupplyOverlays } from './PowerRuneAndSupplyOverlays';
import { SettlementOverlay } from './SettlementOverlay';

/**
 * Composite 2027 Official Arena HUD shell mounted cleanly over the 3D viewport.
 * Outer shell stays `pointer-events-none` so camera look/drag & canvas controls
 * pass through unobstructed; only interactive buttons/modals/minimap opt in.
 */
export function ArenaHudRoot({
  snapshot,
  viewerTeam,
  localRobotId,
  attachedRobotId = null,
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
  membersByRobotId,
  powerRuneHoldProgress,
  pendingDelivery = null,
  activeSupplyModal: controlledSupplyModal,
  teamAmmoQuotaTotal = 1000,
  teamAmmoQuotaUsed,
  outOfCombatSeconds = 0,
  moduleLinks,
  defaultMinimapCollapsed = false,
  defaultTopBarCollapsed = false,
  settlementStageOverride,
  onPlayerAction,
  onAttachRobot,
  onMinimapPing,
  onSupplyModalChange,
  onQuickKeyAction,
  onRematch,
  onReturnToLobby,
  topLeftSlot,
  rightDockSlot,
  resolveRobotSnapshot,
}: ArenaHudRootProps) {
  const [topBarCollapsed, setTopBarCollapsed] = useState(defaultTopBarCollapsed);
  const [internalSupplyModal, setInternalSupplyModal] = useState<SupplyModalMode>('none');

  const activeSupplyModal = controlledSupplyModal ?? internalSupplyModal;
  const setSupplyModal = (next: SupplyModalMode) => {
    if (controlledSupplyModal === undefined) setInternalSupplyModal(next);
    onSupplyModalChange?.(next);
  };

  const possessedRobotId = localRobotId ?? attachedRobotId;
  const lookupRobot = (id: number | null) => {
    if (id === null) return undefined;
    return resolveRobotSnapshot?.(id) ?? snapshot.robots.find((r) => r.robotId === id);
  };
  const possessedRobot = lookupRobot(possessedRobotId);
  const localRobot = lookupRobot(localRobotId);

  const isFpv = cameraMode === 2;
  const isPossessedBlue =
    possessedRobot !== undefined
      ? possessedRobot.team === 'blue'
      : viewerTeam === 'blue';

  // Official 0x0301 Custom UI is rendered strictly in FPV for the possessed local robot
  const showCustomUi = Boolean(
    isFpv &&
      localRobotId !== null &&
      localRobot !== undefined &&
      snapshot.customUiGraphics.length > 0,
  );

  // FPV Heat Reticle (also renders low-exposure aimbot frame badge when previewing)
  const showReticle = Boolean(
    isFpv &&
      possessedRobot !== undefined &&
      (showCrosshair || possessedRobot.isHeatLocked),
  );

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
    >
      {/* FPV Heat Reticle + Auto-aim Bracket + Hitmarker + Aimbot Preview Badge */}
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

      {/* Top Official 2027 Scoreboard + Render Backend Badge + Roster Strips + Notice Ticker */}
      <TopScoreboardBar
        snapshot={snapshot}
        viewerTeam={viewerTeam}
        attachedRobotId={attachedRobotId}
        renderStats={renderStats}
        perf={perf}
        rttMs={rttMs}
        notices={notices}
        membersByRobotId={membersByRobotId}
        collapsed={topBarCollapsed}
        onToggleCollapse={() => setTopBarCollapsed((v) => !v)}
        onAttachRobot={onAttachRobot}
        topLeftSlot={topLeftSlot}
        showEnemyInfo={minimapVisibility === 2}
      />

      {/* Bottom-Left Robot Portrait/HP/Energy/Supercap/ChassisCut/LEDs/Keycaps/Mouse Strip */}
      <BottomLeftStatusPanel
        robot={possessedRobot}
        snapshot={snapshot}
        activeKeys={activeKeys}
        mouseInput={mouseInput}
        moduleLinks={moduleLinks}
        onQuickKeyAction={handleQuickKey}
      />

      {/* Bottom-Right Official Minimap + Tactical Ping + Optional Referee/Props Dock */}
      <OfficialMinimapCanvas
        snapshot={snapshot}
        viewerTeam={viewerTeam}
        minimapVisibility={minimapVisibility}
        robots={minimapRobots}
        spottedRobotIds={spottedRobotIds}
        observerPose={observerPose}
        pings={minimapPings}
        defaultCollapsed={defaultMinimapCollapsed}
        onPing={onMinimapPing}
        rightDockSlot={rightDockSlot}
      />

      {/* Power Rune F-key Hold Ring + O/H/F1 Economy & Respawn Modals + 6s Delivery Banner */}
      <PowerRuneAndSupplyOverlays
        snapshot={snapshot}
        robot={localRobot ?? possessedRobot}
        viewerTeam={viewerTeam}
        externalHoldProgress={powerRuneHoldProgress}
        activeModal={activeSupplyModal}
        onModalChange={setSupplyModal}
        pendingDelivery={pendingDelivery}
        teamAmmoQuotaTotal={teamAmmoQuotaTotal}
        teamAmmoQuotaUsed={teamAmmoQuotaUsed}
        outOfCombatSeconds={outOfCombatSeconds}
        onPlayerAction={onPlayerAction}
      />

      {/* Official 2-Stage Match Settlement Animation & Breakdown Card */}
      <SettlementOverlay
        snapshot={snapshot}
        viewerTeam={viewerTeam}
        stageOverride={settlementStageOverride}
        onRematch={onRematch}
        onReturnToLobby={onReturnToLobby}
      />
    </div>
  );
}
