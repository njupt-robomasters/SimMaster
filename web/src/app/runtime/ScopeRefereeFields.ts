import type { MatchRobotSnapshot, MatchSnapshot } from '@/contracts';
import { RMUC_AMMO_QUOTA } from '@/sim/referee/RuleSet2027';

type Team = MatchRobotSnapshot['team'];

/** 0x0101 describes effective activations, whereas 0x0209 reports immediate RFID contact. */
export function fieldEvents(match: MatchSnapshot | null, team: Team) {
  if (!match) return { event_data: 0, event_data_2: 0 };
  const other = team === 'red' ? 'blue' : 'red';
  let allied = 0;
  let enemy = 0;
  for (const robot of match.robots) {
    if (!robot.isOnline || !robot.isAlive || robot.isRedCardEjected) continue;
    if (robot.team === team) allied |= robot.activeZoneMask ?? 0;
    else enemy |= robot.activeZoneMask ?? 0;
  }
  const stage = match.rune[`${team}Stage`];
  const large = match.rune[`${team}Large`] ?? match.rune.isLarge;
  let first = (allied & 1) | ((allied & (1 << 10)) << 7);
  first |= (stage === 2 ? 1 : stage === 1 ? 2 : 0) << (large ? 3 : 1);
  let second = 0;
  for (const area of match.territories) {
    const side = area.team === 'blue' ? 1 : 0;
    const owner = area.temporaryOwner === team ? 1
      : area.temporaryOwner === 'none' && area.fullOwner === team ? 0 : 2;
    const active = (bit: number) => owner === 2 ? 4 : ((allied >>> bit) & 1) | (((enemy >>> bit) & 1) << 1);
    if (area.kind === 1) {
      first |= active(4 + side) << (5 + 3 * side);
      first |= active(2 + side) << (11 + 3 * side);
      second |= owner << (2 * side);
    } else {
      // The two-bit hill field reserves 3 for hidden. Show own activation when both are present.
      const hill = active(6 + side);
      first |= (owner === 2 ? 3 : (hill & 1) || hill) << (18 + 2 * side);
      first |= active(8 + side) << (22 + 3 * side);
      first |= owner << (28 + 2 * side);
    }
  }
  for (const zone of match.controlZones ?? []) {
    if (zone.id < 0 || zone.id > 2) continue;
    const owner = zone.owner === team ? 1 : zone.owner === other ? 2 : 0;
    const flags = (zone[`${team}Active`] ? 1 : 0) | (zone[`${other}Active`] ? 2 : 0);
    second |= (flags | (owner << 2)) << (16 + 4 * zone.id);
  }
  return { event_data: first >>> 0, event_data_2: second >>> 0 };
}

export function dartFields(seconds: number, word: number) {
  return {
    dart_remaining_time: Math.max(0, Math.min(30, Math.ceil(seconds - 1e-8))),
    dart_info: word & 0x1ff,
    last_target: word & 7,
    target_hits: (word >>> 3) & 7,
    selected_target: (word >>> 6) & 7,
  };
}

export function sentryFields(match: MatchSnapshot | null, robot: MatchRobotSnapshot | undefined) {
  if (!match || !robot || robot.robotId % 100 !== 7) return;
  const status = robot.sentry;
  const purchased = match[`${robot.team}AmmoPurchased`] ?? 0;
  const seconds = (value = 0) => Math.max(0, Math.min(255, Math.ceil(value - 1e-8)));
  return {
    sentry_ammo_purchased: status?.ammoPurchased ?? 0,
    remote_ammo_orders: status?.remoteAmmoOrders ?? 0,
    remote_heal_orders: status?.remoteHealOrders ?? 0,
    free_respawn_ready: robot.canConfirmRespawn ? 1 : 0,
    buy_respawn_ready: robot.canBuyRespawn ? 1 : 0,
    buy_respawn_cost: robot.buyRespawnCost ?? 0,
    out_of_combat: (robot.outOfCombatSeconds ?? 0) <= 0 ? 1 : 0,
    team_ammo_quota_left: match.arenaId === 'rmuc2027_7v7'
      ? Math.max(0, RMUC_AMMO_QUOTA - Math.max(0, purchased)) : 0,
    sentry_posture: status?.posture ?? 0,
    rune_available: status?.runeAvailable ? 1 : 0,
    posture_enhanced: status?.enhanced ? 1 : 0,
    attack_remaining: seconds(status?.remaining[0]),
    defence_remaining: seconds(status?.remaining[1]),
    movement_remaining: seconds(status?.remaining[2]),
    enhanced_attack_remaining: seconds(status?.enhancedRemaining[0]),
    enhanced_defence_remaining: seconds(status?.enhancedRemaining[1]),
    enhanced_movement_remaining: seconds(status?.enhancedRemaining[2]),
  };
}
