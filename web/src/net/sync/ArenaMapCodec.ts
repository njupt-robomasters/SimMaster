import type { ArenaId, LobbyRules, VenueId } from '@/contracts';
import { getRosterForArena, isReservedAerialSeat } from '@/sim/referee/RuleSet2027';

/**
 * Canonical Desktop wire map/format enum (`ArenaMapId` / `MatchFormat`):
 *  - `0 = rmuc2027_7v7` (7V7)
 *  - `1 = rmul2027_3v3` (3V3)
 *  - `2 = rmul2027_1v1` (1V1)
 *  - `3 = lab_flat`     (LAB / FreeRoam)
 */
export type WireArenaMapId = 0 | 1 | 2 | 3;

export type CanonicalMatchFormat = '7V7' | '3V3' | '1V1' | 'LAB';

const ARENA_TO_WIRE_MAP_ID: Readonly<Record<ArenaId, WireArenaMapId>> = {
  rmuc2027_7v7: 0,
  rmul2027_3v3: 1,
  rmul2027_1v1: 2,
  lab_flat: 3,
};

const WIRE_MAP_ID_TO_ARENA: Readonly<Record<WireArenaMapId, ArenaId>> = {
  0: 'rmuc2027_7v7',
  1: 'rmul2027_3v3',
  2: 'rmul2027_1v1',
  3: 'lab_flat',
};

const ARENA_TO_FORMAT: Readonly<Record<ArenaId, CanonicalMatchFormat>> = {
  rmuc2027_7v7: '7V7',
  rmul2027_3v3: '3V3',
  rmul2027_1v1: '1V1',
  lab_flat: 'LAB',
};

const VALID_VENUES = new Set<string>(['default_studio', 'none']);

export function isValidArenaId(raw: unknown): raw is ArenaId {
  return (
    typeof raw === 'string' &&
    Object.prototype.hasOwnProperty.call(ARENA_TO_WIRE_MAP_ID, raw.trim())
  );
}

export function isValidVenueId(raw: unknown): raw is VenueId {
  return typeof raw === 'string' && VALID_VENUES.has(raw.trim());
}

export function arenaIdToWireMapId(arenaId: ArenaId): WireArenaMapId {
  return ARENA_TO_WIRE_MAP_ID[arenaId] ?? 0;
}

export function arenaIdToWireFormat(arenaId: ArenaId): WireArenaMapId {
  return arenaIdToWireMapId(arenaId);
}

export function wireMapIdToArenaId(mapId: number | undefined | null): ArenaId | null {
  if (typeof mapId !== 'number' || !Number.isInteger(mapId)) return null;
  if (mapId === 0 || mapId === 1 || mapId === 2 || mapId === 3) {
    return WIRE_MAP_ID_TO_ARENA[mapId];
  }
  return null;
}

/**
 * Decodes Proto3 non-optional `uint32 map_id` (where value `0 = rmuc2027_7v7` is omitted on the wire
 * when decoded with `defaults: false`).
 */
export function decodeWireMapIdDefaultZero(mapId: number | undefined | null): ArenaId | null {
  if (mapId === undefined || mapId === null) return 'rmuc2027_7v7';
  return wireMapIdToArenaId(mapId);
}

export function wireFormatToArenaId(format: number | undefined | null): ArenaId | null {
  return wireMapIdToArenaId(format);
}

export function arenaIdToFormat(arenaId: ArenaId): CanonicalMatchFormat {
  return ARENA_TO_FORMAT[arenaId] ?? '7V7';
}

export function isValidRobotSeatForArena(arenaId: ArenaId, robotId: number): boolean {
  if (!Number.isInteger(robotId) || robotId <= 0) return false;
  return getRosterForArena(arenaId).some((entry) => entry.robotId === robotId);
}

/**
 * Single authoritative check for whether `robotId` is a valid, controllable combat seat in
 * `arenaId` under `rules` (including sentry slot `7`/`107` gating when
 * `rules.allowManualSentryControl === false`).
 */
export function isRobotSeatAvailableInArena(
  arenaId: ArenaId,
  robotId: number,
  rules?: Partial<Pick<LobbyRules, 'allowManualSentryControl'>> | null,
): boolean {
  if (isReservedAerialSeat(robotId) || !isValidRobotSeatForArena(arenaId, robotId)) return false;
  if (rules?.allowManualSentryControl === false && robotId % 100 === 7) return false;
  return true;
}

/**
 * Canonical Desktop `SimMaster.Net.RefereeCommandKind` wire ordinals (0..26),
 * plus Web-extended action codes (`>= 100`) ignored safely by Desktop `Enum.IsDefined`.
 */
export const RefereeWireAction = {
  StartPreparation: 0,
  SkipToSelfCheck: 1,
  StartCountdown: 2,
  StartMatch: 3,
  Pause: 4,
  Resume: 5,
  Reset: 6,
  AbortMatch: 7,
  DeclareRedLoss: 8,
  DeclareBlueLoss: 9,
  IssueYellowCard: 10,
  IssueRedCard: 11,
  ReviveRobot: 12,
  BothYellowCard: 13,
  EjectAll: 14,
  ReviveAll: 15,
  SetRobotLevel: 16,
  SetRedEconomy: 17,
  SetBlueEconomy: 18,
  SetRedBaseHp: 19,
  SetBlueBaseHp: 20,
  SetRedOutpostHp: 21,
  SetBlueOutpostHp: 22,
  SetRedScore: 23,
  SetBlueScore: 24,
  SetCurrentRound: 25,
  SetTotalRounds: 26,
  // Web-extended safe uint32 codes (>= 100)
  SetRobotHp: 100,
  AdjustRobotHp: 101,
  SetRobotMaxHp: 102,
  AdjustRobotMaxHp: 103,
  SetRobotPowerLimit: 104,
  AdjustRobotPowerLimit: 105,
  FullRobotHp: 106,
  ResetRobot: 107,
  TeleportSpawn: 108,
  ForceLoginRobot: 109,
  SetMatchTime: 110,
  SetRedControl: 111,
  SetBlueControl: 112,
  TriggerRune: 113,
  TriggerRuneSmall: 114,
  TriggerRuneLarge: 115,
  SetBaseShield: 116,
  DestroyOutpost: 117,
  Overpower: 118,
  Damage: 119,
  AddGold: 120,
  SetRobotHeatLimit: 121,
  SetRobotCoolingRate: 122,
  UprightRobot: 123,
} as const;

function safeInt(v: number | undefined): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : undefined;
}

function safeUint(v: number | undefined): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined;
}

export function encodeRefereeCommandAction(
  action: string,
  rawTargetId?: number,
  rawValue?: number,
): { action: number; targetId?: number; value?: number } | null {
  const targetId = safeUint(rawTargetId);
  const value = safeInt(rawValue);
  switch (action) {
    case 'start':
    case 'start-match':
      return { action: RefereeWireAction.StartPreparation };
    case 'self-check':
      return { action: RefereeWireAction.SkipToSelfCheck };
    case 'countdown-5s':
      return { action: RefereeWireAction.StartCountdown };
    case 'start-running':
    case 'skip-to-match':
      return { action: RefereeWireAction.StartMatch };
    case 'pause':
      return { action: RefereeWireAction.Pause };
    case 'resume':
      return { action: RefereeWireAction.Resume };
    case 'reset':
    case 'reset_match':
    case 'reset-match':
      return { action: RefereeWireAction.Reset };
    case 'abort':
      if (value === 1) return { action: RefereeWireAction.DeclareBlueLoss };
      if (value === 2) return { action: RefereeWireAction.DeclareRedLoss };
      return { action: RefereeWireAction.AbortMatch };
    case 'yellow-card':
      return { action: RefereeWireAction.IssueYellowCard, ...(targetId !== undefined ? { targetId } : {}) };
    case 'red-card':
      return { action: RefereeWireAction.IssueRedCard, ...(targetId !== undefined ? { targetId } : {}) };
    case 'revive':
      return { action: RefereeWireAction.ReviveRobot, ...(targetId !== undefined ? { targetId } : {}) };
    case 'yellow-both':
      return { action: RefereeWireAction.BothYellowCard };
    case 'eject-all':
      return { action: RefereeWireAction.EjectAll };
    case 'revive-all':
      return { action: RefereeWireAction.ReviveAll };
    case 'set-level':
    case 'set_level':
    case 'set-robot-level':
    case 'set_robot_level':
      return {
        action: RefereeWireAction.SetRobotLevel,
        ...(targetId !== undefined ? { targetId } : {}),
        ...(value !== undefined ? { value: Math.round(value) } : {}),
      };
    case 'set-red-gold':
      return { action: RefereeWireAction.SetRedEconomy, ...(value !== undefined ? { value: Math.round(value) } : {}) };
    case 'set-blue-gold':
      return { action: RefereeWireAction.SetBlueEconomy, ...(value !== undefined ? { value: Math.round(value) } : {}) };
    case 'set-red-base-hp':
      return { action: RefereeWireAction.SetRedBaseHp, ...(value !== undefined ? { value: Math.round(value) } : {}) };
    case 'set-blue-base-hp':
      return { action: RefereeWireAction.SetBlueBaseHp, ...(value !== undefined ? { value: Math.round(value) } : {}) };
    case 'set-red-outpost-hp':
      return { action: RefereeWireAction.SetRedOutpostHp, ...(value !== undefined ? { value: Math.round(value) } : {}) };
    case 'set-blue-outpost-hp':
      return { action: RefereeWireAction.SetBlueOutpostHp, ...(value !== undefined ? { value: Math.round(value) } : {}) };
    case 'set-red-score':
      return { action: RefereeWireAction.SetRedScore, ...(value !== undefined ? { value: Math.round(value) } : {}) };
    case 'set-blue-score':
      return { action: RefereeWireAction.SetBlueScore, ...(value !== undefined ? { value: Math.round(value) } : {}) };
    case 'set-rounds':
      return {
        action: RefereeWireAction.SetCurrentRound,
        ...(targetId !== undefined ? { targetId: Math.round(targetId) } : {}),
        ...(value !== undefined ? { value: Math.round(value) } : {}),
      };
    case 'set-hp':
    case 'set_hp':
    case 'set-robot-hp':
    case 'set_robot_hp':
      return { action: RefereeWireAction.SetRobotHp, targetId, value: value !== undefined ? Math.round(value) : undefined };
    case 'adjust-hp':
    case 'adjust_hp':
      return { action: RefereeWireAction.AdjustRobotHp, targetId, value: value !== undefined ? Math.round(value) : undefined };
    case 'set-max-hp':
    case 'set_max_hp':
    case 'set-robot-max-hp':
    case 'set_robot_max_hp':
      return { action: RefereeWireAction.SetRobotMaxHp, targetId, value: value !== undefined ? Math.round(value) : undefined };
    case 'adjust-max-hp':
    case 'adjust_max_hp':
      return { action: RefereeWireAction.AdjustRobotMaxHp, targetId, value: value !== undefined ? Math.round(value) : undefined };
    case 'set-power-limit':
    case 'set_power_limit':
    case 'set-robot-power':
    case 'set_robot_power':
      return { action: RefereeWireAction.SetRobotPowerLimit, targetId, value: value !== undefined ? Math.round(value) : undefined };
    case 'adjust-power-limit':
    case 'adjust_power_limit':
      return { action: RefereeWireAction.AdjustRobotPowerLimit, targetId, value: value !== undefined ? Math.round(value) : undefined };
    case 'set-heat-limit':
    case 'set_heat_limit':
    case 'set-robot-heat-limit':
    case 'set_robot_heat_limit':
      return { action: RefereeWireAction.SetRobotHeatLimit, targetId, value: value !== undefined ? Math.round(value) : undefined };
    case 'set-cooling-rate':
    case 'set_cooling_rate':
    case 'set-cooling':
    case 'set_cooling':
    case 'set-robot-cooling':
    case 'set_robot_cooling':
      return { action: RefereeWireAction.SetRobotCoolingRate, targetId, value: value !== undefined ? Math.round(value) : undefined };
    case 'full-hp':
    case 'full_hp':
      return { action: RefereeWireAction.FullRobotHp, targetId };
    case 'upright-robot':
      return { action: RefereeWireAction.UprightRobot, targetId };
    case 'reset-robot':
    case 'reset_robot':
      return { action: RefereeWireAction.ResetRobot, targetId };
    case 'teleport-spawn':
    case 'teleport_spawn':
      return { action: RefereeWireAction.TeleportSpawn, targetId };
    case 'force-login-robot':
    case 'force_login_robot':
      return { action: RefereeWireAction.ForceLoginRobot, targetId };
    case 'set-match-time':
    case 'set_match_time':
      return { action: RefereeWireAction.SetMatchTime, value: value !== undefined ? Math.round(value) : undefined };
    case 'set-red-control':
      return { action: RefereeWireAction.SetRedControl, value: value !== undefined ? Math.round(value) : undefined };
    case 'set-blue-control':
      return { action: RefereeWireAction.SetBlueControl, value: value !== undefined ? Math.round(value) : undefined };
    case 'trigger-rune':
      return { action: RefereeWireAction.TriggerRune, targetId };
    case 'trigger-rune-small':
      return { action: RefereeWireAction.TriggerRuneSmall, targetId };
    case 'trigger-rune-large':
      return { action: RefereeWireAction.TriggerRuneLarge, targetId };
    case 'set-base-shield': {
      const normalizedShield = typeof rawValue === 'number' && Number.isFinite(rawValue)
        ? (rawValue > 0 ? 1 : 0)
        : undefined;
      return {
        action: RefereeWireAction.SetBaseShield,
        ...(targetId !== undefined ? { targetId } : {}),
        ...(normalizedShield !== undefined ? { value: normalizedShield } : {}),
      };
    }
    case 'destroy-outpost':
      return { action: RefereeWireAction.DestroyOutpost, targetId };
    case 'overpower':
      return { action: RefereeWireAction.Overpower, targetId };
    case 'damage':
      return { action: RefereeWireAction.Damage, targetId, value: value !== undefined ? Math.round(value) : undefined };
    case 'add-gold':
      return { action: RefereeWireAction.AddGold, targetId, value: value !== undefined ? Math.round(value) : undefined };
    default:
      return null;
  }
}

export function decodeRefereeCommandAction(cmd: {
  action?: number;
  targetId?: number;
  value?: number;
}): { action: string; targetId?: number; value?: number } | null {
  const code = cmd.action ?? 0;
  switch (code) {
    case RefereeWireAction.StartPreparation:
      return { action: 'start' };
    case RefereeWireAction.SkipToSelfCheck:
      return { action: 'self-check' };
    case RefereeWireAction.StartCountdown:
      return { action: 'countdown-5s' };
    case RefereeWireAction.StartMatch:
      return { action: 'start-running' };
    case RefereeWireAction.Pause:
      return { action: 'pause' };
    case RefereeWireAction.Resume:
      return { action: 'resume' };
    case RefereeWireAction.Reset:
      return { action: 'reset' };
    case RefereeWireAction.AbortMatch:
      return { action: 'abort', value: 0 };
    case RefereeWireAction.DeclareRedLoss:
      return { action: 'abort', value: 2 };
    case RefereeWireAction.DeclareBlueLoss:
      return { action: 'abort', value: 1 };
    case RefereeWireAction.IssueYellowCard:
      return { action: 'yellow-card', targetId: cmd.targetId };
    case RefereeWireAction.IssueRedCard:
      return { action: 'red-card', targetId: cmd.targetId };
    case RefereeWireAction.ReviveRobot:
      return { action: 'revive', targetId: cmd.targetId };
    case RefereeWireAction.BothYellowCard:
      return { action: 'yellow-both' };
    case RefereeWireAction.EjectAll:
      return { action: 'eject-all' };
    case RefereeWireAction.ReviveAll:
      return { action: 'revive-all' };
    case RefereeWireAction.SetRobotLevel:
      return { action: 'set-level', targetId: cmd.targetId, value: cmd.value };
    case RefereeWireAction.SetRedEconomy:
      return { action: 'set-red-gold', value: cmd.value };
    case RefereeWireAction.SetBlueEconomy:
      return { action: 'set-blue-gold', value: cmd.value };
    case RefereeWireAction.SetRedBaseHp:
      return { action: 'set-red-base-hp', value: cmd.value };
    case RefereeWireAction.SetBlueBaseHp:
      return { action: 'set-blue-base-hp', value: cmd.value };
    case RefereeWireAction.SetRedOutpostHp:
      return { action: 'set-red-outpost-hp', value: cmd.value };
    case RefereeWireAction.SetBlueOutpostHp:
      return { action: 'set-blue-outpost-hp', value: cmd.value };
    case RefereeWireAction.SetRedScore:
      return { action: 'set-red-score', value: cmd.value };
    case RefereeWireAction.SetBlueScore:
      return { action: 'set-blue-score', value: cmd.value };
    case RefereeWireAction.SetCurrentRound:
      return { action: 'set-rounds', targetId: cmd.targetId, value: cmd.value };
    case RefereeWireAction.SetTotalRounds:
      return { action: 'set-rounds', value: cmd.value };
    case RefereeWireAction.SetRobotHp:
      return { action: 'set-hp', targetId: cmd.targetId, value: cmd.value };
    case RefereeWireAction.AdjustRobotHp:
      return { action: 'adjust-hp', targetId: cmd.targetId, value: cmd.value };
    case RefereeWireAction.SetRobotMaxHp:
      return { action: 'set-max-hp', targetId: cmd.targetId, value: cmd.value };
    case RefereeWireAction.AdjustRobotMaxHp:
      return { action: 'adjust-max-hp', targetId: cmd.targetId, value: cmd.value };
    case RefereeWireAction.SetRobotPowerLimit:
      return { action: 'set-power-limit', targetId: cmd.targetId, value: cmd.value };
    case RefereeWireAction.AdjustRobotPowerLimit:
      return { action: 'adjust-power-limit', targetId: cmd.targetId, value: cmd.value };
    case RefereeWireAction.FullRobotHp:
      return { action: 'full-hp', targetId: cmd.targetId };
    case RefereeWireAction.UprightRobot:
      return { action: 'upright-robot', targetId: cmd.targetId };
    case RefereeWireAction.ResetRobot:
      return { action: 'reset-robot', targetId: cmd.targetId };
    case RefereeWireAction.TeleportSpawn:
      return { action: 'teleport-spawn', targetId: cmd.targetId };
    case RefereeWireAction.ForceLoginRobot:
      return { action: 'force-login-robot', targetId: cmd.targetId };
    case RefereeWireAction.SetMatchTime:
      return { action: 'set-match-time', value: cmd.value };
    case RefereeWireAction.SetRedControl:
      return { action: 'set-red-control', value: cmd.value };
    case RefereeWireAction.SetBlueControl:
      return { action: 'set-blue-control', value: cmd.value };
    case RefereeWireAction.TriggerRune:
      return { action: 'trigger-rune', targetId: cmd.targetId };
    case RefereeWireAction.TriggerRuneSmall:
      return { action: 'trigger-rune-small', targetId: cmd.targetId };
    case RefereeWireAction.TriggerRuneLarge:
      return { action: 'trigger-rune-large', targetId: cmd.targetId };
    case RefereeWireAction.SetBaseShield:
      return { action: 'set-base-shield', targetId: cmd.targetId, value: cmd.value };
    case RefereeWireAction.DestroyOutpost:
      return { action: 'destroy-outpost', targetId: cmd.targetId };
    case RefereeWireAction.Overpower:
      return { action: 'overpower', targetId: cmd.targetId };
    case RefereeWireAction.Damage:
      return { action: 'damage', targetId: cmd.targetId, value: cmd.value };
    case RefereeWireAction.AddGold:
      return { action: 'add-gold', targetId: cmd.targetId, value: cmd.value };
    case RefereeWireAction.SetRobotHeatLimit:
      return { action: 'set-heat-limit', targetId: cmd.targetId, value: cmd.value };
    case RefereeWireAction.SetRobotCoolingRate:
      return { action: 'set-cooling-rate', targetId: cmd.targetId, value: cmd.value };
    default:
      return null;
  }
}
