import type { MatchRobotSnapshot, MatchSnapshot } from '@/contracts';
import { isLivingGroundCompetitor, MatchWinReasonCode } from '@/sim/referee/RuleSet2027';
import { getWinReasonInfo, hasOfficial7v7Props, resolveSettlementMvpRobotId } from '../hudUtils';

export type ComparisonMetric =
  | 'baseHp' | 'outpostHp' | 'controlPoints' | 'victoryPoints'
  | 'shotsFired' | 'damage' | 'kills' | 'robotHp' | 'economy';

export interface ComparisonRow {
  metric: ComparisonMetric;
  red: number | undefined;
  blue: number | undefined;
}

export function settlementReason(snapshot: MatchSnapshot) {
  const reason = getWinReasonInfo(snapshot.winReasonCode);
  if (snapshot.winReasonCode !== MatchWinReasonCode.ManualDecision) return reason;
  if (snapshot.winnerTeam === 2 && snapshot.redWarning?.level === 4) {
    return { ...reason, labelZh: '红方判负', labelEn: 'Red forfeits' };
  }
  if (snapshot.winnerTeam === 1 && snapshot.blueWarning?.level === 4) {
    return { ...reason, labelZh: '蓝方判负', labelEn: 'Blue forfeits' };
  }
  return reason;
}

function summarizeTeam(robots: readonly MatchRobotSnapshot[], team: MatchRobotSnapshot['team']) {
  const roster = robots.filter((robot) => robot.team === team);
  let kills = 0;
  let livingHp = 0;
  for (const robot of roster) {
    kills += robot.kills;
    if (isLivingGroundCompetitor(
      robot.robotId, Boolean(robot.hasParticipated), robot.isOnline,
      robot.isAlive && !robot.isRedCardEjected && robot.hp > 0,
    )) livingHp += robot.hp;
  }
  return { roster, kills, livingHp };
}

/** Team damage includes penalties and damage without a credited robot. */
export function settlementStats(snapshot: MatchSnapshot) {
  const red = summarizeTeam(snapshot.robots, 'red');
  const blue = summarizeTeam(snapshot.robots, 'blue');
  const rows: ComparisonRow[] = [];
  const hasStructures = hasOfficial7v7Props(snapshot.arenaId);
  if (hasStructures) {
    rows.push(
      { metric: 'baseHp', red: snapshot.redBaseHp, blue: snapshot.blueBaseHp },
      { metric: 'outpostHp', red: snapshot.redOutpostHp, blue: snapshot.blueOutpostHp },
    );
  }
  if (snapshot.arenaId === 'rmul2027_3v3') {
    rows.push({ metric: 'victoryPoints', red: snapshot.redControl, blue: snapshot.blueControl });
  }
  if (snapshot.arenaId === 'rmul2027_1v1') {
    rows.push({
      metric: 'shotsFired',
      red: snapshot.redAmmoFired,
      blue: snapshot.blueAmmoFired,
    });
  }
  rows.push(
    { metric: 'damage', red: snapshot.redDamageDealt, blue: snapshot.blueDamageDealt },
    { metric: 'kills', red: red.kills, blue: blue.kills },
    { metric: 'robotHp', red: red.livingHp, blue: blue.livingHp },
  );
  if (hasStructures) {
    rows.push(
      { metric: 'controlPoints', red: snapshot.redControl, blue: snapshot.blueControl },
      { metric: 'economy', red: snapshot.redGold, blue: snapshot.blueGold },
    );
  }

  return {
    redRobots: red.roster,
    blueRobots: blue.roster,
    maxDamage: Math.max(1, ...snapshot.robots.map((robot) => robot.damageDealt)),
    mvpRobotId: resolveSettlementMvpRobotId(snapshot.robots, snapshot.winnerTeam),
    rows,
  };
}
