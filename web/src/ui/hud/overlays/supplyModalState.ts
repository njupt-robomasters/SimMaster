import { MatchStage, type MatchRobotSnapshot, type MatchSnapshot, type TeamSide } from '@/contracts';
import type { SupportedLanguage } from '@/i18n';
import { isHeavyId } from '@/sim/launcherSettings';
import { playerScreenMask } from '@/app/runtime/PlayerScreen';
import {
  canBuyRespawn,
  canConfirmRespawn,
  canOpenExchange,
  playerPracticeStage,
  respawnPrice,
} from '@/app/runtime/PlayerEligibility';
import {
  getLogisticsLambda2027,
  getRuleSet2027,
  getRemoteHealthCost2027,
  HERO_42MM_SUPPLY_STEP,
  HERO_42MM_UNIT_COST,
  RefereeTerritoryKind,
  REMOTE_42MM_AMMO_AMOUNT,
  REMOTE_AMMO_AMOUNT,
  REMOTE_AMMO_COST,
  RMUC_AMMO_42_QUOTA,
  RMUC_AMMO_QUOTA,
  SUPPLY_AMMO_STEP,
} from '@/sim/referee/RuleSet2027';
import type { PendingDeliveryState, SupplyModalMode } from '../hudTypes';
import { computeAmmoQuotaStatus, computeSupplyStepper } from '../utils/matchEconomyAndBuffs';

export { computeSupplyStepper as computeSupplyAmountStepper } from '../utils/matchEconomyAndBuffs';

const RMUC_BASE_HP = getRuleSet2027('rmuc2027_7v7').baseHp;

/** Use the effective RFID mask (including the leave grace period) for local exchange. */
export function canRobotUseLocalSupplyZone(snapshot: MatchSnapshot, robot: MatchRobotSnapshot): boolean {
  const mask = robot.activeZoneMask ?? robot.rfidMask1;
  if (robot.inSupplyZone || (mask & 1) !== 0) return true;
  if (snapshot.arenaId !== 'rmuc2027_7v7') return false;
  const base = robot.team === 'red' ? 2 : 3;
  if ((mask & ((1 << base) | (1 << 10))) !== 0) return true;
  return snapshot.territories.some((post) =>
    post.kind === RefereeTerritoryKind.Outpost && post.temporaryOwner === 'none' &&
    post.fullOwner === robot.team && (mask & (1 << (post.team === 'red' ? 8 : 9))) !== 0,
  );
}

function purchasedRounds(snapshot: MatchSnapshot, red: boolean, heavy: boolean): number {
  if (heavy) return (red ? snapshot.redAmmo42Purchased : snapshot.blueAmmo42Purchased) ?? 0;
  return (red ? snapshot.redAmmoPurchased : snapshot.blueAmmoPurchased) ?? 0;
}

interface SupplyInputs {
  language?: SupportedLanguage;
  snapshot: MatchSnapshot;
  robot: MatchRobotSnapshot | undefined;
  viewerTeam: TeamSide;
  activeModal: SupplyModalMode;
  supplyAmount: number;
  pendingDelivery?: PendingDeliveryState | null;
  outOfCombatSeconds: number;
}

export type DerivedSupplyModalsState = ReturnType<typeof deriveSupplyModalsState>;

export function deriveSupplyModalsState({
  snapshot, robot, viewerTeam, activeModal, supplyAmount, pendingDelivery, outOfCombatSeconds, language,
}: SupplyInputs) {
  const en = language === 'en-US';
  const unavailable = en ? 'Unavailable' : '无法兑换';
  const insufficient = en ? 'Not enough gold' : '金币不足，无法兑换';
  const is7v7 = snapshot.arenaId === 'rmuc2027_7v7';
  const is1v1 = snapshot.arenaId === 'rmul2027_1v1';
  const isPractice = playerPracticeStage(snapshot);
  const isHero = Boolean(robot && isHeavyId(robot.robotId));
  const isRed = (robot?.team ?? viewerTeam) === 'red';
  const teamGold = isRed ? snapshot.redGold : snapshot.blueGold;
  const supplyStep = isHero ? HERO_42MM_SUPPLY_STEP : SUPPLY_AMMO_STEP;
  const unitCost = isHero ? HERO_42MM_UNIT_COST : 1;
  const total = isHero ? RMUC_AMMO_42_QUOTA : RMUC_AMMO_QUOTA;
  const quota = computeAmmoQuotaStatus(purchasedRounds(snapshot, isRed, isHero), total);
  const affordable = Math.floor(teamGold / unitCost);
  const available = isPractice ? total : is7v7 ? Math.min(affordable, quota.remaining) : affordable;
  const maxPurchasable = Math.max(0, Math.floor(available / supplyStep) * supplyStep);
  const clampedSupplyAmount = computeSupplyStepper(supplyAmount, 0, maxPurchasable, supplyStep);
  const localSupplyCost = isPractice ? 0 : clampedSupplyAmount * unitCost;
  const seated = robot && robot.team === viewerTeam ? robot : undefined;
  const localAllowed = canOpenExchange(snapshot, seated, 'ammo');
  const remoteAllowed = canOpenExchange(snapshot, seated, 'hp');

  const localSupplyError = !localAllowed || !seated
    ? unavailable
    : seated.weaknessRemainingSeconds > 0
      ? (en ? 'Unavailable while weakened' : '虚弱中，无法兑换')
      : !isPractice && !canRobotUseLocalSupplyZone(snapshot, seated)
        ? (en ? 'Outside supply zone' : '未在补给区')
        : !isPractice && is7v7 && quota.remaining < supplyStep
          ? (en ? 'Team purchase limit reached' : '已达兑换上限，无法兑换')
          : teamGold < localSupplyCost ? insufficient : null;

  // Health and ammo have independent in-flight orders. The server computes healing again on arrival.
  const baseHp = isRed ? snapshot.redBaseHp : snapshot.blueBaseHp;
  const healFraction = 0.6 * getLogisticsLambda2027(RMUC_BASE_HP - baseHp);
  const remoteHpPercent = Number((healFraction * 100).toFixed(1));
  const remoteHpRestoreAmount = Math.round((robot?.maxHp ?? 0) * healFraction);
  const remoteHpCost = isPractice ? 0 : getRemoteHealthCost2027(snapshot.elapsedSeconds);
  const remoteAmmoCost = isPractice ? 0 : REMOTE_AMMO_COST;
  const combatSeconds = Math.max(outOfCombatSeconds, robot?.outOfCombatSeconds ?? 0);
  const remoteCommonError = !remoteAllowed
    ? unavailable
    : combatSeconds > 0
      ? (en ? `In combat (${Math.ceil(combatSeconds)}s)` : `未脱战（剩余 ${Math.ceil(combatSeconds)}s）`)
      : null;
  const deliveryError = (kind: PendingDeliveryState['kind'], remaining = 0) => {
    const order = pendingDelivery?.kind === kind ? pendingDelivery : pendingDelivery?.concurrent;
    const delay = Math.max(remaining, order?.kind === kind ? order.remainingSeconds : 0);
    if (delay <= 0) return null;
    return en ? `In transit (${Math.ceil(delay)}s)` : `物资运送中（剩余 ${Math.ceil(delay)}s）`;
  };
  const remoteHpError = remoteCommonError ?? deliveryError('hp', robot?.pendingHealDelaySeconds) ??
    (teamGold < remoteHpCost ? insufficient : null);
  const remoteAmmoAmount = isHero ? REMOTE_42MM_AMMO_AMOUNT : REMOTE_AMMO_AMOUNT;
  const remoteAmmoError = remoteCommonError ?? deliveryError('ammo', robot?.pendingAmmoDelaySeconds) ??
    (!isPractice && quota.remaining < remoteAmmoAmount
      ? (en ? 'Exceeds team ammunition limit' : '本次兑换将超过全队购弹上限')
      : teamGold < remoteAmmoCost ? insufficient : null);

  const showRespawnModal = playerScreenMask(snapshot.stage, seated) === 'respawn';
  const isPaused = snapshot.stage === MatchStage.Paused;
  const automaticRespawn = snapshot.arenaId === 'rmul2027_3v3' && !isPractice;
  const respawnRemaining = Math.max(0, robot?.respawnRemainingSeconds ?? 0);
  const respawnTotal = Math.max(1, robot?.respawnTotalSeconds ?? 0);
  const respawnReady = canConfirmRespawn(snapshot, seated);
  const respawnPct = respawnReady ? 100 : Math.max(0, Math.min(100, (1 - respawnRemaining / respawnTotal) * 100));
  const supplyModal: SupplyModalMode = activeModal === 'ammo' && localAllowed ? 'ammo' :
    activeModal === 'hp' && remoteAllowed ? 'hp' : 'none';

  return {
    is7v7,
    isHero,
    isPractice,
    supplyStep,
    unitCost,
    localSupplyCost,
    maxPurchasable,
    clampedSupplyAmount,
    localSupplyError,
    remoteHpPercent,
    remoteHpRestoreAmount,
    remoteHpCost,
    remoteAmmo17Amount: REMOTE_AMMO_AMOUNT,
    remoteAmmo17Cost: remoteAmmoCost,
    remoteAmmo42Amount: REMOTE_42MM_AMMO_AMOUNT,
    remoteAmmo42Cost: remoteAmmoCost,
    remoteHpError,
    remoteAmmo17Error: isHero ? '当前重装机器人仅支持 42mm 弹丸' : remoteAmmoError,
    remoteAmmo42Error: !isHero ? '当前机器人仅支持 17mm 弹丸' : remoteAmmoError,
    supplyModal,
    showRespawnModal,
    timedRespawn: !is1v1,
    automaticRespawn,
    isPaused,
    respawnCost: robot ? respawnPrice(snapshot, robot) : 0,
    respawnRemaining,
    respawnReady,
    respawnPct,
    canBuyImmediateRespawn: canBuyRespawn(snapshot, seated),
  };
}
