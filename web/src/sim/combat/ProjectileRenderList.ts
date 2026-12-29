import { RESTING_PROJECTILE_BUDGET, type RenderProjectileState } from '@/contracts';
import type { ProjectileInstance } from './ballisticKinematics';

function snapshot(p: ProjectileInstance, luminous42mm: boolean): RenderProjectileState {
  const heavy = p.ammoType === '42mm';
  return {
    id: p.id, ageSeconds: p.ageSeconds, caliberMm: heavy ? 42 : 17, luminous: !heavy || luminous42mm,
    position: { ...p.position }, velocity: { ...p.velocity }, isResting: p.isResting,
  };
}

/** Dense slots let the renderer reuse unchanged matrices even at saturation. */
class RestingSlots {
  readonly rows: RenderProjectileState[] = [];
  private readonly indices = new Map<number, { slot: number; cell: string }>();
  private readonly cells = new Map<string, Set<number>>();

  constructor(private readonly capacity: number, private readonly perCell: number) {}

  put(row: RenderProjectileState): void {
    // Keep separate 10 cm cells for raised platforms and the floor below them.
    const { x, y, z } = row.position;
    const key = `${Math.floor(x * 10)},${Math.floor(y * 10)},${Math.floor(z * 10)}`;
    const current = this.indices.get(row.id);
    if (current?.cell === key) {
      this.rows[current.slot] = row;
      return;
    }
    if (current) this.remove(row.id);

    // Only retire the oldest visual. The simulation and room still own the actual shot.
    const occupants = this.cells.get(key);
    let slot = this.rows.length;
    if (occupants && occupants.size >= this.perCell) {
      slot = this.release(occupants.values().next().value!);
    } else if (slot === this.capacity) {
      slot = this.release(this.indices.keys().next().value!);
    }
    let cell = this.cells.get(key);
    if (!cell) this.cells.set(key, cell = new Set<number>());
    cell.add(row.id);
    this.rows[slot] = row;
    this.indices.set(row.id, { slot, cell: key });
  }

  private release(id: number): number {
    const { slot, cell } = this.indices.get(id)!;
    this.indices.delete(id);
    const occupants = this.cells.get(cell)!;
    occupants.delete(id);
    if (!occupants.size) this.cells.delete(cell);
    return slot;
  }

  remove(id: number): void {
    if (!this.indices.has(id)) return;
    const slot = this.release(id);
    const last = this.rows.pop()!;
    if (slot < this.rows.length) {
      this.rows[slot] = last;
      this.indices.get(last.id)!.slot = slot;
    }
  }

  clear(): void {
    this.rows.length = 0;
    this.indices.clear();
    this.cells.clear();
  }
}

export class ProjectileRenderList {
  readonly flying = new Set<ProjectileInstance>();
  private readonly small = new RestingSlots(RESTING_PROJECTILE_BUDGET[17], 16);
  private readonly heavy = new RestingSlots(RESTING_PROJECTILE_BUDGET[42], 4);
  private luminous42mm = false;
  private cachedFloor: readonly RenderProjectileState[] | null = null;

  configure(luminous42mm: boolean): void {
    if (this.luminous42mm === luminous42mm) return;
    this.luminous42mm = luminous42mm;
    this.cachedFloor = null;
    for (const row of this.heavy.rows) this.heavy.put({ ...row, luminous: luminous42mm });
  }

  settle(shot: ProjectileInstance): void {
    this.flying.delete(shot);
    this.cachedFloor = null;
    const slots = shot.ammoType === '42mm' ? this.heavy : this.small;
    slots.put(snapshot(shot, this.luminous42mm));
  }

  expire(shot: ProjectileInstance): void {
    if (this.flying.delete(shot)) return;
    this.cachedFloor = null;
    const slots = shot.ammoType === '42mm' ? this.heavy : this.small;
    slots.remove(shot.id);
  }

  frame(): readonly RenderProjectileState[] {
    if (!this.flying.size) {
      return this.cachedFloor ??= Object.freeze(this.small.rows.concat(this.heavy.rows));
    }
    const result: RenderProjectileState[] = [];
    for (const shot of this.flying) result.push(snapshot(shot, this.luminous42mm));
    // Floor rows are replaced, never updated in place, so earlier frames remain valid.
    result.push(...this.small.rows, ...this.heavy.rows);
    return result;
  }

  clear(): void {
    this.flying.clear();
    this.cachedFloor = null;
    this.small.clear();
    this.heavy.clear();
  }
}
