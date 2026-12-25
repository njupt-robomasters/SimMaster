import type { MatchRobotSnapshot, MatchSnapshot, TeamSide } from '@/contracts';
import { MatchStage } from '@/contracts';
import type { PendingDeliveryState, SupplyModalMode } from '../hudTypes';
import {
  computeAmmoQuotaStatus,
  computeImmediateRespawnCost,
  computeRemoteHealthCost,
  hasOfficial7v7Props,
  REMOTE_AMMO_AMOUNT,
  REMOTE_AMMO_COST,
  SUPPLY_AMMO_STEP,
} from '../hudUtils';

export interface DerivedSupplyModalsState {
  is7v7: boolean;
  isHero: boolean;
  isPractice: boolean;
  caliberLabel: string;
  caliberCompact: string;
  teamGold: number;
  quota: ReturnType<typeof computeAmmoQuotaStatus>;
  maxPurchasable: number;
  clampedSupplyAmount: number;
  localSupplyError: string | null;
  remoteHpRestoreAmount: number;
  remoteHpCost: number;
  remoteCommonError: string | null;
  remoteHpError: string | null;
  remoteAmmoError: string | null;
  isDeadOverlay: boolean;
  showRespawnModal: boolean;
  timedRespawn: boolean;
  respawnCost: number;
  respawnRemaining: number;
  respawnReady: boolean;
  respawnPct: number;
  canBuyImmediateRespawn: boolean;
}

export function deriveSupplyModalsState(params: {
  snapshot: MatchSnapshot;
  robot: MatchRobotSnapshot | undefined;
  viewerTeam: TeamSide;
  activeModal: SupplyModalMode;
  supplyAmount: number;
  pendingDelivery?: PendingDeliveryState | null;
  teamAmmoQuotaTotal: number;
  teamAmmoQuotaUsed?: number;
  outOfCombatSeconds: number;
}): DerivedSupplyModalsState {
  const {
    snapshot,
    robot,
    viewerTeam,
    activeModal,
    supplyAmount,
    pendingDelivery,
    teamAmmoQuotaTotal,
    teamAmmoQuotaUsed,
    outOfCombatSeconds,
  } = params;

  const is7v7 = hasOfficial7v7Props(snapshot.arenaId);
  const is1v1 = snapshot.arenaId === 'rmul2027_1v1';
  const isPractice =
    snapshot.arenaId === 'lab_flat' ||
    snapshot.stage === MatchStage.NotStarted ||
    snapshot.stage === MatchStage.Preparation ||
    snapshot.stage === MatchStage.SelfCheck ||
    snapshot.stage === MatchStage.Countdown5s;

  const isHero = Boolean(robot && robot.robotId % 100 === 1);
  const caliberLabel = isHero ? '42 mm' : '17 mm';
  const caliberCompact = isHero ? '42mm' : '17mm';

  const isTeamRed = robot ? robot.team === 'red' : viewerTeam === 'red';
  const teamGold = isTeamRed ? snapshot.redGold : snapshot.blueGold;
  // Sentry carries its own free magazine and does not draw from the shared team supply quota.
  const supplyQuotaRobots = snapshot.robots.filter(
    (r) => r.team === (isTeamRed ? 'red' : 'blue') && r.robotId % 100 !== 7,
  );
  const quota = computeAmmoQuotaStatus(supplyQuotaRobots, teamAmmoQuotaTotal, teamAmmoQuotaUsed);

  const budgetAvailable = isPractice ? teamAmmoQuotaTotal : Math.max(0, teamGold);
  const maxPurchasable =
    Math.floor(Math.min(budgetAvailable, quota.remaining) / SUPPLY_AMMO_STEP) * SUPPLY_AMMO_STEP;

  const clampedSupplyAmount = Math.max(
    SUPPLY_AMMO_STEP,
    Math.min(Math.max(SUPPLY_AMMO_STEP, maxPurchasable), supplyAmount),
  );

  const localSupplyError: string | null = !robot
    ? '请先按 P 登录机器人'
    : is1v1
      ? '1V1 赛场未开放兑换'
      : snapshot.stage === MatchStage.Paused || snapshot.stage === MatchStage.Settlement
        ? '仅正式比赛阶段可兑换'
        : !robot.isAlive
          ? '机器人战亡，复活后可兑换'
          : !isPractice && !robot.inSupplyZone
            ? '未在补给区或可补弹增益点'
            : quota.remaining < clampedSupplyAmount
              ? `超出本局全队购弹上限（剩余 ${quota.remaining} 发）`
              : !isPractice && teamGold < clampedSupplyAmount
                ? '队伍金币不足，无法兑换'
                : null;

  const remoteHpRestoreAmount = robot ? Math.round(robot.maxHp * 0.6) : 0;
  const remoteHpCost = computeRemoteHealthCost(snapshot.elapsedSeconds);
  const remoteCommonError: string | null = !robot
    ? '请先按 P 登录机器人'
    : !is7v7
      ? '远程兑换仅限 7V7 赛场'
      : snapshot.stage === MatchStage.Paused || snapshot.stage === MatchStage.Settlement
        ? '仅正式比赛阶段可兑换'
        : !robot.isAlive
          ? '机器人战亡，复活后可兑换'
          : outOfCombatSeconds > 0.05
            ? `未脱战（剩余 ${Math.ceil(outOfCombatSeconds)}s）`
            : pendingDelivery && pendingDelivery.remainingSeconds > 0.05
              ? `物资运送中（剩余 ${Math.ceil(pendingDelivery.remainingSeconds)}s）`
              : null;

  const remoteHpError =
    remoteCommonError ?? (!isPractice && teamGold < remoteHpCost ? '队伍金币不足，无法兑换' : null);
  const remoteAmmoError =
    remoteCommonError ??
    (quota.remaining < REMOTE_AMMO_AMOUNT
      ? '本次兑换将超过全队 1000 发购弹上限'
      : !isPractice && teamGold < REMOTE_AMMO_COST
        ? '队伍金币不足，无法兑换'
        : null);

  const isDeadOverlay = Boolean(
    robot &&
      !robot.isAlive &&
      robot.isOnline &&
      !robot.isRedCardEjected &&
      snapshot.stage !== MatchStage.Settlement,
  );
  const showRespawnModal = isDeadOverlay || activeModal === 'respawn';
  const timedRespawn = !is1v1;
  const respawnCost = computeImmediateRespawnCost(snapshot.elapsedSeconds, robot?.level ?? 1);
  const respawnRemaining = Math.max(0, robot?.respawnRemainingSeconds ?? 0);
  const respawnTotal = Math.max(1, robot?.respawnTotalSeconds ?? 15);
  const respawnReady = !timedRespawn || respawnRemaining <= 0.05;
  const respawnPct = respawnReady
    ? 100
    : Math.max(0, Math.min(100, ((respawnTotal - respawnRemaining) / respawnTotal) * 100));
  const canBuyImmediateRespawn = Boolean(
    is7v7 &&
      robot &&
      (isPractice || teamGold >= respawnCost) &&
      snapshot.stage !== MatchStage.Settlement &&
      snapshot.stage !== MatchStage.Paused,
  );

  return {
    is7v7,
    isHero,
    isPractice,
    caliberLabel,
    caliberCompact,
    teamGold,
    quota,
    maxPurchasable,
    clampedSupplyAmount,
    localSupplyError,
    remoteHpRestoreAmount,
    remoteHpCost,
    remoteCommonError,
    remoteHpError,
    remoteAmmoError,
    isDeadOverlay,
    showRespawnModal,
    timedRespawn,
    respawnCost,
    respawnRemaining,
    respawnReady,
    respawnPct,
    canBuyImmediateRespawn,
  };
}
