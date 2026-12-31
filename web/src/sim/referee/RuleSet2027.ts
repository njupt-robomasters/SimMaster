import { BASE_ZONE_BOUNDARIES } from '@/contracts/RmucField';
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
}

export const RMUC_AMMO_QUOTA = 1000;
export const REMOTE_AMMO_AMOUNT = 100;
export const REMOTE_42MM_AMMO_AMOUNT = 10;
export const REMOTE_AMMO_COST = 150;
export const SUPPLY_AMMO_STEP = 10;
export const HERO_42MM_SUPPLY_STEP = 1;
export const HERO_42MM_UNIT_COST = 15;
export const HERO_42MM_QUOTA_WEIGHT = 10;
export const INFANTRY_17MM_RAW_DAMAGE = 20;
export const HERO_42MM_RAW_DAMAGE = 100;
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
      };
  }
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
    const heroHp = arenaId === 'rmul2027_3v3' ? 450 : 500;
    return { maxHp: heroHp, chassisPowerWatts: 100, heatLimit: 240, coolingPerSecond: 30 };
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

export function getArenaDimensions(arenaId: ArenaId): { widthX: number; depthY: number } {
  switch (arenaId) {
    case 'rmuc2027_7v7':
      return { widthX: 28, depthY: 16 };
    case 'rmul2027_3v3':
      return { widthX: 12, depthY: 8 };
    case 'rmul2027_1v1':
      return { widthX: 5, depthY: 5 };
    case 'lab_flat':
    default:
      return { widthX: 32, depthY: 32 };
  }
}

export interface ArenaPlayableBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  defaultFloorZ: number;
  isInfinite: boolean;
}

/**
 * Authoritative MuJoCo Z-up playable boundaries matching native `MujocoArenaPhysicsWorld.cs:194-200`.
 * Note: `lab_flat` is an infinite calibration plane (`isInfinite = true`, NEVER clamped to 32x32!).
 */
export function getArenaPlayableBounds(arenaId: ArenaId): ArenaPlayableBounds {
  switch (arenaId) {
    case 'rmul2027_1v1':
      return {
        minX: -2.46,
        maxX: 2.46,
        minY: -2.46,
        maxY: 2.46,
        defaultFloorZ: 0,
        isInfinite: false,
      };
    case 'rmul2027_3v3':
      return {
        minX: -5.96,
        maxX: 5.96,
        minY: -3.96,
        maxY: 3.96,
        defaultFloorZ: 0,
        isInfinite: false,
      };
    case 'lab_flat':
      return {
        minX: -100000,
        maxX: 100000,
        minY: -100000,
        maxY: 100000,
        defaultFloorZ: 0,
        isInfinite: true,
      };
    case 'rmuc2027_7v7':
    default:
      return {
        minX: -13.94,
        maxX: 13.94,
        minY: -7.44,
        maxY: 7.44,
        defaultFloorZ: -0.001,
        isInfinite: false,
      };
  }
}

export interface ArenaTunnelGate {
  route: number;
  centerX: number;
  centerY: number;
  axisX: number;
  axisY: number;
  soffitAtRidge: number;
}

export const SEVEN_TUNNEL_GATES: readonly ArenaTunnelGate[] = [
  { route: 3, centerX: 4.68645, centerY: 5.24178, axisX: 0, axisY: 1, soffitAtRidge: 0.458956 },
  { route: 4, centerX: 0.02375, centerY: 6.93588, axisX: 1, axisY: 0, soffitAtRidge: 0.448956 },
  { route: 10, centerX: -0.92625, centerY: 5.96098, axisX: 1, axisY: 0, soffitAtRidge: 0.248956 },
];

export function tunnelCeilingZ(gate: ArenaTunnelGate, y: number): number {
  return gate.soffitAtRidge - 0.026186 * Math.abs(y);
}

export function needsLowProfileTunnel(
  arenaId: ArenaId,
  x: number,
  y: number,
  chassisZ: number,
  reach = 0.56,
): boolean {
  if (arenaId === 'rmul2027_3v3') {
    const signX = x >= 0 ? 1 : -1;
    return (
      Math.abs(Math.abs(x) - 2.5) < reach &&
      Math.abs(y + signX * 3.46) < 0.4 &&
      chassisZ < 0.25
    );
  }
  if (arenaId !== 'rmuc2027_7v7') return false;
  const signY = y >= 0 ? 1 : -1;
  const px = x * signY;
  const py = y * signY;
  for (const gate of SEVEN_TUNNEL_GATES) {
    const dx = px - gate.centerX;
    const dy = py - gate.centerY;
    const along = dx * gate.axisX + dy * gate.axisY;
    const acrossX = dx - gate.axisX * along;
    const acrossY = dy - gate.axisY * along;
    if (
      Math.abs(along) < reach &&
      acrossX * acrossX + acrossY * acrossY < 0.4 * 0.4 &&
      chassisZ < tunnelCeilingZ(gate, y)
    ) {
      return true;
    }
  }
  return false;
}

export const enum ZoneKind {
  Start = 0,
  Supply = 1,
  Base = 2,
  Fortress = 3,
  Peak = 4,
  Outpost = 5,
  HighGround = 6,
  Control = 7,
  RoadLow = 8,
  RoadHigh = 9,
  HighlandLow = 10,
  TunnelA = 11,
  TunnelMiddle = 12,
  TunnelB = 13,
}

export interface ArenaZone2027 {
  kind: ZoneKind;
  route: number;
  boundary: ReadonlyArray<readonly [number, number]>;
  blueBoundary?: ReadonlyArray<readonly [number, number]>;
  tunnel?: ArenaTunnelGate;
}

function rectZone(
  kind: ZoneKind,
  cx: number,
  cy: number,
  w: number,
  h: number,
  route = 0,
): ArenaZone2027 {
  return {
    kind,
    route,
    boundary: [
      [cx - w / 2, cy - h / 2],
      [cx + w / 2, cy - h / 2],
      [cx + w / 2, cy + h / 2],
      [cx - w / 2, cy + h / 2],
    ],
  };
}

export function zoneContainsPoint(zone: ArenaZone2027, x: number, y: number, z = 0, isRed = true): boolean {
  if (zone.kind === ZoneKind.TunnelMiddle && zone.tunnel && z >= tunnelCeilingZ(zone.tunnel, y)) {
    return false;
  }
  const poly = !isRed && zone.blueBoundary ? zone.blueBoundary : zone.boundary;
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [ax, ay] = poly[i];
    const [bx, by] = poly[j];
    if ((ay > y) !== (by > y) && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) {
      inside = !inside;
    }
  }
  return inside;
}

function buildTunnelCards(): ArenaZone2027[] {
  const cards: ArenaZone2027[] = [];
  for (const gate of SEVEN_TUNNEL_GATES) {
    const nx = -gate.axisY * 0.4;
    const ny = gate.axisX * 0.4;
    const kinds = [ZoneKind.TunnelA, ZoneKind.TunnelMiddle, ZoneKind.TunnelB] as const;
    for (const kind of kinds) {
      const idx = kind - ZoneKind.TunnelMiddle;
      const cx = gate.centerX + idx * 0.59 * gate.axisX;
      const cy = gate.centerY + idx * 0.59 * gate.axisY;
      const halfScale = idx === 0 ? 0.16 : 0.37;
      const hx = gate.axisX * halfScale;
      const hy = gate.axisY * halfScale;
      cards.push({
        kind,
        route: gate.route,
        tunnel: gate,
        boundary: [
          [cx - hx - nx, cy - hy - ny],
          [cx + hx - nx, cy + hy - ny],
          [cx + hx + nx, cy + hy + ny],
          [cx - hx + nx, cy - hy + ny],
        ],
      });
    }
  }
  return cards;
}

const SEVEN_ZONES: readonly ArenaZone2027[] = [
  rectZone(ZoneKind.Start, 9.08, 0, 1.44, 4.1),
  {
    kind: ZoneKind.Supply,
    route: 0,
    boundary: [
      [14, 4.35],
      [11.1, 4.35],
      [10.5, 4.85],
      [10.5, 7.5],
      [14, 7.5],
    ],
  },
  {
    kind: ZoneKind.Base,
    route: 0,
    boundary: BASE_ZONE_BOUNDARIES.red,
    blueBoundary: BASE_ZONE_BOUNDARIES.blue,
  },
  {
    kind: ZoneKind.Fortress,
    route: 0,
    boundary: [
      [7.95, -1.1],
      [8.55, 0],
      [7.95, 1.1],
      [6.74, 1.1],
      [6.16, 0],
      [6.74, -1.1],
    ],
  },
  rectZone(ZoneKind.Peak, 12.55, -4.62, 2.0, 1.83),
  rectZone(ZoneKind.HighlandLow, 5.23, 0, 0.82, 2.8, 1),
  {
    kind: ZoneKind.Outpost,
    route: 0,
    boundary: [
      [2.2, 4.25],
      [2.7, 4.8],
      [3.5, 4.8],
      [3.35, 4.15],
      [3.35, 3.5],
      [3.48, 2.91],
      [2.47, 2.91],
      [2.2, 3.53],
    ],
  },
  {
    kind: ZoneKind.HighGround,
    route: 1,
    boundary: [
      [1.38, -4.9],
      [3.67, -2.05],
      [3.67, 2.33],
      [3.48, 2.91],
      [2.47, 2.91],
      [2.84, 2.3],
      [2.84, -1.6],
      [1.38, -4.0],
    ],
  },
  rectZone(ZoneKind.RoadLow, 5.78, 5.04, 0.95, 0.55, 2),
  rectZone(ZoneKind.RoadHigh, 5.78, 5.9, 0.95, 0.55, 2),
  ...buildTunnelCards(),
];

const THREE_ZONES: readonly ArenaZone2027[] = [
  rectZone(ZoneKind.Start, 4.75, -1.5, 2.5, 1),
  rectZone(ZoneKind.Supply, 4.75, -2.5, 2.5, 3),
  rectZone(ZoneKind.Control, 2.5, -0.8, 1.2, 1.2),
  rectZone(ZoneKind.TunnelA, 4.75, -3.0, 2.5, 2, 1),
  rectZone(ZoneKind.TunnelB, 1.91, -3.48, 0.84, 0.8, 1),
];

export function getZonesForArena(arenaId: ArenaId): readonly ArenaZone2027[] {
  if (arenaId === 'rmuc2027_7v7') return SEVEN_ZONES;
  if (arenaId === 'rmul2027_3v3') return THREE_ZONES;
  return [];
}

export function hasZoneKind(
  zones: readonly ArenaZone2027[],
  kind: ZoneKind,
  localX: number,
  localY: number,
  z = 0,
): boolean {
  for (const zone of zones) {
    if (zone.kind === kind && zoneContainsPoint(zone, localX, localY, z)) return true;
  }
  return false;
}

/**
 * Computes 2027 0x0209 64-bit RFID mask as a bigint (split into rfidMask1 / rfidMask2 in snapshot).
 * `localX/localY` is in team-local meters (red: world, blue: -world).
 */
export function readRfidCards2027(
  arenaId: ArenaId,
  localX: number,
  localY: number,
  isRed: boolean,
  z: number,
): bigint {
  if (arenaId === 'lab_flat') return 0n;
  if (arenaId === 'rmul2027_1v1') {
    return Math.abs(localX - 1.55) < 0.55 && Math.abs(localY + 1.55) < 0.55 ? 1n << 47n : 0n;
  }
  const seven = arenaId === 'rmuc2027_7v7';
  let mask = !seven && Math.abs(localX) <= 1.5 && Math.abs(localY) <= 1.5 ? 1n << 13n : 0n;
  for (const zone of getZonesForArena(arenaId)) {
    const own = zoneContainsPoint(zone, localX, localY, z, isRed);
    if (!own && !zoneContainsPoint(zone, -localX, -localY, z, !isRed)) continue;
    const team = isRed === own ? 0 : 1;
    let bit = -1;
    switch (zone.kind) {
      case ZoneKind.Start:
        if (own) bit = 47;
        break;
      case ZoneKind.Supply:
        if (own) bit = 0;
        break;
      case ZoneKind.Base:
        bit = 2 + team;
        break;
      case ZoneKind.Fortress:
        bit = 4 + team;
        break;
      case ZoneKind.HighGround:
        bit = 6 + team;
        break;
      case ZoneKind.Outpost:
        bit = 8 + team;
        break;
      case ZoneKind.Peak:
        if (own) bit = 10;
        break;
      case ZoneKind.Control:
        bit = 11 + team;
        break;
      case ZoneKind.HighlandLow:
        bit = own ? 14 : 16;
        break;
      case ZoneKind.RoadLow:
        bit = own ? 18 : 20;
        break;
      case ZoneKind.RoadHigh:
        bit = own ? 19 : 21;
        break;
      case ZoneKind.TunnelA:
      case ZoneKind.TunnelMiddle:
      case ZoneKind.TunnelB:
        if (seven || own) {
          const base = own ? 22 : 32;
          const routeOffset = seven
            ? zone.route === 3
              ? 0
              : zone.route === 4
                ? 3
                : zone.route === 10
                  ? 6
                  : 0
            : 0;
          bit = base + routeOffset + (zone.kind - ZoneKind.TunnelA);
        }
        break;
    }
    if (bit >= 0) mask |= 1n << BigInt(bit);
    if (zone.kind === ZoneKind.HighGround) {
      mask |= 1n << BigInt(own ? 15 : 17);
    }
  }
  return mask;
}

export function splitRfidMask(mask: bigint): { rfidMask1: number; rfidMask2: number } {
  const low = Number(mask & 0xffffffffn) >>> 0;
  const high = Number((mask >> 32n) & 0xffffffffn) >>> 0;
  return { rfidMask1: low, rfidMask2: high };
}

/** Aerial slots stay on the scoreboard while ground vehicles use the other slots. */
export function isReservedAerialSeat(robotId: number): boolean {
  return robotId % 100 === 6;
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
