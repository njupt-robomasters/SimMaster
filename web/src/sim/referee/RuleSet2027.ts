import { RM_17MM_SPEED_LIMIT_MPS, RM_42MM_SPEED_LIMIT_MPS } from '../launcherSettings';
import type { ArenaId } from '@/contracts';
import type { ChassisPriority, WeaponPriority } from '../types';

/** Official 2027 RoboMaster Entity IDs */
export const ENTITY_IDS_2027 = {
  RED_HERO: 1,
  RED_INFANTRY_3: 3,
  RED_INFANTRY_4: 4,
  RED_AERIAL: 6,
  RED_SENTRY: 7,
  RED_DART: 8,
  RED_RADAR: 9,
  RED_BASE: 10,
  RED_OUTPOST: 11,
  RED_POWER_RUNE: 12,
  BLUE_HERO: 101,
  BLUE_INFANTRY_3: 103,
  BLUE_INFANTRY_4: 104,
  BLUE_AERIAL: 106,
  BLUE_SENTRY: 107,
  BLUE_DART: 108,
  BLUE_RADAR: 109,
  BLUE_BASE: 110,
  BLUE_OUTPOST: 111,
  BLUE_POWER_RUNE: 112,
} as const;

export const enum MatchWinReasonCode {
  None = 0,
  BaseDestroyed = 1,
  AllAnnihilated = 2,
  VpZero = 3,
  HigherVp = 4,
  HigherBaseHp = 5,
  HigherOutpostHp = 6,
  HigherDamage = 7,
  HigherLivingHp = 8,
  EarlierFirstDamage = 9,
  HigherAmmoFired = 10,
  EarlierFirstShot = 11,
  Draw = 12,
  Aborted = 13,
  ManualDecision = 14,
  HigherControl = 15,
}

export const enum RefereeBuffKind {
  Defense = 0,
  Healing = 1,
  CoolingMultiplier = 2,
  CoolingBonus = 3,
  Attack = 4,
  Vulnerability = 5,
}

export const enum RefereeBuffSource {
  None = 0,
  Fortress = 1,
  Supply = 2,
  Highland = 3,
  TerrainLeap = 4,
  CenterZone = 5,
  OutpostTerritory = 6,
  BaseTerritory = 7,
  RespawnWeakness = 8,
  RespawnInvulnerable = 9,
  BuyRespawnPower = 10,
  Custom = 11,
  PowerRune = 12,
  Assembly = 13,
  SentryPosture = 14,
  HeavyProtection = 15,
}

/** These projections are rebuilt on both peers from equipment, posture and the match clock. */
export function isPassiveBuffSource(sourceCode: number | undefined): boolean {
  return sourceCode === RefereeBuffSource.Assembly ||
    sourceCode === RefereeBuffSource.SentryPosture || sourceCode === RefereeBuffSource.HeavyProtection;
}

export const enum RefereeTerritoryKind {
  Outpost = 0,
  Base = 1,
}

export const enum RuneStage {
  Idle = 0,
  Activating = 1,
  Active = 2,
}

export interface InfantryAttributes {
  maxHp: number;
  chassisPowerWatts: number;
  heatLimit: number;
  coolingPerSecond: number;
}

export interface RuleSetConfig {
  readonly arenaId: ArenaId;
  readonly isFreeRoam: boolean;
  readonly preparationSeconds: number;
  readonly selfCheckSeconds: number;
  readonly countdownSeconds: number;
  readonly matchSeconds: number;
  readonly initialInfantryHp: number;
  readonly initialAmmo: number;
  readonly initialGold: number;
  readonly initialControl: number;
  readonly baseHp: number;
  readonly outpostHp: number;
  readonly heatPer17MmShot: number;
  readonly heatPer42MmShot: number;
  readonly maximum17MmSpeedMps: number;
  readonly maximum42MmSpeedMps: number;
  readonly maximumInfantryLevel: number;
  readonly controlZoneCount: number;
  readonly allowsRespawn: boolean;
  readonly allowsHealingVampire: boolean;
  readonly teamAmmoQuota: number;
  readonly teamAmmo42Quota: number;
}

export const RMUC_AMMO_QUOTA = 1000;
export const RMUC_AMMO_42_QUOTA = 100;
export const REMOTE_AMMO_AMOUNT = 100;
export const REMOTE_42MM_AMMO_AMOUNT = 10;
export const REMOTE_AMMO_COST = 150;
export const REMOTE_DELAY_SECONDS = 6;
export const SUPPLY_AMMO_STEP = 10;
export const HERO_42MM_SUPPLY_STEP = 1;
export const HERO_42MM_UNIT_COST = 10;
export const INFANTRY_17MM_RAW_DAMAGE = 20;
export const HERO_42MM_RAW_DAMAGE = 200;
export const YELLOW_CARD_SCREEN_SECONDS = 5;
export const SENTRY_CARD_CUT_SECONDS = 2;
export const ARMOR_MIN_DETECTION_INTERVAL_MS = 50;
export const POWER_RUNE_HOLD_TRIGGER_SECONDS = 1.0;

const LEVEL_EXPERIENCE = [0, 550, 1100, 1650, 2200, 2750, 3300, 3850, 4400, 5000] as const;
const POWER_PRIORITY_HP = [150, 175, 200, 225, 250, 275, 300, 325, 350, 400] as const;
const POWER_PRIORITY_WATTS = [60, 65, 70, 75, 80, 85, 90, 95, 100, 100] as const;
const HEALTH_PRIORITY_HP = [200, 225, 250, 275, 300, 325, 350, 375, 400, 400] as const;
const HEALTH_PRIORITY_WATTS = [45, 50, 55, 60, 65, 70, 75, 80, 90, 100] as const;
const BURST_HEAT = [170, 180, 190, 200, 210, 220, 230, 240, 250, 260] as const;
const BURST_COOLING = [5, 7, 9, 11, 12, 13, 14, 16, 18, 20] as const;
const COOLING_HEAT = [40, 48, 56, 64, 72, 80, 88, 96, 104, 120] as const;
const COOLING_RATES = [12, 14, 16, 18, 20, 22, 24, 26, 28, 30] as const;

export function getRuleSet2027(arenaId: ArenaId): RuleSetConfig {
  switch (arenaId) {
    case 'rmul2027_1v1':
      return {
        arenaId,
        isFreeRoam: false,
        preparationSeconds: 120,
        selfCheckSeconds: 15,
        countdownSeconds: 5,
        matchSeconds: 120,
        initialInfantryHp: 200,
        initialAmmo: 200,
        initialGold: 0,
        initialControl: 0,
        baseHp: 0,
        outpostHp: 0,
        heatPer17MmShot: 10,
        heatPer42MmShot: 100,
        maximum17MmSpeedMps: RM_17MM_SPEED_LIMIT_MPS,
        maximum42MmSpeedMps: RM_42MM_SPEED_LIMIT_MPS,
        maximumInfantryLevel: 1,
        controlZoneCount: 0,
        allowsRespawn: false,
        allowsHealingVampire: true,
        teamAmmoQuota: Number.MAX_SAFE_INTEGER,
        teamAmmo42Quota: Number.MAX_SAFE_INTEGER,
      };
    case 'rmul2027_3v3':
      return {
        arenaId,
        isFreeRoam: false,
        preparationSeconds: 180,
        selfCheckSeconds: 15,
        countdownSeconds: 5,
        matchSeconds: 300,
        initialInfantryHp: 350,
        initialAmmo: 0,
        initialGold: 200,
        initialControl: 600,
        baseHp: 0,
        outpostHp: 0,
        heatPer17MmShot: 10,
        heatPer42MmShot: 100,
        maximum17MmSpeedMps: RM_17MM_SPEED_LIMIT_MPS,
        maximum42MmSpeedMps: RM_42MM_SPEED_LIMIT_MPS,
        maximumInfantryLevel: 1,
        controlZoneCount: 3,
        allowsRespawn: true,
        allowsHealingVampire: false,
        teamAmmoQuota: Number.MAX_SAFE_INTEGER,
        teamAmmo42Quota: Number.MAX_SAFE_INTEGER,
      };
    case 'rmuc2027_7v7':
      return {
        arenaId,
        isFreeRoam: false,
        preparationSeconds: 180,
        selfCheckSeconds: 15,
        countdownSeconds: 5,
        matchSeconds: 420,
        initialInfantryHp: 200,
        initialAmmo: 0,
        initialGold: 800,
        initialControl: 0,
        baseHp: 10000,
        outpostHp: 1000,
        heatPer17MmShot: 10,
        heatPer42MmShot: 100,
        maximum17MmSpeedMps: RM_17MM_SPEED_LIMIT_MPS,
        maximum42MmSpeedMps: RM_42MM_SPEED_LIMIT_MPS,
        maximumInfantryLevel: 10,
        controlZoneCount: 0,
        allowsRespawn: true,
        allowsHealingVampire: false,
        teamAmmoQuota: RMUC_AMMO_QUOTA,
        teamAmmo42Quota: RMUC_AMMO_42_QUOTA,
      };
    case 'lab_flat':
    default:
      return {
        arenaId: 'lab_flat',
        isFreeRoam: true,
        preparationSeconds: 0,
        selfCheckSeconds: 0,
        countdownSeconds: 0,
        matchSeconds: 999,
        initialInfantryHp: 200,
        initialAmmo: 999,
        initialGold: 9999,
        initialControl: 0,
        baseHp: 0,
        outpostHp: 0,
        heatPer17MmShot: 10,
        heatPer42MmShot: 100,
        maximum17MmSpeedMps: RM_17MM_SPEED_LIMIT_MPS,
        maximum42MmSpeedMps: RM_42MM_SPEED_LIMIT_MPS,
        maximumInfantryLevel: 10,
        controlZoneCount: 0,
        allowsRespawn: true,
        allowsHealingVampire: false,
        teamAmmoQuota: Number.MAX_SAFE_INTEGER,
        teamAmmo42Quota: Number.MAX_SAFE_INTEGER,
      };
  }
}

export function getInfantryLevelCap2027(arenaId: ArenaId, assemblyLevel: number): number {
  if (arenaId === 'rmuc2027_7v7') return assemblyLevel >= 3 ? 10 : assemblyLevel >= 2 ? 7 : 5;
  return arenaId === 'lab_flat' ? 10 : 1;
}

export function getInfantryAttributes2027(
  arenaId: ArenaId,
  level: number,
  chassisPriority: ChassisPriority = 'health',
  weaponPriority: WeaponPriority = 'cooling',
): InfantryAttributes {
  const rules = getRuleSet2027(arenaId);
  const safeLevel = Math.max(1, Math.min(level, rules.maximumInfantryLevel));
  if (arenaId === 'rmul2027_1v1') {
    return {
      maxHp: rules.initialInfantryHp,
      chassisPowerWatts: 120,
      heatLimit: 80,
      coolingPerSecond: 12,
    };
  }
  if (arenaId === 'rmul2027_3v3') {
    const isPower = chassisPriority === 'power';
    const isBurst = weaponPriority === 'burst';
    return {
      maxHp: isPower ? 300 : 350,
      chassisPowerWatts: isPower ? 90 : 75,
      heatLimit: isBurst ? 230 : 88,
      coolingPerSecond: isBurst ? 14 : 24,
    };
  }
  const idx = safeLevel - 1;
  return {
    maxHp: chassisPriority === 'power' ? POWER_PRIORITY_HP[idx] : HEALTH_PRIORITY_HP[idx],
    chassisPowerWatts:
      chassisPriority === 'power' ? POWER_PRIORITY_WATTS[idx] : HEALTH_PRIORITY_WATTS[idx],
    heatLimit: weaponPriority === 'burst' ? BURST_HEAT[idx] : COOLING_HEAT[idx],
    coolingPerSecond: weaponPriority === 'burst' ? BURST_COOLING[idx] : COOLING_RATES[idx],
  };
}

/** RMUC table 5-17 and RMUL table 3-2. A dash denotes an unavailable launcher. */
export function getHeavyAttributes2027(
  arenaId: ArenaId,
  assemblyLevel: number,
  installed: boolean,
): InfantryAttributes {
  const league = arenaId === 'rmul2027_3v3';
  const unarmedHp = league ? 100 : 400 + Math.min(2, assemblyLevel) * 50;
  return {
    maxHp: installed ? (league ? 450 : 600) : unarmedHp,
    chassisPowerWatts: 50,
    heatLimit: installed ? (league ? 250 : 300) : 0,
    coolingPerSecond: installed ? (league ? 66 : 100) : 0,
  };
}

export function getRobotBaseAttributes2027(
  arenaId: ArenaId,
  robotId: number,
  level = 1,
  chassisPriority: ChassisPriority = 'health',
  weaponPriority: WeaponPriority = 'cooling',
): InfantryAttributes {
  const num = robotId % 100;
  if (num === 7) {
    return { maxHp: 400, chassisPowerWatts: 100, heatLimit: 260, coolingPerSecond: 30 };
  }
  if (num === 1) {
    return getHeavyAttributes2027(arenaId, 0, arenaId === 'lab_flat');
  }
  return getInfantryAttributes2027(arenaId, level, chassisPriority, weaponPriority);
}

export function getLevelForExperience2027(arenaId: ArenaId, experience: number): number {
  if (arenaId !== 'rmuc2027_7v7' && arenaId !== 'lab_flat') return 1;
  let result = 1;
  for (let i = 1; i < LEVEL_EXPERIENCE.length; i++) {
    if (experience < LEVEL_EXPERIENCE[i]) break;
    result = i + 1;
  }
  return Math.min(result, 10);
}

export function getExperienceThreshold2027(arenaId: ArenaId, level: number): number {
  if ((arenaId === 'rmuc2027_7v7' || arenaId === 'lab_flat') && level >= 1 && level <= 10) {
    return LEVEL_EXPERIENCE[level - 1];
  }
  return 0;
}

export function getLogisticsLambda2027(baseHpLost: number): number {
  const clamped = Math.max(0, Math.min(20000, baseHpLost));
  return Math.max(0.5, Math.min(1.0, 1.0 - clamped / 20000));
}

export function getImmediateRespawnCost2027(elapsedSeconds: number, level: number): number {
  return Math.ceil(Math.max(0, elapsedSeconds) / 60) * 80 + level * 20;
}

export function getRemoteHealthCost2027(elapsedSeconds: number): number {
  return 50 + Math.ceil((Math.max(0, elapsedSeconds) / 60) * 20);
}

export function getSpeedPenalty2027(
  arenaId: ArenaId,
  speedMps: number,
  heavy: boolean,
): { seconds: number; permanent: boolean } {
  const rules = getRuleSet2027(arenaId);
  if (!heavy) {
    const excess = speedMps - rules.maximum17MmSpeedMps;
    if (excess <= 0) return { seconds: 0, permanent: false };
    if (excess >= 10) return { seconds: 0, permanent: true };
    return { seconds: excess >= 5 ? 20 : 15, permanent: false };
  }
  const limit = rules.maximum42MmSpeedMps;
  if (speedMps <= limit) return { seconds: 0, permanent: false };
  if (arenaId === 'rmuc2027_7v7') {
    return speedMps <= 18 ? { seconds: 15, permanent: false } : { seconds: 0, permanent: true };
  }
  // RMUL table 3-9. Scale by integer tenths first so 16.5 × 1.1 does not
  // include the first representable MCU reading above 18.15 in the 15 s tier.
  if (speedMps <= (limit * 11) / 10) return { seconds: 15, permanent: false };
  return speedMps <= (limit * 12) / 10
    ? { seconds: 20, permanent: false }
    : { seconds: 0, permanent: true };
}

export function applyBuffDamage2027(
  rawDamage: number,
  attackMultiplier: number,
  defenseFraction: number,
  vulnerabilityFraction: number,
): number {
  if (rawDamage <= 0) return 0;
  const clampedDef = Math.max(0, Math.min(1, defenseFraction));
  const adjusted =
    rawDamage * Math.max(0, attackMultiplier) * Math.max(0, 1.0 - clampedDef + Math.max(0, vulnerabilityFraction));
  return Math.max(0, Math.round(adjusted));
}

/** Aerial slots stay on the scoreboard while ground vehicles use the other slots. */
export function isReservedAerialSeat(robotId: number): boolean {
  return robotId % 100 === 6;
}

export function isSentryId(id: number): boolean {
  return id % 100 === 7;
}

export function isLivingGroundCompetitor(
  robotId: number, participated: boolean, online: boolean, alive: boolean,
): boolean {
  return participated && online && alive && !isReservedAerialSeat(robotId);
}

export function getRosterForArena(arenaId: ArenaId): Array<{ robotId: number; team: 'red' | 'blue' }> {
  if (arenaId === 'rmul2027_1v1') {
    return [
      { robotId: ENTITY_IDS_2027.RED_INFANTRY_3, team: 'red' },
      { robotId: ENTITY_IDS_2027.BLUE_INFANTRY_3, team: 'blue' },
    ];
  }
  if (arenaId === 'rmul2027_3v3') {
    return [
      { robotId: ENTITY_IDS_2027.RED_HERO, team: 'red' },
      { robotId: ENTITY_IDS_2027.RED_INFANTRY_3, team: 'red' },
      { robotId: ENTITY_IDS_2027.RED_SENTRY, team: 'red' },
      { robotId: ENTITY_IDS_2027.BLUE_HERO, team: 'blue' },
      { robotId: ENTITY_IDS_2027.BLUE_INFANTRY_3, team: 'blue' },
      { robotId: ENTITY_IDS_2027.BLUE_SENTRY, team: 'blue' },
    ];
  }
  return [
    { robotId: ENTITY_IDS_2027.RED_HERO, team: 'red' },
    { robotId: ENTITY_IDS_2027.RED_INFANTRY_3, team: 'red' },
    { robotId: ENTITY_IDS_2027.RED_INFANTRY_4, team: 'red' },
    { robotId: ENTITY_IDS_2027.RED_AERIAL, team: 'red' },
    { robotId: ENTITY_IDS_2027.RED_SENTRY, team: 'red' },
    { robotId: ENTITY_IDS_2027.BLUE_HERO, team: 'blue' },
    { robotId: ENTITY_IDS_2027.BLUE_INFANTRY_3, team: 'blue' },
    { robotId: ENTITY_IDS_2027.BLUE_INFANTRY_4, team: 'blue' },
    { robotId: ENTITY_IDS_2027.BLUE_AERIAL, team: 'blue' },
    { robotId: ENTITY_IDS_2027.BLUE_SENTRY, team: 'blue' },
  ];
}

export {
  getArenaDimensions,
  getArenaPlayableBounds,
  getZonesForArena,
  hasZoneKind,
  needsLowProfileTunnel,
  POWER_RUNE_TARGET_RADIUS_M,
  readRfidCards2027,
  SEVEN_TUNNEL_GATES,
  splitRfidMask,
  tunnelCeilingZ,
  zoneContainsPoint,
  ZoneKind,
  type ArenaPlayableBounds,
  type ArenaTunnelGate,
  type ArenaZone2027,
} from './arenaGeometry2027';
