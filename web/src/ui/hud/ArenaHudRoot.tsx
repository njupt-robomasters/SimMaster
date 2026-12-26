import React, { useEffect, useRef, useState } from 'react';
import { MatchStage } from '@/contracts';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import type { ArenaHudRootProps, PenaltyScreenState, SupplyModalMode } from './hudTypes';
import {
  computeHudScale,
  computeImmediateRespawnCost,
  getRobotFullLabel,
  getRobotShortCode,
} from './hudUtils';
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
import { canRobotUseLocalSupplyZone } from './overlays/supplyModalState';
import { UnderGoldCaptureBanners } from './overlays/UnderGoldCaptureBanners';
import { DeliveryCountdownBanner } from './overlays/DeliveryCountdownBanner';
import { UnderGoldToastHost } from './overlays/UnderGoldToastHost';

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
  /** Whether the local robot supercapacitor bar & joule readout are enabled. */
  superCapEnabled?: boolean;
  /** Whether chassis power limiting is active (false when unlimited power is enabled). */
  powerLimitEnabled?: boolean;
  /** Opens the P-key Login & Settings modal from the Spectator login prompt. */
  onOpenPlayerSettings?: () => void;
  /** Notifies parent viewport whenever the interactive `M` Big Map opens or closes. */
  onBigMapOpenChange?: (open: boolean) => void;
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
  onBigMapOpenChange,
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
  aimbotExposureEv = -3.0,
  aimbotExposureMs,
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
  teamAmmoQuotaTotal,
  teamAmmoQuotaUsed,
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
  const { t } = useI18n();
  const hudScale = useHudScale();
  const hideInlineArenaToasts = useAppStore(
    (s) => s.openOverlays.settings || s.openOverlays.identityModal,
  );
  const [topBarCollapsed, setTopBarCollapsed] = useState(defaultTopBarCollapsed);
  const [rightColumnCollapsed, setRightColumnCollapsed] = useState(false);
  const [internalSupplyModal, setInternalSupplyModal] = useState<SupplyModalMode>('none');
  const [localMinimapCollapsed, setLocalMinimapCollapsed] = useState(
    defaultMinimapCollapsed || !showMinimap,
  );
  const prevShowMinimapRef = useRef(showMinimap);
  useEffect(() => {
    if (prevShowMinimapRef.current !== showMinimap) {
      prevShowMinimapRef.current = showMinimap;
      setLocalMinimapCollapsed(!showMinimap);
    }
  }, [showMinimap]);

  const isMinimapCollapsed = onShowMinimapChange ? !showMinimap : localMinimapCollapsed;
  const handleMinimapCollapsedChange = (nextCollapsed: boolean) => {
    if (!onShowMinimapChange) {
      setLocalMinimapCollapsed(nextCollapsed);
    }
    onShowMinimapChange?.(!nextCollapsed);
  };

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
  const activePlayerRobot = resolvedIsSpectator ? undefined : (localRobot ?? possessedRobot);

  const isFpv = cameraMode === 1;
  const isPossessedBlue =
    possessedRobot !== undefined
      ? possessedRobot.team === 'blue'
      : viewerTeam === 'blue';

  // Derive active PenaltyScreen (explicit override OR local robot red-card / yellow-card state)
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
            offenderRobotId: localRobot.robotId,
          }
        : localRobot && (localRobot.screenBlockSeconds ?? 0) > 0
          ? {
              kind: 'yellow',
              offenderLabel:
                localRobot.penaltyOffenderId === 0
                  ? ''
                  : getRobotShortCode(
                      localRobot.penaltyOffenderId && localRobot.penaltyOffenderId > 0
                        ? localRobot.penaltyOffenderId
                        : localRobot.robotId,
                    ),
              robotName: getRobotFullLabel(
                localRobot.penaltyOffenderId && localRobot.penaltyOffenderId > 0
                  ? localRobot.penaltyOffenderId
                  : localRobot.robotId,
              ),
              penaltyPercent:
                localRobot.penaltyPercent && localRobot.penaltyPercent > 0
                  ? Math.round(localRobot.penaltyPercent)
                  : 15,
              remainingSeconds: localRobot.screenBlockSeconds ?? 0,
              yellowCards: localRobot.yellowCards,
              isDual: localRobot.penaltyOffenderId === 0,
              offenderRobotId:
                localRobot.penaltyOffenderId === 0
                  ? 0
                  : localRobot.penaltyOffenderId && localRobot.penaltyOffenderId > 0
                    ? localRobot.penaltyOffenderId
                    : localRobot.robotId,
              isOffender:
                localRobot.penaltyOffenderId !== 0 &&
                (typeof localRobot.penaltyOffenderId !== 'number' ||
                  localRobot.penaltyOffenderId <= 0 ||
                  localRobot.penaltyOffenderId === localRobot.robotId),
              isTeammateOffender:
                typeof localRobot.penaltyOffenderId === 'number' &&
                localRobot.penaltyOffenderId > 0 &&
                localRobot.penaltyOffenderId !== localRobot.robotId,
            }
          : null;

  const isYellowScreenBlocked = Boolean(
    resolvedPenalty && resolvedPenalty.kind === 'yellow' && resolvedPenalty.remainingSeconds > 0,
  );

  // Official 0x0301 Custom UI matches native OfficialArenaHudView._canShowSight:
  // rendered strictly in FPV when not yellow-screen blocked for any possessed/attached robot.
  const showCustomUi = Boolean(
    allowCustomUi &&
      !isYellowScreenBlocked &&
      isFpv &&
      possessedRobot !== undefined &&
      snapshot.customUiGraphics.length > 0,
  );

  // FPV Heat Reticle stays visible above the z-[8] PenaltyScreen mask alongside all player HUD
  const showReticle = Boolean(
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
    if (code === 'KeyO' || code === 'KeyI') {
      const st = useAppStore.getState();
      if (st.openOverlays.playerSettings) {
        st.closeOverlay('playerSettings');
        setSupplyModal('ammo');
      } else {
        setSupplyModal(activeSupplyModal === 'ammo' ? 'none' : 'ammo');
      }
    } else if (code === 'KeyH') {
      const st = useAppStore.getState();
      if (st.openOverlays.playerSettings) {
        st.closeOverlay('playerSettings');
        setSupplyModal('hp');
      } else {
        setSupplyModal(activeSupplyModal === 'hp' ? 'none' : 'hp');
      }
    } else if (code === 'F1') {
      const targetRobot = localRobot ?? possessedRobot;
      const isPractice =
        snapshot.stage === MatchStage.NotStarted ||
        snapshot.stage === MatchStage.Preparation ||
        snapshot.stage === MatchStage.SelfCheck ||
        snapshot.stage === MatchStage.Countdown5s;
      const teamGold = targetRobot?.team === 'blue' ? snapshot.blueGold : snapshot.redGold;
      const canBuyRespawn = Boolean(
        !resolvedIsSpectator &&
          snapshot.arenaId === 'rmuc2027_7v7' &&
          snapshot.stage !== MatchStage.Settlement &&
          snapshot.stage !== MatchStage.Paused &&
          targetRobot &&
          !targetRobot.isAlive &&
          targetRobot.isOnline &&
          !targetRobot.isRedCardEjected &&
          (isPractice || teamGold >= computeImmediateRespawnCost(snapshot.elapsedSeconds, targetRobot.level)),
      );
      if (!canBuyRespawn) return;
      setSupplyModal(activeSupplyModal === 'respawn' ? 'none' : 'respawn');
    } else if (code === 'KeyR') {
      onPlayerAction?.('upright-robot');
    }
    onQuickKeyAction?.(code);
  };

  // Official Heavy (slot #1 重装) I-key opens 42mm supply modal cleanly alongside Infantry O-key,
  // including direct P/H -> I mutual-exclusion modal switching.
  const isLocalHeavy = Boolean(
    !resolvedIsSpectator && (localRobot ?? possessedRobot) && (localRobot ?? possessedRobot)!.robotId % 100 === 1,
  );
  const isLocalDeadOverlay = Boolean(
    !resolvedIsSpectator &&
      localRobot &&
      !localRobot.isAlive &&
      localRobot.isOnline &&
      !localRobot.isRedCardEjected &&
      snapshot.stage !== MatchStage.Settlement,
  );
  useEffect(() => {
    if (
      !isLocalHeavy ||
      isYellowScreenBlocked ||
      isLocalDeadOverlay ||
      snapshot.stage === MatchStage.Settlement ||
      activeSupplyModal === 'ammo'
    ) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.repeat || e.ctrlKey || e.altKey || e.metaKey || e.code !== 'KeyI') return;
      const target = e.target as HTMLElement | null;
      if (target) {
        if (target.isContentEditable || target.tagName === 'TEXTAREA') return;
        if (
          target.tagName === 'INPUT' &&
          !['range', 'checkbox', 'radio', 'button'].includes((target as HTMLInputElement).type?.toLowerCase() ?? 'text')
        ) {
          return;
        }
      }
      const st = useAppStore.getState();
      if (st.openOverlays.settings || st.openOverlays.identityModal || st.openOverlays.touchEditor) {
        return;
      }
      if (
        typeof document !== 'undefined' &&
        document.querySelector('[data-settlement-overlay], [data-identity-modal]')
      ) {
        return;
      }
      e.preventDefault();
      if (st.openOverlays.playerSettings) {
        st.closeOverlay('playerSettings');
      }
      setSupplyModal('ammo');
      onQuickKeyAction?.('KeyI');
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isLocalHeavy, isYellowScreenBlocked, isLocalDeadOverlay, snapshot.stage, activeSupplyModal, onQuickKeyAction]);

  return (
    <div
      className="pointer-events-none fixed inset-0 z-20 select-none overflow-hidden text-slate-100"
      data-arena-hud-root
      data-hud-scale={hudScale.toFixed(3)}
    >
      {/* Official Hit Flash (Mask-Bleeding) & Low-HP / Penalty Vignette (Mask-Bleeding2) */}
      <OfficialHitFeedbackOverlay
        hitMarker={hitMarker}
        robotId={activePlayerRobot?.robotId ?? null}
        hp={activePlayerRobot?.hp}
        maxHp={activePlayerRobot?.maxHp}
        isAlive={activePlayerRobot?.isAlive}
        damageBreakdown={activePlayerRobot?.damageBreakdown}
        isSpectator={resolvedIsSpectator}
        isSettlement={snapshot.stage === MatchStage.Settlement}
        blocked={isYellowScreenBlocked}
      />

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

      {/* Viewport-Only Official Penalty Mask (z-[8]: YellowWarningMask / Red Card grayscale ServerKillMask, strictly below all HUD) */}
      <PenaltyScreen penalty={resolvedPenalty} />

      {/* 15s Self-Check & 5-4-3-2-1-Start Overlay */}
      <MatchStartOverlay snapshot={snapshot} viewerTeam={viewerTeam} />

      {/* Top Official 2027 Scoreboard + Roster Strips + Hover/Context/Value Editors + 3V3 ControlZones */}
      <TopScoreboardBar
        {...scoreboardSpectatorProp}
        snapshot={snapshot}
        viewerTeam={viewerTeam}
        localRobotId={resolvedIsSpectator ? null : localRobotId}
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
        superCapEnabled={superCapEnabled}
        powerLimitEnabled={powerLimitEnabled}
        activeKeys={activeKeys}
        mouseInput={mouseInput}
        moduleLinks={moduleLinks}
        onQuickKeyAction={handleQuickKey}
        onOpenLoginPanel={onOpenPlayerSettings}
        hudScale={hudScale}
      />

      {/* Official Right-Edge Centered Collapse/Expand Tab (native OfficialArenaHudView.axaml:73-86 parity) */}
      <button
        type="button"
        onClick={() => setRightColumnCollapsed((prev) => !prev)}
        title={t('hud.ToggleMatchPanelAndMinimap')}
        aria-label={t('hud.ToggleMatchPanelAndMinimap')}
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

      {/* Bottom-Right Dock: HudConsole (always visible when right column expanded) + Collapsible Minimap + Mouse Strip */}
      {!rightColumnCollapsed && (
        <MinimapOverlay
          snapshot={snapshot}
          viewerTeam={viewerTeam}
          minimapVisibility={minimapVisibility}
          robots={minimapRobots}
          spottedRobotIds={spottedRobotIds}
          observerPose={observerPose}
          pings={minimapPings}
          collapsed={isMinimapCollapsed}
          defaultCollapsed={defaultMinimapCollapsed}
          onCollapsedChange={handleMinimapCollapsedChange}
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

      {/* Unified Zero-Overlap Under-Gold Vertical Stack: Capture Banners -> 6s Delivery Countdown -> 4-Color Toasts */}
      <div
        className="pointer-events-none fixed left-1/2 z-[25] flex flex-col items-center gap-2"
        style={{
          top: Math.round((topBarCollapsed ? 52 : 192) * hudScale),
          transform: `translateX(-50%) scale(${hudScale})`,
          transformOrigin: 'top center',
        }}
        data-under-gold-stack="true"
      >
        <UnderGoldCaptureBanners
          snapshot={snapshot}
          focusRobotId={resolvedIsSpectator ? (attachedRobotId ?? 0) : (localRobotId ?? possessedRobot?.robotId ?? 0)}
          hudScale={hudScale}
          topBarCollapsed={topBarCollapsed}
          showControlZones={topBarCollapsed}
          embeddedInStack
        />
        {pendingDelivery && pendingDelivery.remainingSeconds > 0 && (
          <DeliveryCountdownBanner
            delivery={pendingDelivery}
            hudScale={hudScale}
            embeddedInStack
          />
        )}
        {!hideInlineArenaToasts && <UnderGoldToastHost embeddedInStack hudScale={hudScale} />}
      </div>

      {/* Power Rune F-key Hold & 5-Group Large Rune Table + O/H/Respawn Modals */}
      {(() => {
        const rawSupplyRobot = resolvedIsSpectator ? undefined : (localRobot ?? possessedRobot);
        const normalizedSupplyRobot =
          rawSupplyRobot && !rawSupplyRobot.inSupplyZone && canRobotUseLocalSupplyZone(snapshot, rawSupplyRobot)
            ? { ...rawSupplyRobot, inSupplyZone: true }
            : rawSupplyRobot;
        const resolvedQuotaTotal =
          teamAmmoQuotaTotal ?? (snapshot.arenaId === 'rmuc2027_7v7' ? 1000 : 9990);
        return (
          <PowerRuneAndSupplyOverlays
            snapshot={snapshot}
            robot={normalizedSupplyRobot}
            viewerTeam={resolvedIsSpectator ? 'spectator' : viewerTeam}
            externalHoldProgress={powerRuneHoldProgress}
            largeRuneDetails={largeRuneDetails}
            activeModal={isYellowScreenBlocked ? 'none' : activeSupplyModal}
            onModalChange={setSupplyModal}
            pendingDelivery={pendingDelivery}
            renderDeliveryBanner={false}
            teamAmmoQuotaTotal={resolvedQuotaTotal}
            teamAmmoQuotaUsed={teamAmmoQuotaUsed}
            outOfCombatSeconds={outOfCombatSeconds}
            onPlayerAction={onPlayerAction}
            onSelectPracticeRune={onSelectPracticeRune}
            hudScale={hudScale}
          />
        );
      })()}

      {/* Official Auxiliary Panels Host (Hold Tab / ~ / F12 & Toggle/Hold M Big Map) */}
      <OfficialAuxPanelsHost
        snapshot={snapshot}
        localRobot={resolvedIsSpectator ? undefined : (localRobot ?? possessedRobot)}
        isSpectator={resolvedIsSpectator}
        disabled={Boolean(isYellowScreenBlocked || activeSupplyModal !== 'none')}
        hudScale={hudScale}
        viewerTeam={viewerTeam}
        minimapVisibility={minimapVisibility}
        minimapRobots={minimapRobots}
        spottedRobotIds={spottedRobotIds}
        observerPose={observerPose}
        minimapPings={minimapPings}
        controlZones={controlZones}
        onMinimapPing={onMinimapPing}
        onTacticalMove={onTacticalMove}
        onBigMapOpenChange={onBigMapOpenChange}
      />

      {/* Official 2-Stage Match Settlement Burst & Stats Breakdown Card */}
      <SettlementOverlay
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
