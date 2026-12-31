import { MatchStage, type MatchSnapshot, type MatchRobotSnapshot, type TeamSide } from '@/contracts';
import { derivePenaltyScreenState, playerScreenMask } from '@/app/runtime/PlayerScreen';
import type { RuneSideState } from '@/sim/referee';
import type { LargeRuneScoreState, PendingDeliveryState } from '@/ui/hud/hudTypes';
import { canBuyRespawn } from '@/ui/hud/overlays/supplyModalState';

/**
 * Returns true strictly when `robotId` represents an actively ONLINE robot that a Spectator
 * may attach to for FPV (1) / TPV (2) viewing (rejects offline / `未参战` / unoccupied slots).
 */
export function isRobotOnlineForSpectator(
  snapshot: MatchSnapshot | null | undefined,
  robotId: number,
  membersByRobotId?: ReadonlyMap<number, { isOnline: boolean }>,
): boolean {
  if (!snapshot || !Number.isInteger(robotId) || robotId <= 0) return false;
  const unit = snapshot.robots.find((r) => r.robotId === robotId);
  if (!unit || !unit.isOnline) return false;
  const member = membersByRobotId?.get(robotId);
  if (member && !member.isOnline) return false;
  return true;
}

/**
 * Matches legacy `MatchModels.cs:175-182` (`CanBuyRespawn`):
 * F1 buy-respawn is strictly eligible only in RMUC 7V7 while the local robot is dead, online,
 * not red-card ejected, not Paused/Settlement, and (practice or team gold >= immediate respawn cost).
 */
export function canOpenRespawnModal(
  snapshot: MatchSnapshot | null | undefined,
  robotId: number,
): boolean {
  if (!snapshot || robotId <= 0) return false;
  return canBuyRespawn(snapshot, snapshot.robots.find((r) => r.robotId === robotId));
}

export function derivePlayerView(
  snapshot: MatchSnapshot,
  isArenaScreen: boolean,
  selectedTeam: TeamSide,
  selectedRobotId: number,
) {
  const isSpectator = selectedTeam === 'spectator' || selectedRobotId <= 0;
  const localMatchRobot = !isSpectator ? snapshot.robots.find((r) => r.robotId === selectedRobotId) : undefined;
  const penaltyState = derivePenaltyScreenState(localMatchRobot);
  const competitionBlocked = isArenaScreen && playerScreenMask(snapshot.stage, localMatchRobot, penaltyState) !== null;
  const robotActiveOnline = Boolean(
    isArenaScreen &&
      !isSpectator &&
      snapshot.stage !== MatchStage.Settlement &&
      (!localMatchRobot || (
        localMatchRobot.isOnline &&
        localMatchRobot.isAlive &&
        !localMatchRobot.isRedCardEjected &&
        !competitionBlocked &&
        (localMatchRobot.gimbalPowerOn ?? true)
      )),
  );
  return {
    isArenaScreen, selectedTeam, selectedRobotId, isSpectator, localMatchRobot,
    penaltyState, competitionBlocked, robotActiveOnline,
  };
}

export type PlayerView = ReturnType<typeof derivePlayerView>;

export function pendingDeliveryFor(localMatchRobot?: MatchRobotSnapshot): PendingDeliveryState | null {
  if (!localMatchRobot) return null;
  const ammoDelay = localMatchRobot.pendingAmmoDelaySeconds ?? 0;
  const healDelay = localMatchRobot.pendingHealDelaySeconds ?? 0;
  if (ammoDelay > 0.05 && ammoDelay >= healDelay) {
    const defaultAmt = localMatchRobot.robotId % 100 === 1 ? 10 : 100;
    return {
      kind: 'ammo',
      remainingSeconds: ammoDelay,
      totalSeconds: 6,
      amount:
        localMatchRobot.pendingAmmoAmount && localMatchRobot.pendingAmmoAmount > 0
          ? localMatchRobot.pendingAmmoAmount
          : defaultAmt,
    };
  }
  if (healDelay > 0.05) {
    return {
      kind: 'hp',
      remainingSeconds: healDelay,
      totalSeconds: 6,
      amount:
        localMatchRobot.pendingHealAmount && localMatchRobot.pendingHealAmount > 0
          ? localMatchRobot.pendingHealAmount
          : Math.round(localMatchRobot.maxHp * 0.6),
    };
  }
  return null;
}

export function deriveRuneView(
  snapshot: MatchSnapshot,
  { localMatchRobot, selectedRobotId, isSpectator, isArenaScreen }: PlayerView,
  anyModalOpen: boolean,
  runeSides: readonly [RuneSideState, RuneSideState],
) {
  const teamRuneSide = localMatchRobot?.team === 'blue' ? runeSides[1] : runeSides[0];
  const localSlotNum = selectedRobotId % 100;
  const isInfantrySeat = !isSpectator && (localSlotNum === 3 || localSlotNum === 4 || localSlotNum === 5);

  // Official BigRuneStatus gate (`GameAssembly.dll` RVA 0x3DA70B):
  // Logged-in Infantry, online, alive, no modal open, 7V7 idle rune with opportunities >= 1.
  const canActivatePowerRune = Boolean(
    isArenaScreen &&
      !anyModalOpen &&
      isInfantrySeat &&
      snapshot.arenaId === 'rmuc2027_7v7' &&
      (snapshot.stage === MatchStage.NotStarted || snapshot.stage === MatchStage.InProgress) &&
      localMatchRobot?.isOnline &&
      localMatchRobot.isAlive &&
      !localMatchRobot.isRedCardEjected &&
      teamRuneSide.stage === 0 &&
      teamRuneSide.opportunities >= 1,
  );

  const largeRuneDetails: LargeRuneScoreState | null =
    !isSpectator && snapshot.arenaId === 'rmuc2027_7v7'
      ? {
          rings: teamRuneSide.rings,
          groups: teamRuneSide.groups,
          minimumRing: teamRuneSide.large ? 1 + 3 * Math.min(2, teamRuneSide.completedLarge) : 1,
          opportunities: teamRuneSide.opportunities,
          activatedCount: teamRuneSide.completedLarge,
          blanking: teamRuneSide.blanking > 0,
          noTimeout: teamRuneSide.noTimeout,
        }
      : null;

  return { canActivatePowerRune, largeRuneDetails };
}
