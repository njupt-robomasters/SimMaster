import { RefereeBuffKind, RefereeBuffSource } from './RuleSet2027';
import {
  isHeavyId,
  isInfantryId,
  isRobotAlive,
  isSentryId,
  teamIndex,
  type RefereeBuffState,
  type RobotInternalState,
} from './refereeInternalTypes';

// Only the continuous points in 0x0209 use a release delay. Crossing cards must
// always be processed in physical detection order, including their falling edge.
const ACTIVATION_BITS = 14;
const ZONE_MASK = (1n << BigInt(ACTIVATION_BITS)) - 1n;
const RELEASE_DELAY = 2;

function eligibleZones(id: number, mask: number): number {
  if (isHeavyId(id)) return mask;
  if (isInfantryId(id) || isSentryId(id)) return mask & ~(1 << 1);
  return 0;
}

export function detectedZones(robot: RobotInternalState): number {
  if (!robot.isOnline || !isRobotAlive(robot)) return 0;
  return eligibleZones(robot.id, Number(robot.rfidMask & ZONE_MASK));
}

function sourceMask(robot: RobotInternalState, buff: RefereeBuffState): number {
  const team = teamIndex(robot.team);
  switch (buff.sourceCode) {
    case RefereeBuffSource.Supply: return 1;
    case RefereeBuffSource.BaseTerritory: return 1 << (2 + team);
    case RefereeBuffSource.Fortress:
      return 1 << (buff.kind === RefereeBuffKind.Vulnerability ? 5 - team : 4 + team);
    case RefereeBuffSource.OutpostTerritory:
      return buff.outpostSide ? 1 << (8 + teamIndex(buff.outpostSide)) : 3 << 8;
    case RefereeBuffSource.Highland:
      if (buff.source === 'terrain.SniperPoint') return 1 << 10;
      return buff.source === 'terrain.CentralHighGround' ? 3 << 6 : 3 << 11;
    default: return 0;
  }
}

/** A shared high-ground effect stays sustained while any contributing card
 * is still detected. Once all are lost, the last deadline ends the effect. */
export function remainingZoneGrace(
  robot: RobotInternalState,
  buff: RefereeBuffState,
  now: number,
): number | undefined {
  if (!buff.isSustainedActive || !robot.zoneGrace.size) return undefined;
  let active = robot.activeZoneMask & sourceMask(robot, buff);
  if (!active) return undefined;
  let deadline = now;
  while (active) {
    const bit = 31 - Math.clz32(active);
    const end = robot.zoneGrace.get(bit);
    if (end === undefined) return undefined;
    deadline = Math.max(deadline, end);
    active &= ~(1 << bit);
  }
  return deadline - now;
}

export function removeContinuousEffects(robot: RobotInternalState): void {
  robot.canBuyHere = false;
  if (!robot.buffs.length) return;
  robot.buffs = robot.buffs.filter(b => !b.isSustainedActive || !sourceMask(robot, b));
}

export function clearRobotActivations(robot: RobotInternalState): void {
  robot.zoneGrace.clear();
  robot.activeZoneMask = 0;
  // RMUC §5.3.2 counts a dead robot physically in supply for the respawn
  // timer, even though it can no longer purchase, capture, or hold a buff.
  robot.atSupply = robot.isOnline && !robot.ejected && !isRobotAlive(robot) && (robot.rfidMask & 1n) !== 0n;
  removeContinuousEffects(robot);
}

/** Only a previously active point has a release delay. A queued defender
 * leaving before its turn must not acquire the fortress from a distance. */
export function observeZones(robot: RobotInternalState, now: number, previous: number): void {
  if (!robot.isOnline || !isRobotAlive(robot)) {
    clearRobotActivations(robot);
    return;
  }
  const detected = detectedZones(robot);
  let lost = previous & ~detected;
  while (lost) {
    const bit = 31 - Math.clz32(lost);
    if (!robot.zoneGrace.has(bit)) robot.zoneGrace.set(bit, now + RELEASE_DELAY);
    lost &= ~(1 << bit);
  }
  for (const bit of robot.zoneGrace.keys()) {
    if ((detected & (1 << bit)) || !(previous & (1 << bit))) robot.zoneGrace.delete(bit);
  }
  robot.activeZoneMask = previous | detected;
  robot.atSupply = (robot.activeZoneMask & 1) !== 0;
}

export function expireZones(robot: RobotInternalState, now: number): boolean {
  let expired = false;
  for (const [bit, deadline] of robot.zoneGrace) {
    if (deadline > now + 1e-8) continue;
    robot.zoneGrace.delete(bit);
    robot.activeZoneMask &= ~(1 << bit);
    expired = true;
  }
  if (expired) robot.atSupply = (robot.activeZoneMask & 1) !== 0;
  return expired;
}

export function captureZoneGrace(robot: RobotInternalState, now: number): number[] | undefined {
  if (!robot.zoneGrace.size) return undefined;
  const seconds = new Array<number>(Math.max(...robot.zoneGrace.keys()) + 1).fill(0);
  for (const [bit, deadline] of robot.zoneGrace) seconds[bit] = Math.max(0, deadline - now);
  return seconds;
}

export function hydrateZones(robot: RobotInternalState, now: number, grace?: readonly number[]): void {
  robot.zoneGrace.clear();
  if (!robot.isOnline || !isRobotAlive(robot) || robot.weaknessRemaining > 0) {
    clearRobotActivations(robot);
    return;
  }
  robot.activeZoneMask = detectedZones(robot);
  if (grace) {
    for (let bit = 0; bit < Math.min(ACTIVATION_BITS, grace.length); bit++) {
      const remaining = grace[bit];
      if (!(remaining > 0 && remaining <= RELEASE_DELAY + 1e-8)) continue;
      const eligible = eligibleZones(robot.id, 1 << bit);
      if (!eligible || (robot.activeZoneMask & eligible)) continue;
      robot.zoneGrace.set(bit, now + remaining);
      robot.activeZoneMask |= eligible;
    }
  }
  robot.atSupply = (robot.activeZoneMask & 1) !== 0;
}
