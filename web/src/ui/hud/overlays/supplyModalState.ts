import type { MatchRobotSnapshot, MatchSnapshot, TeamSide } from '@/contracts';
import { MatchStage } from '@/contracts';
import type { PendingDeliveryState, SupplyModalMode } from '../hudTypes';
import {
  computeAmmoQuotaStatus,
  computeImmediateRespawnCost,
  computeRemoteHealthCost,
  computeSupplyStepper,
  hasOfficial7v7Props,
  REMOTE_AMMO_AMOUNT,
  REMOTE_AMMO_COST,
  SUPPLY_AMMO_STEP,
} from '../hudUtils';

export const HERO_42MM_STEP = 1;
export const HERO_42MM_UNIT_COST = 15;
export const HERO_42MM_QUOTA_WEIGHT = 10;
export const REMOTE_42MM_AMMO_AMOUNT = 10;
export const REMOTE_42MM_AMMO_COST = REMOTE_AMMO_COST;

export function computeSupplyAmountStepper(
  currentAmount: number,
  deltaOrAction: number | 'max' | 'clear',
  available: number,
  step: number,
): number {
  if (step === SUPPLY_AMMO_STEP) {
    return computeSupplyStepper(currentAmount, deltaOrAction, available);
  }
  const safeStep = Math.max(1, Math.trunc(step));
  const safeAvail = Math.max(0, Math.floor(available / safeStep) * safeStep);
  const upper = Math.max(safeStep, safeAvail);
  if (deltaOrAction === 'max') return upper;
  if (deltaOrAction === 'clear') return safeStep;
  const raw = currentAmount + deltaOrAction;
  const aligned = Math.trunc(raw / safeStep) * safeStep;
  return Math.max(safeStep, Math.min(upper, aligned));
}

export interface DerivedSupplyModalsState {
  is7v7: boolean;
  isHero: boolean;
  isPractice: boolean;
  caliberLabel: string;
  caliberCompact: string;
  supplyStep: number;
  unitCost: number;
  localSupplyCost: number;
  teamGold: number;
  quota: ReturnType<typeof computeAmmoQuotaStatus>;
  maxPurchasable: number;
  clampedSupplyAmount: number;
  localSupplyError: string | null;
  remoteHpRestoreAmount: number;
  remoteHpCost: number;
  remoteAmmo17Amount: number;
  remoteAmmo17Cost: number;
  remoteAmmo42Amount: number;
  remoteAmmo42Cost: number;
  remoteCommonError: string | null;
  remoteHpError: string | null;
  remoteAmmoError: string | null;
  remoteAmmo17Error: string | null;
  remoteAmmo42Error: string | null;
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

  // Slot #1 is Heavy (重装, 42mm); Infantry/other slots use 17mm.
  const isHero = Boolean(robot && robot.robotId % 100 === 1);
  const caliberLabel = isHero ? '42 mm' : '17 mm';
  const caliberCompact = isHero ? '42mm' : '17mm';
  const supplyStep = isHero ? HERO_42MM_STEP : SUPPLY_AMMO_STEP;
  const unitCost = isHero ? HERO_42MM_UNIT_COST : 1;

  const isTeamRed = robot ? robot.team === 'red' : viewerTeam === 'red';
  const teamGold = isTeamRed ? snapshot.redGold : snapshot.blueGold;
  // Sentry carries its own free magazine and does not draw from the shared team supply quota.
  const supplyQuotaRobots = snapshot.robots.filter(
    (r) => r.team === (isTeamRed ? 'red' : 'blue') && r.robotId % 100 !== 7,
  );
  const quota = computeAmmoQuotaStatus(supplyQuotaRobots, teamAmmoQuotaTotal, teamAmmoQuotaUsed);

  const maxPurchasable = isHero
    ? Math.max(
        0,
        Math.min(
          isPractice
            ? Math.floor(teamAmmoQuotaTotal / HERO_42MM_QUOTA_WEIGHT)
            : Math.floor(Math.max(0, teamGold) / HERO_42MM_UNIT_COST),
          Math.floor(quota.remaining / HERO_42MM_QUOTA_WEIGHT),
        ),
      )
    : Math.floor(
        Math.min(isPractice ? teamAmmoQuotaTotal : Math.max(0, teamGold), quota.remaining) /
          SUPPLY_AMMO_STEP,
      ) * SUPPLY_AMMO_STEP;

  const clampedSupplyAmount = Math.max(
    supplyStep,
    Math.min(Math.max(supplyStep, maxPurchasable), Math.trunc(supplyAmount)),
  );
  const localSupplyCost = clampedSupplyAmount * unitCost;
  const requiredQuotaEquivalent = isHero
    ? clampedSupplyAmount * HERO_42MM_QUOTA_WEIGHT
    : clampedSupplyAmount;

  const localSupplyError: string | null = !robot
    ? '请先按 P 登录机器人'
    : is1v1
      ? '1V1 赛场未开放兑换'
      : snapshot.stage === MatchStage.Paused || snapshot.stage === MatchStage.Settlement
        ? '仅正式比赛阶段可兑换'
        : !robot.isAlive
          ? '机器人战亡，复活后可兑换'
          : !isPractice && !robot.inSupplyZone
            ? '未在补给区'
            : quota.remaining < requiredQuotaEquivalent
              ? `超出本局全队购弹上限（剩余 ${isHero ? Math.floor(quota.remaining / HERO_42MM_QUOTA_WEIGHT) : quota.remaining} 发）`
              : !isPractice && teamGold < localSupplyCost
                ? '金币不足，无法兑换'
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
    remoteCommonError ?? (!isPractice && teamGold < remoteHpCost ? '金币不足，无法兑换' : null);
  const remoteAmmo17Error =
    remoteCommonError ??
    (isHero
      ? '当前重装机器人仅支持 42mm 弹丸'
      : quota.remaining < REMOTE_AMMO_AMOUNT
        ? '本次兑换将超过全队 1000 发购弹上限'
        : !isPractice && teamGold < REMOTE_AMMO_COST
          ? '金币不足，无法兑换'
          : null);
  const remoteAmmo42Error =
    remoteCommonError ??
    (!isHero
      ? '当前机器人仅支持 17mm 弹丸'
      : quota.remaining < REMOTE_42MM_AMMO_AMOUNT * HERO_42MM_QUOTA_WEIGHT
        ? '本次兑换将超过全队购弹上限'
        : !isPractice && teamGold < REMOTE_42MM_AMMO_COST
          ? '金币不足，无法兑换'
          : null);
  const remoteAmmoError = isHero ? remoteAmmo42Error : remoteAmmo17Error;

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
    supplyStep,
    unitCost,
    localSupplyCost,
    teamGold,
    quota,
    maxPurchasable,
    clampedSupplyAmount,
    localSupplyError,
    remoteHpRestoreAmount,
    remoteHpCost,
    remoteAmmo17Amount: REMOTE_AMMO_AMOUNT,
    remoteAmmo17Cost: REMOTE_AMMO_COST,
    remoteAmmo42Amount: REMOTE_42MM_AMMO_AMOUNT,
    remoteAmmo42Cost: REMOTE_42MM_AMMO_COST,
    remoteCommonError,
    remoteHpError,
    remoteAmmoError,
    remoteAmmo17Error,
    remoteAmmo42Error,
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
