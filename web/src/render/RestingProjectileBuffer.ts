import type { InstancedMesh, Vector3 } from 'three';
import { HIDDEN_INSTANCE_MATRIX } from './ProjectileAppearance';

/** Resting spheres only translate and scale. Preserve the fixed-size WebGPU instance array. */
export class RestingProjectileBuffer {
  written = 0;
  visibleCount = 0;
  private first = Infinity;
  private end = 0;

  constructor(private readonly mesh: InstancedMesh) {}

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
    this.first = Math.min(this.first, offset);
    this.end = offset + 16;
  }

  flush(): void {
    if (this.written < this.visibleCount) {
      for (let i = this.written; i < this.visibleCount; i++) this.mesh.setMatrixAt(i, HIDDEN_INSTANCE_MATRIX);
      this.first = Math.min(this.first, this.written * 16);
      this.end = this.visibleCount * 16;
    }
    if (this.end > 0) {
      const matrix = this.mesh.instanceMatrix;
      // If the previous frame was skipped or invisible, keep its pending writes too.
      for (const range of matrix.updateRanges) {
        this.first = Math.min(this.first, range.start);
        this.end = Math.max(this.end, range.start + range.count);
      }
      matrix.clearUpdateRanges();
      matrix.addUpdateRange(this.first, this.end - this.first);
      matrix.needsUpdate = true;
      this.first = Infinity;
      this.end = 0;
    }
    this.mesh.visible = this.written > 0;
    this.visibleCount = this.written;
    this.written = 0;
  }

  reset(): void {
    this.written = 0;
    this.flush();
  }
}
