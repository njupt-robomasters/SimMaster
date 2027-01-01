import type { MatchRobotSnapshot, MatchSnapshot } from '@/contracts';
import type { RefereeEngine2027 } from '@/sim/referee/RefereeEngine2027';
import type { RobotMatchStatusMsg, TeamStatsMsg } from '../ProtoCodec';

type Robot = ReturnType<RefereeEngine2027['getRobotInternal']>;
type Team = ReturnType<RefereeEngine2027['getTeamInternalStats']>;

/** Non-visual rule state needed for the next authoritative step after a transfer. */
export function captureRobotRules(robot: MatchRobotSnapshot, state: Robot): RobotMatchStatusMsg {
  const damage = robot.damageBreakdown;
  const sentry = state?.sentry;
  const launcher = state && (state.shooterOffline || state.heavyInstalled || state.shooterLossRatio ||
    state.heavyShotWindow || state.heavyInactiveSeconds || state.heavyBlocked)
    ? {
        installed: state.heavyInstalled,
        offline: state.shooterOffline,
        lossRatio: state.shooterLossRatio,
        shotWindow: state.heavyShotWindow,
        inactive: state.heavyInactiveSeconds,
        shotsAfterDeath: state.heavyShotsAfterDeath,
        blocked: state.heavyBlocked,
      }
    : undefined;
  return {
    pendingRedCard: robot.pendingRedCard,
    ...(state?.healingAccumulator ? { healingRemainder: state.healingAccumulator } : {}),
    ...(state?.offlineDamageAccumulator ? { offlineRemainder: state.offlineDamageAccumulator } : {}),
    ...(state?.offlineModules ? { offlineModules: state.offlineModules, moduleTimer: state.moduleTimer } : {}),
    ...(damage && Object.values(damage).some(Boolean) ? { damageBreakdown: { ...damage } } : {}),
    ...(launcher ? { launcher } : {}),
    ...(sentry ? {
      sentry: { ...sentry, used: [...sentry.used], enhancedUsed: [...sentry.enhancedUsed] },
    } : {}),
  };
}

export function captureTeamStats(snap: MatchSnapshot, team: 'red' | 'blue', stats?: Team): TeamStatsMsg {
  const visible = {
    control: snap[`${team}Control`],
    damage: snap[`${team}DamageDealt`],
    shots: snap[`${team}AmmoFired`],
    ammoPurchased: snap[`${team}AmmoPurchased`],
    ammo42Purchased: snap[`${team}Ammo42Purchased`],
    assemblyLevel: snap[`${team}AssemblyLevel`],
    outpostStoppedAt: snap[`${team}OutpostStoppedAt`],
    warning: snap[`${team}Warning`],
  };
  if (!stats) return visible;
  return {
    ...visible,
    damage: stats.damageDealt,
    shots: stats.ammoFired,
    logistics: stats.logistics,
    shield: stats.shield,
    ammoPurchased: stats.ammoPurchased,
    ammo42Purchased: stats.ammo42Purchased,
    assemblyLevel: stats.assemblyLevel,
    assemblyIncome: stats.assemblyIncome,
    assemblyClock: stats.assemblyClock,
    maxBaseDeficit: stats.maxBaseDeficit,
    maxControlDeficit: stats.maxControlDeficit,
    dualYellowCards: stats.dualYellowCards,
    warning: stats.warning,
    assembly: stats.assembly,
    armor: stats.armor,
    outpostStoppedAt: stats.outpostStoppedAt ?? undefined,
    dartWindowSeconds: stats.dartWindowSeconds ?? undefined,
    minimumBaseHp: stats.minimumBaseHp,
    controlRemainder: stats.controlRemainder,
    compensationSteps: stats.compensationSteps,
    firstDamage: stats.firstDamageTime ?? undefined,
    firstShot: stats.firstShotTime ?? undefined,
  };
}
