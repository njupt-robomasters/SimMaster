import { BASE_ZONE_BOUNDARIES } from '@/contracts/RmucField';
import { getArenaCoordinateFrame, type ArenaCoordinateFrame, type ArenaId } from '@/contracts';

/** RMUC 2027 §4.3.2.3, effective detection diameter 300 mm inside the physical armor. */
export const POWER_RUNE_TARGET_RADIUS_M = 0.15;

export function getArenaDimensions(arenaId: ArenaId): { widthX: number; depthY: number } {
  const frame = getArenaCoordinateFrame(arenaId);
  return { widthX: frame.widthX, depthY: frame.depthY };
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
 * Authoritative World Z-up playable boundaries driven by `ArenaCoordinateFrame`.
 * Note: `lab_flat` is an infinite calibration plane (`isInfinite = true`, NEVER clamped to 32x32!).
 */
export function getArenaPlayableBounds(arenaId: ArenaId): ArenaPlayableBounds {
  const frame = getArenaCoordinateFrame(arenaId);
  if (frame.infinite) {
    return {
      minX: -100000,
      maxX: 100000,
      minY: -100000,
      maxY: 100000,
      defaultFloorZ: 0,
      isInfinite: true,
    };
  }
  const margin = arenaId === 'rmuc2027_7v7' ? 0.06 : 0.04;
  return {
    minX: frame.bounds.minX + margin,
    maxX: frame.bounds.maxX - margin,
    minY: frame.bounds.minY + margin,
    maxY: frame.bounds.maxY - margin,
    defaultFloorZ: arenaId === 'rmuc2027_7v7' ? -0.001 : 0,
    isInfinite: false,
  };
}

export interface ArenaTunnelGate {
  route: number;
  centerX: number;
  centerY: number;
  axisX: number;
  axisY: number;
  soffitAtRidge: number;
}

/** Red-side tunnel gates in World Z-up Red-bottom-left coordinates ([0, 28] x [0, 15]). */
export const SEVEN_TUNNEL_GATES: readonly ArenaTunnelGate[] = [
  { route: 3, centerX: 9.31355, centerY: 2.25822, axisX: 0, axisY: -1, soffitAtRidge: 0.458956 },
  { route: 4, centerX: 13.97625, centerY: 0.56412, axisX: -1, axisY: 0, soffitAtRidge: 0.448956 },
  { route: 10, centerX: 14.92625, centerY: 1.53902, axisX: -1, axisY: 0, soffitAtRidge: 0.248956 },
];

export function tunnelCeilingZ(gate: ArenaTunnelGate, y: number): number {
  return gate.soffitAtRidge - 0.026186 * Math.abs(y - 7.5);
}

export function needsLowProfileTunnel(
  arenaId: ArenaId,
  x: number,
  y: number,
  chassisZ: number,
  reach = 0.56,
): boolean {
  if (arenaId === 'rmul2027_3v3') {
    const lx = 6 - x;
    const ly = 4 - y;
    const signX = lx >= 0 ? 1 : -1;
    return (
      Math.abs(Math.abs(lx) - 2.5) < reach &&
      Math.abs(ly + signX * 3.46) < 0.4 &&
      chassisZ < 0.25
    );
  }
  if (arenaId !== 'rmuc2027_7v7') return false;
  const px = y <= 7.5 ? x : 28 - x;
  const py = y <= 7.5 ? y : 15 - y;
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
  Assembly = 14,
}

export interface ArenaZone2027 {
  kind: ZoneKind;
  route: number;
  /** Polygon for Red side in World Z-up metres. */
  boundary: ReadonlyArray<readonly [number, number]>;
  /** Optional asymmetric polygon for Blue side in World Z-up metres. */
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

function pointInPolygon(poly: ReadonlyArray<readonly [number, number]>, x: number, y: number): boolean {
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

/**
 * Tests whether World Z-up point `(x, y, z)` lies inside `zone` for the Red (`isRed=true`)
 * or Blue (`isRed=false`) half. Symmetric zones without `blueBoundary` mirror across `frame.centerZUp`.
 */
export function zoneContainsPoint(
  zone: ArenaZone2027,
  x: number,
  y: number,
  z = 0,
  isRed = true,
  frame?: ArenaCoordinateFrame,
): boolean {
  if (zone.kind === ZoneKind.TunnelMiddle && zone.tunnel && z >= tunnelCeilingZ(zone.tunnel, y)) {
    return false;
  }
  if (!isRed) {
    if (zone.blueBoundary) {
      return pointInPolygon(zone.blueBoundary, x, y);
    }
    const f = frame ?? getArenaCoordinateFrame('rmuc2027_7v7');
    return pointInPolygon(zone.boundary, 2 * f.centerZUp.x - x, 2 * f.centerZUp.y - y);
  }
  return pointInPolygon(zone.boundary, x, y);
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
  rectZone(ZoneKind.Start, 4.92, 7.5, 1.44, 4.1),
  {
    kind: ZoneKind.Supply,
    route: 0,
    boundary: [
      [0, 3.15],
      [2.9, 3.15],
      [3.5, 2.65],
      [3.5, 0],
      [0, 0],
    ],
  },
  {
    kind: ZoneKind.Base,
    route: 0,
    boundary: BASE_ZONE_BOUNDARIES.red,
    blueBoundary: BASE_ZONE_BOUNDARIES.blue,
  },
  {
    // RMUC V1.1.0 Figs. 4-29 and 5-23 [11]. The flat tops of the two
    // assembly platforms in physics/mujoco.xml, in World Z-up metres.
    kind: ZoneKind.Assembly,
    route: 0,
    boundary: [
      [14.35440, 8.63239], [13.17007, 8.96436], [12.08989, 8.05607],
      [12.08989, 7.67347], [12.79976, 7.07774],
    ],
    blueBoundary: [
      [13.64558, 6.36793], [14.82991, 6.03595], [15.91010, 6.94425],
      [15.91010, 7.32684], [15.20022, 7.92257],
    ],
  },
  {
    kind: ZoneKind.Fortress,
    route: 0,
    boundary: [
      [6.05, 8.6],
      [5.45, 7.5],
      [6.05, 6.4],
      [7.26, 6.4],
      [7.84, 7.5],
      [7.26, 8.6],
    ],
  },
  rectZone(ZoneKind.Peak, 1.45, 12.12, 2.0, 1.83),
  rectZone(ZoneKind.HighlandLow, 8.77, 7.5, 0.82, 2.8, 1),
  {
    kind: ZoneKind.Outpost,
    route: 0,
    boundary: [
      [11.8, 3.25],
      [11.3, 2.7],
      [10.5, 2.7],
      [10.65, 3.35],
      [10.65, 4.0],
      [10.52, 4.59],
      [11.53, 4.59],
      [11.8, 3.97],
    ],
  },
  {
    kind: ZoneKind.HighGround,
    route: 1,
    boundary: [
      [12.62, 12.4],
      [10.33, 9.55],
      [10.33, 5.17],
      [10.52, 4.59],
      [11.53, 4.59],
      [11.16, 5.2],
      [11.16, 9.1],
      [12.62, 11.5],
    ],
  },
  rectZone(ZoneKind.RoadLow, 8.22, 2.46, 0.95, 0.55, 2),
  rectZone(ZoneKind.RoadHigh, 8.22, 1.6, 0.95, 0.55, 2),
  ...buildTunnelCards(),
];

const THREE_ZONES: readonly ArenaZone2027[] = [
  rectZone(ZoneKind.Start, 1.25, 5.5, 2.5, 1),
  rectZone(ZoneKind.Supply, 1.25, 6.5, 2.5, 3),
  rectZone(ZoneKind.Control, 3.5, 4.8, 1.2, 1.2),
  rectZone(ZoneKind.TunnelA, 1.25, 7.0, 2.5, 2, 1),
  rectZone(ZoneKind.TunnelB, 4.09, 7.48, 0.84, 0.8, 1),
];

export function getZonesForArena(arenaId: ArenaId): readonly ArenaZone2027[] {
  if (arenaId === 'rmuc2027_7v7') return SEVEN_ZONES;
  if (arenaId === 'rmul2027_3v3') return THREE_ZONES;
  return [];
}

export function hasZoneKind(
  zones: readonly ArenaZone2027[],
  kind: ZoneKind,
  worldX: number,
  worldY: number,
  z = 0,
  isRed = true,
  frame?: ArenaCoordinateFrame,
): boolean {
  for (const zone of zones) {
    if (zone.kind === kind && zoneContainsPoint(zone, worldX, worldY, z, isRed, frame)) return true;
  }
  return false;
}

/** The spawn marker is internal. It is absent from the 0x0209 card layout. */
export const SPAWN_MARKER = 1n << 47n;

export function readRfidCards2027(
  arenaId: ArenaId,
  worldX: number,
  worldY: number,
  isRed: boolean,
  z: number,
): bigint {
  return readFieldCards2027(arenaId, worldX, worldY, isRed, z).mask;
}

export interface FieldCardReading {
  mask: bigint;
  card: ArenaZone2027 | null;
  side: 1 | -1;
}

/** One geometric query drives both the reader and the crossing state machine.
 * Coordinates are in World Z-up metres directly (zero team-mirror pre-flip). */
export function readFieldCards2027(
  arenaId: ArenaId,
  worldX: number,
  worldY: number,
  isRed: boolean,
  z: number,
): FieldCardReading {
  if (arenaId === 'lab_flat') return { mask: 0n, card: null, side: 1 };
  const frame = getArenaCoordinateFrame(arenaId);
  if (arenaId === 'rmul2027_1v1') {
    const sx = isRed ? 0.95 : 4.05;
    const sy = isRed ? 4.05 : 0.95;
    const spawn = Math.abs(worldX - sx) < 0.55 && Math.abs(worldY - sy) < 0.55;
    return { mask: spawn ? SPAWN_MARKER : 0n, card: null, side: 1 };
  }
  const seven = arenaId === 'rmuc2027_7v7';
  const dxCenter = worldX - frame.centerZUp.x;
  const dyCenter = worldY - frame.centerZUp.y;
  let mask = !seven && Math.abs(dxCenter) <= 1.5 && Math.abs(dyCenter) <= 1.5 ? 1n << 13n : 0n;
  let card: ArenaZone2027 | null = null;
  let side: 1 | -1 = 1;
  for (const zone of getZonesForArena(arenaId)) {
    const own = zoneContainsPoint(zone, worldX, worldY, z, isRed, frame);
    if (!own && !zoneContainsPoint(zone, worldX, worldY, z, !isRed, frame)) continue;
    // RMUL awards only the home tunnel. RMUC allows either half and checks home first.
    if (zone.route && (seven || own) && (!card || (own && side === -1))) {
      card = zone;
      side = own ? 1 : -1;
    }
    const team = isRed === own ? 0 : 1;
    let bit = -1;
    switch (zone.kind) {
      case ZoneKind.Start:
        if (own) mask |= SPAWN_MARKER;
        break;
      case ZoneKind.Supply:
        if (own) bit = 0;
        break;
      case ZoneKind.Assembly:
        if (own) bit = 1;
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
  return { mask, card, side };
}

export function splitRfidMask(mask: bigint): { rfidMask1: number; rfidMask2: number } {
  const low = Number(mask & 0xffffffffn) >>> 0;
  const high = Number((mask >> 32n) & 0xffffffffn) >>> 0;
  return { rfidMask1: low, rfidMask2: high };
}
