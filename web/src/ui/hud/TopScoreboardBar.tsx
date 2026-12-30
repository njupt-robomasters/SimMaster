import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  MatchSnapshot,
  RenderStats,
  SimPerformanceStats,
  TeamSide,
} from '@/contracts';
import { MatchStage } from '@/contracts';
import type {
  ArenaHudMemberInfo,
  ArenaHudRootProps,
  ControlZoneDisplayItem,
  HudNoticeEntry,
  ScoreboardEditTarget,
} from './hudTypes';
import {
  computeScoreboardEditBounds,
  derive3v3ControlZones,
  formatMatchClock,
  getRosterForArena,
  getStageMeta,
  hasOfficial7v7Props,
  isUrgentCountdown,
  type RosterSlotMeta,
} from './hudUtils';
import { ControlZoneStrip } from './ControlZoneStrip';
import {
  computeAnchoredPos,
  placeBesidePlayerMask,
  formatArenaPrimaryMetric,
  getStandbyStandardClockText,
  resolveFortressState,
} from './scoreboard/scoreboardHelpers';
import {
  OfficialControlProgressBarSvg,
  OfficialEconomyFortressBarSvg,
  OfficialScoreboardPlateSvg,
} from './scoreboard/ScoreboardPlatesSvg';
import {
  BaseMetricBar,
  OutpostCluster,
  RosterStrip,
  TeamEmblem,
  TopScoreboardCornerChrome,
} from './scoreboard/ScoreboardRowWidgets';
import {
  ScoreboardPopovers,
  type HoverPopoverState,
  type RobotContextMenuState,
  type RoundEditorState,
  type ValueEditorState,
} from './scoreboard/ScoreboardPopovers';
import { HOVER_POPUP_WIDTH } from './scoreboard/RobotHoverPopup';
import { RefereeControls } from './scoreboard/RefereeControls';

const HOVER_LEAVE_DELAY_MS = 180;

export interface TopScoreboardBarProps {
  snapshot: MatchSnapshot;
  viewerTeam: TeamSide;
  localRobotId?: number | null;
  attachedRobotId?: number | null;
  isSpectator?: boolean;
  renderStats: RenderStats;
  perf: SimPerformanceStats;
  rttMs?: number;
  notices?: readonly HudNoticeEntry[];
  membersByRobotId?: ReadonlyMap<number, ArenaHudMemberInfo>;
  collapsed: boolean;
  controlsOnly?: boolean;
  onToggleCollapse: () => void;
  onAttachRobot?: (robotId: number) => void;
  onRefereeAction?: (action: string, targetRobotId?: number, value?: number) => void;
  onRefereeCommand?: (action: string, targetRobotId?: number, value?: number) => void;
  onScoreEdit?: (target: ScoreboardEditTarget, value: number, extraValue?: number) => void;
  onMemberAction?: ArenaHudRootProps['onMemberAction'];
  canManageRoom?: boolean;
  topLeftSlot?: React.ReactNode;
  showEnemyInfo?: boolean;
  showTopRightStats?: boolean;
  hudScale?: number;
  controlZones?: readonly ControlZoneDisplayItem[];
  redOutpostRebuilds?: number;
  blueOutpostRebuilds?: number;
}

/**
 * Strict private combat telemetry gate for the robot hover card:
 * Hover cards themselves are visible to ALL users (showing player nickname, copyable UID, RTT,
 * and connection relation). This gate controls ONLY whether private referee combat telemetry
 * (HP / Heat / Cooling / Chassis Power / Ammo / Level) is included in the hover card:
 * - Solo mode (`canManageRoom === true`): allowed
 * - Multiplayer Host / Acting Host / Admin (`canManageRoom === true`): allowed
 * - Spectator (`isSpectator === true` / `viewerTeam === 'spectator'` / `localRobotId <= 0`): allowed
 * - Regular seated player in multiplayer (`canManageRoom === false` && seated on a robot): DENIED
 */
export function deriveCanInspectRobotTelemetry(params: {
  canManageRoom: boolean;
  isSpectator?: boolean;
  viewerTeam?: TeamSide;
  localRobotId?: number | null;
}): boolean {
  if (params.canManageRoom) return true;
  if (params.isSpectator !== undefined) return params.isSpectator;
  if (params.localRobotId !== undefined) {
    return params.localRobotId === null || params.localRobotId <= 0;
  }
  return params.viewerTeam === 'spectator';
}

/** Alias for `deriveCanInspectRobotTelemetry` preserved for callers/tests. */
export const deriveCanInspectRobotHover = deriveCanInspectRobotTelemetry;

export const TopScoreboardBar = React.memo(function TopScoreboardBar({
  snapshot,
  viewerTeam,
  localRobotId,
  attachedRobotId = null,
  isSpectator,
  renderStats,
  perf,
  rttMs,
  membersByRobotId,
  collapsed,
  controlsOnly = false,
  onToggleCollapse,
  onAttachRobot,
  onRefereeAction,
  onRefereeCommand,
  onScoreEdit,
  onMemberAction,
  canManageRoom = true,
  topLeftSlot,
  showEnemyInfo = false,
  showTopRightStats = true,
  hudScale = 1,
  controlZones,
}: TopScoreboardBarProps) {
  const [redEmblemErr, setRedEmblemErr] = useState(false);
  const [blueEmblemErr, setBlueEmblemErr] = useState(false);
  const onRedEmblemError = useCallback(() => setRedEmblemErr(true), []);
  const onBlueEmblemError = useCallback(() => setBlueEmblemErr(true), []);
  const [hoverInfo, setHoverInfo] = useState<HoverPopoverState | null>(null);
  const [ctxMenu, setCtxMenu] = useState<RobotContextMenuState | null>(null);
  const [valEditor, setValEditor] = useState<ValueEditorState | null>(null);
  const [roundEditor, setRoundEditor] = useState<RoundEditorState | null>(null);

  const hoverCloseTimerRef = useRef<number | null>(null);

  const cancelHoverCloseTimer = useCallback(() => {
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    }
  }, []);

  const closeAllFloating = useCallback(() => {
    cancelHoverCloseTimer();
    setHoverInfo(null);
    setCtxMenu(null);
    setValEditor(null);
    setRoundEditor(null);
  }, [cancelHoverCloseTimer]);

  useEffect(() => () => cancelHoverCloseTimer(), [cancelHoverCloseTimer]);

  const hasFloatingOpenRef = useRef(false);
  hasFloatingOpenRef.current = Boolean(ctxMenu || valEditor || roundEditor);
  const onAttachRobotRef = useRef(onAttachRobot);
  onAttachRobotRef.current = onAttachRobot;
  const canManageRoomRef = useRef(canManageRoom);
  canManageRoomRef.current = canManageRoom;

  useEffect(() => {
    closeAllFloating();
  }, [snapshot.arenaId, snapshot.resetSequence, canManageRoom, closeAllFloating]);

  useEffect(() => {
    if (!controlsOnly) return;
    cancelHoverCloseTimer();
    setHoverInfo(null);
  }, [controlsOnly, cancelHoverCloseTimer]);

  useEffect(() => {
    if (!ctxMenu && !valEditor && !roundEditor) return;
    const onKeyCapture = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' && e.code !== 'Escape') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      e.stopPropagation();
      closeAllFloating();
    };
    const onPointerDownCapture = (e: PointerEvent) => {
      const target = e.target;
      const el =
        target instanceof Element
          ? target
          : target instanceof Node
            ? target.parentElement
            : null;
      if (
        el?.closest('[data-robot-context-menu], [data-value-editor-popup], [data-round-editor-popup]')
      ) {
        return;
      }
      closeAllFloating();
    };
    window.addEventListener('keydown', onKeyCapture, true);
    window.addEventListener('pointerdown', onPointerDownCapture, true);
    return () => {
      window.removeEventListener('keydown', onKeyCapture, true);
      window.removeEventListener('pointerdown', onPointerDownCapture, true);
    };
  }, [ctxMenu, valEditor, roundEditor]);

  const is7v7 = hasOfficial7v7Props(snapshot.arenaId);
  const is3v3 = snapshot.arenaId === 'rmul2027_3v3';
  const isFreeRoam = snapshot.arenaId === 'lab_flat';
  const stageMeta = getStageMeta(snapshot.stage, snapshot.arenaId);
  const standbyClockText = getStandbyStandardClockText(snapshot.arenaId).replace(/^0(\d:\d{2})$/, '$1');
  const clockText =
    snapshot.stage === MatchStage.NotStarted && snapshot.phaseRemainingSeconds <= 0
      ? standbyClockText
      : formatMatchClock(snapshot.phaseRemainingSeconds, isFreeRoam, snapshot.stage);
  const urgent = isUrgentCountdown(snapshot.stage, snapshot.phaseRemainingSeconds);
  const hasRosterMembership = Boolean(membersByRobotId && membersByRobotId.size > 0);
  const redMetric = formatArenaPrimaryMetric(snapshot, 'red');
  const blueMetric = formatArenaPrimaryMetric(snapshot, 'blue');
  const redOutpostTerritory = snapshot.territories.find((t) => t.team === 'red' && t.kind === 0);
  const blueOutpostTerritory = snapshot.territories.find((t) => t.team === 'blue' && t.kind === 0);
  const redOutpostTemp =
    redOutpostTerritory && redOutpostTerritory.temporaryOwner !== 'none' ? redOutpostTerritory.temporaryOwner : null;
  const blueOutpostTemp =
    blueOutpostTerritory && blueOutpostTerritory.temporaryOwner !== 'none' ? blueOutpostTerritory.temporaryOwner : null;
  const redBaseInvincible =
    snapshot.redBaseHp > 0 &&
    (snapshot.redBaseInvulnerable !== undefined
      ? snapshot.redBaseInvulnerable
      : is7v7 &&
        snapshot.redOutpostHp > 0 &&
        !redOutpostTemp &&
        (!redOutpostTerritory || redOutpostTerritory.fullOwner === 'red'));
  const blueBaseInvincible =
    snapshot.blueBaseHp > 0 &&
    (snapshot.blueBaseInvulnerable !== undefined
      ? snapshot.blueBaseInvulnerable
      : is7v7 &&
        snapshot.blueOutpostHp > 0 &&
        !blueOutpostTemp &&
        (!blueOutpostTerritory || blueOutpostTerritory.fullOwner === 'blue'));
  const redRoster = useMemo(() => getRosterForArena(snapshot.arenaId, 'red'), [snapshot.arenaId]);
  const blueRoster = useMemo(() => getRosterForArena(snapshot.arenaId, 'blue'), [snapshot.arenaId]);

  const resolvedIsSpectator =
    isSpectator !== undefined
      ? isSpectator
      : localRobotId !== undefined
        ? localRobotId === null || localRobotId <= 0
        : viewerTeam === 'spectator';
  const resolvedLocalRobotId = resolvedIsSpectator ? null : (localRobotId ?? attachedRobotId);
  const canInspectTelemetry = deriveCanInspectRobotTelemetry({
    canManageRoom,
    isSpectator: resolvedIsSpectator,
    viewerTeam,
    localRobotId,
  });
  const canInspectTelemetryRef = useRef(canInspectTelemetry);
  canInspectTelemetryRef.current = canInspectTelemetry;

  const dispatchReferee = onRefereeAction ?? onRefereeCommand;

  const canSeeBoth = viewerTeam === 'spectator' || showEnemyInfo || canManageRoom;
  const canSeeRed = canSeeBoth || viewerTeam === 'red';
  const canSeeBlue = canSeeBoth || viewerTeam === 'blue';
  const resolved3v3Zones = is3v3 ? derive3v3ControlZones(snapshot, controlZones) : [];

  // RTF and pose changes should not rebuild the SVG plates. Resolve edit bounds on click.
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const openValueEditorAt = useCallback((target: ScoreboardEditTarget, rect: DOMRect) => {
    if (!canManageRoomRef.current) return;
    const snapshot = snapshotRef.current;
    closeAllFloating();
    if (target === 'rounds') {
      setRoundEditor({
        pos: computeAnchoredPos(rect, 252),
        curDraft: String(Math.max(1, snapshot.currentRound)),
        totDraft: String(Math.max(1, snapshot.totalRounds)),
      });
      return;
    }
    const bounds = computeScoreboardEditBounds(target, snapshot);
    setValEditor({
      target,
      pos: computeAnchoredPos(rect, 236),
      draft: String(bounds.current),
    });
  }, [closeAllFloating]);

  const commitValueEditor = (closeAfter: boolean, overrideVal?: number) => {
    if (!valEditor) return;
    const bounds = computeScoreboardEditBounds(valEditor.target, snapshot);
    const parsed = overrideVal ?? Number.parseInt(valEditor.draft.trim(), 10);
    const clamped = Number.isFinite(parsed)
      ? Math.max(bounds.min, Math.min(bounds.max, parsed))
      : bounds.current;
    setValEditor((prev) => (prev ? { ...prev, draft: String(clamped) } : null));
    // The primary bar represents a different referee field on each arena.
    // Both the scoreboard and the masked referee shortcuts share this editor.
    const { target } = valEditor;
    const primary = target === 'red-base-hp' || target === 'blue-base-hp';
    const red = target === 'red-base-hp';
    if (primary && snapshot.arenaId === 'rmul2027_1v1') {
      const [{ robotId }] = red ? redRoster : blueRoster;
      dispatchReferee?.('set-robot-hp', robotId, clamped);
    } else {
      const field = primary && is3v3 ? (red ? 'red-control' : 'blue-control') : target;
      if (onScoreEdit) onScoreEdit(field, clamped);
      else if (field === 'red-gold') dispatchReferee?.('add-gold', 1, clamped - snapshot.redGold);
      else if (field === 'blue-gold') dispatchReferee?.('add-gold', 2, clamped - snapshot.blueGold);
      else dispatchReferee?.(`set-${field}`, undefined, clamped);
    }
    if (closeAfter) setValEditor(null);
  };

  const commitRoundEditor = () => {
    if (!roundEditor) return;
    const tot = Math.max(
      1,
      Math.min(99, Number.parseInt(roundEditor.totDraft.trim(), 10) || Math.max(1, snapshot.totalRounds)),
    );
    const cur = Math.max(
      1,
      Math.min(tot, Number.parseInt(roundEditor.curDraft.trim(), 10) || Math.max(1, snapshot.currentRound)),
    );
    onScoreEdit?.('rounds', cur, tot);
    if (!onScoreEdit) dispatchReferee?.('set-rounds', cur, tot);
    setRoundEditor(null);
  };

  const handleRosterClick = useCallback(
    (robotId: number) => {
      closeAllFloating();
      onAttachRobotRef.current?.(robotId);
    },
    [closeAllFloating],
  );

  const handleRosterHoverStart = useCallback(
    (meta: RosterSlotMeta, rect: DOMRect) => {
      if (hasFloatingOpenRef.current) return;
      cancelHoverCloseTimer();
      const estHeight = canInspectTelemetryRef.current ? 224 : 164;
      setHoverInfo({ meta, pos: computeAnchoredPos(rect, HOVER_POPUP_WIDTH, estHeight) });
    },
    [cancelHoverCloseTimer],
  );

  const handleRosterHoverEnd = useCallback(
    (robotId: number) => {
      cancelHoverCloseTimer();
      hoverCloseTimerRef.current = window.setTimeout(() => {
        setHoverInfo((prev) => (prev?.meta.robotId === robotId ? null : prev));
        hoverCloseTimerRef.current = null;
      }, HOVER_LEAVE_DELAY_MS);
    },
    [cancelHoverCloseTimer],
  );

  const handleHoverPopupEnter = useCallback(() => {
    cancelHoverCloseTimer();
  }, [cancelHoverCloseTimer]);

  const handleHoverPopupLeave = useCallback(() => {
    cancelHoverCloseTimer();
    hoverCloseTimerRef.current = window.setTimeout(() => {
      setHoverInfo(null);
      hoverCloseTimerRef.current = null;
    }, HOVER_LEAVE_DELAY_MS);
  }, [cancelHoverCloseTimer]);

  const handleRosterRightClick = useCallback(
    (meta: RosterSlotMeta, rect: DOMRect) => {
      if (!canManageRoomRef.current) return;
      closeAllFloating();
      setCtxMenu({ meta, pos: computeAnchoredPos(rect, 276, 420) });
    },
    [closeAllFloating],
  );

  return (
    // The bar owns the stacking context for all roster popovers, above the z-20 HUD docks.
    <div className="pointer-events-none fixed inset-x-0 top-0 z-[21] flex flex-col items-center">
      {!controlsOnly && <div
        className="pointer-events-none absolute inset-x-0 top-0"
        style={{
          height: Math.round(184 * hudScale),
          background:
            'linear-gradient(180deg, rgba(10,15,22,0.77) 0%, rgba(14,20,30,0.40) 58%, rgba(14,20,30,0) 100%)',
        }}
      />}

      <TopScoreboardCornerChrome
        controlsOnly={controlsOnly}
        snapshot={snapshot}
        clockText={clockText}
        renderStats={renderStats}
        perf={perf}
        rttMs={rttMs}
        collapsed={collapsed}
        onToggleCollapse={onToggleCollapse}
        topLeftSlot={topLeftSlot}
        showTopRightStats={showTopRightStats}
        hudScale={hudScale}
      />

      {/* Main 2027 official top scoreboard (Row 1 unified horizontal axis centerY=40, total width ~1194px @ 1080p) */}
      {controlsOnly && canManageRoom && (
        <RefereeControls
          arenaId={snapshot.arenaId}
          red={redRoster}
          blue={blueRoster}
          hudScale={hudScale}
          onRobot={handleRosterRightClick}
          onEdit={openValueEditorAt}
        />
      )}
      {!controlsOnly && !collapsed && (
        <div
          className="relative z-20 flex w-max shrink-0 flex-col items-center gap-[10px]"
          style={{ transform: `scale(${hudScale})`, transformOrigin: 'top center' }}
          data-official-scoreboard
        >
          {/* Row A: Outpost | Base HP | Emblem | Scoreboard Plate | Emblem | Base HP | Outpost */}
          <div className="flex h-[70px] items-end justify-center" data-scoreboard-row1="true">
            <div className="flex h-[60px] items-center" data-scoreboard-wing="red">
              {is7v7 && (
                <OutpostCluster
                  team="red"
                  hp={snapshot.redOutpostHp}
                  territory={redOutpostTerritory}
                  canEdit={canManageRoom}
                  onEdit={openValueEditorAt}
                />
              )}

              <BaseMetricBar
                team="red"
                metric={redMetric}
                showInvincible={redBaseInvincible}
                canEdit={canManageRoom && !isFreeRoam}
                onEdit={openValueEditorAt}
              />

              <TeamEmblem team="red" imgError={redEmblemErr} onImgError={onRedEmblemError} />
            </div>

            <OfficialScoreboardPlateSvg
              redScore={snapshot.redScore}
              blueScore={snapshot.blueScore}
              clockText={clockText}
              roundText={`第 ${Math.max(1, snapshot.currentRound)}/${Math.max(1, snapshot.totalRounds)} 局`}
              phaseSubText={stageMeta.labelZh}
              phaseSubColor={stageMeta.color}
              isUrgent={urgent}
              canEdit={canManageRoom}
              onRightClickRegion={openValueEditorAt}
            />

            <div className="flex h-[60px] items-center" data-scoreboard-wing="blue">
              <TeamEmblem team="blue" imgError={blueEmblemErr} onImgError={onBlueEmblemError} />

              <BaseMetricBar
                team="blue"
                metric={blueMetric}
                showInvincible={blueBaseInvincible}
                canEdit={canManageRoom && !isFreeRoam}
                onEdit={openValueEditorAt}
              />

              {is7v7 && (
                <OutpostCluster
                  team="blue"
                  hp={snapshot.blueOutpostHp}
                  territory={blueOutpostTerritory}
                  canEdit={canManageRoom}
                  onEdit={openValueEditorAt}
                />
              )}
            </div>
          </div>

          {/* Row B: Red Roster | 2027 Control (Top Tier) + Full-Size Gold (Bottom Tier) | Blue Roster */}
          <div className="grid grid-cols-[548px_auto_548px] items-start" data-scoreboard-row2="true">
            <RosterStrip
              roster={redRoster}
              snapshot={snapshot}
              membersByRobotId={membersByRobotId}
              mirrorRight={false}
              localRobotId={resolvedLocalRobotId}
              attachedRobotId={attachedRobotId}
              isSpectator={resolvedIsSpectator}
              canSeeTeamInfo={canSeeRed}
              hasRosterMembership={hasRosterMembership}
              canManageRoom={canManageRoom}
              onClick={handleRosterClick}
              onHoverStart={handleRosterHoverStart}
              onHoverEnd={handleRosterHoverEnd}
              onRightClick={handleRosterRightClick}
            />

            <div
              className={`flex shrink-0 flex-col items-center justify-start gap-[5px] whitespace-nowrap ${!is7v7 && !is3v3 ? 'pt-[6px]' : ''}`}
              data-center-economy-strip
            >
              {is7v7 && (
                <OfficialControlProgressBarSvg
                  redControl={snapshot.redControl}
                  blueControl={snapshot.blueControl}
                  canEdit={canManageRoom}
                  onRightClickHalf={openValueEditorAt}
                />
              )}

              <OfficialEconomyFortressBarSvg
                redGold={snapshot.redGold}
                blueGold={snapshot.blueGold}
                showRed={canSeeRed}
                showBlue={canSeeBlue}
                isBlueViewer={viewerTeam === 'blue'}
                redFortressState={resolveFortressState(snapshot, 'red')}
                blueFortressState={resolveFortressState(snapshot, 'blue')}
                canEdit={canManageRoom}
                onRightClickHalf={openValueEditorAt}
              />

              {is3v3 && (
                <ControlZoneStrip
                  zones={resolved3v3Zones}
                  width={522}
                  countdownSeconds={
                    snapshot.stage === MatchStage.InProgress
                      ? Math.min(200, snapshot.phaseRemainingSeconds)
                      : undefined
                  }
                />
              )}
            </div>

            <RosterStrip
              roster={blueRoster}
              snapshot={snapshot}
              membersByRobotId={membersByRobotId}
              mirrorRight
              localRobotId={resolvedLocalRobotId}
              attachedRobotId={attachedRobotId}
              isSpectator={resolvedIsSpectator}
              canSeeTeamInfo={canSeeBlue}
              hasRosterMembership={hasRosterMembership}
              canManageRoom={canManageRoom}
              onClick={handleRosterClick}
              onHoverStart={handleRosterHoverStart}
              onHoverEnd={handleRosterHoverEnd}
              onRightClick={handleRosterRightClick}
            />
          </div>
        </div>
      )}

      <ScoreboardPopovers
        snapshot={snapshot}
        membersByRobotId={membersByRobotId}
        canManageRoom={canManageRoom}
        canInspectTelemetry={canInspectTelemetry}
        localRobotId={resolvedLocalRobotId}
        hoverInfo={controlsOnly ? null : hoverInfo}
        ctxMenu={controlsOnly && ctxMenu ? {
          ...ctxMenu,
          refereeOnly: true,
          pos: placeBesidePlayerMask(ctxMenu.pos, ctxMenu.meta.team, window.innerWidth),
        } : ctxMenu}
        valEditor={valEditor}
        roundEditor={roundEditor}
        onHoverPopupEnter={handleHoverPopupEnter}
        onHoverPopupLeave={handleHoverPopupLeave}
        onCloseCtxMenu={() => setCtxMenu(null)}
        onCloseValEditor={() => setValEditor(null)}
        onCloseRoundEditor={() => setRoundEditor(null)}
        onValDraftChange={(draft) => setValEditor((prev) => (prev ? { ...prev, draft } : null))}
        onCommitValEditor={commitValueEditor}
        onRoundEditorChange={setRoundEditor}
        onCommitRoundEditor={commitRoundEditor}
        onRefereeAction={dispatchReferee}
        onMemberAction={onMemberAction}
      />
    </div>
  );
});
