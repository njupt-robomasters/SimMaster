import { MatchStage, type MatchSnapshot, type TeamSide } from '@/contracts';
import { RefereeTerritoryKind } from '@/sim/referee/RuleSet2027';
import { formatMatchClock, getStageMeta, hasOfficial7v7Props, isUrgentCountdown } from '../../hudUtils';
import { formatArenaPrimaryMetric, getStandbyStandardClockText } from '../scoreboardHelpers';

export function resolveSpectator(
  isSpectator: boolean | undefined,
  localRobotId: number | null | undefined,
  viewerTeam: TeamSide | undefined,
): boolean {
  if (isSpectator !== undefined) return isSpectator;
  if (localRobotId !== undefined) return localRobotId === null || localRobotId <= 0;
  return viewerTeam === 'spectator';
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
  return params.canManageRoom || resolveSpectator(params.isSpectator, params.localRobotId, params.viewerTeam);
}

/** Alias for `deriveCanInspectRobotTelemetry` preserved for callers/tests. */
export const deriveCanInspectRobotHover = deriveCanInspectRobotTelemetry;

export function scoreboardMatch(snapshot: MatchSnapshot) {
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
  return { is7v7, is3v3, isFreeRoam, stageMeta, clockText, urgent };
}

export function scoreboardTeam(snapshot: MatchSnapshot, team: 'red' | 'blue', is7v7: boolean) {
  const red = team === 'red';
  const territory = snapshot.territories.find((t) => t.team === team && t.kind === RefereeTerritoryKind.Outpost);
  const temporaryOwner = territory && territory.temporaryOwner !== 'none' ? territory.temporaryOwner : null;
  const baseHp = red ? snapshot.redBaseHp : snapshot.blueBaseHp;
  const outpostHp = red ? snapshot.redOutpostHp : snapshot.blueOutpostHp;
  const shield = red ? snapshot.redBaseInvulnerable : snapshot.blueBaseInvulnerable;
  const invincible = baseHp > 0 && (shield !== undefined
    ? shield
    : is7v7 && outpostHp > 0 && !temporaryOwner && (!territory || territory.fullOwner === team));
  return { metric: formatArenaPrimaryMetric(snapshot, team), territory, outpostHp, invincible };
}
