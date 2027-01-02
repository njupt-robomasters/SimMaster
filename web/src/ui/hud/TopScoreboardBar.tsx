import React, { useCallback, useMemo, useState } from 'react';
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
import { derive3v3ControlZones, getRosterForArena } from './hudUtils';
import { ControlZoneStrip } from './ControlZoneStrip';
import {
  deriveCanInspectRobotTelemetry, resolveSpectator, scoreboardMatch, scoreboardTeam,
} from './scoreboard/bar/scoreboardState';
import { useScoreboardPopovers } from './scoreboard/bar/useScoreboardPopovers';
import { resolveFortressState } from './scoreboard/scoreboardHelpers';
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
import { ScoreboardPopovers } from './scoreboard/ScoreboardPopovers';
import { RefereeControls } from './scoreboard/RefereeControls';

export { deriveCanInspectRobotTelemetry, deriveCanInspectRobotHover } from './scoreboard/bar/scoreboardState';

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
  const { is7v7, is3v3, isFreeRoam, stageMeta, clockText, urgent } = scoreboardMatch(snapshot);
  const hasRosterMembership = Boolean(membersByRobotId && membersByRobotId.size > 0);
  const redRoster = useMemo(() => getRosterForArena(snapshot.arenaId, 'red'), [snapshot.arenaId]);
  const blueRoster = useMemo(() => getRosterForArena(snapshot.arenaId, 'blue'), [snapshot.arenaId]);
  const resolvedIsSpectator = resolveSpectator(isSpectator, localRobotId, viewerTeam);
  const resolvedLocalRobotId = resolvedIsSpectator ? null : (localRobotId ?? attachedRobotId);
  const canInspectTelemetry = deriveCanInspectRobotTelemetry({
    canManageRoom,
    isSpectator: resolvedIsSpectator,
    viewerTeam,
    localRobotId,
  });
  const dispatchReferee = onRefereeAction ?? onRefereeCommand;

  const canSeeBoth = viewerTeam === 'spectator' || showEnemyInfo || canManageRoom;
  const canSeeRed = canSeeBoth || viewerTeam === 'red';
  const canSeeBlue = canSeeBoth || viewerTeam === 'blue';
  const resolved3v3Zones = is3v3 ? derive3v3ControlZones(snapshot, controlZones) : [];
  const { barRef, ctxMenu, openValueEditorAt, roster, popovers } = useScoreboardPopovers(
    snapshot,
    { canManageRoom, canInspectTelemetry, controlsOnly, hudScale, localRobotId: resolvedLocalRobotId },
    { onAttachRobot, onRefereeAction: dispatchReferee, onScoreEdit },
  );

  const renderWing = (team: 'red' | 'blue') => {
    const red = team === 'red';
    const { metric, territory, outpostHp, invincible } = scoreboardTeam(snapshot, team, is7v7);
    const outpost = is7v7 && (
      <OutpostCluster
        team={team}
        hp={outpostHp}
        territory={territory}
        canEdit={canManageRoom}
        onEdit={openValueEditorAt}
      />
    );
    const emblem = (
      <TeamEmblem
        team={team}
        imgError={red ? redEmblemErr : blueEmblemErr}
        onImgError={red ? onRedEmblemError : onBlueEmblemError}
      />
    );
    return (
      <div className="flex h-[60px] items-center" data-scoreboard-wing={team}>
        {red ? outpost : emblem}
        <BaseMetricBar
          team={team}
          metric={metric}
          showInvincible={invincible}
          canEdit={canManageRoom && !isFreeRoam}
          onEdit={openValueEditorAt}
        />
        {red ? emblem : outpost}
      </div>
    );
  };

  const renderRoster = (team: 'red' | 'blue') => (
    <RosterStrip
      roster={team === 'red' ? redRoster : blueRoster}
      snapshot={snapshot}
      membersByRobotId={membersByRobotId}
      mirrorRight={team === 'blue'}
      localRobotId={resolvedLocalRobotId}
      attachedRobotId={attachedRobotId}
      isSpectator={resolvedIsSpectator}
      canSeeTeamInfo={team === 'red' ? canSeeRed : canSeeBlue}
      hasRosterMembership={hasRosterMembership}
      canManageRoom={canManageRoom}
      {...roster}
    />
  );

  return (
    // Lift the stacking context itself while editing, including over penalty and respawn cards.
    <div ref={barRef} className={`pointer-events-none fixed inset-x-0 top-0 flex flex-col items-center ${
      controlsOnly || ctxMenu || popovers.valEditor || popovers.roundEditor ? 'z-40' : 'z-[21]'
    }`}>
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
          onRobot={roster.onRightClick}
          onEdit={openValueEditorAt}
        />
      )}
      {!controlsOnly && !collapsed && (
        <div
          className="relative z-20 flex w-max shrink-0 flex-col items-center gap-[10px] max-[960px]:mt-12"
          style={{ transform: `scale(${hudScale})`, transformOrigin: 'top center' }}
          data-official-scoreboard
        >
          {/* Row A: Outpost | Base HP | Emblem | Scoreboard Plate | Emblem | Base HP | Outpost */}
          <div className="flex h-[70px] items-end justify-center" data-scoreboard-row1="true">
            {renderWing('red')}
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
            {renderWing('blue')}
          </div>

          {/* Row B: Red Roster | 2027 Control (Top Tier) + Full-Size Gold (Bottom Tier) | Blue Roster */}
          <div className="grid grid-cols-[548px_auto_548px] items-start" data-scoreboard-row2="true">
            {renderRoster('red')}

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

            {renderRoster('blue')}
          </div>
        </div>
      )}

      <ScoreboardPopovers
        snapshot={snapshot}
        membersByRobotId={membersByRobotId}
        canManageRoom={canManageRoom}
        canInspectTelemetry={canInspectTelemetry}
        localRobotId={resolvedLocalRobotId}
        {...popovers}
        ctxMenu={controlsOnly && ctxMenu ? { ...ctxMenu, refereeOnly: true } : ctxMenu}
        onRefereeAction={dispatchReferee}
        onMemberAction={onMemberAction}
      />
    </div>
  );
});
