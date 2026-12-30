import type { MatchRobotSnapshot, MatchSnapshot, TeamSide } from '@/contracts';
import { MatchStage } from '@/contracts';
import { playerScreenMask } from '@/app/runtime/PlayerScreen';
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
const UNCAPPED_NON_7V7_QUOTA = 9990;

/**
 * Matches 2027 `RefereeEngine2027` `canBuyHere` eligibility:
 * - Own Supply Zone (`inSupplyZone` / RFID bit 0)
 * - In RMUC 2027 7V7: Own Base (RFID bit 2 Red / bit 3 Blue or `inBaseZone`),
 *   friendly fully-controlled Outpost (RFID bit 8 Red / bit 9 Blue or `inFriendlyOutpostZone`),
 *   or Own Sniper Peak (RFID bit 10).
 */
export function canRobotUseLocalSupplyZone(
  snapshot: MatchSnapshot,
  robot: MatchRobotSnapshot,
): boolean {
  const ext = robot as MatchRobotSnapshot & {
    inBaseZone?: boolean;
    inFriendlyOutpostZone?: boolean;
    canBuyHere?: boolean;
  };
  if (robot.inSupplyZone || ext.canBuyHere) return true;
  if (!hasOfficial7v7Props(snapshot.arenaId)) return false;

  const mask1 = robot.rfidMask1 >>> 0;
  const ownTeamIdx = robot.team === 'blue' ? 1 : 0;

  if (ext.inBaseZone || (mask1 & (1 << (2 + ownTeamIdx))) !== 0) {
    return true;
  }

  if (ext.inFriendlyOutpostZone) {
    return true;
  }

  const outpostTerritories = snapshot.territories.filter((t) => t.kind === 0);
  if (outpostTerritories.length > 0) {
    for (const t of outpostTerritories) {
      if (t.temporaryOwner !== 'none' || t.fullOwner !== robot.team) continue;
      const outpostIdx = t.team === 'blue' ? 1 : 0;
      if ((mask1 & (1 << (8 + outpostIdx))) !== 0) return true;
    }
  } else if ((mask1 & (1 << (8 + ownTeamIdx))) !== 0) {
    return true;
  }

  if ((mask1 & (1 << 10)) !== 0) {
    return true;
  }

  return false;
}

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
  supplyModal: SupplyModalMode;
  showRespawnModal: boolean;
  timedRespawn: boolean;
  isPaused: boolean;
  respawnCost: number;
  respawnRemaining: number;
  respawnReady: boolean;
  respawnPct: number;
  canBuyImmediateRespawn: boolean;
}

function isPracticeStage(snapshot: MatchSnapshot): boolean {
  const stage = snapshot.stage === MatchStage.Paused ? snapshot.pausedFromStage : snapshot.stage;
  return snapshot.arenaId === 'lab_flat' ||
    stage === MatchStage.NotStarted ||
    stage === MatchStage.Preparation ||
    stage === MatchStage.SelfCheck ||
    stage === MatchStage.Countdown5s;
}

export function canBuyRespawn(snapshot: MatchSnapshot, robot: MatchRobotSnapshot | undefined): boolean {
  if (!robot || !hasOfficial7v7Props(snapshot.arenaId) || snapshot.stage === MatchStage.Paused ||
      playerScreenMask(snapshot.stage, robot) !== 'respawn') return false;
  const gold = robot.team === 'red' ? snapshot.redGold : snapshot.blueGold;
  return isPracticeStage(snapshot) || gold >= computeImmediateRespawnCost(snapshot.elapsedSeconds, robot.level);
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
  const isPractice = isPracticeStage(snapshot);

  // Slot #1 is Heavy (重装, 42mm); Infantry/other slots use 17mm.
  const isHero = Boolean(robot && robot.robotId % 100 === 1);
  const caliberLabel = isHero ? '42 mm' : '17 mm';
  const caliberCompact = isHero ? '42mm' : '17mm';
  const supplyStep = isHero ? HERO_42MM_STEP : SUPPLY_AMMO_STEP;
  const unitCost = isHero ? HERO_42MM_UNIT_COST : 1;

  const isTeamRed = robot ? robot.team === 'red' : viewerTeam === 'red';
  const teamGold = isTeamRed ? snapshot.redGold : snapshot.blueGold;
  // Only RMUC 2027 7V7 enforces the 1000-round shared team ammo quota cap.
  // Non-7V7 modes (lab_flat with 999 initial ammo/robot, 3V3, 1V1) bypass the 1000-round cap.
  const hasTeamAmmoQuotaCap = is7v7;
  // Sentry carries its own free magazine and does not draw from the shared team supply quota.
  const supplyQuotaRobots = snapshot.robots.filter(
    (r) => r.team === (isTeamRed ? 'red' : 'blue') && r.robotId % 100 !== 7,
  );
  const quota = hasTeamAmmoQuotaCap
    ? computeAmmoQuotaStatus(supplyQuotaRobots, teamAmmoQuotaTotal, teamAmmoQuotaUsed)
    : {
        used: 0,
        remaining: UNCAPPED_NON_7V7_QUOTA,
        total: UNCAPPED_NON_7V7_QUOTA,
        ratio: 1,
      };

  const maxPurchasable = isHero
    ? Math.max(
        0,
        Math.min(
          isPractice
            ? Math.floor(quota.total / HERO_42MM_QUOTA_WEIGHT)
            : Math.floor(Math.max(0, teamGold) / HERO_42MM_UNIT_COST),
          Math.floor(quota.remaining / HERO_42MM_QUOTA_WEIGHT),
        ),
      )
    : Math.floor(
        Math.min(isPractice ? quota.total : Math.max(0, teamGold), quota.remaining) /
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
  const canBuyLocally = Boolean(robot && canRobotUseLocalSupplyZone(snapshot, robot));

  const localSupplyError: string | null = !robot
    ? '未登录机器人'
    : is1v1
      ? '比赛未开始，无法兑换'
      : snapshot.stage === MatchStage.Paused || snapshot.stage === MatchStage.Settlement
        ? '比赛未开始，无法兑换'
        : !robot.isAlive
          ? '已阵亡，无法兑换'
          : !isPractice && !canBuyLocally
            ? '未在补给区'
            : hasTeamAmmoQuotaCap && quota.remaining < requiredQuotaEquivalent
              ? '已达兑换上限，无法兑换'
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

  const mask = viewerTeam === 'spectator' ? null : playerScreenMask(snapshot.stage, robot);
  const showRespawnModal = mask === 'respawn';
  const supplyModal = mask || activeModal === 'respawn' ? 'none' : activeModal;
  const timedRespawn = !is1v1;
  const isPaused = snapshot.stage === MatchStage.Paused;
  const respawnCost = isPractice ? 0 : computeImmediateRespawnCost(snapshot.elapsedSeconds, robot?.level ?? 1);
  const respawnRemaining = Math.max(0, robot?.respawnRemainingSeconds ?? 0);
  const respawnTotal = Math.max(1, robot?.respawnTotalSeconds ?? 15);
  const respawnReady = !isPaused && (isPractice || (timedRespawn && respawnRemaining <= 0.05));
  const respawnPct = respawnReady
    ? 100
    : Math.max(0, Math.min(100, ((respawnTotal - respawnRemaining) / respawnTotal) * 100));
  const canBuyImmediateRespawn = showRespawnModal && canBuyRespawn(snapshot, robot);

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
    supplyModal,
    showRespawnModal,
    timedRespawn,
    isPaused,
    respawnCost,
    respawnRemaining,
    respawnReady,
    respawnPct,
    canBuyImmediateRespawn,
  };
}
