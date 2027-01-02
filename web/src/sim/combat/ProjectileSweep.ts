import { ARMOR_SHELL } from '@/contracts/Armor';
import type { Vec3Tuple } from '@/contracts';
import { runeMotionSpeedBound } from '../types';
import { addVec3, clamp, distanceSqVec3, dotVec3, lengthVec3, lerpVec3, normalizeVec3, scaleVec3, subVec3, vec3 } from '../math3d';
import type { IArenaBallisticsCollider } from '../physics/ArenaBallisticsCollider';
import { overlaps, setSweepBounds, sweepRayMargin, type SweepBounds } from '../physics/SweepBounds';
import {
  dragFactorForAmmo, FIXED_BALLISTIC_STEP_SEC, insideArmorArea, intersectRaySphere,
  type ArenaBounds, type ArmorPlateDef, type BallisticMaterial, type BallisticSurfaceKind,
  type BallisticsSettings, type CombatTarget, type ProjectileInstance,
} from './ballisticKinematics';
import { predictArmorPlateFrame, type PlateWorldFrame } from './combatTargetBuilders';
import { runeContactMm } from './ArmorDetection';

// RMUC §4.3: the physical disc extends 4 mm beyond its detection area.
const RUNE_PLATE_RADIUS_M = 0.154;

export interface SweepHit {
  fraction: number;
  position: Vec3Tuple;
  normal: Vec3Tuple;
  material: BallisticMaterial;
  kind: BallisticSurfaceKind;
  targetId: number;
  armorId: number;
  localXMm: number;
  localYMm: number;
}

interface PlateSweep {
  plate: ArmorPlateDef;
  bounds: SweepBounds;
  frames: PlateWorldFrame[];
}

interface TargetSweep {
  target: CombatTarget;
  plates: PlateSweep[];
  selected: PlateSweep[];
  stationary: boolean;
  hullRadius: number;
  hullZ: number;
  hullBounds: SweepBounds;
  probeHull: boolean;
  cullRadius: number;
}

function newBounds(): SweepBounds {
  return { minX: 0, minY: 0, minZ: 0, maxX: 0, maxY: 0, maxZ: 0 };
}

/** Targets are sampled at frame end. Cover their backward translation and entire rotation arc. */
function prepareTarget(target: CombatTarget, duration: number): TargetSweep {
  const hullZ = target.hullHeightM * 0.35;
  let hullRadius = target.hullRadiusM;
  const rune = target.runeMotion;
  const angularSpeed = rune ? runeMotionSpeedBound(rune) : lengthVec3(target.angularVelocity);
  const arcFactor = Math.min(2, angularSpeed * duration);
  const plates = target.armorPlates.map((plate) => {
    // Inscribe the coarse hull behind every exterior armor support plane.
    const { localCenterM: c, localNormal: n } = plate;
    const support = c.x * n.x + c.y * n.y + (c.z - hullZ) * n.z;
    if (support > 0.05) hullRadius = Math.min(hullRadius, support - 0.005);

    const frame = predictArmorPlateFrame(target, plate, 0);
    const reach = lengthVec3(subVec3(frame.center, target.position));
    const face = target.kind === 'power-rune-blade' ? plate : ARMOR_SHELL;
    const margin = 0.5 * (face.widthM + face.heightM) + reach * arcFactor;
    const bounds = newBounds();
    setSweepBounds(bounds, frame.center, target.linearVelocity, -duration, margin);
    return { plate, bounds, frames: [frame] };
  });
  const hullBounds = newBounds();
  const hullCenter = { ...target.position, z: target.position.z + hullZ };
  setSweepBounds(hullBounds, hullCenter, target.linearVelocity, -duration, hullRadius);
  return {
    target, plates, selected: [], hullRadius, hullZ, hullBounds, probeHull: false,
    stationary: angularSpeed === 0 && lengthVec3(target.linearVelocity) === 0,
    cullRadius: Math.max(1.2, target.hullRadiusM + 0.8, target.hullHeightM + 0.35),
  };
}

function signedDistance(point: Vec3Tuple, frame: PlateWorldFrame): number {
  const { center, normal } = frame;
  return (point.x - center.x) * normal.x + (point.y - center.y) * normal.y + (point.z - center.z) * normal.z;
}

/** Break exact half-millimetre ties inward so independent rounding cannot cross a chamfer. */
function detectorMm(offsetM: number, spanM: number): number {
  const distance = clamp(offsetM + spanM / 2, 0, spanM);
  return Math.round(distance * 1000 - Math.sign(offsetM) * 1e-6);
}

/** One cache per simulation frame. Shared only between shots at the same integer time offset. */
export class ProjectileSweep {
  readonly outputs = [
    { position: vec3(0, 0, 0), velocity: vec3(0, 0, 0) },
    { position: vec3(0, 0, 0), velocity: vec3(0, 0, 0) },
  ];
  private readonly targets: TargetSweep[];
  private readonly selected: TargetSweep[] = [];
  private readonly volume = newBounds();
  private readonly seg = vec3(0, 0, 0);
  private readonly mid = vec3(0, 0, 0);
  private readonly targetPos = vec3(0, 0, 0);
  private probeArena = true;

  constructor(
    targets: readonly CombatTarget[],
    duration: number,
    private readonly bounds: ArenaBounds,
    private readonly arenaCollider: IArenaBallisticsCollider | null,
  ) {
    this.targets = targets.filter((target) => target.isAlive).map((target) => prepareTarget(target, duration));
  }

  beginTrajectory(p: ProjectileInstance, remaining: number, radius: number, settings: BallisticsSettings): void {
    const duration = remaining * FIXED_BALLISTIC_STEP_SEC;
    const gravity = Math.abs(settings.gravityMps2);
    // With 0 <= k|v|dt <= 1, drag only contracts each component. Gravity can move
    // the shot vertically by at most g*t². Unusual settings disable rejection.
    const drag = dragFactorForAmmo(p.ammoType, settings);
    const maxSpeed = lengthVec3(p.velocity) + gravity * duration;
    const damped = drag >= 0 && drag * maxSpeed * FIXED_BALLISTIC_STEP_SEC <= 1;
    const margin = damped ? sweepRayMargin(radius) + 1e-6 : Infinity;
    setSweepBounds(this.volume, p.position, p.velocity, duration, margin, gravity * duration * duration);
    this.probeArena = !damped || (this.arenaCollider?.intersectsSweepBounds?.(this.volume) ?? true);
    this.selected.length = 0;
    for (const item of this.targets) {
      if (item.target.targetId === p.shooterId) continue;
      item.probeHull = item.hullRadius > 0 && overlaps(this.volume, item.hullBounds);
      item.selected.length = 0;
      for (const plate of item.plates) {
        if (overlaps(this.volume, plate.bounds)) item.selected.push(plate);
      }
      if (item.probeHull || item.selected.length) this.selected.push(item);
    }
  }

  sweepSegment(
    start: Vec3Tuple,
    end: Vec3Tuple,
    radius: number,
    remaining: number,
    probeRollingGround: boolean,
  ): SweepHit | null {
    let best: SweepHit | null = null;
    const { seg, mid, targetPos, bounds, arenaCollider } = this;
    if (!this.selected.length && !this.probeArena && arenaCollider?.geomCount) return null;
    seg.x = end.x - start.x;
    seg.y = end.y - start.y;
    seg.z = end.z - start.z;
    const segLen = lengthVec3(seg);
    mid.x = (start.x + end.x) * 0.5;
    mid.y = (start.y + end.y) * 0.5;
    mid.z = (start.z + end.z) * 0.5;
    const targetOffsetSec = -remaining * FIXED_BALLISTIC_STEP_SEC;

    for (const item of this.selected) {
      const target = item.target;
      targetPos.x = target.position.x + target.linearVelocity.x * targetOffsetSec;
      targetPos.y = target.position.y + target.linearVelocity.y * targetOffsetSec;
      targetPos.z = target.position.z + target.linearVelocity.z * targetOffsetSec;
      const cullR = item.cullRadius + segLen;
      if (distanceSqVec3(mid, targetPos) > cullR * cullR) continue;

      let hitFrontPlateOnTarget = false;
      for (const { plate, frames } of item.selected) {
        const index = item.stationary ? 0 : remaining;
        const frame = frames[index] ??= predictArmorPlateFrame(target, plate, targetOffsetSec);
        const d0 = signedDistance(start, frame);
        const d1 = signedDistance(end, frame);
        const denom = d0 - d1;
        if (Math.abs(denom) <= 1e-7) continue;

        const frontFace = denom > 0;
        let frac: number;
        if (frontFace) {
          // Only trigger front-face impact when approaching from the front side (`d0 >= -0.002`)
          // into contact (`d1 <= radius`); never grab a projectile already moving away from the back face.
          if (d0 < -0.002 || d1 > radius) continue;
          frac = clamp((d0 - radius) / denom, 0, 1);
        } else {
          // Only trigger back-face hull bounce when approaching from behind (`d0 <= 0.002`);
          // never trap a projectile that just bounced outward from the front face (`d0 >= radius`).
          if (d0 > 0.002 || d1 < -radius) continue;
          frac = clamp((d0 + radius) / denom, 0, 1);
        }
        if (best && frac >= best.fraction) continue;

        const hitPos = lerpVec3(start, end, frac);
        const rel = subVec3(hitPos, frame.center);
        const localX = dotVec3(rel, frame.right);
        const localY = dotVec3(rel, frame.up);
        const isRune = target.kind === 'power-rune-blade';
        if (isRune) {
          if (localX * localX + localY * localY > RUNE_PLATE_RADIUS_M ** 2) continue;
        } else {
          // The ball can graze the frame, but only the normal contact point scores.
          const dx = Math.max(0, Math.abs(localX) - ARMOR_SHELL.widthM * 0.5);
          const dy = Math.max(0, Math.abs(localY) - ARMOR_SHELL.heightM * 0.5);
          if (dx * dx + dy * dy > radius * radius) continue;
        }
        const runePoint = isRune ? runeContactMm(localX, localY) : undefined;
        const scores = frontFace && (isRune ? !!runePoint : insideArmorArea(plate, localX, localY));
        // 0x0206 uses the full face's lower left origin. Rune rings use signed centre coordinates.
        const localXMm = runePoint?.[0] ?? detectorMm(localX, plate.widthM);
        const localYMm = runePoint?.[1] ?? detectorMm(localY, plate.heightM);

        if (frontFace) hitFrontPlateOnTarget = true;
        best = {
          fraction: frac,
          position: hitPos,
          normal: frontFace ? frame.normal : scaleVec3(frame.normal, -1),
          material: scores ? 'armor' : 'hull',
          kind: scores ? target.kind : 'robot-hull',
          targetId: target.targetId,
          armorId: plate.armorId,
          localXMm,
          localYMm,
        };
      }

      if (item.probeHull && !hitFrontPlateOnTarget) {
        const hullCenter = targetPos;
        hullCenter.z += item.hullZ;
        const hitFrac = intersectRaySphere(start, seg, hullCenter, item.hullRadius + radius);
        if (hitFrac !== null && (!best || hitFrac < best.fraction)) {
          const hitPos = lerpVec3(start, end, hitFrac);
          best = {
            fraction: hitFrac,
            position: hitPos,
            normal: normalizeVec3(subVec3(hitPos, hullCenter), vec3(0, 0, 1)),
            material: 'hull',
            kind: 'robot-hull',
            targetId: target.targetId,
            armorId: 0,
            localXMm: 0,
            localYMm: 0,
          };
        }
      }
    }

    if (arenaCollider && arenaCollider.geomCount > 0) {
      if (!this.probeArena) return best;
      const worldHit = arenaCollider.sweepSegment(start, end, radius);
      if (worldHit && (!best || worldHit.fraction < best.fraction)) {
        best = {
          fraction: worldHit.fraction,
          position: worldHit.position,
          normal: worldHit.normal,
          material: worldHit.material,
          kind: worldHit.isDynamicProp ? 'dynamic-prop' : 'arena',
          targetId: 0,
          armorId: 0,
          localXMm: 0,
          localYMm: 0,
        };
      }
      if (!best && probeRollingGround) {
        const support = arenaCollider.raycast(end, vec3(0, 0, -1), radius + 0.0015);
        if (support && !support.inside && !support.isDynamicProp && support.normal.z >= 0.7) {
          best = {
            fraction: 1,
            position: addVec3(support.position, scaleVec3(support.normal, radius)),
            normal: support.normal,
            material: 'ground',
            kind: 'arena',
            targetId: 0,
            armorId: 0,
            localXMm: 0,
            localYMm: 0,
          };
        }
      }
      return best;
    }

    const floorZ = bounds.floorZAt ? bounds.floorZAt(end.x, end.y) : 0;
    const z0 = start.z - (floorZ + radius);
    const z1 = end.z - (floorZ + radius);
    if (z1 <= 0 && z0 >= -0.05) {
      const denom = z0 - z1;
      const frac = denom > 1e-7 ? clamp(z0 / denom, 0, 1) : 0;
      if (!best || frac < best.fraction) {
        best = {
          fraction: frac,
          position: lerpVec3(start, end, frac),
          normal: vec3(0, 0, 1),
          material: 'ground',
          kind: 'arena',
          targetId: 0,
          armorId: 0,
          localXMm: 0,
          localYMm: 0,
        };
      }
    }

    const minX = bounds.minX ?? -bounds.halfWidthX;
    const maxX = bounds.maxX ?? bounds.halfWidthX;
    const minY = bounds.minY ?? -bounds.halfDepthY;
    const maxY = bounds.maxY ?? bounds.halfDepthY;
    if (
      end.x > minX + radius && end.x < maxX - radius &&
      end.y > minY + radius && end.y < maxY - radius
    ) {
      return best;
    }
    const wallPlanes: Array<{ val0: number; val1: number; normal: Vec3Tuple }> = [
      { val0: maxX - radius - start.x, val1: maxX - radius - end.x, normal: vec3(-1, 0, 0) },
      { val0: start.x - (minX + radius), val1: end.x - (minX + radius), normal: vec3(1, 0, 0) },
      { val0: maxY - radius - start.y, val1: maxY - radius - end.y, normal: vec3(0, -1, 0) },
      { val0: start.y - (minY + radius), val1: end.y - (minY + radius), normal: vec3(0, 1, 0) },
    ];
    for (const w of wallPlanes) {
      if (w.val1 <= 0 && w.val0 >= -0.05) {
        const denom = w.val0 - w.val1;
        const frac = denom > 1e-7 ? clamp(w.val0 / denom, 0, 1) : 0;
        if (!best || frac < best.fraction) {
          best = {
            fraction: frac,
            position: lerpVec3(start, end, frac),
            normal: w.normal,
            material: 'wall',
            kind: 'arena',
            targetId: 0,
            armorId: 0,
            localXMm: 0,
            localYMm: 0,
          };
        }
      }
    }

    return best;
  }
}
