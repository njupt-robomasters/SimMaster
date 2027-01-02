import React, { useCallback, useMemo, useState } from 'react';
import type {
  MatchSnapshot,
  RenderStats,
  SimPerformanceStats,
  TeamSide,
} from '@/contracts';
import { MatchStage } from '@/contracts';
import { useI18n } from '@/i18n';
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

export { deriveCanInspectRobotTelemetry } from './scoreboard/bar/scoreboardState';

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
  assistInfoEnhanced?: boolean;
  showTopRightStats?: boolean;
  hudScale?: number;
  controlZones?: readonly ControlZoneDisplayItem[];
  redOutpostRebuilds?: number;
  blueOutpostRebuilds?: number;
}

function areScoreboardSnapshotsEqual(a: MatchSnapshot, b: MatchSnapshot): boolean {
  if (a === b) return true;
  if (
    a.arenaId !== b.arenaId ||
    a.stage !== b.stage ||
    a.pausedFromStage !== b.pausedFromStage ||
    a.resetSequence !== b.resetSequence ||
    a.currentRound !== b.currentRound ||
    a.totalRounds !== b.totalRounds ||
    a.redScore !== b.redScore ||
    a.blueScore !== b.blueScore ||
    a.redBaseHp !== b.redBaseHp ||
    a.blueBaseHp !== b.blueBaseHp ||
    a.redBaseInvulnerable !== b.redBaseInvulnerable ||
    a.blueBaseInvulnerable !== b.blueBaseInvulnerable ||
    a.redOutpostHp !== b.redOutpostHp ||
    a.blueOutpostHp !== b.blueOutpostHp ||
    a.redOutpostRebuilds !== b.redOutpostRebuilds ||
    a.blueOutpostRebuilds !== b.blueOutpostRebuilds ||
    a.redControl !== b.redControl ||
    a.blueControl !== b.blueControl ||
    a.redGold !== b.redGold ||
    a.blueGold !== b.blueGold ||
    Math.round(a.redDamageDealt ?? 0) !== Math.round(b.redDamageDealt ?? 0) ||
    Math.round(a.blueDamageDealt ?? 0) !== Math.round(b.blueDamageDealt ?? 0)
  ) {
    return false;
  }

  const ma = scoreboardMatch(a);
  const mb = scoreboardMatch(b);
  if (ma.clockText !== mb.clockText || ma.urgent !== mb.urgent) return false;

  if (ma.is3v3) {
    if (Math.floor(a.phaseRemainingSeconds) !== Math.floor(b.phaseRemainingSeconds)) return false;
    const za = a.controlZones ?? [];
    const zb = b.controlZones ?? [];
    if (za.length !== zb.length) return false;
    for (let i = 0; i < za.length; i += 1) {
      if (
        za[i].id !== zb[i].id ||
        za[i].owner !== zb[i].owner ||
        za[i].redActive !== zb[i].redActive ||
        za[i].blueActive !== zb[i].blueActive ||
        Math.round(za[i].redCaptureProgressSeconds * 10) !== Math.round(zb[i].redCaptureProgressSeconds * 10) ||
        Math.round(za[i].blueCaptureProgressSeconds * 10) !== Math.round(zb[i].blueCaptureProgressSeconds * 10)
      ) {
        return false;
      }
    }
  }

  if (ma.is7v7) {
    if (
      resolveFortressState(a, 'red') !== resolveFortressState(b, 'red') ||
      resolveFortressState(a, 'blue') !== resolveFortressState(b, 'blue')
    ) {
      return false;
    }
    if (a.territories.length !== b.territories.length) return false;
    for (let i = 0; i < a.territories.length; i += 1) {
      const ta = a.territories[i];
      const tb = b.territories[i];
      if (
        ta.team !== tb.team ||
        ta.kind !== tb.kind ||
        ta.fullOwner !== tb.fullOwner ||
        ta.temporaryOwner !== tb.temporaryOwner ||
        Math.round(ta.captureProgressSeconds * 10) !== Math.round(tb.captureProgressSeconds * 10)
      ) {
        return false;
      }
    }
  }

  if (a.robots.length !== b.robots.length) return false;
  for (let i = 0; i < a.robots.length; i += 1) {
    const ra = a.robots[i];
    const rb = b.robots[i];
    if (
      ra.robotId !== rb.robotId ||
      ra.hp !== rb.hp ||
      ra.maxHp !== rb.maxHp ||
      ra.level !== rb.level ||
      ra.isAlive !== rb.isAlive ||
      ra.isOnline !== rb.isOnline ||
      ra.hasParticipated !== rb.hasParticipated ||
      ra.isRedCardEjected !== rb.isRedCardEjected ||
      ra.yellowCards !== rb.yellowCards ||
      Math.ceil(ra.respawnRemainingSeconds) !== Math.ceil(rb.respawnRemainingSeconds) ||
      ra.readBarRespawn !== rb.readBarRespawn ||
      (ra.invulnerableSeconds > 0) !== (rb.invulnerableSeconds > 0) ||
      ra.chassisPowerOn !== rb.chassisPowerOn ||
      ra.gimbalPowerOn !== rb.gimbalPowerOn ||
      ra.shooterPowerOn !== rb.shooterPowerOn ||
      ra.ammoRemaining !== rb.ammoRemaining ||
      Math.round(ra.currentHeat) !== Math.round(rb.currentHeat) ||
      ra.heatLimit !== rb.heatLimit ||
      Math.round(ra.chassisPowerWatts ?? 0) !== Math.round(rb.chassisPowerWatts ?? 0) ||
      ra.chassisPowerLimitWatts !== rb.chassisPowerLimitWatts ||
      Math.round(ra.coolingRate ?? 0) !== Math.round(rb.coolingRate ?? 0) ||
      ra.buffs.length !== rb.buffs.length
    ) {
      return false;
    }
  }

  return true;
}

function areTopScoreboardPropsEqual(prev: TopScoreboardBarProps, next: TopScoreboardBarProps): boolean {
  if (
    prev.viewerTeam !== next.viewerTeam ||
    prev.localRobotId !== next.localRobotId ||
    prev.attachedRobotId !== next.attachedRobotId ||
    prev.isSpectator !== next.isSpectator ||
    prev.membersByRobotId !== next.membersByRobotId ||
    prev.collapsed !== next.collapsed ||
    prev.controlsOnly !== next.controlsOnly ||
    prev.onToggleCollapse !== next.onToggleCollapse ||
    prev.onAttachRobot !== next.onAttachRobot ||
    prev.onRefereeAction !== next.onRefereeAction ||
    prev.onRefereeCommand !== next.onRefereeCommand ||
    prev.onScoreEdit !== next.onScoreEdit ||
    prev.onMemberAction !== next.onMemberAction ||
    prev.canManageRoom !== next.canManageRoom ||
    prev.topLeftSlot !== next.topLeftSlot ||
    prev.assistInfoEnhanced !== next.assistInfoEnhanced ||
    prev.showTopRightStats !== next.showTopRightStats ||
    prev.hudScale !== next.hudScale ||
    prev.controlZones !== next.controlZones
  ) {
    return false;
  }
  const showStats = next.showTopRightStats !== false;
  if (showStats) {
    if (prev.renderStats !== next.renderStats || prev.perf !== next.perf || prev.rttMs !== next.rttMs) {
      return false;
    }
  }
  return areScoreboardSnapshotsEqual(prev.snapshot, next.snapshot);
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
  assistInfoEnhanced = true,
  showTopRightStats = true,
  hudScale = 1,
  controlZones,
}: TopScoreboardBarProps) {
  const { t, language } = useI18n();
  const [redEmblemErr, setRedEmblemErr] = useState(false);
  const [blueEmblemErr, setBlueEmblemErr] = useState(false);
  const onRedEmblemError = useCallback(() => setRedEmblemErr(true), []);
  const onBlueEmblemError = useCallback(() => setBlueEmblemErr(true), []);
  const { is7v7, is3v3, isFreeRoam, stageMeta, clockText, urgent } = scoreboardMatch(snapshot);
  const hasRosterMembership = Boolean(membersByRobotId && membersByRobotId.size > 0);
  const redRoster = useMemo(() => getRosterForArena(snapshot.arenaId, 'red', language), [snapshot.arenaId, language]);
  const blueRoster = useMemo(() => getRosterForArena(snapshot.arenaId, 'blue', language), [snapshot.arenaId, language]);
  const resolvedIsSpectator = resolveSpectator(isSpectator, localRobotId, viewerTeam);
  const resolvedLocalRobotId = resolvedIsSpectator ? null : (localRobotId ?? attachedRobotId);
  const canInspectTelemetry = deriveCanInspectRobotTelemetry({
    assistInfoEnhanced,
    isSpectator: resolvedIsSpectator,
    viewerTeam,
    localRobotId,
  });
  const dispatchReferee = onRefereeAction ?? onRefereeCommand;

  const canSeeBoth = resolvedIsSpectator || assistInfoEnhanced;
  const canSeeRed = canSeeBoth || viewerTeam === 'red';
  const canSeeBlue = canSeeBoth || viewerTeam === 'blue';
  const resolved3v3Zones = is3v3 ? derive3v3ControlZones(snapshot, controlZones, language) : [];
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
              roundText={t('web.scoreboard.roundBadge', Math.max(1, snapshot.currentRound), Math.max(1, snapshot.totalRounds))}
              phaseSubText={language === 'en-US' ? stageMeta.labelEn : stageMeta.labelZh}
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
}, areTopScoreboardPropsEqual);
