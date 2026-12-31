import type { ArenaId, Vec3Tuple } from '@/contracts';
import { ARMOR_HIT_AREA } from '@/contracts/Armor';
import { dotVec3 } from '../math3d';
import { ENTITY_IDS_2027, POWER_RUNE_TARGET_RADIUS_M } from '../referee/RuleSet2027';
import {
  DEFAULT_BALLISTICS_SETTINGS, insideArmorArea, type ArmorHitEvent0x0206, type BallisticsSettings,
  type BallisticSurfaceKind, type ProjectileAmmoType,
} from './ballisticKinematics';

/** Sample the inward component when contact starts, including fractional 1 ms steps. */
export function normalSpeedAtContact(before: Vec3Tuple, after: Vec3Tuple, normal: Vec3Tuple, fraction: number): number {
  const start = -dotVec3(before, normal);
  return start + (-dotVec3(after, normal) - start) * fraction;
}

/** RMUC table 5-1 and RMUL table 3-7 use strict normal-speed thresholds on every plate. */
export function detectsImpact(
  surface: BallisticSurfaceKind, ammo: ProjectileAmmoType, speed: number, settings = DEFAULT_BALLISTICS_SETTINGS,
): boolean {
  if (!Number.isFinite(speed)) return false;
  if (surface === 'power-rune-blade') return ammo === '17mm' && speed > settings.minimumDamageSpeedMps;
  if (surface !== 'base-armor' && surface !== 'outpost-armor' && surface !== 'robot-armor') return false;
  return ammo === '42mm' ? speed > 8 : ammo === '17mm' && speed > settings.minimumDamageSpeedMps;
}

function insideRuneSensorMm(x: number, y: number): boolean {
  return x * x + y * y <= (POWER_RUNE_TARGET_RADIUS_M * 1000) ** 2 + 1e-6;
}

/** Quantize only detected points. A diagonal rim contact can round outside the disc. */
export function runeContactMm(xM: number, yM: number): [number, number] | undefined {
  const xMm = xM * 1000;
  const yMm = yM * 1000;
  if (!insideRuneSensorMm(xMm, yMm)) return;
  const x = Math.round(xMm);
  const y = Math.round(yMm);
  if (insideRuneSensorMm(x, y)) return [x, y];
  // Move one axis inward, choosing the point nearest the rim. Truncating both
  // axes can lose more than the sensor's 1 mm radial accuracy.
  const innerX = Math.trunc(xMm);
  const innerY = Math.trunc(yMm);
  const trimX = insideRuneSensorMm(innerX, y);
  const trimY = insideRuneSensorMm(x, innerY);
  return trimX && (!trimY || Math.abs(x) <= Math.abs(y)) ? [innerX, y] : [x, innerY];
}

export function armorSurface(targetId: number) {
  const ids = ENTITY_IDS_2027;
  if (targetId === ids.RED_BASE || targetId === ids.BLUE_BASE) return 'base-armor';
  if (targetId === ids.RED_OUTPOST || targetId === ids.BLUE_OUTPOST) return 'outpost-armor';
  if (targetId === ids.RED_POWER_RUNE || targetId === ids.BLUE_POWER_RUNE) return 'power-rune-blade';
  return 'robot-armor';
}

const PLATE_COUNT = { 'base-armor': 6, 'outpost-armor': 3, 'power-rune-blade': 5, 'robot-armor': 4 };
// Summing 200 one-millisecond frames at match time 420 s loses about 4.7 ps.
const CLOCK_ROUNDOFF_SEC = 1e-11;

/** All ordinary modules share Fig. 3-16's four 5 mm chamfers, including both base rows. */
export function isReportedArmorContact(
  surface: ReturnType<typeof armorSurface>, armorId: number, xMm: number, yMm: number,
): boolean {
  if (!Number.isInteger(armorId) || armorId < 0 || armorId >= PLATE_COUNT[surface]) return false;
  if (!Number.isInteger(xMm) || !Number.isInteger(yMm)) return false;
  if (surface === 'power-rune-blade') return insideRuneSensorMm(xMm, yMm);
  const { widthM, heightM } = ARMOR_HIT_AREA;
  return insideArmorArea(ARMOR_HIT_AREA, xMm / 1000 - widthM / 2, yMm / 1000 - heightM / 2);
}

/** Sensor history belongs to the plate. Shooters and local/remote paths share it. */
export class ArmorDetection {
  private readonly history = new Map<string, { timeSec: number; interval: number }[]>();

  constructor(private readonly settings: BallisticsSettings) {}

  clear(): void { this.history.clear(); }

  accept(hit: ArmorHitEvent0x0206, timeSec: number, arenaId?: ArenaId, confirmed = false): boolean {
    if (!detectsImpact(hit.surfaceKind, hit.ammoType, hit.impactNormalSpeedMps, this.settings)) return false;

    const key = `${hit.targetId}:${hit.armorId}`;
    const contacts = this.history.get(key) ?? [];
    // RMUL specifies a 50 ms minimum and allows an extension up to 200 ms.
    // Only RMUC requires the longer minimum for a 42 mm impact.
    const interval = arenaId === 'rmuc2027_7v7' && hit.ammoType === '42mm'
      ? 0.2 : this.settings.minimumArmorIntervalSec;
    // Ch2 is unordered. A late contact must fit before its successor as well as after
    // its predecessor. Guests must not re-filter contacts already confirmed by the host.
    let index = contacts.length;
    while (index > 0 && contacts[index - 1].timeSec > timeSec) index--;
    const before = contacts[index - 1];
    const after = contacts[index];
    if (!confirmed) {
      if (before && timeSec - before.timeSec + CLOCK_ROUNDOFF_SEC < interval) return false;
      if (after && after.timeSec - timeSec + CLOCK_ROUNDOFF_SEC < after.interval) return false;
    }
    if (before?.timeSec === timeSec) return true;
    contacts.splice(index, 0, { timeSec, interval });
    const cutoff = contacts[contacts.length - 1].timeSec - this.settings.maxFlightSeconds;
    while (contacts[0].timeSec < cutoff) contacts.shift();
    this.history.set(key, contacts);
    return true;
  }
}
