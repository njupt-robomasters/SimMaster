import type { MatchRobotSnapshot, MatchSnapshot } from '@/contracts';
import { getRuleSet2027, INFANTRY_17MM_RAW_DAMAGE } from '@/sim/referee/RuleSet2027';
import { hasOfficial7v7Props, resolveSettlementMvpRobotId } from '../hudUtils';

type SettlementSnapshot = MatchSnapshot & {
  redAmmoFired?: number;
  blueAmmoFired?: number;
  redShotsFired?: number;
  blueShotsFired?: number;
};

type RobotWithShots = MatchRobotSnapshot & {
  shotsFired?: number;
  ammoFired?: number;
};

export type ComparisonMetric =
  | 'baseHp' | 'outpostHp' | 'controlPoints' | 'victoryPoints'
  | 'shotsFired' | 'damage' | 'kills' | 'robotHp' | 'economy';

export interface ComparisonRow {
  metric: ComparisonMetric;
  red: number;
  blue: number;
}

export function estimateHits(robot: MatchRobotSnapshot): number {
  return Math.max(robot.kills, Math.round(robot.damageDealt / INFANTRY_17MM_RAW_DAMAGE));
}

function teamShotsFired(
  explicit: number | undefined,
  robots: readonly RobotWithShots[],
  lastLiveAmmo: ReadonlyMap<number, number>,
): number {
  if (typeof explicit === 'number' && Number.isFinite(explicit)) {
    return Math.max(0, Math.round(explicit));
  }
  let shots: number | undefined;
  for (const robot of robots) {
    const value = robot.shotsFired ?? robot.ammoFired;
    if (typeof value === 'number' && Number.isFinite(value)) {
      shots = (shots ?? 0) + Math.max(0, Math.round(value));
    }
  }
  if (shots !== undefined) return shots;

  // Settlement can clear the magazine. Prefer the final live sample, including zero.
  const { initialAmmo } = getRuleSet2027('rmul2027_1v1');
  return robots.reduce((sum, robot) => {
    const tracked = lastLiveAmmo.get(robot.robotId);
    if (tracked !== undefined) return sum + Math.max(0, initialAmmo - tracked);
    if (robot.ammoRemaining > 0 && robot.ammoRemaining <= initialAmmo) {
      return sum + (initialAmmo - robot.ammoRemaining);
    }
    return sum + estimateHits(robot);
  }, 0);
}

function summarizeTeam(robots: readonly MatchRobotSnapshot[], team: MatchRobotSnapshot['team']) {
  const roster = robots.filter((robot) => robot.team === team);
  let damage = 0;
  let kills = 0;
  let livingHp = 0;
  for (const robot of roster) {
    damage += robot.damageDealt;
    kills += robot.kills;
    if (robot.isAlive) livingHp += Math.max(0, robot.hp);
  }
  return { roster, damage, kills, livingHp };
}

/** Presentation totals only. The referee snapshot supplies the winner and the result reason. */
export function settlementStats(
  snapshot: SettlementSnapshot,
  lastLiveAmmo: ReadonlyMap<number, number>,
) {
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
      red: teamShotsFired(snapshot.redAmmoFired ?? snapshot.redShotsFired, red.roster, lastLiveAmmo),
      blue: teamShotsFired(snapshot.blueAmmoFired ?? snapshot.blueShotsFired, blue.roster, lastLiveAmmo),
    });
  }
  rows.push(
    { metric: 'damage', red: red.damage, blue: blue.damage },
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
