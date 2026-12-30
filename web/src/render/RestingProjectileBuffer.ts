import type { Vector3 } from 'three';
import { HIDDEN_INSTANCE_MATRIX, setProjectileDrawCount, type ProjectileMesh } from './ProjectileAppearance';

/** Resting spheres only translate and scale. Preserve the fixed-size WebGPU instance array. */
export class RestingProjectileBuffer {
  written = 0;
  private readonly dirty: Uint8Array;
  private first = Infinity;
  private end = 0;

  constructor(private readonly mesh: ProjectileMesh) {
    this.dirty = new Uint8Array(mesh.count);
  }

  get visibleCount(): number {
    return this.mesh.geometry.instanceCount;
  }

  private mark(start: number, end: number): void {
    this.dirty.fill(1, start, end);
    this.first = Math.min(this.first, start);
    this.end = Math.max(this.end, end);
  }

  append(position: Vector3, radius: number): void {
    if (this.written >= this.mesh.count) return;
    const offset = this.written++ * 16;
    const array = this.mesh.instanceMatrix.array;
    const r = Math.fround(radius);
    const x = Math.fround(position.x);
    const y = Math.fround(position.y);
    const z = Math.fround(position.z);
    if (array[offset] === r && array[offset + 12] === x && array[offset + 13] === y && array[offset + 14] === z) return;
    array[offset] = array[offset + 5] = array[offset + 10] = r;
    array[offset + 12] = x;
    array[offset + 13] = y;
    array[offset + 14] = z;
    this.mark(this.written - 1, this.written);
  }

  flush(): void {
    if (this.written < this.visibleCount) {
      for (let i = this.written; i < this.visibleCount; i++) this.mesh.setMatrixAt(i, HIDDEN_INSTANCE_MATRIX);
      this.mark(this.written, this.visibleCount);
    }
    if (this.end > 0) {
      const matrix = this.mesh.instanceMatrix;
      // If the previous frame was skipped or invisible, keep its pending writes too.
      for (const range of matrix.updateRanges) {
        this.mark(range.start / 16, (range.start + range.count) / 16);
      }
      matrix.clearUpdateRanges();
      // Compaction can move a single tail row to the front. Do not upload all rows between them.
      for (let i = this.first; i < this.end;) {
        if (!this.dirty[i]) {
          i++;
          continue;
        }
        const start = i;
        while (i < this.end && this.dirty[i]) this.dirty[i++] = 0;
        matrix.addUpdateRange(start * 16, (i - start) * 16);
      }
      matrix.needsUpdate = true;
      this.first = Infinity;
      this.end = 0;
    }
    setProjectileDrawCount(this.mesh, this.written);
    this.written = 0;
  }

  reset(): void {
    this.written = 0;
    this.flush();
  }
}
