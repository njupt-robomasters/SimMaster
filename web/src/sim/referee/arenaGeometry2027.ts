import { BASE_ZONE_BOUNDARIES } from '@/contracts/RmucField';
import type { ArenaId } from '@/contracts';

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
