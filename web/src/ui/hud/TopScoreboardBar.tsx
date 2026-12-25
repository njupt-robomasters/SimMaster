import React, { useEffect, useState } from 'react';
import type {
  MatchSnapshot,
  RenderStats,
  SimPerformanceStats,
  TeamSide,
} from '@/contracts';
import { MatchStage } from '@/contracts';
import type {
  ArenaHudMemberInfo,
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
  formatArenaPrimaryMetric,
  getStandbyStandardClockText,
  resolveFortressState,
} from './scoreboard/scoreboardHelpers';
import {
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
  onToggleCollapse: () => void;
  onAttachRobot?: (robotId: number) => void;
  onRefereeAction?: (action: string, targetRobotId?: number, value?: number) => void;
  onRefereeCommand?: (action: string, targetRobotId?: number, value?: number) => void;
  onScoreEdit?: (target: ScoreboardEditTarget, value: number, extraValue?: number) => void;
  onMemberAction?: (action: 'toggle-admin' | 'kick', robotId: number) => void;
  canManageRoom?: boolean;
  topLeftSlot?: React.ReactNode;
  showEnemyInfo?: boolean;
  showTopRightStats?: boolean;
  hudScale?: number;
  controlZones?: readonly ControlZoneDisplayItem[];
  redOutpostRebuilds?: number;
  blueOutpostRebuilds?: number;
}

export function TopScoreboardBar({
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
  redOutpostRebuilds = 0,
  blueOutpostRebuilds = 0,
}: TopScoreboardBarProps) {
  const [redEmblemErr, setRedEmblemErr] = useState(false);
  const [blueEmblemErr, setBlueEmblemErr] = useState(false);
  const [hoverInfo, setHoverInfo] = useState<HoverPopoverState | null>(null);
  const [ctxMenu, setCtxMenu] = useState<RobotContextMenuState | null>(null);
  const [valEditor, setValEditor] = useState<ValueEditorState | null>(null);
  const [roundEditor, setRoundEditor] = useState<RoundEditorState | null>(null);

  const closeAllFloating = () => {
    setHoverInfo(null);
    setCtxMenu(null);
    setValEditor(null);
    setRoundEditor(null);
  };

  useEffect(() => {
    if (!ctxMenu && !valEditor && !roundEditor) return;
    const onKey = (e: KeyboardEvent) => { if (e.code === 'Escape') closeAllFloating(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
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
  const redRoster = getRosterForArena(snapshot.arenaId, 'red');
  const blueRoster = getRosterForArena(snapshot.arenaId, 'blue');

  const resolvedIsSpectator =
    isSpectator !== undefined
      ? isSpectator
      : localRobotId !== undefined
        ? localRobotId === null || localRobotId <= 0
        : viewerTeam === 'spectator';
  const resolvedLocalRobotId = resolvedIsSpectator ? null : (localRobotId ?? attachedRobotId);
  const dispatchReferee = onRefereeAction ?? onRefereeCommand;

  const canSeeBoth = viewerTeam === 'spectator' || showEnemyInfo || canManageRoom;
  const canSeeRed = canSeeBoth || viewerTeam === 'red';
  const canSeeBlue = canSeeBoth || viewerTeam === 'blue';
  const resolved3v3Zones = is3v3 ? derive3v3ControlZones(snapshot, controlZones) : [];

  const openValueEditorAt = (target: ScoreboardEditTarget, rect: DOMRect) => {
    if (!canManageRoom) return;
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
  };

  const commitValueEditor = (closeAfter: boolean, overrideVal?: number) => {
    if (!valEditor) return;
    const bounds = computeScoreboardEditBounds(valEditor.target, snapshot);
    const parsed = overrideVal ?? Number.parseInt(valEditor.draft.trim(), 10);
    const clamped = Number.isFinite(parsed)
      ? Math.max(bounds.min, Math.min(bounds.max, parsed))
      : bounds.current;
    setValEditor((prev) => (prev ? { ...prev, draft: String(clamped) } : null));
    onScoreEdit?.(valEditor.target, clamped);
    if (!onScoreEdit && dispatchReferee) {
      if (valEditor.target === 'red-gold') {
        dispatchReferee('add-gold', 1, clamped - snapshot.redGold);
      } else if (valEditor.target === 'blue-gold') {
        dispatchReferee('add-gold', 2, clamped - snapshot.blueGold);
      } else {
        dispatchReferee(`set-${valEditor.target}`, undefined, clamped);
      }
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

  const handleRosterClick = (robotId: number) => {
    closeAllFloating();
    onAttachRobot?.(robotId);
  };

  const handleRosterHoverStart = (meta: RosterSlotMeta, rect: DOMRect) => {
    if (ctxMenu || valEditor || roundEditor) return;
    setHoverInfo({ meta, pos: computeAnchoredPos(rect, 224) });
  };

  const handleRosterHoverEnd = (robotId: number) => {
    setHoverInfo((prev) => (prev?.meta.robotId === robotId ? null : prev));
  };

  const handleRosterRightClick = (meta: RosterSlotMeta, rect: DOMRect) => {
    if (!canManageRoom) return;
    closeAllFloating();
    setCtxMenu({ meta, pos: computeAnchoredPos(rect, 276) });
  };

  return (
    <div className="pointer-events-none fixed inset-x-0 top-0 z-20 flex flex-col items-center">
      {/* Top gradient scrim */}
      <div
        className="pointer-events-none absolute inset-x-0 top-0"
        style={{
          height: Math.round(176 * hudScale),
          background:
            'linear-gradient(180deg, rgba(10,15,22,0.77) 0%, rgba(14,20,30,0.40) 58%, rgba(14,20,30,0) 100%)',
        }}
      />

      <TopScoreboardCornerChrome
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

      {/* Main 2027 official top scoreboard (D1 widened Row 1 ~1532px, zero corner overlap at 720p/1080p) */}
      {!collapsed && (
        <div
          className="relative z-20 flex w-max shrink-0 flex-col items-center gap-[4px]"
          style={{ transform: `scale(${hudScale})`, transformOrigin: 'top center' }}
          data-official-scoreboard
        >
          {/* Row A: Outpost | Base HP | Emblem | Scoreboard Plate | Emblem | Base HP | Outpost */}
          <div className="flex items-start justify-center">
            {is7v7 && (
              <OutpostCluster
                team="red"
                hp={snapshot.redOutpostHp}
                rebuilds={redOutpostRebuilds}
                fullOwner={redOutpostTerritory?.fullOwner}
                tempOwner={redOutpostTemp}
                canEdit={canManageRoom}
                onEdit={(rect) => openValueEditorAt('red-outpost-hp', rect)}
              />
            )}

            <BaseMetricBar
              team="red"
              metric={redMetric}
              showInvincible={(is7v7 || isFreeRoam) && (snapshot.redOutpostHp > 0 || isFreeRoam) && !redOutpostTemp}
              canEdit={canManageRoom}
              onEdit={(rect) => openValueEditorAt('red-base-hp', rect)}
            />

            <TeamEmblem team="red" imgError={redEmblemErr} onImgError={() => setRedEmblemErr(true)} />

            <OfficialScoreboardPlateSvg
              redScore={snapshot.redScore}
              blueScore={snapshot.blueScore}
              clockText={clockText}
              roundText={`Round ${Math.max(1, snapshot.currentRound)}/${Math.max(1, snapshot.totalRounds)}`}
              phaseSubText={stageMeta.labelZh}
              phaseSubColor={stageMeta.color}
              isUrgent={urgent}
              canEdit={canManageRoom}
              onRightClickRegion={(region, rect) => openValueEditorAt(region, rect)}
            />

            <TeamEmblem team="blue" imgError={blueEmblemErr} onImgError={() => setBlueEmblemErr(true)} />

            <BaseMetricBar
              team="blue"
              metric={blueMetric}
              showInvincible={(is7v7 || isFreeRoam) && (snapshot.blueOutpostHp > 0 || isFreeRoam) && !blueOutpostTemp}
              canEdit={canManageRoom}
              onEdit={(rect) => openValueEditorAt('blue-base-hp', rect)}
            />

            {is7v7 && (
              <OutpostCluster
                team="blue"
                hp={snapshot.blueOutpostHp}
                rebuilds={blueOutpostRebuilds}
                fullOwner={blueOutpostTerritory?.fullOwner}
                tempOwner={blueOutpostTemp}
                canEdit={canManageRoom}
                onEdit={(rect) => openValueEditorAt('blue-outpost-hp', rect)}
              />
            )}
          </div>

          {/* Row B: Red Roster | Center Economy & Control | Blue Roster (Native 1:1 VerticalAlignment=Center) */}
          <div className="grid grid-cols-[548px_auto_548px] items-center">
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

            <div className="flex shrink-0 flex-col items-center justify-center gap-1 self-center pt-[4px]" data-center-economy-strip>
              <div className="flex shrink-0 flex-nowrap items-center justify-center gap-[6px]">
                {is7v7 && (
                  <div
                    className={`pointer-events-auto flex shrink-0 items-center gap-[5px] whitespace-nowrap rounded-[3px] border border-[#E64A4A]/60 bg-[#34141A]/80 px-[8px] py-[3px] ${canManageRoom ? 'cursor-pointer' : ''}`}
                    onContextMenu={(e) => {
                      if (!canManageRoom) return;
                      e.preventDefault();
                      openValueEditorAt('red-control', e.currentTarget.getBoundingClientRect());
                    }}
                  >
                    <span className="shrink-0 whitespace-nowrap text-[11.5px] font-semibold text-[#F0B8BE]">控制</span>
                    <span className="shrink-0 whitespace-nowrap font-mono text-[13.5px] font-bold text-white">
                      {snapshot.redControl}
                    </span>
                  </div>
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
                  onRightClickHalf={(side, rect) => openValueEditorAt(side, rect)}
                />

                {is7v7 && (
                  <div
                    className={`pointer-events-auto flex shrink-0 items-center gap-[5px] whitespace-nowrap rounded-[3px] border border-[#38B6FF]/60 bg-[#102B40]/80 px-[8px] py-[3px] ${canManageRoom ? 'cursor-pointer' : ''}`}
                    onContextMenu={(e) => {
                      if (!canManageRoom) return;
                      e.preventDefault();
                      openValueEditorAt('blue-control', e.currentTarget.getBoundingClientRect());
                    }}
                  >
                    <span className="shrink-0 whitespace-nowrap font-mono text-[13.5px] font-bold text-white">
                      {snapshot.blueControl}
                    </span>
                    <span className="shrink-0 whitespace-nowrap text-[11.5px] font-semibold text-[#B6E4FF]">控制</span>
                  </div>
                )}
              </div>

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
        localRobotId={resolvedLocalRobotId}
        hoverInfo={hoverInfo}
        ctxMenu={ctxMenu}
        valEditor={valEditor}
        roundEditor={roundEditor}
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
}
