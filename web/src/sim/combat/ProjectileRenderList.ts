import { RESTING_PROJECTILE_BUDGET, type RenderProjectileState } from '@/contracts';
import type { ProjectileInstance } from './ballisticKinematics';

function snapshot(p: ProjectileInstance, luminous42mm: boolean): RenderProjectileState {
  const heavy = p.ammoType === '42mm';
  return {
    id: p.id, caliberMm: heavy ? 42 : 17, luminous: !heavy || luminous42mm,
    position: { ...p.position }, velocity: { ...p.velocity }, isResting: p.isResting,
  };
}

/** Dense slots let the renderer reuse unchanged matrices even at saturation. */
class RestingSlots {
  readonly rows: RenderProjectileState[] = [];
  private readonly indices = new Map<number, number>();

  constructor(private readonly capacity: number) {}

  put(row: RenderProjectileState): void {
    let index = this.indices.get(row.id);
    if (index === undefined && this.rows.length === this.capacity) {
      // Only retire the oldest visual. The simulation and room still own the actual shot.
      const oldest = this.indices.keys().next().value!;
      index = this.indices.get(oldest)!;
      this.indices.delete(oldest);
    }
    index ??= this.rows.length;
    this.rows[index] = row;
    this.indices.set(row.id, index);
  }

  remove(id: number): void {
    const index = this.indices.get(id);
    if (index === undefined) return;
    this.indices.delete(id);
    const last = this.rows.pop()!;
    if (index < this.rows.length) {
      this.rows[index] = last;
      this.indices.set(last.id, index);
    }
  }

  clear(): void {
    this.rows.length = 0;
    this.indices.clear();
  }
}

export class ProjectileRenderList {
  readonly flying = new Set<ProjectileInstance>();
  private readonly small = new RestingSlots(RESTING_PROJECTILE_BUDGET[17]);
  private readonly heavy = new RestingSlots(RESTING_PROJECTILE_BUDGET[42]);
  private luminous42mm = false;

  configure(luminous42mm: boolean): void {
    if (this.luminous42mm === luminous42mm) return;
    this.luminous42mm = luminous42mm;
    for (const row of this.heavy.rows) this.heavy.put({ ...row, luminous: luminous42mm });
  }

  settle(shot: ProjectileInstance): void {
    this.flying.delete(shot);
    const slots = shot.ammoType === '42mm' ? this.heavy : this.small;
    slots.put(snapshot(shot, this.luminous42mm));
  }

  expire(shot: ProjectileInstance): void {
    if (this.flying.delete(shot)) return;
    const slots = shot.ammoType === '42mm' ? this.heavy : this.small;
    slots.remove(shot.id);
  }

  frame(): RenderProjectileState[] {
    const result: RenderProjectileState[] = [];
    for (const shot of this.flying) result.push(snapshot(shot, this.luminous42mm));
    // Floor rows are replaced, never updated in place, so earlier frames remain valid.
    result.push(...this.small.rows, ...this.heavy.rows);
    return result;
  }

  clear(): void {
    this.flying.clear();
    this.small.clear();
    this.heavy.clear();
  }
}
